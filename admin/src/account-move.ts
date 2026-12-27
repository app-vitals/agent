/**
 * admin/src/account-move.ts
 *
 * multi-account-2.6: moves agents, members and deployment-wide settings
 * between accounts in the admin database, driven by a mapping file kept
 * outside the repo. Since account-consistency-6.3 every setting (GitHub Apps,
 * Slack config token, agent templates) belongs to an account and there are no
 * deployment-wide rows left: a `settings` entry is a no-op when the target
 * account already has its own row and is refused otherwise, and a reverse
 * never moves a setting back to deployment-wide (it is skipped). Members move in place (same AccountMember.id), so every
 * row keyed by the member id (AgentMember, ChatThreadWatch, PushSubscription,
 * UserPrefs) keeps pointing at them.
 *
 * planMove() reads only. applyMove() re-plans inside one serializable
 * transaction and refuses (MoveRefusedError, nothing written) on any unclear
 * input. Every change it makes is recorded in a receipt; planReverse() and
 * applyReverse() put back exactly the receipt's changes that are still in the
 * state the move left them in.
 *
 * The CLI is move-accounts.ts; the runbook is docs/account-move.md.
 */

import { z } from "zod";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";

/** Unusable input (bad JSON shape); exit code 2. */
export class MoveInputError extends Error {}

/** Input that is valid but unclear against the database; nothing is written. */
export class MoveRefusedError extends Error {
  constructor(readonly reasons: string[]) {
    super(`refused: ${reasons.join("; ")}`);
  }
}

// ─── Mapping ──────────────────────────────────────────────────────────────────

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const SETTING_KINDS = [
  "githubLookupApp",
  "githubInstallerApp",
  "slackConfigToken",
  "agentTemplate",
] as const;
export type SettingKind = (typeof SETTING_KINDS)[number];

const SETTING_LABELS: Record<SettingKind, string> = {
  githubLookupApp: "GitHub lookup app",
  githubInstallerApp: "GitHub installer app",
  slackConfigToken: "Slack config token",
  agentTemplate: "agent template",
};

const ROLES = ["owner", "member"] as const;
export type MemberRole = (typeof ROLES)[number];

const ACCOUNT_ID = z
  .string()
  .regex(/^[A-Za-z0-9._-]+$/, "account ids use letters, digits, . _ -");

const MappingSchema = z
  .object({
    accounts: z
      .array(
        z
          .object({
            id: ACCOUNT_ID,
            name: z.string().trim().min(1).optional(),
            maxAgents: z.number().int().min(0).optional(),
            agents: z.array(z.string().trim().min(1)).default([]),
            members: z
              .array(
                z
                  .object({
                    email: z.string().trim().min(1),
                    role: z.enum(ROLES).default("member"),
                  })
                  .strict(),
              )
              .default([]),
          })
          .strict(),
      )
      .default([]),
    settings: z
      .array(
        z
          .object({
            setting: z.enum(SETTING_KINDS),
            specialty: z.string().trim().min(1).nullable().optional(),
            toAccountId: ACCOUNT_ID,
          })
          .strict()
          .refine(
            (s) => s.setting === "agentTemplate" || s.specialty === undefined,
            { message: "specialty is only for agentTemplate" },
          ),
      )
      .default([]),
  })
  .strict();

export type AccountMoveMapping = z.infer<typeof MappingSchema>;

function zodMessage(err: z.ZodError): string {
  return err.issues
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}

export function parseMapping(raw: unknown): AccountMoveMapping {
  const parsed = MappingSchema.safeParse(raw);
  if (!parsed.success) {
    throw new MoveInputError(`invalid mapping: ${zodMessage(parsed.error)}`);
  }
  const m = parsed.data;
  for (const a of m.accounts) {
    for (const mem of a.members) mem.email = mem.email.toLowerCase();
  }
  return m;
}

// ─── Changes, plans and receipts ──────────────────────────────────────────────

interface AccountFields {
  name: string;
  maxAgents: number;
}

