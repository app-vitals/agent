/**
 * admin/src/migrate-slack-runtime-credentials.ts
 *
 * Operator CLI: copies each agent's Slack bot and app tokens from the env
 * bundle (AgentEnv) into the runtime-only credential record
 * (AgentRuntimeCredential), without rotating them. Ships in the admin image;
 * usage is in docs/encryption-at-rest.md.
 *
 *   bun admin/src/migrate-slack-runtime-credentials.ts                     # dry run (default)
 *   bun admin/src/migrate-slack-runtime-credentials.ts --apply             # copy into the record
 *   bun admin/src/migrate-slack-runtime-credentials.ts --verify            # check the copy
 *   bun admin/src/migrate-slack-runtime-credentials.ts --rollback          # preview the rollback
 *   bun admin/src/migrate-slack-runtime-credentials.ts --rollback --apply --confirm-image-rollback
 *                                                     # restore the bundle, drop the record rows
 *   bun admin/src/migrate-slack-runtime-credentials.ts --clear-bundle      # preview clearing bundle copies
 *   bun admin/src/migrate-slack-runtime-credentials.ts --clear-bundle --apply  # delete bundle copies the record holds
 *
 * The same tool serves any record name: migrate-task-store-admin-token-credential.ts
 * runs it for SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN through the `names`, `usage`
 * and `label` options. --clear-bundle (a separate step, preview by default,
 * --clear-bundle --apply to write) deletes a bundle copy only where the record
 * already holds that name, once every runtime reads the record.
 *
 * The env bundle is left as it is by --apply: the runtime reads the record
 * only and ignores a bundle copy, which --clear-bundle removes. A record value that already differs from the
 * bundle (written by a Slack connect after the upgrade) is newer and is never
 * overwritten. Rollback writes every record value back into the bundle and
 * deletes the record rows, one transaction per agent. Images from this release
 * on read the record only, so a rollback write would leave them with no
 * value: it is refused unless --confirm-image-rollback says the runtime and
 * admin images were rolled back first to a release that reads the bundle.
 *
 * Reads DATABASE_URL_SHIPWRIGHT_ADMIN and SHIPWRIGHT_ENCRYPTION_KEY. Exit
 * codes: 0 done (or nothing to do), 1 work remains, a check failed or an agent
 * failed, 2 usage error or refused (nothing written), 3 unexpected error.
 *
 * No stored value is ever printed or logged, and no caught error message is
 * printed (a driver error can echo a value): output carries counts and agent
 * ids only.
 */

