/**
 * admin/src/agent-github-apps.ts
 * AgentGitHubAppService — the GitHub Apps an agent uses (multi-github-apps 1.1).
 *
 * An agent may have several apps; list order is priority ascending (lowest
 * wins when two apps are installed on the same owner), tie-broken by
 * createdAt, numeric appId, then id so the order is fully deterministic.
 *
 * Keys are write-only: the private key and client secret are encrypted with
 * the same TokenCrypto (AES-256-GCM via SHIPWRIGHT_ENCRYPTION_KEY) as
 * AgentEnvService and never appear on a read shape, which carries
 * hasPrivateKey / hasClientSecret flags instead. Only listCredentials()
 * decrypts, for server-side/runtime use.
 *
 * backfillAgentGitHubAppsFromEnv() copies each agent's legacy GH_APP_* env
 * rows into this table, and dropCoveredLegacyGitHubAppEnv() then deletes only
 * the legacy rows of agents the table already covers. Both run at admin boot
 * (after migrations) rather than in the migration SQL, because consumers'
 * additive-migration guards reject INSERT/DELETE statements. They are
 * idempotent; the table is the only source the rest of the system reads.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { Prisma, PrismaClient } from "../prisma/client/client.ts";
import { type Clock, SystemClock } from "./clock.ts";
import {
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import { CLIENT_ID_RE, SLUG_RE } from "./installation-ports.ts";
import { failSecretRead, type TokenCrypto } from "./token-crypto.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Read shape: metadata plus key flags. Never carries key material. */
export interface AgentGitHubAppView {
  id: string;
  agentId: string;
  appId: string;
  slug: string | null;
  clientId: string | null;
  installationId: string | null;
  priority: number;
  hasPrivateKey: boolean;
  hasClientSecret: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Decrypted credentials, for runtime/internal use only. Never log. */
export interface AgentGitHubAppCredentials {
  id: string;
  appId: string;
  slug: string | null;
  clientId: string | null;
  installationId: string | null;
  priority: number;
  privateKey: string;
  clientSecret: string | null;
}

export interface CreateAgentGitHubAppInput {
  appId: string;
  slug?: string | null;
  clientId?: string | null;
  /** PEM; encrypted before it is stored. */
  privateKey: string;
  /** Encrypted before it is stored. */
  clientSecret?: string | null;
  installationId?: string | null;
  /** Defaults to one past the agent's current highest priority (0 when none). */
  priority?: number;
}

/**
 * Partial update. Omitted fields are unchanged; null clears a nullable field.
 * privateKey/clientSecret replace the stored secret (write-only rotation).
 */
export interface UpdateAgentGitHubAppInput {
  slug?: string | null;
  clientId?: string | null;
  privateKey?: string;
  clientSecret?: string | null;
  installationId?: string | null;
  priority?: number;
}

interface AgentGitHubAppRow {
  id: string;
  agentId: string;
  appId: string;
  slug: string | null;
  clientId: string | null;
  privateKeyEncrypted: string;
  clientSecretEncrypted: string | null;
  installationId: string | null;
  priority: number;
  createdAt: Date;
  updatedAt: Date;
}

// ─── Pure helpers ─────────────────────────────────────────────────────────────

const POSITIVE_INT_RE = /^[1-9][0-9]*$/;

interface Sortable {
  id: string;
  appId: string;
  priority: number;
  createdAt: Date;
}

function compareAppIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Priority order (lowest first), tie-broken by createdAt, numeric appId, then
 * id. Returns a new array; the input is not mutated.
 */
export function sortAgentGitHubApps<T extends Sortable>(
  apps: readonly T[],
): T[] {
  return [...apps].sort(
    (a, b) =>
      a.priority - b.priority ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      compareAppIds(a.appId, b.appId) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Serializer: metadata plus key flags. Never includes key material. */
export function toAgentGitHubAppView(
  row: AgentGitHubAppRow,
): AgentGitHubAppView {
  return {
    id: row.id,
    agentId: row.agentId,
    appId: row.appId,
    slug: row.slug,
    clientId: row.clientId,
    installationId: row.installationId,
    priority: row.priority,
    hasPrivateKey: row.privateKeyEncrypted.length > 0,
    hasClientSecret: (row.clientSecretEncrypted ?? "").length > 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Wire shape of a read: the view with ISO dates. Key fields are flags only. */
export interface AgentGitHubAppWire {
  id: string;
  agentId: string;
  appId: string;
  slug: string | null;
  clientId: string | null;
  installationId: string | null;
  priority: number;
  hasPrivateKey: boolean;
  hasClientSecret: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Serializer for the admin read routes. Picks the declared fields explicitly,
 * so nothing else on the input (key material included) can reach a response.
 */
export function serializeAgentGitHubApp(
  view: AgentGitHubAppView,
): AgentGitHubAppWire {
  return {
    id: view.id,
    agentId: view.agentId,
    appId: view.appId,
    slug: view.slug,
    clientId: view.clientId,
    installationId: view.installationId,
    priority: view.priority,
    hasPrivateKey: view.hasPrivateKey,
    hasClientSecret: view.hasClientSecret,
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  };
}

/** One app in the agent config bundle (keys included; agent-authenticated route only). */
export interface AgentConfigBundleApp {
  id: string;
  appId: string;
  slug: string | null;
  clientId: string | null;
  installationId: string | null;
  priority: number;
  privateKey: string;
  clientSecret: string | null;
}

/** Maps decrypted credentials (already in priority order) to the bundle shape. */
export function toConfigBundleApps(
  credentials: readonly AgentGitHubAppCredentials[],
): AgentConfigBundleApp[] {
  return credentials.map((c) => ({
    id: c.id,
    appId: c.appId,
    slug: c.slug,
    clientId: c.clientId,
    installationId: c.installationId,
    priority: c.priority,
    privateKey: c.privateKey,
    clientSecret: c.clientSecret,
  }));
}

/**
 * The legacy GH_APP_* env keys. Only the boot-time backfill (reads them) and
 * the safe drop (deletes them) touch these; nothing else reads them.
 */
export const GH_APP_ENV_KEYS: readonly string[] = [
  "GH_APP_ID",
  "GH_APP_SLUG",
  "GH_APP_CLIENT_ID",
  "GH_APP_CLIENT_SECRET",
  "GH_APP_PRIVATE_KEY",
  "GH_APP_INSTALLATION_ID",
];

export interface GitHubAppBackfillData {
  appId: string;
  slug: string | null;
  clientId: string | null;
  privateKeyEncrypted: string;
  clientSecretEncrypted: string | null;
  installationId: string | null;
  priority: number;
}

export type GitHubAppBackfillPlan =
  | { kind: "none" }
  | { kind: "skip"; appId: string | null; reason: string }
  | { kind: "create"; data: GitHubAppBackfillData; warnings: string[] };

/**
 * Decide what one agent's GH_APP_* env rows (still encrypted, as stored in
 * AgentEnv) turn into. Per field:
 *  - GH_APP_ID: required, a positive integer; otherwise skip.
 *  - GH_APP_PRIVATE_KEY: required (a row without a key cannot mint tokens);
 *    otherwise skip. Copied as ciphertext, never decrypted.
 *  - GH_APP_CLIENT_SECRET: optional; copied as ciphertext, never decrypted.
 *  - GH_APP_SLUG / GH_APP_CLIENT_ID / GH_APP_INSTALLATION_ID: optional; a
 *    malformed value is dropped (null) with a warning, not a skip.
 * The ciphertext copy is valid because AgentEnv and AgentGitHubApp share the
 * same TokenCrypto. Only the non-secret fields are decrypted.
 */
export function planGitHubAppBackfill(
  rows: ReadonlyArray<{ key: string; value: string }>,
  crypto: TokenCrypto,
): GitHubAppBackfillPlan {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const plain = (key: string): string | undefined => {
    const v = byKey.get(key);
    if (v === undefined) return undefined;
    const t = crypto.decrypt(v).trim();
    return t === "" ? undefined : t;
  };

  if (!byKey.has("GH_APP_ID")) return { kind: "none" };
  const appId = plain("GH_APP_ID");
  if (!appId || !POSITIVE_INT_RE.test(appId)) {
    return {
      kind: "skip",
      appId: null,
      reason: "GH_APP_ID is not a positive integer",
    };
  }

  const keyCipher = byKey.get("GH_APP_PRIVATE_KEY");
  // Never decrypted: only an absent or empty stored value counts as missing.
  if (keyCipher === undefined || keyCipher.trim() === "") {
    return { kind: "skip", appId, reason: "GH_APP_PRIVATE_KEY missing" };
  }

  const warnings: string[] = [];
  const optional = (
    key: string,
    re: RegExp,
    warning: string,
  ): string | null => {
    const v = plain(key);
    if (v === undefined) return null;
    if (re.test(v)) return v;
    warnings.push(warning);
    return null;
  };
  const slug = optional(
    "GH_APP_SLUG",
    SLUG_RE,
    "GH_APP_SLUG malformed, dropped",
  );
  const clientId = optional(
    "GH_APP_CLIENT_ID",
    CLIENT_ID_RE,
    "GH_APP_CLIENT_ID malformed, dropped",
  );
  const installationId = optional(
    "GH_APP_INSTALLATION_ID",
    POSITIVE_INT_RE,
    "GH_APP_INSTALLATION_ID not a positive integer, dropped",
  );
  const secretCipher = byKey.get("GH_APP_CLIENT_SECRET");

  return {
    kind: "create",
    data: {
      appId,
      slug,
      clientId,
      privateKeyEncrypted: keyCipher,
      clientSecretEncrypted:
        secretCipher !== undefined && secretCipher !== "" ? secretCipher : null,
      installationId,
      priority: 0,
    },
    warnings,
  };
}

/** The non-secret fields of an agent's primary app that pages read. */
export interface GitHubAppPrimary {
  appId: AgentGitHubAppView["appId"];
  slug: AgentGitHubAppView["slug"];
  clientId: AgentGitHubAppView["clientId"];
  installationId: AgentGitHubAppView["installationId"];
}

/** A partial write of one app's fields, as the provisioning flows carry it. */
export interface AgentGitHubAppPatch {
  appId?: string;
  slug?: string;
  clientId?: string;
  clientSecret?: string;
  privateKey?: string;
  installationId?: string;
}

// ─── Validation ───────────────────────────────────────────────────────────────

function assertPositiveInt(field: string, value: string): void {
  if (!POSITIVE_INT_RE.test(value)) {
    throw new UnprocessableEntityError(`${field} must be a positive integer`);
  }
}

function normalizeOptional(
  field: string,
  value: string | null | undefined,
  re: RegExp,
  message: string,
): string | null | undefined {
  if (value === undefined || value === null) return value;
  const v = value.trim();
  if (v === "") return null;
  if (!re.test(v)) throw new UnprocessableEntityError(`${field} ${message}`);
  return v;
}

function assertPriority(priority: number): void {
  if (!Number.isInteger(priority) || priority < 0) {
    throw new UnprocessableEntityError(
      "priority must be a non-negative integer",
    );
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2002"
  );
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class AgentGitHubAppService {
  constructor(
    private prisma: PrismaClient,
    private crypto: TokenCrypto,
    private clock: Clock = SystemClock(),
  ) {}

  private async assertAgent(agentId: string): Promise<void> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { id: true },
    });
    if (!agent) throw new UnprocessableEntityError("agent not found");
  }

  /** Create an app for an agent. 409 when the agent already has this appId. */
  async create(
    agentId: string,
    input: CreateAgentGitHubAppInput,
  ): Promise<AgentGitHubAppView> {
    const appId = input.appId?.trim() ?? "";
    assertPositiveInt("appId", appId);
    if (!input.privateKey?.trim()) {
      throw new UnprocessableEntityError("privateKey is required");
    }
    const slug = normalizeOptional("slug", input.slug, SLUG_RE, "is malformed");
    const clientId = normalizeOptional(
      "clientId",
      input.clientId,
      CLIENT_ID_RE,
      "is malformed",
    );
    const installationId = normalizeOptional(
      "installationId",
      input.installationId,
      POSITIVE_INT_RE,
      "must be a positive integer",
    );
    if (input.priority !== undefined) assertPriority(input.priority);
    await this.assertAgent(agentId);

    let priority = input.priority;
    if (priority === undefined) {
      const top = await this.prisma.agentGitHubApp.aggregate({
        where: { agentId },
        _max: { priority: true },
      });
      priority = top._max.priority === null ? 0 : top._max.priority + 1;
    }

    const now = this.clock.now();
    try {
      const row = await this.prisma.agentGitHubApp.create({
        data: {
          agentId,
          appId,
          slug: slug ?? null,
          clientId: clientId ?? null,
          privateKeyEncrypted: this.crypto.encrypt(input.privateKey),
          clientSecretEncrypted: input.clientSecret
            ? this.crypto.encrypt(input.clientSecret)
            : null,
          installationId: installationId ?? null,
          priority,
          createdAt: now,
          updatedAt: now,
        },
      });
      return toAgentGitHubAppView(row);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError(
          `agent already has GitHub App ${appId}; update it instead`,
        );
      }
      throw err;
    }
  }

  /** All of the agent's apps in priority order. */
  async list(agentId: string): Promise<AgentGitHubAppView[]> {
    const rows = await this.prisma.agentGitHubApp.findMany({
      where: { agentId },
    });
    return sortAgentGitHubApps(rows).map(toAgentGitHubAppView);
  }

  /** One app, or null when it does not exist or belongs to another agent. */
  async get(agentId: string, id: string): Promise<AgentGitHubAppView | null> {
    const row = await this.prisma.agentGitHubApp.findFirst({
      where: { id, agentId },
    });
    return row ? toAgentGitHubAppView(row) : null;
  }

  /** Partial update. 404 when the app does not exist for this agent. */
  async update(
    agentId: string,
    id: string,
    input: UpdateAgentGitHubAppInput,
  ): Promise<AgentGitHubAppView> {
    const slug = normalizeOptional("slug", input.slug, SLUG_RE, "is malformed");
    const clientId = normalizeOptional(
      "clientId",
      input.clientId,
      CLIENT_ID_RE,
      "is malformed",
    );
    const installationId = normalizeOptional(
      "installationId",
      input.installationId,
      POSITIVE_INT_RE,
      "must be a positive integer",
    );
    if (input.priority !== undefined) assertPriority(input.priority);
    if (input.privateKey !== undefined && !input.privateKey.trim()) {
      throw new UnprocessableEntityError("privateKey must not be empty");
    }

    const data: Prisma.AgentGitHubAppUpdateManyMutationInput = {
      updatedAt: this.clock.now(),
    };
    if (slug !== undefined) data.slug = slug;
    if (clientId !== undefined) data.clientId = clientId;
    if (installationId !== undefined) data.installationId = installationId;
    if (input.priority !== undefined) data.priority = input.priority;
    if (input.privateKey !== undefined) {
      data.privateKeyEncrypted = this.crypto.encrypt(input.privateKey);
    }
    if (input.clientSecret !== undefined) {
      data.clientSecretEncrypted = input.clientSecret
        ? this.crypto.encrypt(input.clientSecret)
        : null;
    }

    const result = await this.prisma.agentGitHubApp.updateMany({
      where: { id, agentId },
      data,
    });
    if (result.count === 0) throw new NotFoundError("GitHub App not found");
    const row = await this.prisma.agentGitHubApp.findFirst({
      where: { id, agentId },
    });
    if (!row) throw new NotFoundError("GitHub App not found");
    return toAgentGitHubAppView(row);
  }

  /** Delete one app. Returns false when it did not exist for this agent. */
  async delete(agentId: string, id: string): Promise<boolean> {
    const result = await this.prisma.agentGitHubApp.deleteMany({
      where: { id, agentId },
    });
    return result.count > 0;
  }

  /** The agent's primary app (lowest priority), or null when it has none. */
  async getPrimary(agentId: string): Promise<AgentGitHubAppView | null> {
    const [first] = await this.list(agentId);
    return first ?? null;
  }

  /**
   * Write provisioning fields to one app. The target row is the one matching
   * `appId` when given, else the primary. An existing row is updated with the
   * fields present; with no target, a row is created when both `appId` and
   * `privateKey` are present (otherwise the patch is incomplete and ignored).
   * A new `appId` on an agent with exactly one app replaces that app in place,
   * matching the single-app overwrite semantics of the original provisioning
   * flows. Returns the resulting view, or null when nothing was written.
   */
  async applyAppPatch(
    agentId: string,
    patch: AgentGitHubAppPatch,
  ): Promise<AgentGitHubAppView | null> {
    const newAppId = patch.appId?.trim();
    const rows = sortAgentGitHubApps(
      await this.prisma.agentGitHubApp.findMany({ where: { agentId } }),
    );
    let target = newAppId
      ? rows.find((r) => r.appId === newAppId)
      : (rows[0] as AgentGitHubAppRow | undefined);
    if (!target && newAppId && rows.length === 1 && rows[0]) {
      assertPositiveInt("appId", newAppId);
      await this.prisma.agentGitHubApp.update({
        where: { id: rows[0].id },
        data: { appId: newAppId, updatedAt: this.clock.now() },
      });
      target = { ...rows[0], appId: newAppId };
    }
    const fields: UpdateAgentGitHubAppInput = {};
    if (patch.slug !== undefined) fields.slug = patch.slug;
    if (patch.clientId !== undefined) fields.clientId = patch.clientId;
    if (patch.clientSecret !== undefined) {
      fields.clientSecret = patch.clientSecret;
    }
    if (patch.privateKey !== undefined) fields.privateKey = patch.privateKey;
    if (patch.installationId !== undefined) {
      fields.installationId = patch.installationId;
    }
    if (target) {
      if (Object.keys(fields).length === 0) return toAgentGitHubAppView(target);
      return this.update(agentId, target.id, fields);
    }
    if (!newAppId || !patch.privateKey) return null;
    return this.create(agentId, {
      appId: newAppId,
      privateKey: patch.privateKey,
      ...(patch.slug !== undefined && { slug: patch.slug }),
      ...(patch.clientId !== undefined && { clientId: patch.clientId }),
      ...(patch.clientSecret !== undefined && {
        clientSecret: patch.clientSecret,
      }),
      ...(patch.installationId !== undefined && {
        installationId: patch.installationId,
      }),
    });
  }

  /**
   * Decrypted credentials for every app of the agent, in priority order.
   * Internal/runtime use only; never expose over a read API or log.
   */
  async listCredentials(agentId: string): Promise<AgentGitHubAppCredentials[]> {
    const rows = await this.prisma.agentGitHubApp.findMany({
      where: { agentId },
    });
    try {
      return sortAgentGitHubApps(rows).map((row) => ({
        id: row.id,
        appId: row.appId,
        slug: row.slug,
        clientId: row.clientId,
        installationId: row.installationId,
        priority: row.priority,
        privateKey: this.crypto.decrypt(row.privateKeyEncrypted),
        clientSecret:
          row.clientSecretEncrypted === null
            ? null
            : this.crypto.decrypt(row.clientSecretEncrypted),
      }));
    } catch (err) {
      return failSecretRead(
        err,
        "AgentGitHubApp",
        agentId,
        "failed to decrypt GitHub App credentials",
      );
    }
  }
}

// ─── Backfill ─────────────────────────────────────────────────────────────────

export interface GitHubAppBackfillResult {
  created: Array<{ agentId: string; appId: string; warnings: string[] }>;
  alreadyPresent: Array<{ agentId: string; appId: string }>;
  skipped: Array<{ agentId: string; appId: string | null; reason: string }>;
}

export interface BackfillAgentGitHubAppsFromEnvOptions {
  prisma: PrismaClient;
  crypto: TokenCrypto;
  logger?: Pick<Console, "log" | "warn">;
}

/**
 * Copy each agent's enabled GH_APP_* AgentEnv rows into one AgentGitHubApp row
 * (priority 0). Idempotent: an agent that already has a row for that appId is
 * reported as alreadyPresent (a concurrent replica winning the race too); an
 * agent that already has rows for other apps is skipped, since the table is
 * then authoritative for it. Secrets are copied as ciphertext. AgentEnv rows
 * are never modified. Skips are logged; per-agent errors are reported as
 * skips and never abort the run.
 */
export async function backfillAgentGitHubAppsFromEnv(
  deps: BackfillAgentGitHubAppsFromEnvOptions,
): Promise<GitHubAppBackfillResult> {
  const { prisma, crypto, logger = console } = deps;
  const result: GitHubAppBackfillResult = {
    created: [],
    alreadyPresent: [],
    skipped: [],
  };

  const rows = await prisma.agentEnv.findMany({
    where: { enabled: true, key: { in: [...GH_APP_ENV_KEYS] } },
    select: { agentId: true, key: true, value: true },
  });
  const byAgent = new Map<string, Array<{ key: string; value: string }>>();
  for (const row of rows) {
    const list = byAgent.get(row.agentId) ?? [];
    list.push({ key: row.key, value: row.value });
    byAgent.set(row.agentId, list);
  }

  for (const [agentId, agentRows] of [...byAgent].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    let plan: GitHubAppBackfillPlan;
    try {
      plan = planGitHubAppBackfill(agentRows, crypto);
    } catch (err) {
      plan = {
        kind: "skip",
        appId: null,
        reason: `could not read GH_APP_* env: ${errorMessage(err)}`,
      };
    }
    if (plan.kind === "none") continue;
    if (plan.kind === "skip") {
      result.skipped.push({ agentId, appId: plan.appId, reason: plan.reason });
      continue;
    }

    const { data, warnings } = plan;
    try {
      const existing = await prisma.agentGitHubApp.findMany({
        where: { agentId },
        select: { appId: true },
      });
      if (existing.some((e) => e.appId === data.appId)) {
        result.alreadyPresent.push({ agentId, appId: data.appId });
        continue;
      }
      if (existing.length > 0) {
        result.skipped.push({
          agentId,
          appId: data.appId,
          reason: "agent already has other GitHub App rows",
        });
        continue;
      }
      await prisma.agentGitHubApp.create({ data: { agentId, ...data } });
      result.created.push({ agentId, appId: data.appId, warnings });
    } catch (err) {
      if (isUniqueViolation(err)) {
        result.alreadyPresent.push({ agentId, appId: data.appId });
      } else {
        // Code/name only: a Prisma error message can echo the row's arguments.
        const code = (err as { code?: unknown }).code;
        result.skipped.push({
          agentId,
          appId: data.appId,
          reason: `insert failed: ${typeof code === "string" ? code : err instanceof Error ? err.name : "unknown error"}`,
        });
      }
    }
  }

  for (const s of result.skipped) {
    logger.warn(
      `[agent-github-apps] backfill skipped agent ${s.agentId}${s.appId ? ` (app ${s.appId})` : ""}: ${s.reason}`,
    );
  }
  for (const c of result.created) {
    if (c.warnings.length > 0) {
      logger.warn(
        `[agent-github-apps] backfill created app ${c.appId} for agent ${c.agentId} with: ${c.warnings.join("; ")}`,
      );
    }
  }
  logger.log(
    `[agent-github-apps] backfill done: ${result.created.length} created, ${result.alreadyPresent.length} already present, ${result.skipped.length} skipped`,
  );
  return result;
}

// ─── Safe drop of the legacy env rows ─────────────────────────────────────────

export interface LegacyEnvDropRow {
  agentId: string;
  key: string;
  value: string;
}

export interface LegacyEnvDropPlan {
  /** Agents whose legacy GH_APP_* rows are covered by a matching table row. */
  covered: string[];
  /** Agents left untouched, with why (never deleted). */
  skipped: Array<{ agentId: string; reason: string }>;
}

/**
 * Decide which agents' legacy GH_APP_* env rows may be deleted. An agent is
 * covered only when its GH_APP_ID decrypts to a positive integer AND the agent
 * has an AgentGitHubApp row with that same appId (the row the backfill made).
 * Everything else is skipped: no GH_APP_ID (nothing proves a table row stands
 * in for these rows), an unreadable value, or no matching table row (the
 * backfill skipped the agent, e.g. a missing private key). Pure: no I/O.
 */
export function planLegacyGitHubAppEnvDrop(
  envRows: ReadonlyArray<LegacyEnvDropRow>,
  appRows: ReadonlyArray<{ agentId: string; appId: string }>,
  crypto: TokenCrypto,
): LegacyEnvDropPlan {
  const envByAgent = new Map<string, LegacyEnvDropRow[]>();
  for (const row of envRows) {
    const list = envByAgent.get(row.agentId) ?? [];
    list.push(row);
    envByAgent.set(row.agentId, list);
  }
  const appIdsByAgent = new Map<string, Set<string>>();
  for (const row of appRows) {
    const set = appIdsByAgent.get(row.agentId) ?? new Set<string>();
    set.add(row.appId);
    appIdsByAgent.set(row.agentId, set);
  }

  const plan: LegacyEnvDropPlan = { covered: [], skipped: [] };
  for (const [agentId, rows] of [...envByAgent].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const idRow = rows.find((r) => r.key === "GH_APP_ID");
    if (!idRow) {
      plan.skipped.push({
        agentId,
        reason: "legacy rows have no GH_APP_ID to match a GitHub App row",
      });
      continue;
    }
    let appId: string;
    try {
      appId = crypto.decrypt(idRow.value).trim();
    } catch {
      plan.skipped.push({ agentId, reason: "GH_APP_ID could not be read" });
      continue;
    }
    if (!POSITIVE_INT_RE.test(appId)) {
      plan.skipped.push({
        agentId,
        reason: "GH_APP_ID is not a positive integer",
      });
      continue;
    }
    if (!appIdsByAgent.get(agentId)?.has(appId)) {
      plan.skipped.push({
        agentId,
        reason: `no AgentGitHubApp row for app ${appId} (not backfilled)`,
      });
      continue;
    }
    plan.covered.push(agentId);
  }
  return plan;
}

export interface LegacyEnvDropResult {
  dropped: Array<{ agentId: string; rows: number }>;
  skipped: Array<{ agentId: string; reason: string }>;
}

export interface DropCoveredLegacyGitHubAppEnvOptions {
  prisma: PrismaClient;
  crypto: TokenCrypto;
  logger?: Pick<Console, "log" | "warn">;
}

/**
 * Delete the legacy GH_APP_* AgentEnv rows of every agent that already has a
 * matching AgentGitHubApp row, so the env path can never resurface a stale
 * App. Run it AFTER backfillAgentGitHubAppsFromEnv. Agents without coverage
 * are skipped and logged; their rows are never deleted. Idempotent: a second
 * run finds nothing. A per-agent delete failure is logged and skipped, never
 * aborting the run.
 */
export async function dropCoveredLegacyGitHubAppEnv(
  deps: DropCoveredLegacyGitHubAppEnvOptions,
): Promise<LegacyEnvDropResult> {
  const { prisma, crypto, logger = console } = deps;
  const result: LegacyEnvDropResult = { dropped: [], skipped: [] };

  const envRows = await prisma.agentEnv.findMany({
    where: { key: { in: [...GH_APP_ENV_KEYS] } },
    select: { agentId: true, key: true, value: true },
  });
  if (envRows.length === 0) return result;
  const agentIds = [...new Set(envRows.map((r) => r.agentId))];
  const appRows = await prisma.agentGitHubApp.findMany({
    where: { agentId: { in: agentIds } },
    select: { agentId: true, appId: true },
  });

  const plan = planLegacyGitHubAppEnvDrop(envRows, appRows, crypto);
  result.skipped.push(...plan.skipped);
  for (const agentId of plan.covered) {
    try {
      const { count } = await prisma.agentEnv.deleteMany({
        where: { agentId, key: { in: [...GH_APP_ENV_KEYS] } },
      });
      result.dropped.push({ agentId, rows: count });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      result.skipped.push({
        agentId,
        reason: `delete failed: ${typeof code === "string" ? code : err instanceof Error ? err.name : "unknown error"}`,
      });
    }
  }

  for (const s of result.skipped) {
    logger.warn(
      `[agent-github-apps] legacy GH_APP_* env kept for agent ${s.agentId}: ${s.reason}`,
    );
  }
  logger.log(
    `[agent-github-apps] legacy env drop done: ${result.dropped.length} agent(s) cleaned, ${result.skipped.length} kept`,
  );
  return result;
}