export type Change =
  | {
      type: "createAccount";
      accountId: string;
      name: string;
      maxAgents: number;
    }
  | {
      type: "updateAccount";
      accountId: string;
      from: AccountFields;
      to: AccountFields;
    }
  | {
      type: "moveMember";
      memberId: string;
      email: string;
      from: { accountId: string; role: string };
      to: { accountId: string; role: string };
    }
  | {
      type: "moveAgent";
      agentId: string;
      name: string;
      from: string;
      to: string;
    }
  | {
      type: "moveSetting";
      setting: SettingKind;
      specialty: string | null;
      rowId: string;
      from: string | null;
      to: string | null;
    }
  | { type: "deleteAccount"; accountId: string };

export interface MovePlan {
  changes: Change[];
  /** Notes that do not block the move (e.g. an account left with no owner). */
  warnings: string[];
  /** Receipt changes a reverse leaves alone because they changed since. */
  skipped: string[];
}

export interface MoveReceipt {
  kind: "admin-account-move";
  version: 1;
  appliedAt: string;
  changes: Change[];
}

const ChangeSchema: z.ZodType<Change> = z.union([
  z.object({
    type: z.literal("createAccount"),
    accountId: z.string(),
    name: z.string(),
    maxAgents: z.number().int(),
  }),
  z.object({
    type: z.literal("updateAccount"),
    accountId: z.string(),
    from: z.object({ name: z.string(), maxAgents: z.number().int() }),
    to: z.object({ name: z.string(), maxAgents: z.number().int() }),
  }),
  z.object({
    type: z.literal("moveMember"),
    memberId: z.string(),
    email: z.string(),
    from: z.object({ accountId: z.string(), role: z.string() }),
    to: z.object({ accountId: z.string(), role: z.string() }),
  }),
  z.object({
    type: z.literal("moveAgent"),
    agentId: z.string(),
    name: z.string(),
    from: z.string(),
    to: z.string(),
  }),
  z.object({
    type: z.literal("moveSetting"),
    setting: z.enum(SETTING_KINDS),
    specialty: z.string().nullable(),
    rowId: z.string(),
    from: z.string().nullable(),
    to: z.string().nullable(),
  }),
  z.object({ type: z.literal("deleteAccount"), accountId: z.string() }),
]);

const ReceiptSchema = z.object({
  kind: z.literal("admin-account-move"),
  version: z.literal(1),
  appliedAt: z.string(),
  changes: z.array(ChangeSchema),
});

export function parseReceipt(raw: unknown): MoveReceipt {
  const parsed = ReceiptSchema.safeParse(raw);
  if (!parsed.success) {
    throw new MoveInputError(`invalid receipt: ${zodMessage(parsed.error)}`);
  }
  return parsed.data as MoveReceipt;
}

// ─── Settings tables ──────────────────────────────────────────────────────────

type Db = PrismaTransactionClient;

interface SettingRow {
  id: string;
  accountId: string | null;
}

/** The account's setting row, if any. A null (deployment-wide) scope has none. */
async function findSetting(
  db: Db,
  kind: SettingKind,
  specialty: string | null,
  accountId: string | null,
): Promise<SettingRow | null> {
  if (accountId === null) return null;
  const select = { id: true, accountId: true } as const;
  switch (kind) {
    case "githubLookupApp":
    case "githubInstallerApp":
      return db.gitHubEnterpriseApp.findFirst({
        where: {
          accountId,
          role: kind === "githubLookupApp" ? "lookup" : "installer",
        },
        select,
      });
    case "slackConfigToken":
      return db.slackConfigToken.findFirst({ where: { accountId }, select });
    case "agentTemplate":
      return db.agentTemplate.findFirst({
        where: { accountId, specialty },
        select,
      });
  }
}