import { parseArgs } from "node:util";
import type { PrismaClient } from "../prisma/client/client.ts";
import { SLACK_RUNTIME_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import { isValidKeyHex } from "./crypto.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeSecretTokenCrypto, type TokenCrypto } from "./token-crypto.ts";

export const SLACK_MIGRATION_USAGE: string = `Copy Slack tokens from the env bundle into the runtime-only credential record.

Usage:
  migrate-slack-runtime-credentials                     dry run (default, writes nothing)
  migrate-slack-runtime-credentials --apply             copy bundle tokens missing from the record
  migrate-slack-runtime-credentials --verify            check every bundle token is in the record
  migrate-slack-runtime-credentials --rollback          preview the rollback (writes nothing)
  migrate-slack-runtime-credentials --rollback --apply --confirm-image-rollback
                                                        restore the bundle from the record, delete the record rows
  migrate-slack-runtime-credentials --clear-bundle      preview clearing bundle copies the record holds (writes nothing)
  migrate-slack-runtime-credentials --clear-bundle --apply  delete those bundle copies (rollback restores them)
  --agent ID                                            limit to one agent (any mode)

Tokens (SLACK_BOT_TOKEN, SLACK_APP_TOKEN) are copied as they are, never
rotated. --apply leaves the bundle unchanged and never overwrites a record
value that differs from the bundle (the record is newer). Output carries counts
and agent ids only, never a value.

Rollback order: current runtime and admin images read these tokens from the
record only and ignore the bundle, so deleting the record rows leaves them with
nothing. First roll the runtime and admin images back to a release that reads
the bundle, then run --rollback --apply with --confirm-image-rollback (refused
without it).

Writes need a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).
Reads DATABASE_URL_SHIPWRIGHT_ADMIN. See docs/encryption-at-rest.md.
Exit codes: 0 done, 1 work remains or a check or agent failed,
2 usage error or refused (nothing written), 3 unexpected error.`;

export class SlackMigrationUsageError extends Error {}

export type SlackMigrationMode =
  | "dry-run"
  | "apply"
  | "verify"
  | "rollback"
  | "clear-bundle";

export interface SlackMigrationArgs {
  mode: SlackMigrationMode;
  /** With rollback: actually write. Always true for apply. */
  write: boolean;
  agentId?: string;
  help: boolean;
}

/** The flag a rollback write needs (images rolled back first). */
export const CONFIRM_IMAGE_ROLLBACK_FLAG: string = "--confirm-image-rollback";

/** Parses argv. Throws SlackMigrationUsageError on anything unknown or conflicting. */
export function parseSlackMigrationArgs(argv: string[]): SlackMigrationArgs {
  let values: {
    apply?: boolean;
    verify?: boolean;
    rollback?: boolean;
    "clear-bundle"?: boolean;
    "confirm-image-rollback"?: boolean;
    agent?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        apply: { type: "boolean", default: false },
        verify: { type: "boolean", default: false },
        rollback: { type: "boolean", default: false },
        "clear-bundle": { type: "boolean", default: false },
        "confirm-image-rollback": { type: "boolean", default: false },
        agent: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    // The parser's message can echo the offending argument; keep it out.
    throw new SlackMigrationUsageError("unknown or malformed option");
  }
  const help = values.help === true;
  const agentId = values.agent === "" ? undefined : values.agent;
  if (values.verify && (values.apply || values.rollback)) {
    throw new SlackMigrationUsageError(
      "--verify cannot be combined with --apply or --rollback",
    );
  }
  const confirmed = values["confirm-image-rollback"] === true;
  if (confirmed && !(values.rollback && values.apply)) {
    throw new SlackMigrationUsageError(
      `${CONFIRM_IMAGE_ROLLBACK_FLAG} is only valid with --rollback --apply`,
    );
  }
  const clear = values["clear-bundle"] === true;
  if (clear && (values.verify || values.rollback)) {
    throw new SlackMigrationUsageError(
      "--clear-bundle cannot be combined with --verify or --rollback",
    );
  }
  if (clear) {
    return {
      mode: "clear-bundle",
      write: values.apply === true,
      agentId,
      help,
    };
  }
  if (values.rollback) {
    if (values.apply && !confirmed && !help) {
      throw new SlackMigrationUsageError(
        `--rollback --apply needs ${CONFIRM_IMAGE_ROLLBACK_FLAG}: current images read the record only, so roll the runtime and admin images back to a release that reads the bundle first (see --help)`,
      );
    }
    return { mode: "rollback", write: values.apply === true, agentId, help };
  }
  if (values.apply) return { mode: "apply", write: true, agentId, help };
  if (values.verify) return { mode: "verify", write: false, agentId, help };
  return { mode: "dry-run", write: false, agentId, help };
}

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

/** Values by agent id, then by credential name. */
export type ValuesByAgent = Map<string, Record<string, string>>;

export interface SlackMigrationState {
  bundle: ValuesByAgent;
  record: ValuesByAgent;
  /** Agents with a Slack row in either store that could not be decrypted. */
  undecryptable: string[];
}

export interface SlackMigrationPlan {
  /** Bundle tokens not in the record yet: agent id -> values to copy. */
  toCopy: ValuesByAgent;
  /** Count of bundle tokens already in the record with the same value. */
  same: number;
  /** Agent ids with a record value that differs from the bundle (kept). */
  differs: string[];
  /** Agents with record rows, for rollback: agent id -> values to restore. */
  toRestore: ValuesByAgent;
  /** Bundle names the record already holds, for --clear-bundle: agent id -> names. */
  toClear?: Map<string, string[]>;
}

function nameCount(names: Map<string, string[]> | undefined): number {
  let n = 0;
  for (const v of names?.values() ?? []) n += v.length;
  return n;
}

function tokenCount(values: ValuesByAgent): number {
  let n = 0;
  for (const v of values.values()) n += Object.keys(v).length;
  return n;
}

/** Compares the two stores. Pure. */
export function planSlackMigration(
  state: SlackMigrationState,
): SlackMigrationPlan {
  const toCopy: ValuesByAgent = new Map();
  const differs = new Set<string>();
  let same = 0;
  for (const [agentId, bundleValues] of state.bundle) {
    const recordValues = state.record.get(agentId) ?? {};
    for (const [name, value] of Object.entries(bundleValues)) {
      if (!value) continue;
      const current = recordValues[name];
      if (current === undefined) {
        toCopy.set(agentId, { ...(toCopy.get(agentId) ?? {}), [name]: value });
      } else if (current === value) {
        same++;
      } else {
        differs.add(agentId);
      }
    }
  }
  const toClear = new Map<string, string[]>();
  for (const [agentId, bundleValues] of state.bundle) {
    const held = Object.keys(bundleValues).filter(
      (name) => state.record.get(agentId)?.[name] !== undefined,
    );
    if (held.length > 0) toClear.set(agentId, held.sort());
  }
  const toRestore: ValuesByAgent = new Map();
  for (const [agentId, values] of state.record) {
    if (Object.keys(values).length > 0) toRestore.set(agentId, { ...values });
  }
  return { toCopy, same, differs: [...differs].sort(), toRestore, toClear };
}

export interface SlackMigrationReport {
  mode: SlackMigrationMode;
  write: boolean;
  plan: SlackMigrationPlan;
  undecryptable: string[];
  /** Tokens written (apply: copied; rollback: restored). */
  written: number;
  /** Agents whose write rolled back. */
  failedAgents: string[];
}

/** Process exit code for a finished report. */
export function slackMigrationExitCode(report: SlackMigrationReport): number {
  if (report.failedAgents.length > 0 || report.undecryptable.length > 0) {
    return 1;
  }
  if (report.mode === "verify" && report.plan.toCopy.size > 0) return 1;
  return 0;
}

const ids = (agents: Iterable<string>): string =>
  [...agents].sort().join(", ") || "(none)";

/** Plain-text report. Counts and agent ids only. */
export function formatSlackMigrationReport(
  report: SlackMigrationReport,
): string {
  const { plan } = report;
  const lines: string[] = [];
  const copyCount = tokenCount(plan.toCopy);
  const restoreCount = tokenCount(plan.toRestore);
  switch (report.mode) {
    case "dry-run":
      lines.push("DRY RUN (nothing written; add --apply to copy):");
      lines.push(
        `to copy: ${copyCount} token(s) for ${plan.toCopy.size} agent(s): ${ids(plan.toCopy.keys())}`,
      );
      break;
    case "apply":
      lines.push(
        "APPLIED (bundle tokens copied into the record and verified):",
      );
      lines.push(
        `copied: ${report.written} token(s) for ${plan.toCopy.size - report.failedAgents.length} agent(s): ${ids([...plan.toCopy.keys()].filter((a) => !report.failedAgents.includes(a)))}`,
      );
      break;
    case "verify":
      lines.push("VERIFY (nothing written):");
      lines.push(
        `missing from the record: ${copyCount} token(s) for ${plan.toCopy.size} agent(s): ${ids(plan.toCopy.keys())}`,
      );
      break;
    case "clear-bundle": {
      const toClear = plan.toClear ?? new Map<string, string[]>();
      lines.push(
        report.write
          ? "CLEARED (bundle copies deleted; the record holds the values, --rollback --apply restores them):"
          : "CLEAR PREVIEW (nothing written; add --apply to clear the bundle copies):",
      );
      lines.push(
        report.write
          ? `cleared: ${report.written} bundle value(s) for ${toClear.size - report.failedAgents.length} agent(s): ${ids([...toClear.keys()].filter((a) => !report.failedAgents.includes(a)))}`
          : `to clear: ${nameCount(toClear)} bundle value(s) for ${toClear.size} agent(s): ${ids(toClear.keys())}`,
      );
      break;
    }
    case "rollback":
      lines.push(
        report.write
          ? "ROLLED BACK (record values restored into the bundle, record rows deleted):"
          : "ROLLBACK PREVIEW (nothing written; add --apply to roll back):",
      );
      lines.push(
        report.write
          ? `restored: ${report.written} token(s) for ${plan.toRestore.size - report.failedAgents.length} agent(s): ${ids([...plan.toRestore.keys()].filter((a) => !report.failedAgents.includes(a)))}`
          : `to restore: ${restoreCount} token(s) for ${plan.toRestore.size} agent(s): ${ids(plan.toRestore.keys())}`,
      );
      break;
  }
  if (report.mode !== "rollback" && report.mode !== "clear-bundle") {
    lines.push(`already in the record: ${plan.same} token(s)`);
    lines.push(
      `record differs from the bundle (record kept): ${plan.differs.length} agent(s): ${ids(plan.differs)}`,
    );
  }
  if (report.undecryptable.length > 0) {
    lines.push(
      `undecryptable (skipped): ${report.undecryptable.length} agent(s): ${ids(report.undecryptable)}`,
    );
  }
  for (const agentId of report.failedAgents) {
    lines.push(
      `FAILED (rolled back, nothing written for it): agent ${agentId}`,
    );
  }
  const code = slackMigrationExitCode(report);
  lines.push(
    code === 0
      ? "OK"
      : "ATTENTION: tokens are missing from the record, or an agent failed or could not be decrypted.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Database part
// ---------------------------------------------------------------------------

/** Reads and decrypts the rows of both stores for `names` (default: the Slack tokens). */
export async function readSlackMigrationState(
  db: PrismaClient,
  crypto: TokenCrypto,
  agentId?: string,
  names: readonly string[] = SLACK_RUNTIME_CREDENTIAL_NAMES,
): Promise<SlackMigrationState> {
  const NAMES = [...names];
  const scope = agentId ? { agentId } : {};
  const [envRows, recordRows] = await Promise.all([
    db.agentEnv.findMany({
      where: { ...scope, key: { in: NAMES }, enabled: true },
      select: { agentId: true, key: true, value: true },
      orderBy: [{ agentId: "asc" }, { key: "asc" }],
    }),
    db.agentRuntimeCredential.findMany({
      where: { ...scope, name: { in: NAMES } },
      select: { agentId: true, name: true, valueEncrypted: true },
      orderBy: [{ agentId: "asc" }, { name: "asc" }],
    }),
  ]);
  const undecryptable = new Set<string>();
  const collect = (
    rows: Array<{ agentId: string; name: string; stored: string }>,
  ): ValuesByAgent => {
    const out: ValuesByAgent = new Map();
    for (const row of rows) {
      let value: string;
      try {
        value = crypto.decrypt(row.stored);
      } catch {
        undecryptable.add(row.agentId);
        continue;
      }
      out.set(row.agentId, {
        ...(out.get(row.agentId) ?? {}),
        [row.name]: value,
      });
    }
    return out;
  };
  const bundle = collect(
    envRows.map((r) => ({ agentId: r.agentId, name: r.key, stored: r.value })),
  );
  const record = collect(
    recordRows.map((r) => ({
      agentId: r.agentId,
      name: r.name,
      stored: r.valueEncrypted,
    })),
  );
  // An agent with any unreadable Slack row is left alone entirely.
  for (const a of undecryptable) {
    bundle.delete(a);
    record.delete(a);
  }
  return { bundle, record, undecryptable: [...undecryptable].sort() };
}

export interface SlackMigrationOptions {
  crypto: TokenCrypto;
  mode: SlackMigrationMode;
  write: boolean;
  agentId?: string;
  /** Record names to migrate; defaults to the Slack tokens. */
  names?: readonly string[];
}

/** Runs one mode against the database. Never throws for a single agent's failure. */
export async function runSlackMigration(
  db: PrismaClient,
  options: SlackMigrationOptions,
): Promise<SlackMigrationReport> {
  const { crypto } = options;
  const state = await readSlackMigrationState(
    db,
    crypto,
    options.agentId,
    options.names,
  );
  const plan = planSlackMigration(state);
  const report: SlackMigrationReport = {
    mode: options.mode,
    write: options.write,
    plan,
    undecryptable: state.undecryptable,
    written: 0,
    failedAgents: [],
  };

  if (options.mode === "apply") {
    for (const [agentId, values] of plan.toCopy) {
      try {
        await db.$transaction(async (tx) => {
          const now = new Date();
          for (const [name, value] of Object.entries(values)) {
            // create, not upsert: a row written since the scan is newer and
            // fails this agent's batch instead of being overwritten.
            await tx.agentRuntimeCredential.create({
              data: {
                agentId,
                name,
                valueEncrypted: crypto.encrypt(value),
                updatedAt: now,
              },
            });
          }
          const back = await tx.agentRuntimeCredential.findMany({
            where: { agentId, name: { in: Object.keys(values) } },
            select: { name: true, valueEncrypted: true },
          });
          for (const [name, value] of Object.entries(values)) {
            const row = back.find((r) => r.name === name);
            if (!row || crypto.decrypt(row.valueEncrypted) !== value) {
              throw new Error("verification failed");
            }
          }
        });
        report.written += Object.keys(values).length;
      } catch {
        // The error is dropped on purpose: a driver error can echo a value.
        report.failedAgents.push(agentId);
      }
    }
  }

  if (options.mode === "clear-bundle" && options.write) {
    for (const [agentId, names] of plan.toClear ?? []) {
      try {
        await db.$transaction(async (tx) => {
          // Only names the record still holds: a record row deleted since the
          // scan keeps its bundle copy.
          const held = await tx.agentRuntimeCredential.findMany({
            where: { agentId, name: { in: names } },
            select: { name: true },
          });
          if (held.length !== names.length) {
            throw new Error("record changed");
          }
          await tx.agentEnv.deleteMany({
            where: { agentId, key: { in: names } },
          });
        });
        report.written += names.length;
      } catch {
        report.failedAgents.push(agentId);
      }
    }
  }

  if (options.mode === "rollback" && options.write) {
    for (const [agentId, values] of plan.toRestore) {
      try {
        await db.$transaction(async (tx) => {
          const now = new Date();
          for (const [key, value] of Object.entries(values)) {
            const stored = crypto.encrypt(value);
            await tx.agentEnv.upsert({
              where: { agentId_key: { agentId, key } },
              create: {
                agentId,
                key,
                value: stored,
                secret: true,
                source: "custom",
                updatedAt: now,
              },
              update: {
                value: stored,
                secret: true,
                source: "custom",
                enabled: true,
                updatedAt: now,
              },
            });
          }
          const back = await tx.agentEnv.findMany({
            where: { agentId, key: { in: Object.keys(values) } },
            select: { key: true, value: true },
          });
          for (const [key, value] of Object.entries(values)) {
            const row = back.find((r) => r.key === key);
            if (!row || crypto.decrypt(row.value) !== value) {
              throw new Error("verification failed");
            }
          }
          await tx.agentRuntimeCredential.deleteMany({
            where: { agentId, name: { in: Object.keys(values) } },
          });
        });
        report.written += Object.keys(values).length;
      } catch {
        report.failedAgents.push(agentId);
      }
    }
  }

  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface SlackMigrationCliDeps {
  /** Injected for tests; otherwise built from DATABASE_URL_SHIPWRIGHT_ADMIN. */
  db?: PrismaClient;
  /** Defaults to process.env.SHIPWRIGHT_ENCRYPTION_KEY. */
  keyHex?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Record names to migrate; defaults to the Slack tokens. */
  names?: readonly string[];
  /** Usage text for --help; defaults to the Slack usage. */
  usage?: string;
}

export async function runSlackMigrationCli(
  argv: string[],
  deps: SlackMigrationCliDeps = {},
): Promise<number> {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  let db = deps.db;
  const ownsDb = db === undefined;
  try {
    const args = parseSlackMigrationArgs(argv);
    if (args.help) {
      out(deps.usage ?? SLACK_MIGRATION_USAGE);
      return 0;
    }
    const keyHex =
      "keyHex" in deps ? deps.keyHex : process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    if (args.write && (!keyHex || !isValidKeyHex(keyHex))) {
      err(
        "REFUSED (nothing written): writes need a valid SHIPWRIGHT_ENCRYPTION_KEY (64 hex characters).",
      );
      return 2;
    }
    if (keyHex && !isValidKeyHex(keyHex)) {
      err(
        "REFUSED: SHIPWRIGHT_ENCRYPTION_KEY is set but is not 64 hex characters.",
      );
      return 2;
    }
    if (db === undefined) {
      const url = process.env.DATABASE_URL_SHIPWRIGHT_ADMIN;
      if (!url) {
        throw new SlackMigrationUsageError(
          "DATABASE_URL_SHIPWRIGHT_ADMIN is not set",
        );
      }
      db = createAdminPrismaClient(url);
    }
    const crypto = makeSecretTokenCrypto({
      key: keyHex,
      warn: () => {},
    });
    const report = await runSlackMigration(db, {
      crypto,
      mode: args.mode,
      write: args.write,
      agentId: args.agentId,
      names: deps.names,
    });
    out(formatSlackMigrationReport(report));
    return slackMigrationExitCode(report);
  } catch (e) {
    if (e instanceof SlackMigrationUsageError) {
      err(`error: ${e.message}`);
      err("run with --help for usage");
      return 2;
    }
    // Never print e.message: a driver error can echo a stored value.
    err(
      `error: unexpected failure (${(e as Error).name}); nothing printed from the data`,
    );
    return 3;
  } finally {
    if (ownsDb && db !== undefined) await db.$disconnect();
  }
}

if (import.meta.main) {
  runSlackMigrationCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      console.error("[migrate-slack-runtime-credentials] failed");
      process.exit(3);
    },
  );
}