async function findSettingById(
  db: Db,
  kind: SettingKind,
  id: string,
): Promise<SettingRow | null> {
  const select = { id: true, accountId: true } as const;
  switch (kind) {
    case "githubLookupApp":
    case "githubInstallerApp":
      return db.gitHubEnterpriseApp.findUnique({ where: { id }, select });
    case "slackConfigToken":
      return db.slackConfigToken.findUnique({ where: { id }, select });
    case "agentTemplate":
      return db.agentTemplate.findUnique({ where: { id }, select });
  }
}

function settingLabel(kind: SettingKind, specialty: string | null): string {
  if (kind !== "agentTemplate") return SETTING_LABELS[kind];
  return specialty === null
    ? "agent template (any specialty)"
    : `agent template for specialty "${specialty}"`;
}

function scopeLabel(accountId: string | null): string {
  return accountId === null ? "deployment-wide" : `account "${accountId}"`;
}

// ─── Planning a move ──────────────────────────────────────────────────────────

export async function planMove(
  db: Db,
  mapping: AccountMoveMapping,
): Promise<MovePlan> {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const creates: Change[] = [];
  const updates: Change[] = [];
  const memberChanges: Extract<Change, { type: "moveMember" }>[] = [];
  const agentChanges: Extract<Change, { type: "moveAgent" }>[] = [];
  const settingChanges: Change[] = [];

  // Accounts.
  const accountIds = new Set<string>();
  for (const a of mapping.accounts) {
    if (accountIds.has(a.id)) {
      reasons.push(`account "${a.id}" is listed more than once`);
      continue;
    }
    accountIds.add(a.id);
    const existing = await db.account.findUnique({ where: { id: a.id } });
    if (!existing) {
      if (a.name === undefined) {
        reasons.push(
          `account "${a.id}" does not exist and has no name; add "name" to create it`,
        );
        continue;
      }
      creates.push({
        type: "createAccount",
        accountId: a.id,
        name: a.name,
        maxAgents: a.maxAgents ?? 0,
      });
      continue;
    }
    const to = {
      name: a.name ?? existing.name,
      maxAgents: a.maxAgents ?? existing.maxAgents,
    };
    if (to.name !== existing.name || to.maxAgents !== existing.maxAgents) {
      updates.push({
        type: "updateAccount",
        accountId: a.id,
        from: { name: existing.name, maxAgents: existing.maxAgents },
        to,
      });
    }
  }

  // Members: each email in at most one account, and it must already exist.
  const memberTargets = new Map<string, string[]>();
  for (const a of mapping.accounts) {
    for (const m of a.members) {
      memberTargets.set(m.email, [...(memberTargets.get(m.email) ?? []), a.id]);
    }
  }
  for (const [email, targets] of memberTargets) {
    if (targets.length > 1) {
      reasons.push(
        `member "${email}" is listed in ${targets.length} accounts (${targets.join(", ")}); a member belongs to one account`,
      );
    }
  }
  for (const a of mapping.accounts) {
    for (const m of a.members) {
      if ((memberTargets.get(m.email) ?? []).length > 1) continue;
      const member = await db.accountMember.findUnique({
        where: { email: m.email },
      });
      if (!member) {
        reasons.push(
          `unknown member "${m.email}"; only existing members move (invite new people instead)`,
        );
        continue;
      }
      if (member.accountId !== a.id || member.role !== m.role) {
        memberChanges.push({
          type: "moveMember",
          memberId: member.id,
          email: member.email,
          from: { accountId: member.accountId, role: member.role },
          to: { accountId: a.id, role: m.role },
        });
      }
    }
  }

  // Agents: by id, else by unique name; each in at most one account.
  const agentTargets = new Map<
    string,
    { ref: string; name: string; from: string; to: string[] }
  >();
  for (const a of mapping.accounts) {
    for (const ref of a.agents) {
      const found = await db.agent.findMany({
        where: { OR: [{ id: ref }, { name: ref }] },
        select: { id: true, name: true, accountId: true },
      });
      const byId = found.find((x) => x.id === ref);
      const agent = byId ?? (found.length === 1 ? found[0] : undefined);
      if (!agent) {
        reasons.push(
          found.length === 0
            ? `unknown agent "${ref}"`
            : `agent "${ref}" matches ${found.length} agents by name; use the agent id`,
        );
        continue;
      }
      const entry = agentTargets.get(agent.id) ?? {
        ref,
        name: agent.name,
        from: agent.accountId,
        to: [],
      };
      entry.to.push(a.id);
      agentTargets.set(agent.id, entry);
    }
  }
  for (const [agentId, t] of agentTargets) {
    if (t.to.length > 1) {
      reasons.push(
        `agent "${t.name}" (${agentId}) is listed in ${t.to.length} accounts (${t.to.join(", ")})`,
      );
      continue;
    }
    const to = t.to[0] as string;
    if (t.from !== to) {
      agentChanges.push({
        type: "moveAgent",
        agentId,
        name: t.name,
        from: t.from,
        to,
      });
    }
  }

  // Settings: move the deployment-wide row; refuse if the target has its own.
  const settingKeys = new Set<string>();
  for (const s of mapping.settings) {
    const specialty = s.specialty ?? null;
    const label = settingLabel(s.setting, specialty);
    const key = `${s.setting}|${specialty ?? ""}`;
    if (settingKeys.has(key)) {
      reasons.push(`${label} is listed more than once`);
      continue;
    }
    settingKeys.add(key);
    if (
      !accountIds.has(s.toAccountId) &&
      !(await db.account.findUnique({ where: { id: s.toAccountId } }))
    ) {
      reasons.push(
        `account "${s.toAccountId}" does not exist (needed for the ${label}); add it to "accounts"`,
      );
      continue;
    }
    const global = await findSetting(db, s.setting, specialty, null);
    const target = await findSetting(db, s.setting, specialty, s.toAccountId);
    if (global && target) {
      reasons.push(
        `account "${s.toAccountId}" already has its own ${label}; remove one of the two before moving the deployment-wide one`,
      );
    } else if (global) {
      settingChanges.push({
        type: "moveSetting",
        setting: s.setting,
        specialty,
        rowId: global.id,
        from: null,
        to: s.toAccountId,
      });
    } else if (!target) {
      reasons.push(`no deployment-wide ${label} to move`);
    }
  }

  if (reasons.length > 0) throw new MoveRefusedError(reasons);

  warnings.push(
    ...(await moveWarnings(db, memberChanges, agentChanges, mapping)),
  );
  return {
    changes: [
      ...creates,
      ...updates,
      ...memberChanges,
      ...agentChanges,
      ...settingChanges,
    ],
    warnings,
    skipped: [],
  };
}

/** Non-blocking notes about the state the move leaves behind. */
async function moveWarnings(
  db: Db,
  members: Extract<Change, { type: "moveMember" }>[],
  agents: Extract<Change, { type: "moveAgent" }>[],
  mapping: AccountMoveMapping,
): Promise<string[]> {
  const warnings: string[] = [];
  const finalAgentAccount = new Map(agents.map((c) => [c.agentId, c.to]));
  const movedIds = new Set(members.map((c) => c.memberId));

  // Accounts that lose their last owner.
  const touched = new Set(members.map((c) => c.from.accountId));
  for (const accountId of touched) {
    const owners = await db.accountMember.findMany({
      where: { accountId, role: "owner" },
      select: { id: true },
    });
    const staying = owners.filter((o) => !movedIds.has(o.id)).length;
    const arriving = members.filter(
      (c) => c.to.accountId === accountId && c.to.role === "owner",
    ).length;
    if (owners.length > 0 && staying + arriving === 0) {
      warnings.push(`account "${accountId}" is left with no owner`);
    }
  }

  // Use access a moved member keeps on agents outside their new account
  // (configuring an agent requires being in its account).
  for (const c of members) {
    if (c.from.accountId === c.to.accountId) continue;
    const grants = await db.agentMember.findMany({
      where: { memberId: c.memberId },
      select: { agent: { select: { id: true, accountId: true } } },
    });
    const outside = grants.filter((g) => {
      const final = finalAgentAccount.has(g.agent.id)
        ? finalAgentAccount.get(g.agent.id)
        : g.agent.accountId;
      return final !== c.to.accountId;
    }).length;
    if (outside > 0) {
      warnings.push(
        `member "${c.email}" keeps use (not configure) access to ${outside} agent(s) outside account "${c.to.accountId}"`,
      );
    }
  }

  // Agent limits only block new agents; say when an account starts over.
  for (const a of mapping.accounts) {
    const max =
      a.maxAgents ??
      (await db.account.findUnique({ where: { id: a.id } }))?.maxAgents ??
      0;
    const existing = await db.agent.findMany({
      where: { accountId: a.id },
      select: { id: true },
    });
    const ids = new Set(existing.map((x) => x.id));
    for (const [id, to] of finalAgentAccount) {
      if (to === a.id) ids.add(id);
      else ids.delete(id);
    }
    if (ids.size > max) {
      warnings.push(
        `account "${a.id}" will have ${ids.size} agents, over its limit of ${max} (the limit only blocks creating more)`,
      );
    }
  }
  return warnings;
}

// ─── Planning a reverse ───────────────────────────────────────────────────────

export async function planReverse(
  db: Db,
  receipt: MoveReceipt,
): Promise<MovePlan> {
  const reasons: string[] = [];
  const skipped: string[] = [];
  const changes: Change[] = [];
  const deletes: Change[] = [];

  const accountExists = async (id: string | null) =>
    id === null || (await db.account.count({ where: { id } })) > 0;

  // What leaves each created account during this reverse.
  const leaving = { agents: new Set<string>(), members: new Set<string>() };
  const leavingSettings = new Set<string>();

  for (const c of [...receipt.changes].reverse()) {
    switch (c.type) {
      case "moveSetting": {
        const label = settingLabel(c.setting, c.specialty);
        const row = await findSettingById(db, c.setting, c.rowId);
        if (!row || row.accountId !== c.to) {
          skipped.push(`${label} ${c.rowId}: no longer in ${scopeLabel(c.to)}`);
          break;
        }
        if (c.from === null) {
          skipped.push(
            `${label} ${c.rowId}: stays in ${scopeLabel(c.to)} (settings are per account; there is no deployment-wide scope to move it back to)`,
          );
          break;
        }
        if (!(await accountExists(c.from))) {
          reasons.push(`${label} ${c.rowId}: account "${c.from}" is gone`);
          break;
        }
        const occupant = await findSetting(db, c.setting, c.specialty, c.from);
        if (occupant && occupant.id !== c.rowId) {
          reasons.push(
            `${label} ${c.rowId}: ${scopeLabel(c.from)} already has another ${label}`,
          );
          break;
        }
        leavingSettings.add(`${c.setting}|${c.rowId}`);
        changes.push({ ...c, from: c.to, to: c.from });
        break;
      }
      case "moveAgent": {
        const agent = await db.agent.findUnique({
          where: { id: c.agentId },
          select: { accountId: true },
        });
        if (!agent || agent.accountId !== c.to) {
          skipped.push(`agent ${c.name} (${c.agentId}): moved again since`);
          break;
        }
        if (!(await accountExists(c.from))) {
          reasons.push(`agent ${c.agentId}: account "${c.from}" is gone`);
          break;
        }
        leaving.agents.add(c.agentId);
        changes.push({ ...c, from: c.to, to: c.from });
        break;
      }
      case "moveMember": {
        const member = await db.accountMember.findUnique({
          where: { id: c.memberId },
        });
        if (
          !member ||
          member.accountId !== c.to.accountId ||
          member.role !== c.to.role
        ) {
          skipped.push(`member ${c.email} (${c.memberId}): changed since`);
          break;
        }
        if (!(await accountExists(c.from.accountId))) {
          reasons.push(
            `member ${c.email}: account "${c.from.accountId}" is gone`,
          );
          break;
        }
        leaving.members.add(c.memberId);
        changes.push({ ...c, from: c.to, to: c.from });
        break;
      }
      case "updateAccount": {
        const account = await db.account.findUnique({
          where: { id: c.accountId },
        });
        if (
          !account ||
          account.name !== c.to.name ||
          account.maxAgents !== c.to.maxAgents
        ) {
          skipped.push(`account "${c.accountId}" name/limit: changed since`);
          break;
        }
        changes.push({ ...c, from: c.to, to: c.from });
        break;
      }
      case "createAccount": {
        if (!(await accountExists(c.accountId))) {
          skipped.push(`account "${c.accountId}": already deleted`);
          break;
        }
        const remaining = await remainingRows(
          db,
          c.accountId,
          leaving,
          leavingSettings,
        );
        if (remaining.length > 0) {
          skipped.push(
            `kept account "${c.accountId}": it still has ${remaining.join(", ")}`,
          );
          break;
        }
        deletes.push({ type: "deleteAccount", accountId: c.accountId });
        break;
      }
      case "deleteAccount":
        reasons.push("receipt contains a deleteAccount change");
        break;
    }
  }

  if (reasons.length > 0) throw new MoveRefusedError(reasons);
  return { changes: [...changes, ...deletes], warnings: [], skipped };
}

/** Rows that would still belong to `accountId` after the reverse. */
async function remainingRows(
  db: Db,
  accountId: string,
  leaving: { agents: Set<string>; members: Set<string> },
  leavingSettings: Set<string>,
): Promise<string[]> {
  const [agents, members, invites, apps, slack, templates] = await Promise.all([
    db.agent.findMany({ where: { accountId }, select: { id: true } }),
    db.accountMember.findMany({ where: { accountId }, select: { id: true } }),
    db.accountInvite.count({ where: { accountId } }),
    db.gitHubEnterpriseApp.findMany({
      where: { accountId },
      select: { id: true, role: true },
    }),
    db.slackConfigToken.findMany({
      where: { accountId },
      select: { id: true },
    }),
    db.agentTemplate.findMany({ where: { accountId }, select: { id: true } }),
  ]);
  const out: string[] = [];
  const nAgents = agents.filter((a) => !leaving.agents.has(a.id)).length;
  const nMembers = members.filter((m) => !leaving.members.has(m.id)).length;
  const nSettings =
    apps.filter(
      (a) =>
        !leavingSettings.has(
          `${a.role === "lookup" ? "githubLookupApp" : "githubInstallerApp"}|${a.id}`,
        ),
    ).length +
    slack.filter((s) => !leavingSettings.has(`slackConfigToken|${s.id}`))
      .length +
    templates.filter((t) => !leavingSettings.has(`agentTemplate|${t.id}`))
      .length;
  if (nAgents > 0) out.push(`${nAgents} agent(s)`);
  if (nMembers > 0) out.push(`${nMembers} member(s)`);
  if (invites > 0) out.push(`${invites} invite(s)`);
  if (nSettings > 0) out.push(`${nSettings} setting(s)`);
  return out;
}

// ─── Applying ─────────────────────────────────────────────────────────────────

async function writeChange(tx: Db, c: Change): Promise<void> {
  switch (c.type) {
    case "createAccount":
      await tx.account.create({
        data: { id: c.accountId, name: c.name, maxAgents: c.maxAgents },
      });
      return;
    case "updateAccount":
      await tx.account.update({ where: { id: c.accountId }, data: c.to });
      return;
    case "moveMember":
      // In place: the id (and every row keyed by it) stays the same.
      await tx.accountMember.update({
        where: { id: c.memberId },
        data: { accountId: c.to.accountId, role: c.to.role },
      });
      return;
    case "moveAgent":
      await tx.agent.update({
        where: { id: c.agentId },
        data: { accountId: c.to },
      });
      return;
    case "moveSetting": {
      if (c.to === null) {
        throw new Error(
          `cannot move ${settingLabel(c.setting, c.specialty)} ${c.rowId} to deployment-wide: settings are per account`,
        );
      }
      const data = { accountId: c.to };
      switch (c.setting) {
        case "githubLookupApp":
        case "githubInstallerApp":
          await tx.gitHubEnterpriseApp.update({
            where: { id: c.rowId },
            data,
            select: { id: true },
          });
          return;
        case "slackConfigToken":
          await tx.slackConfigToken.update({
            where: { id: c.rowId },
            data,
            select: { id: true },
          });
          return;
        case "agentTemplate":
          await tx.agentTemplate.update({
            where: { id: c.rowId },
            data,
            select: { id: true },
          });
          return;
      }
      return;
    }
    case "deleteAccount":
      await tx.account.delete({ where: { id: c.accountId } });
      return;
  }
}

const TX_OPTIONS = {
  isolationLevel: "Serializable",
  maxWait: 10_000,
  timeout: 120_000,
} as const;

export interface ApplyOptions {
  /** Runs inside the transaction after every write, before commit. */
  beforeCommit?: (receipt: MoveReceipt) => void | Promise<void>;
  now?: () => Date;
}

/**
 * Re-plans and applies the mapping in one serializable transaction. Throws
 * MoveRefusedError (nothing written) on unclear input. Returns the receipt.
 */
export async function applyMove(
  prisma: PrismaClient,
  mapping: AccountMoveMapping,
  opts: ApplyOptions = {},
): Promise<MoveReceipt & { warnings: string[] }> {
  return prisma.$transaction(async (tx) => {
    const plan = await planMove(tx, mapping);
    for (const c of plan.changes) await writeChange(tx, c);
    const receipt: MoveReceipt = {
      kind: "admin-account-move",
      version: 1,
      appliedAt: (opts.now?.() ?? new Date()).toISOString(),
      changes: plan.changes,
    };
    await opts.beforeCommit?.(receipt);
    return { ...receipt, warnings: plan.warnings };
  }, TX_OPTIONS);
}

/** Puts back what `receipt` moved, in one serializable transaction. */
export async function applyReverse(
  prisma: PrismaClient,
  receipt: MoveReceipt,
): Promise<MovePlan> {
  return prisma.$transaction(async (tx) => {
    const plan = await planReverse(tx, receipt);
    for (const c of plan.changes) await writeChange(tx, c);
    return plan;
  }, TX_OPTIONS);
}

// ─── Output ───────────────────────────────────────────────────────────────────

function describeChange(c: Change): string {
  switch (c.type) {
    case "createAccount":
      return `create account "${c.accountId}" (name "${c.name}", agent limit ${c.maxAgents})`;
    case "updateAccount":
      return `update account "${c.accountId}": name "${c.from.name}" -> "${c.to.name}", agent limit ${c.from.maxAgents} -> ${c.to.maxAgents}`;
    case "moveMember":
      return `move member ${c.email} (${c.memberId}): ${c.from.accountId}/${c.from.role} -> ${c.to.accountId}/${c.to.role}`;
    case "moveAgent":
      return `move agent ${c.name} (${c.agentId}): ${c.from ?? "(no account)"} -> ${c.to ?? "(no account)"}`;
    case "moveSetting":
      return `move ${settingLabel(c.setting, c.specialty)} (${c.rowId}): ${scopeLabel(c.from)} -> ${scopeLabel(c.to)}`;
    case "deleteAccount":
      return `delete account "${c.accountId}" (created by the move, now empty)`;
  }
}

export function formatPlan(
  plan: Pick<MovePlan, "changes" | "warnings" | "skipped">,
): string {
  const lines: string[] = [];
  if (plan.changes.length === 0) lines.push("  nothing to change");
  for (const c of plan.changes) lines.push(`  ${describeChange(c)}`);
  for (const w of plan.warnings) lines.push(`  warning: ${w}`);
  for (const s of plan.skipped) lines.push(`  skipped: ${s}`);
  return lines.join("\n");
}
