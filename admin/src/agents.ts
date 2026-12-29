/**
 * agent/src/agents.ts
 * AgentService — CRUD/read access to the Agent model.
 *
 * Mirrors the sibling *Service modules (AgentEnvService, AgentTokenService,
 * etc.) so route handlers never call prisma.agent.* directly.
 */

import { findRepoNameCollisions } from "@app-vitals/agent-lib/clone-plan";
import { DEFAULT_AGENT_ENV } from "@app-vitals/agent-lib/default-agent-env";
import { resolveDefaultPlugins } from "@app-vitals/agent-lib/default-plugins";
import {
  githubLoginListError,
  isGithubLogin,
} from "@app-vitals/agent-lib/github-login";
import { isOrgRepo } from "@app-vitals/agent-lib/org-repo";
import { allSecretEnvVars } from "@app-vitals/agent-lib/secret-env-vars";
import type { RequiredEnvEntry } from "@app-vitals/agent-lib/specialist-type";
import type { Prisma, PrismaClient } from "../prisma/client/client.ts";
import type { AgentAnthropicIdentity } from "./agent-anthropic-identity.ts";
import type { AgentCronJobService } from "./agent-cron-jobs.ts";
import type { AgentEnvService } from "./agent-envs.ts";
import { AgentMemberService } from "./agent-members.ts";
import type { AgentPluginService } from "./agent-plugins.ts";
import {
  POLICY_BOOLEAN_KEYS,
  POLICY_INTEGER_BOUNDS,
  type PolicyIntegerKey,
  policyBooleanError,
  policyIntegerError,
} from "./agent-policy-validators.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import {
  type AgentRuntimeCredentialService,
  mirrorEnvWriteToRuntimeCredentials,
} from "./agent-runtime-credentials.ts";
import {
  AGENT_RUNTIMES,
  CODEX_API_KEY_ENV_KEY,
  CODEX_MODEL_ENV_KEY,
  RUNTIME_ENV_KEY,
} from "./agent-runtime-fields.ts";
import { TEMPLATE_MEMBERS_RECORD_KEY } from "./agent-template-members.ts";
import type { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import {
  repoNameCollides,
  TEMPLATE_REPOS_RECORD_KEY,
} from "./agent-template-repos.ts";
import type { AgentToolService } from "./agent-tools.ts";
import type { ToolsTokenEnsurer } from "./agent-tools-token.ts";
import {
  ANTHROPIC_CREDENTIAL_KEYS,
  ANTHROPIC_CREDENTIALS_BLOCKED_CODE,
  anthropicCredentialKeysIn,
} from "./anthropic-credential-guard.ts";
import {
  type EnsureAccountMemberResult,
  ensureAccountMember,
  type MemberCreator,
} from "./ensure-account-member.ts";
import { ApiError, UnprocessableEntityError } from "./errors.ts";
import { deleteAgentMembersOutsideAccount } from "./member-rows.ts";
import {
  activeModelSignIn,
  GATEWAY_BASE_URL_ENV,
  inferModelSignIn,
  MODEL_CREDENTIAL_ENV_NAMES,
  type ModelSignInFit,
  modelSignInDefinition,
  modelSignInRequiredEnv,
  modelSignInUnfit,
} from "./model-sign-in.ts";
import {
  checkModelSignInInput,
  type ModelSignInService,
} from "./model-sign-in-service.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";
import { SecretStoreService } from "./secret-store.ts";
import { normalizeStoredServices } from "./service-manifests.ts";
import type { SpecialtyDefaultsResolver } from "./specialty-defaults.ts";
import {
  type SpecialtyTypeResolver,
  SpecialtyTypes,
} from "./specialty-types.ts";
import type { TokenCrypto } from "./token-crypto.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

interface CreateAgentInput {
  name: string;
  slackId?: string | null;
  selfHosted?: boolean;
  /** Specialty name. Omitted means Prisma's column default ("specialist") applies. */
  specialty?: string;
  /** Initial repos[] from the request. */
  repos?: string[];
  /** Initial reviewAuthorAllowlist[]. */
  reviewAuthorAllowlist?: string[];
  /** Initial patchAuthorAllowlist[]. Independent of reviewAuthorAllowlist. */
  patchAuthorAllowlist?: string[];
  /** Initial restrictSlackToMembers flag. Omitted means the column default (false) applies. */
  restrictSlackToMembers?: boolean;
  /** Initial reviewOnRequest flag. Omitted means the column default (true) applies. */
  reviewOnRequest?: boolean;
  /** Initial reviewRetentionDays. Omitted means the column default (30) applies. */
  reviewRetentionDays?: number;
  /** CFGUX-8.3: template-seeded policy values; omitted means the column default applies. */
  autoPostReviews?: boolean;
  allowSelfReview?: boolean;
  cleanupMergedWorktrees?: boolean;
  minConfidence?: number;
  maxFindings?: number;
  cleanupAfterDays?: number;
  /** CFGUX-8.5: template-seeded account image id; omitted means the platform default. */
  imageId?: string;
  /** CFGUX-8.6: template-seeded pinned services map; omitted means none. */
  services?: Record<string, unknown>;
  /** Template-seeded model sign-in method; omitted means never chosen. */
  modelSignIn?: string;
  /** Owning Account. Required: an agent always belongs to an account. */
  accountId: string;
  /** Owner's email (PAI-1.2). Already normalized by createAgent(); omitted means no owner. */
  ownerEmail?: string;
  /** ATP-2.2: create the agent detached from the agent template. */
  templateDetached?: boolean;
  /** Template value last applied per setting key (seeded at creation). */
  templateApplied?: Record<string, unknown>;
}

export interface AgentRecord {
  id: string;
  name: string;
  slackId: string | null;
  selfHosted: boolean;
  specialty: string;
  createdAt: Date;
  updatedAt: Date;
  /** Owning account. Always set by the database; optional only so narrow test-double literals still compile. */
  accountId?: string;
  /**
   * Optional here even though listAll()/listByIds()/searchByName() below
   * always return the full Prisma row (repos included, since none of them
   * pass a `select` clause) — kept optional so existing call sites/test
   * doubles constructing a narrower AgentRecord literal don't need updating.
   * Consumed by the merged fleet-wide queue-activity view (AAV-2.1) to build
   * the repo -> agentId[] eligibility index (agent-work-queue-merge.ts's
   * buildEligibilityIndex()).
   */
  repos?: string[];
}

/**
 * The owner and per-agent Anthropic identity IDs (inherited, all optional) are
 * selected by list()/getSummary() so reconcile targets carry them; GET /agents
 * strips them from its response.
 */
export interface AgentSummary extends Partial<AgentAnthropicIdentity> {
  /** COS-48.1 pod ServiceAccount (read by reconcile when the flag is on). */
  podServiceAccountName?: string | null;
  id: string;
  name: string;
  selfHosted: boolean;
  specialty: string;
  /** Owning account. Always set by the database; optional only so narrow test-double literals still compile. */
  accountId?: string;
  /** AENV-2.3: stored services map, null when none. Optional for fixture compat. */
  services?: unknown;
  /** The chosen model sign-in method; null when never chosen. */
  modelSignIn?: string | null;
  /** The account secret chosen as its credential, by name. */
  modelSignInSecret?: string | null;
  /** The gateway address that secret may be sent to. */
  modelSignInApprovedUrl?: string | null;
}

export interface AgentDetail extends Partial<AgentAnthropicIdentity> {
  /** COS-49.1 pod ServiceAccount; null when unset. */
  podServiceAccountName?: string | null;
  id: string;
  name: string;
  slackId: string | null;
  /** Slack workspace the app was connected in; null when unknown. */
  slackTeamId?: string | null;
  selfHosted: boolean;
  repos: string[];
  reviewAuthorAllowlist: string[];
  patchAuthorAllowlist: string[];
  restrictSlackToMembers: boolean;
  specialty: string;
  /** Owning account. Always set by the database; optional only so narrow test-double literals still compile. */
  accountId?: string;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Required env keys declared by the agent's type that have no
   * corresponding AgentEnv row yet — key names only, never values
   * (secrets_in_logs). Always present (empty array when the type's required
   * contract is empty or every required key is set). Informational only —
   * not a create blocker or provisioning gate (ATS-4.2).
   */
  missingRequiredEnv: string[];
  /**
   * ATE-1.1: trial expiry tracking, both additive/nullable. trialExpiresAt is
   * settable via PATCH /agents/:id (see UpdateSelfHostedInput below).
   * trialExpiryWarnedAt is written internally by ATE-2.1's warning check —
   * read-only via this route, GET/PATCH responses only. Optional here (like
   * `repos` above) so existing test doubles constructing a narrower
   * AgentDetail literal don't need updating.
   */
  trialExpiresAt?: Date | null;
  trialExpiryWarnedAt?: Date | null;
  /** GHE-2.1: nullable GitHub login (lower-cased). Optional for fixture compat. */
  githubUsername?: string | null;
  /** AENV-1.3: the assigned account image id; null when none. Optional for fixture compat. */
  imageId?: string | null;
  /** AENV-2.3: the normalized services map, null when none. Optional for fixture compat. */
  services?: unknown;
  /**
   * PMK-1.4: marketplace names baked into the agent's image, as last reported
   * by the runtime. Read-only here; written only by setBakedMarketplaces().
   * Optional so existing AgentDetail test doubles stay valid.
   */
  bakedMarketplaces?: string[];
  /**
   * APM-1.3: the six real agent-policy fields (APM-1.1 DB columns,
   * Prisma-column defaults noted per field below). Optional here (like
   * `repos`/`trialExpiresAt` above) so existing test doubles constructing a
   * narrower AgentDetail literal don't need updating.
   */
  autoPostReviews?: boolean;
  allowSelfReview?: boolean;
  minConfidence?: number;
  maxFindings?: number;
  cleanupMergedWorktrees?: boolean;
  cleanupAfterDays?: number;
  /** Review request/retention settings (coding-owned). Optional for fixture compat. */
  reviewOnRequest?: boolean;
  reviewRetentionDays?: number;
  /** ATP-2.4: the agent no longer follows its template. Optional for fixture compat. */
  templateDetached?: boolean;
  /**
   * CFGUX-8.1: template setting values last applied to this agent (JSON
   * object, null when none). Feeds the three-way setting classification.
   * Optional for fixture compat.
   */
  templateApplied?: unknown;
  /** The chosen model sign-in method; null when never chosen. */
  modelSignIn?: string | null;
  /** The account secret chosen as its credential, by name. */
  modelSignInSecret?: string | null;
  /** The gateway address that secret may be sent to. */
  modelSignInApprovedUrl?: string | null;
}

interface UpdateSelfHostedInput {
  /** SAL-1.2: the agent's specialty; callers validate it against the registry. */
  specialty?: string;
  /** COS-49.1: pod ServiceAccount; null clears it. */
  podServiceAccountName?: string | null;
  /** SSP-5.3: reassign the agent to another account. An agent always has one. */
  accountId?: string;
  /** AENV-1.3: assign an account image; null unassigns. Callers check ownership. */
  imageId?: string | null;
  /**
   * Optional to mirror Prisma's generated AgentUpdateInput shape (undefined
   * means "leave unchanged"); callers such as PATCH /agents/:id currently
   * always pass a value since selfHosted is treated as required at the route
   * level, but the type stays permissive to match the underlying data layer.
   */
  selfHosted?: boolean;
  repos?: string[];
  reviewAuthorAllowlist?: string[];
  patchAuthorAllowlist?: string[];
  restrictSlackToMembers?: boolean;
  /**
   * Backfills agent.slackId (UAP-1.3) — nullable so it can also be
   * explicitly cleared via PATCH /agents/:id.
   */
  slackId?: string | null;
  /**
   * ATE-1.1: nullable so it can also be explicitly cleared via
   * PATCH /agents/:id (omitted entirely means "leave unchanged").
   */
  trialExpiresAt?: Date | null;
  /** GHE-2.1: null clears; omitted leaves unchanged. Already lower-cased. */
  githubUsername?: string | null;
  /** APM-1.3: see AgentDetail's doc comment for these six fields. */
  autoPostReviews?: boolean;
  allowSelfReview?: boolean;
  minConfidence?: number;
  maxFindings?: number;
  cleanupMergedWorktrees?: boolean;
  cleanupAfterDays?: number;
  reviewOnRequest?: boolean;
  reviewRetentionDays?: number;
}

interface AgentIdAndRepos {
  id: string;
  repos: string[];
  reviewAuthorAllowlist: string[];
  patchAuthorAllowlist: string[];
  restrictSlackToMembers: boolean;
  memberEmails: string[];
  /**
   * ATE-3.1: read by the runtime config route so the agent process can gate
   * Slack access once its trial has passed. Optional so pre-existing
   * fixtures/doubles built against this interface before ATE-3.1 (e.g.
   * agents.unit.test.ts's getById() `toEqual` fixtures) keep compiling
   * unchanged.
   */
  trialExpiresAt?: Date | null;
  /**
   * WIF-2.1: read by the runtime config route to decide whether Anthropic
   * credentials are stripped under federation. Optional for fixture compat.
   */
  selfHosted?: boolean;
  /**
   * The model sign-in choice and what it is judged against. Read by the runtime
   * config route and the sign-in save. Optional for fixture compat.
   */
  accountId?: string | null;
  anthropicFederationRuleId?: string | null;
  modelSignIn?: string | null;
  modelSignInSecret?: string | null;
  modelSignInApprovedUrl?: string | null;
  /**
   * SSP-8.3: status of the owning Account, or null when the agent has none.
   * Read by the runtime config route so the agent process can pause Slack.
   * Optional for the same fixture-compat reason as trialExpiresAt.
   */
  accountStatus?: string | null;
  /**
   * ARD-6.1: the agent's Specialty name, surfaced on the runtime config
   * response so the agent process can pick its workspace template directory.
   */
  specialty: string;
  /**
   * APM-1.5: the 6 agent-policy fields, read by the runtime GET /:id/config
   * route for direct passthrough. Required (not optional) since the Prisma
   * select below always returns them (each column has a schema default).
   */
  autoPostReviews: boolean;
  allowSelfReview: boolean;
  minConfidence: number;
  maxFindings: number;
  cleanupMergedWorktrees: boolean;
  cleanupAfterDays: number;
  reviewOnRequest?: boolean;
  reviewRetentionDays?: number;
}

export interface AgentOption {
  id: string;
  name: string;
  /** Owning account; present when the lister selects it (admin account filter). */
  accountId?: string;
}

export interface UpdateAgentFieldsInput {
  name?: string;
  /** SSP-5.3: reassign to another account. An agent always has one. */
  accountId?: string;
  repos?: string[];
  reviewAuthorAllowlist?: string[];
  patchAuthorAllowlist?: string[];
  restrictSlackToMembers?: boolean;
  selfHosted?: boolean;
  slackId?: string | null;
  /** Slack workspace (team) id recorded at connect; null = unknown. */
  slackTeamId?: string | null;
  /**
   * ATE-2.1: stamped internally by TrialExpiryWarningSweeper once a warning
   * Slack alert has been sent — never accepted from PATCH /agents/:id (see
   * agents-api.ts's PatchAgentBodySchema, which omits this field entirely).
   */
  trialExpiryWarnedAt?: Date | null;
  /** APM-1.3: see AgentDetail's doc comment for these six fields. */
  autoPostReviews?: boolean;
  allowSelfReview?: boolean;
  minConfidence?: number;
  maxFindings?: number;
  cleanupMergedWorktrees?: boolean;
  cleanupAfterDays?: number;
  reviewOnRequest?: boolean;
  reviewRetentionDays?: number;
}

// ─── Select shapes ────────────────────────────────────────────────────────────

const SUMMARY_SELECT = {
  id: true,
  name: true,
  selfHosted: true,
  specialty: true,
  accountId: true,
  ownerEmail: true,
  anthropicIdentityName: true,
  anthropicServiceAccountId: true,
  anthropicFederationRuleId: true,
  k8sServiceAccountName: true,
  podServiceAccountName: true,
  templateDetached: true,
  modelSignIn: true,
  modelSignInSecret: true,
  modelSignInApprovedUrl: true,
} as const;

const DETAIL_SELECT = {
  id: true,
  name: true,
  slackId: true,
  slackTeamId: true,
  selfHosted: true,
  repos: true,
  reviewAuthorAllowlist: true,
  patchAuthorAllowlist: true,
  restrictSlackToMembers: true,
  specialty: true,
  accountId: true,
  createdAt: true,
  updatedAt: true,
  trialExpiresAt: true,
  trialExpiryWarnedAt: true,
  githubUsername: true,
  imageId: true,
  services: true,
  bakedMarketplaces: true,
  autoPostReviews: true,
  allowSelfReview: true,
  minConfidence: true,
  maxFindings: true,
  cleanupMergedWorktrees: true,
  cleanupAfterDays: true,
  reviewOnRequest: true,
  reviewRetentionDays: true,
  // ownerEmail and the three Anthropic identity fields are returned by GET
  // /agents/:id (serializeAgent picks them explicitly). k8sServiceAccountName
  // stays out of the API response; the post-PATCH reconcile of the agent's
  // workload needs it.
  ownerEmail: true,
  anthropicIdentityName: true,
  anthropicServiceAccountId: true,
  anthropicFederationRuleId: true,
  k8sServiceAccountName: true,
  podServiceAccountName: true,
  templateDetached: true,
  templateApplied: true,
  modelSignIn: true,
  modelSignInSecret: true,
  modelSignInApprovedUrl: true,
} as const;

// ─── Service ──────────────────────────────────────────────────────────────────

/** Optional deps for the runtime-aware required-env check. */
export interface AgentServiceOptions {
  /** Decrypts the SHIPWRIGHT_AGENT_RUNTIME row; without it every agent is treated as `claude`. */
  crypto?: Pick<TokenCrypto, "decrypt">;
  /** Shared Anthropic federation is on: non-self-hosted agents are federated. */
  anthropicFederationEnabled?: boolean;
}

function isClaudeCredentialEntry(entry: RequiredEnvEntry): boolean {
  const keys = typeof entry === "string" ? [entry] : entry.anyOf;
  return keys.some((k) => ANTHROPIC_CREDENTIAL_KEYS.includes(k));
}

function isModelCredentialEntry(entry: RequiredEnvEntry): boolean {
  const keys = typeof entry === "string" ? [entry] : entry.anyOf;
  return keys.some((k) => MODEL_CREDENTIAL_ENV_NAMES.includes(k));
}

interface SignInEntriesOptions {
  entries: readonly RequiredEnvEntry[];
  presentKeys: Set<string>;
  runtime: string;
  federated: boolean;
}

/** Whether a template's sign-in method suits the agent being created. */
function templateSignInFits(value: unknown, agent: ModelSignInFit): boolean {
  const def = modelSignInDefinition(value);
  if (!def) return false;
  if (def.runtime && def.runtime !== agent.runtime) return false;
  return modelSignInUnfit(def.id, agent) === null;
}

export class AgentService {
  constructor(
    private prisma: PrismaClient,
    private specialtyRegistry: SpecialtyTypeResolver = new SpecialtyTypes(),
    private agentMemberService: Pick<
      AgentMemberService,
      "listByAgentId"
    > = new AgentMemberService(prisma),
    private options: AgentServiceOptions = {},
  ) {}

  /**
   * Create a new agent row, plus `missingRequiredEnv` (see
   * computeMissingRequiredEnv) — a freshly created agent has no AgentEnv rows
   * yet, so this always reflects the full set of the type's required keys.
   *
   * @param client - defaults to `this.prisma`; pass the `tx` argument from a
   *   caller's `prisma.$transaction(async (tx) => ...)` to make this write
   *   participate in that transaction (see createAgent() below).
   */
  async create(
    input: CreateAgentInput,
    client: PrismaTransactionClient = this.prisma,
  ): Promise<AgentDetail> {
    const row = await client.agent.create({
      data: {
        name: input.name,
        slackId: input.slackId ?? null,
        selfHosted: input.selfHosted ?? false,
        ...(input.specialty !== undefined
          ? { specialty: input.specialty }
          : {}),
        ...(input.repos !== undefined ? { repos: input.repos } : {}),
        ...(input.reviewAuthorAllowlist !== undefined
          ? { reviewAuthorAllowlist: input.reviewAuthorAllowlist }
          : {}),
        ...(input.patchAuthorAllowlist !== undefined
          ? { patchAuthorAllowlist: input.patchAuthorAllowlist }
          : {}),
        ...(input.restrictSlackToMembers !== undefined
          ? { restrictSlackToMembers: input.restrictSlackToMembers }
          : {}),
        ...(input.reviewOnRequest !== undefined
          ? { reviewOnRequest: input.reviewOnRequest }
          : {}),
        ...(input.modelSignIn !== undefined
          ? { modelSignIn: input.modelSignIn }
          : {}),
        ...(input.reviewRetentionDays !== undefined
          ? { reviewRetentionDays: input.reviewRetentionDays }
          : {}),
        ...(input.autoPostReviews !== undefined
          ? { autoPostReviews: input.autoPostReviews }
          : {}),
        ...(input.allowSelfReview !== undefined
          ? { allowSelfReview: input.allowSelfReview }
          : {}),
        ...(input.cleanupMergedWorktrees !== undefined
          ? { cleanupMergedWorktrees: input.cleanupMergedWorktrees }
          : {}),
        ...(input.minConfidence !== undefined
          ? { minConfidence: input.minConfidence }
          : {}),
        ...(input.maxFindings !== undefined
          ? { maxFindings: input.maxFindings }
          : {}),
        ...(input.cleanupAfterDays !== undefined
          ? { cleanupAfterDays: input.cleanupAfterDays }
          : {}),
        ...(input.imageId !== undefined ? { imageId: input.imageId } : {}),
        ...(input.services !== undefined
          ? { services: input.services as Prisma.InputJsonObject }
          : {}),
        accountId: input.accountId,
        ...(input.ownerEmail !== undefined
          ? { ownerEmail: input.ownerEmail }
          : {}),
        ...(input.templateApplied !== undefined
          ? { templateApplied: input.templateApplied as Prisma.InputJsonObject }
          : {}),
        ...(input.templateDetached !== undefined
          ? { templateDetached: input.templateDetached }
          : {}),
      },
    });
    const missingRequiredEnv = await this.computeMissingRequiredEnv(
      row.id,
      row.specialty,
      client,
    );
    return { ...row, missingRequiredEnv };
  }

  /**
   * Delete an agent row by id. Used as the provisioning-failure rollback path
   * on create(), and (out of scope here) internally by deleteAgentFully().
   *
   * @param client - defaults to `this.prisma`; pass the `tx` argument from a
   *   caller's `prisma.$transaction(async (tx) => ...)` to make this write
   *   participate in that transaction (see createAgent() below).
   */
  async delete(
    id: string,
    client: PrismaTransactionClient = this.prisma,
  ): Promise<void> {
    await client.agent.delete({ where: { id } });
  }

  /**
   * Run a function inside a single interactive Prisma transaction — a thin
   * wrapper over `this.prisma.$transaction()` so callers outside this class
   * (e.g. createAgent() below, driven from admin-ui.ts with injected service
   * doubles in tests) never need direct access to the raw PrismaClient.
   */
  async runTransaction<T>(
    fn: (tx: PrismaTransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(fn);
  }

  /**
   * List all agents (id + name + selfHosted + specialty), ordered by name asc.
   */
  async list(): Promise<AgentSummary[]> {
    const rows = await this.prisma.agent.findMany({
      select: SUMMARY_SELECT,
      orderBy: { name: "asc" },
    });
    return rows;
  }

  /**
   * Get {id, name, selfHosted, specialty} for a single agent. Returns null if
   * not found.
   */
  async getSummary(id: string): Promise<AgentSummary | null> {
    const row = await this.prisma.agent.findUnique({
      where: { id },
      select: SUMMARY_SELECT,
    });
    return row;
  }

  /**
   * The env-contract gap: the type's required env keys minus the
   * keys already present in this agent's AgentEnv rows (key names only,
   * never values — the AgentEnv query below selects only `key`, never
   * `value`, so decrypted secrets can never reach this computation).
   * Skips the AgentEnv query entirely when the type declares no required
   * keys. Purely informational: never blocks create or gates provisioning
   * (ATS-4.2).
   */
  private async computeMissingRequiredEnv(
    agentId: string,
    specialty: string,
    client: PrismaTransactionClient = this.prisma,
  ): Promise<string[]> {
    const type = this.specialtyRegistry.getType(specialty);
    const hasRuntimeMap = type.requiredEnvByRuntime !== undefined;

    if (type.requiredEnv.length === 0 && !hasRuntimeMap) return [];

    // Key names only — never select/decrypt AgentEnv.value here, except the
    // non-secret runtime selector row (read below, only for typed maps).
    const presentEnvRows = await client.agentEnv.findMany({
      where: { agentId, enabled: true },
      select: { key: true },
    });
    const presentKeys = new Set(presentEnvRows.map((r) => r.key));

    let entries: readonly RequiredEnvEntry[] = type.requiredEnv;
    if (hasRuntimeMap) {
      const runtime = await this.readRuntime(agentId, client);
      entries = type.requiredEnvByRuntime?.[runtime] ?? type.requiredEnv;
      const federated = await this.isFederated(agentId, client);
      if (runtime === "claude" && federated) {
        // Anthropic workload identity federation authenticates the agent;
        // Claude credentials are blocked, so never report them missing.
        entries = entries.filter((e) => !isClaudeCredentialEntry(e));
      }
      entries = await this.signInEntries(agentId, client, {
        entries,
        presentKeys,
        runtime,
        federated,
      });
    }

    // The GitHub PAT counts only from the runtime credential record: the
    // runtime ignores an env bundle copy.
    presentKeys.delete("GH_TOKEN");
    const needsPat = entries.some((entry) =>
      typeof entry === "string"
        ? entry === "GH_TOKEN"
        : entry.anyOf.includes("GH_TOKEN"),
    );
    if (needsPat) {
      const stored = await client.agentRuntimeCredential.findFirst({
        where: { agentId, name: "GH_TOKEN" },
        select: { name: true },
      });
      if (stored) presentKeys.add("GH_TOKEN");
    }

    const missing: string[] = [];
    for (const entry of entries) {
      if (typeof entry === "string") {
        if (!presentKeys.has(entry)) missing.push(entry);
      } else if (!entry.anyOf.some((k) => presentKeys.has(k))) {
        missing.push(entry.anyOf.join(" or "));
      }
    }
    return missing;
  }

  /**
   * The required entries for the agent's sign-in method: its own for a chosen
   * one, none for one inferred from what the agent has (it signs in already).
   * Adds to `presentKeys` what secrets supply.
   */
  private async signInEntries(
    agentId: string,
    client: PrismaTransactionClient,
    opts: SignInEntriesOptions,
  ): Promise<readonly RequiredEnvEntry[]> {
    const { entries, presentKeys, runtime, federated } = opts;
    const row = await client.agent.findUnique({
      where: { id: agentId },
      select: {
        selfHosted: true,
        modelSignIn: true,
        modelSignInSecret: true,
        modelSignInApprovedUrl: true,
      },
    });
    if (!row) return entries;
    // A method saved before federation or the runtime changed asks for nothing.
    const chosen = activeModelSignIn(row.modelSignIn, {
      runtime,
      selfHosted: row.selfHosted,
      federated,
    });
    // Nothing to supply and nothing to infer from.
    if (
      !chosen &&
      !row.selfHosted &&
      !federated &&
      entries.every((e) =>
        (typeof e === "string" ? [e] : e.anyOf).every((k) =>
          presentKeys.has(k),
        ),
      )
    ) {
      return entries;
    }

    // Names only: the store reads no value here, so it needs no key.
    const effective = client.agentSecret
      ? await new SecretStoreService(
          client as PrismaClient,
          null,
        ).listEffectiveSecrets(agentId)
      : [];
    for (const s of effective) {
      if (s.delivery === "exposed") presentKeys.add(s.name);
    }
    const method =
      chosen?.id ??
      inferModelSignIn({
        names: presentKeys,
        runtime,
        selfHosted: row.selfHosted,
        federated,
      });
    if (!method) return entries;
    const env = modelSignInDefinition(method)?.credentialEnv;
    // The chosen account secret's name, never a value.
    const pickedName = row.modelSignInSecret;
    if (chosen && env && pickedName) {
      const delivered =
        effective.some((s) => s.name === pickedName) &&
        (chosen.id !== "gateway" ||
          (await this.gatewayUrlApproved(
            agentId,
            client,
            row.modelSignInApprovedUrl,
          )));
      // Nothing else stands in for a chosen secret that is not delivered.
      if (delivered) presentKeys.add(env);
      else presentKeys.delete(env);
    }
    const others = entries.filter((e) => !isModelCredentialEntry(e));
    return chosen ? [...others, ...modelSignInRequiredEnv(chosen.id)] : others;
  }

  /**
   * Whether the agent's gateway address is still the one its account secret was
   * chosen for (composeModelSignInEnv withholds the secret otherwise). True
   * when the stored address cannot be read here.
   */
  private async gatewayUrlApproved(
    agentId: string,
    client: PrismaTransactionClient,
    approvedUrl: string | null,
  ): Promise<boolean> {
    if (!this.options.crypto) return true;
    const row = await client.agentEnv.findFirst({
      where: { agentId, key: GATEWAY_BASE_URL_ENV, enabled: true },
      select: { value: true },
    });
    if (!row) return false;
    try {
      return this.options.crypto.decrypt(row.value) === approvedUrl;
    } catch {
      return true;
    }
  }

  /** The agent's SHIPWRIGHT_AGENT_RUNTIME value; `claude` when unset or unreadable. */
  private async readRuntime(
    agentId: string,
    client: PrismaTransactionClient,
  ): Promise<string> {
    if (!this.options.crypto) return "claude";
    const row = await client.agentEnv.findFirst({
      where: { agentId, key: RUNTIME_ENV_KEY, enabled: true },
      select: { value: true },
    });
    if (!row) return "claude";
    try {
      const value = this.options.crypto.decrypt(row.value).trim().toLowerCase();
      return value || "claude";
    } catch {
      return "claude";
    }
  }

  /** Per-agent federation (rule id on the row) or shared federation for a non-self-hosted agent. */
  private async isFederated(
    agentId: string,
    client: PrismaTransactionClient,
  ): Promise<boolean> {
    const row = await client.agent.findUnique({
      where: { id: agentId },
      select: { anthropicFederationRuleId: true, selfHosted: true },
    });
    if (!row) return false;
    if (row.anthropicFederationRuleId) return true;
    return Boolean(this.options.anthropicFederationEnabled) && !row.selfHosted;
  }

  /**
   * Get the full agent record (incl. repos/specialty/timestamps), plus
   * `missingRequiredEnv` (see computeMissingRequiredEnv). Returns null if not
   * found.
   */
  async getDetail(id: string): Promise<AgentDetail | null> {
    const row = await this.prisma.agent.findUnique({
      where: { id },
      select: DETAIL_SELECT,
    });
    if (!row) return null;

    const missingRequiredEnv = await this.computeMissingRequiredEnv(
      id,
      row.specialty,
    );
    return { ...row, missingRequiredEnv };
  }

  /**
   * PMK-1.4: overwrite the agent's reported baked-marketplace names. Called
   * only by the runtime-authenticated PUT /agents/:id/baked-marketplaces
   * route; no PATCH field or UI control reaches it. Returns the stored list,
   * or null when the agent does not exist.
   */
  async setBakedMarketplaces(
    id: string,
    names: string[],
  ): Promise<string[] | null> {
    const res = await this.prisma.agent.updateMany({
      where: { id },
      data: { bakedMarketplaces: names },
    });
    return res.count === 0 ? null : names;
  }

  /**
   * Returns whether an agent with the given id exists.
   */
  async exists(id: string): Promise<boolean> {
    const agent = await this.prisma.agent.findUnique({
      where: { id },
      select: { id: true },
    });
    return agent !== null;
  }

  /**
   * Runs an Agent row write. When it moves the agent to a different account,
   * AgentMember rows of people outside the new account are removed in the same
   * transaction (the caller's, when `client` is one).
   */
  private async withAccountMove<T>(
    id: string,
    accountId: string | undefined,
    client: PrismaTransactionClient,
    write: (client: PrismaTransactionClient) => Promise<T>,
  ): Promise<T> {
    if (accountId === undefined) return write(client);
    const move = async (tx: PrismaTransactionClient): Promise<T> => {
      const before = await tx.agent.findUnique({
        where: { id },
        select: { accountId: true },
      });
      const result = await write(tx);
      if (before && before.accountId !== accountId) {
        await deleteAgentMembersOutsideAccount(tx, id, accountId);
      }
      return result;
    };
    return client === this.prisma
      ? this.prisma.$transaction(move)
      : move(client);
  }

  /**
   * Update selfHosted (and optionally repos) for an agent. Returns the full
   * updated record. Changing accountId also removes the old account's members.
   */
  async updateSelfHosted(
    id: string,
    input: UpdateSelfHostedInput,
  ): Promise<AgentDetail> {
    assertPolicyValues(input);
    const write = (client: PrismaTransactionClient) =>
      client.agent.update({
        where: { id },
        data: {
          selfHosted: input.selfHosted,
          ...(input.specialty !== undefined
            ? { specialty: input.specialty }
            : {}),
          ...(input.accountId !== undefined
            ? { accountId: input.accountId }
            : {}),
          ...(input.podServiceAccountName !== undefined
            ? { podServiceAccountName: input.podServiceAccountName }
            : {}),
          ...(input.imageId !== undefined ? { imageId: input.imageId } : {}),
          ...(input.repos !== undefined ? { repos: input.repos } : {}),
          ...(input.reviewAuthorAllowlist !== undefined
            ? { reviewAuthorAllowlist: input.reviewAuthorAllowlist }
            : {}),
          ...(input.patchAuthorAllowlist !== undefined
            ? { patchAuthorAllowlist: input.patchAuthorAllowlist }
            : {}),
          ...(input.restrictSlackToMembers !== undefined
            ? { restrictSlackToMembers: input.restrictSlackToMembers }
            : {}),
          ...(input.slackId !== undefined ? { slackId: input.slackId } : {}),
          ...(input.trialExpiresAt !== undefined
            ? { trialExpiresAt: input.trialExpiresAt }
            : {}),
          ...(input.githubUsername !== undefined
            ? { githubUsername: input.githubUsername }
            : {}),
          ...(input.autoPostReviews !== undefined
            ? { autoPostReviews: input.autoPostReviews }
            : {}),
          ...(input.allowSelfReview !== undefined
            ? { allowSelfReview: input.allowSelfReview }
            : {}),
          ...(input.minConfidence !== undefined
            ? { minConfidence: input.minConfidence }
            : {}),
          ...(input.maxFindings !== undefined
            ? { maxFindings: input.maxFindings }
            : {}),
          ...(input.cleanupMergedWorktrees !== undefined
            ? { cleanupMergedWorktrees: input.cleanupMergedWorktrees }
            : {}),
          ...(input.cleanupAfterDays !== undefined
            ? { cleanupAfterDays: input.cleanupAfterDays }
            : {}),
          ...(input.reviewOnRequest !== undefined
            ? { reviewOnRequest: input.reviewOnRequest }
            : {}),
          ...(input.reviewRetentionDays !== undefined
            ? { reviewRetentionDays: input.reviewRetentionDays }
            : {}),
        },
        select: DETAIL_SELECT,
      });
    const row = await this.withAccountMove(
      id,
      input.accountId,
      this.prisma,
      write,
    );
    const missingRequiredEnv = await this.computeMissingRequiredEnv(
      id,
      row.specialty,
    );
    return { ...row, missingRequiredEnv };
  }

  /**
   * Get {id, repos, reviewAuthorAllowlist, patchAuthorAllowlist,
   * restrictSlackToMembers, memberEmails, trialExpiresAt, accountStatus, and the 6 APM-1.5
   * agent-policy fields} for a single agent — used by the runtime
   * config/crons routes. Returns null if not found.
   */
  async getById(id: string): Promise<AgentIdAndRepos | null> {
    const row = await this.prisma.agent.findUnique({
      where: { id },
      select: {
        id: true,
        repos: true,
        reviewAuthorAllowlist: true,
        patchAuthorAllowlist: true,
        restrictSlackToMembers: true,
        trialExpiresAt: true,
        selfHosted: true,
        accountId: true,
        anthropicFederationRuleId: true,
        modelSignIn: true,
        modelSignInSecret: true,
        modelSignInApprovedUrl: true,
        specialty: true,
        account: { select: { status: true } },
        autoPostReviews: true,
        allowSelfReview: true,
        minConfidence: true,
        maxFindings: true,
        cleanupMergedWorktrees: true,
        cleanupAfterDays: true,
        reviewOnRequest: true,
        reviewRetentionDays: true,
      },
    });
    if (!row) return null;

    const members = await this.agentMemberService.listByAgentId(id);
    const memberEmails = members.map((m) => m.email);
    const { account, ...rest } = row;
    return {
      ...rest,
      memberEmails,
      accountStatus: account?.status ?? null,
    };
  }

  /**
   * List every agent, full record, no filtering — used by dashboard-style
   * pages (e.g. /admin/agents isAdmin branch, /admin/provision, /admin/tasks,
   * /admin/prs, /admin/chat) that want every field back in whatever default
   * order Prisma returns.
   */
  async listAll(): Promise<AgentRecord[]> {
    return await this.prisma.agent.findMany();
  }

  /**
   * List agents matching a given set of ids — used for batch-resolving
   * agent ids to full records (e.g. the non-admin /admin/agents filter path
   * and agentNames-resolution on the tasks/PRs pages).
   */
  async listByIds(ids: string[]): Promise<AgentRecord[]> {
    const rows = await this.prisma.agent.findMany({
      where: { id: { in: ids } },
    });
    return rows;
  }

  /**
   * Search agents by name, case-insensitive substring match — used by the
   * /admin/tasks agent-name filter.
   */
  async searchByName(query: string): Promise<AgentRecord[]> {
    const rows = await this.prisma.agent.findMany({
      where: { name: { contains: query, mode: "insensitive" } },
    });
    return rows;
  }

  /**
   * List {id, name} for all agents, ordered by name asc. Backs both the
   * full-record-mapped-to-{id,name} call sites (chat page, provision pages)
   * and the name-only autocomplete call site (tasks page).
   */
  async listOptions(): Promise<AgentOption[]> {
    return this.prisma.agent.findMany({
      select: { id: true, name: true, accountId: true },
      orderBy: { name: "asc" },
    });
  }

  /** Records the model sign-in choice (model-sign-in-service.ts). */
  async setModelSignIn(
    id: string,
    method: string,
    secretName: string | null,
    approvedUrl: string | null,
  ): Promise<void> {
    await this.prisma.agent.update({
      where: { id },
      data: {
        modelSignIn: method,
        modelSignInSecret: secretName,
        modelSignInApprovedUrl: approvedUrl,
      },
    });
  }

  /**
   * Generic partial-field update for an agent's
   * name/repos/reviewAuthorAllowlist/patchAuthorAllowlist/
   * restrictSlackToMembers/selfHosted/slackId. Only fields present in the
   * input are touched. Returns the full updated detail record.
   */
  async updateFields(
    id: string,
    input: UpdateAgentFieldsInput,
    client: PrismaTransactionClient = this.prisma,
  ): Promise<AgentDetail> {
    assertPolicyValues(input);
    const write = (db: PrismaTransactionClient) =>
      db.agent.update({
        where: { id },
        data: {
          ...(input.name !== undefined && { name: input.name }),
          ...(input.accountId !== undefined && { accountId: input.accountId }),
          ...(input.repos !== undefined && { repos: input.repos }),
          ...(input.reviewAuthorAllowlist !== undefined && {
            reviewAuthorAllowlist: input.reviewAuthorAllowlist,
          }),
          ...(input.patchAuthorAllowlist !== undefined && {
            patchAuthorAllowlist: input.patchAuthorAllowlist,
          }),
          ...(input.restrictSlackToMembers !== undefined && {
            restrictSlackToMembers: input.restrictSlackToMembers,
          }),
          ...(input.selfHosted !== undefined && {
            selfHosted: input.selfHosted,
          }),
          ...(input.slackId !== undefined && { slackId: input.slackId }),
          ...(input.slackTeamId !== undefined && {
            slackTeamId: input.slackTeamId,
          }),
          ...(input.trialExpiryWarnedAt !== undefined && {
            trialExpiryWarnedAt: input.trialExpiryWarnedAt,
          }),
          ...(input.autoPostReviews !== undefined && {
            autoPostReviews: input.autoPostReviews,
          }),
          ...(input.allowSelfReview !== undefined && {
            allowSelfReview: input.allowSelfReview,
          }),
          ...(input.minConfidence !== undefined && {
            minConfidence: input.minConfidence,
          }),
          ...(input.maxFindings !== undefined && {
            maxFindings: input.maxFindings,
          }),
          ...(input.cleanupMergedWorktrees !== undefined && {
            cleanupMergedWorktrees: input.cleanupMergedWorktrees,
          }),
          ...(input.cleanupAfterDays !== undefined && {
            cleanupAfterDays: input.cleanupAfterDays,
          }),
          ...(input.reviewOnRequest !== undefined && {
            reviewOnRequest: input.reviewOnRequest,
          }),
          ...(input.reviewRetentionDays !== undefined && {
            reviewRetentionDays: input.reviewRetentionDays,
          }),
        },
        select: DETAIL_SELECT,
      });
    const row = await this.withAccountMove(id, input.accountId, client, write);
    const missingRequiredEnv = await this.computeMissingRequiredEnv(
      id,
      row.specialty,
      client,
    );
    return { ...row, missingRequiredEnv };
  }
}

/**
 * Reject policy values the template registry would also reject (shared
 * validators in agent-policy-validators.ts): thresholds and day counts must be
 * integers in range, flags booleans. Omitted (undefined) values are left alone.
 */
function assertPolicyValues(fields: object): void {
  const input = fields as Record<string, unknown>;
  for (const key of POLICY_BOOLEAN_KEYS) {
    if (input[key] === undefined) continue;
    const error = policyBooleanError(key, input[key]);
    if (error) throw new UnprocessableEntityError(error);
  }
  for (const key of Object.keys(POLICY_INTEGER_BOUNDS) as PolicyIntegerKey[]) {
    if (input[key] === undefined) continue;
    const error = policyIntegerError(key, input[key]);
    if (error) throw new UnprocessableEntityError(error);
  }
  // CFGUX-10.1: the same login list rule the template registry applies.
  for (const key of ["reviewAuthorAllowlist", "patchAuthorAllowlist"]) {
    if (input[key] === undefined) continue;
    const error = githubLoginListError(key, input[key]);
    if (error) throw new UnprocessableEntityError(error);
  }
}

// ─── createAgent() ────────────────────────────────────────────────────────────

/**
 * Raw form-shaped input for createAgent() — mirrors exactly what
 * admin-ui.ts's POST /admin/agents handler extracts from the submitted
 * FormData, before any parsing/validation. createAgent() owns all of the
 * parsing (multi-line repo/allowlist/member lists, dedup, format validation)
 * that the old inline handler used to do itself, so there is exactly one
 * implementation of agent creation (APA-1.1).
 */
export interface CreateAgentFormInput {
  name: string | undefined;
  specialty: string | undefined;
  /**
   * "in-cluster" means K8s-provisioned; anything else (including absent)
   * means self-hosted — matches the pre-APA-1.1 handler's fallback rule.
   */
  runtime: string | undefined;
  reposRaw: string | undefined;
  authorAllowlistRaw: string | undefined;
  patchAuthorAllowlistRaw: string | undefined;
  memberEmailsRaw: string | undefined;
  /** Raw "true"/"false" form value — only the literal string "true" enables it. */
  restrictSlackToMembersRaw: string | undefined;
  /** Optional coding review settings; omitted means the column defaults. */
  reviewOnRequest?: boolean;
  reviewRetentionDays?: number;
  claudeCodeOauthToken: string | undefined;
  anthropicApiKey: string | undefined;
  /**
   * Agent runtime (SHIPWRIGHT_AGENT_RUNTIME): `claude` (default) or `codex`.
   * Distinct from `runtime` above, which is the deployment placement.
   */
  agentRuntime?: string;
  /** Codex API key; stored as the secret CODEX_API_KEY. Only used for `codex`. */
  codexApiKey?: string;
  /** Codex model; stored as CODEX_MODEL. Only used for `codex`. */
  codexModel?: string;
  /**
   * Owning Account (SSP-4.1). Service-level input only — callers must
   * resolve it from the authenticated principal, never from a request body.
   * When set, the account's status and maxAgents quota are enforced
   * race-safely inside the creation transaction.
   */
  accountId?: string;
  /**
   * Agent owner (PAI-1.2). Service-level input only — callers must resolve it
   * from the authenticated principal, never from a request body. createAgent()
   * trims and lower-cases it; blank is treated as absent.
   */
  ownerEmail?: string;
  /**
   * ATP-2.2: true opts the new agent out of the agent template entirely — it
   * gets only the built-in specialty defaults and no later template writes.
   */
  templateDetached?: boolean;
  /**
   * ATP-2.2: explicit env values from the provisioning request. They override
   * the template per key and are written source=custom, so later reconciles
   * never touch them.
   */
  env?: Record<string, string>;
  /**
   * Who is creating the agent, for member emails that have no AccountMember
   * yet (ensureAccountMember). Service-level input only, resolved from the
   * authenticated principal. Absent: such emails fail instead of being created.
   */
  memberCreator?: MemberCreator;
  /**
   * How the new agent signs in to its model (model-sign-in.ts), with what that
   * method needs. Omitted: the template's method, else none.
   */
  modelSignIn?: string;
  /** The pasted credential of `modelSignIn`. */
  modelSignInValue?: string;
  /** Gateway address. */
  modelSignInBaseUrl?: string;
  /** An account secret to sign in with instead of a pasted value. */
  modelSignInSecretId?: string;
  /**
   * The caller is an admin or the owner of the account. Service-level input
   * only, resolved from the authenticated principal.
   */
  mayUseAccountSecrets?: boolean;
}

// Deliberately simple: one @, no whitespace, a dotted domain. Enough to keep
// a non-email admin key name out of the ownerEmail column.
const OWNER_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Resolve the agent owner for the JSON API (PAI-1.2): the session user's
 * email when present; otherwise the bearer caller's name, but only if it is
 * itself a valid email address (an admin API key named like one). Anything
 * else — a plain key name or an agent id — yields undefined so a non-email
 * never lands in the email column. Always lower-cased.
 */
export function resolveOwnerEmail(
  callerEmail: string | undefined,
  caller: { name: string } | undefined,
): string | undefined {
  const fromSession = callerEmail?.trim().toLowerCase();
  if (fromSession) return fromSession;
  const name = caller?.name.trim().toLowerCase();
  return name && OWNER_EMAIL_RE.test(name) ? name : undefined;
}

/**
 * Error codes matching the `?error=` query-param values the pre-APA-1.1
 * inline handler redirected with — preserved 1:1 so createAgent() is a
 * drop-in replacement: admin-ui.ts maps `errorCode` straight into the
 * redirect URL (`/admin/agents/new?error=${errorCode}`).
 */
type CreateAgentErrorCode =
  | "missing_fields"
  | "invalid_type"
  | "provisioning_disabled"
  | "seed_failed"
  | "invalid_repo_format"
  | "repo_name_collision"
  | "invalid_author_allowlist_format"
  | "provision_failed"
  | "quota_exceeded"
  | "account_inactive"
  | "account_required"
  | "member_account_unresolved"
  | "member_not_permitted"
  | "invalid_agent_runtime"
  | "invalid_model_sign_in"
  | typeof ANTHROPIC_CREDENTIALS_BLOCKED_CODE;

type CreateAgentResult =
  | { ok: true; agent: AgentDetail; restrictSlackToMembers: boolean }
  | { ok: false; errorCode: CreateAgentErrorCode; errorMessage?: string };

/**
 * Returns a message naming both repos of the first same-basename collision
 * (different owners) in `repos`, or null when there is none. `repos/<name>`
 * is keyed by basename alone, so such repos would share one clone folder.
 */
export function describeRepoNameCollision(repos: string[]): string | null {
  const [collision] = findRepoNameCollisions(repos);
  if (!collision) return null;
  return `repos ${collision.collidesWith} and ${collision.repo} share the same name — repos/<name> clones would collide`;
}

/**
 * Injected service dependencies for createAgent() — the same instances
 * admin-ui.ts already constructs/receives via AdminUIDeps, narrowed to just
 * the methods this function calls.
 */
/** The template engine createAgent() uses; resolveSettings is optional (additive). */
export interface TemplateReconcileDep {
  reconcile: AgentTemplateReconcileService["reconcile"];
  resolveSettings?: AgentTemplateReconcileService["resolveSettings"];
  /** The runtime the template's env gives a new agent. */
  resolveRuntime?: AgentTemplateReconcileService["resolveRuntime"];
  /** CFGUX-8.4: the template's repos a new agent gets. */
  resolveRepos?: AgentTemplateReconcileService["resolveRepos"];
  /** CFGUX-10.2: the template's default members a new agent gets. */
  resolveMembers?: AgentTemplateReconcileService["resolveMembers"];
  resolveProvisioningSettings?: AgentTemplateReconcileService["resolveProvisioningSettings"];
  resolveMerged?: AgentTemplateReconcileService["resolveMerged"];
  /** Config-ux 6.2: the no-write preview behind the Sync with template page. */
  preview?: AgentTemplateReconcileService["preview"];
  /** Config-ux 6.2: the one-off sync a confirmed preview runs. */
  sync?: AgentTemplateReconcileService["sync"];
}

export interface CreateAgentDeps {
  agentService: Pick<
    AgentService,
    "create" | "delete" | "updateFields" | "runTransaction"
  >;
  agentToolService: Pick<AgentToolService, "add">;
  agentPluginService: Pick<AgentPluginService, "add">;
  agentMemberService: Pick<AgentMemberService, "add">;
  agentEnvService: Pick<AgentEnvService, "patch">;
  agentCronJobService: Pick<AgentCronJobService, "reconcileSystemCrons">;
  provisioner: Pick<
    AgentProvisioner,
    "canProvision" | "provision" | "provisionWithServices"
  >;
  specialtyRegistry: Pick<
    SpecialtyTypeResolver,
    "tryGetType" | "hasExtensionType"
  >;
  /** Extension-supplied tools/plugins, consulted before the type's tools floor. */
  specialtyDefaults?: SpecialtyDefaultsResolver;
  /** WIF-2.1: Anthropic federation is enabled; defaults to false. */
  anthropicFederationEnabled?: boolean;
  /**
   * ATP-2.2: seeds the resolved agent template (specialty defaults plus the
   * deployment/account layers) inside the create transaction. Optional
   * (additive); absent, or for a detached agent, the built-in specialty
   * defaults are copied directly.
   */
  templateReconcile?: TemplateReconcileDep;
  /**
   * Mints the agent's tools-kind token and stores it in the env bundle.
   * Optional (additive); a failure is logged and never fails creation
   * (startup and POST /agents/reconcile backfill).
   */
  toolsTokenService?: ToolsTokenEnsurer;
  /**
   * Stores a `GH_TOKEN` given in `env` in the runtime credential record, where
   * the runtime reads it. Optional (additive).
   */
  agentRuntimeCredentialService?: Pick<
    AgentRuntimeCredentialService,
    "set" | "delete"
  >;
  /** Saves `modelSignIn`; without it a request that names a method fails. */
  modelSignInService?: Pick<ModelSignInService, "save">;
  /**
   * Re-reads the agent once its sign-in is saved, so the returned record shows
   * it. Optional (additive); absent, the record from before the save returns.
   */
  getAgentDetail?: AgentService["getDetail"];
}

/**
 * Parses a textarea's newline-separated lines into a trimmed, non-empty
 * list — optionally lower-cased and/or deduped. Mirrors the ad-hoc parsing
 * the pre-APA-1.1 inline handler did separately for each of
 * repos/authorAllowlist/patchAuthorAllowlist/memberEmails (repos was never
 * deduped; the other three were).
 */
function parseLines(
  raw: string,
  opts: { lower?: boolean; dedup?: boolean } = {},
): string[] {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => (opts.lower ? l.trim().toLowerCase() : l.trim()))
    .filter((l) => l.length > 0);
  return opts.dedup ? [...new Set(lines)] : lines;
}

/**
 * Locks the account row (SELECT ... FOR UPDATE) so concurrent creates for the
 * same account serialize, then checks it is active and under its maxAgents
 * quota. Returns the failing error code, or null when a slot is available.
 * The lock is held until the surrounding transaction commits, so the count
 * below cannot be invalidated by a concurrent create.
 */
async function checkAccountQuota(
  tx: PrismaTransactionClient,
  accountId: string,
  opts: { enforceQuota?: boolean } = {},
): Promise<"account_inactive" | "quota_exceeded" | null> {
  const rows = await tx.$queryRaw<{ status: string; maxAgents: number }[]>`
    SELECT "status", "maxAgents" FROM "Account" WHERE "id" = ${accountId} FOR UPDATE`;
  const account = rows[0];
  if (!account) return "account_inactive";
  if (account.status !== "active") return "account_inactive";
  // Platform admins are not limited by the per-account agent count.
  if (opts.enforceQuota === false) return null;
  const count = await tx.agent.count({ where: { accountId } });
  return count >= account.maxAgents ? "quota_exceeded" : null;
}

/** Shown when an agent is created without an account and none could be inferred. */
export const ACCOUNT_REQUIRED_MESSAGE: string =
  "An account is required. Choose the account for this agent.";

/** Thrown inside the create transaction so a member failure rolls everything back. */
class MemberEnsureFailure extends Error {
  constructor(
    public readonly failure: Extract<EnsureAccountMemberResult, { ok: false }>,
  ) {
    super(failure.message);
  }
}

/** Discriminated outcome of the transactional portion of createAgent(). */
type CreateAgentTxOutcome =
  | { ok: true; agent: AgentDetail; seededEnvKeys: Set<string> }
  | { ok: false; errorCode: CreateAgentErrorCode; errorMessage?: string };

/**
 * Thrown for a rejection after the create transaction has written (the agent
 * row, template members' AccountMember rows), so the whole transaction rolls
 * back instead of committing those writes alongside the rejection.
 */
class CreateTxRejected extends Error {
  constructor(
    public readonly outcome: Extract<CreateAgentTxOutcome, { ok: false }>,
  ) {
    super(outcome.errorCode);
  }
}

/**
 * Atomically create an agent: validate name/specialty, create the Agent row,
 * seed AgentTool/AgentPlugin from the resolved type, attach
 * repos/allowlists/members, patch Claude credentials, provision Kubernetes
 * resources when requested, and best-effort reconcile system crons.
 *
 * Extracted from admin-ui.ts's POST /admin/agents form handler (APA-1.1) so
 * there is exactly one implementation of agent creation.
 *
 * All DB-writing steps — create, tool/plugin seeding, and attaching
 * repos/allowlists/members — run inside a single interactive Prisma
 * transaction via `agentService.runTransaction()`. A mid-sequence failure
 * (seeding throws, or a repo/allowlist fails format validation) is handled
 * by an explicit compensating `agentService.delete()` call *inside that same
 * transaction*, followed by a `CreateTxRejected` throw that rolls the whole
 * transaction back (including AccountMember rows created for template
 * members), so external readers never observe the agent in a half-seeded
 * state and zero rows persist. This preserves the pre-APA-1.1
 * behavior of explicitly calling delete() on failure (observable by
 * callers/tests that inject their own AgentService) while still giving the
 * whole sequence true single-transaction atomicity.
 *
 * Kubernetes provisioning is an external side effect that cannot join that
 * transaction: it runs after the transaction has already committed, and on
 * failure the just-created Agent row is explicitly deleted as a separate
 * statement — matching the pre-APA-1.1 delete-on-failure behavior exactly.
 *
 * reconcileSystemCrons() runs last and is best-effort/non-blocking —
 * failures are logged, never surfaced as an error (mirrors the same call at
 * agent boot, agent/src/index.ts).
 */
export async function createAgent(
  deps: CreateAgentDeps,
  input: CreateAgentFormInput,
): Promise<CreateAgentResult> {
  const name = input.name;
  if (!name) {
    return { ok: false, errorCode: "missing_fields" };
  }

  // Resolve the requested type BEFORE creating any row — an unknown/missing
  // type must fail with zero rows created. The resolved type is
  // captured (not discarded) so its tools can be seeded below.
  const specialty = input.specialty;
  const type = specialty
    ? deps.specialtyRegistry.tryGetType(specialty)
    : undefined;
  const extensionDefaults = specialty
    ? deps.specialtyDefaults?.(specialty)
    : undefined;
  if (
    !specialty ||
    (!type &&
      !extensionDefaults &&
      !deps.specialtyRegistry.hasExtensionType?.(specialty))
  ) {
    return { ok: false, errorCode: "invalid_type" };
  }

  // Absent/unrecognized runtime means self-hosted — the historical behavior
  // of this form.
  const inCluster = input.runtime === "in-cluster";
  // Same "validate before creating any row" rule as the type check above: a
  // no-op provisioner would let provision() succeed while creating nothing,
  // leaving an agent row with no workload behind it.
  if (inCluster && !deps.provisioner.canProvision) {
    return { ok: false, errorCode: "provisioning_disabled" };
  }

  if (
    input.agentRuntime !== undefined &&
    !AGENT_RUNTIMES.includes(input.agentRuntime)
  ) {
    return {
      ok: false,
      errorCode: "invalid_agent_runtime",
      errorMessage: `agentRuntime must be one of: ${AGENT_RUNTIMES.join(", ")}`,
    };
  }

  // The sign-in choice is checked before any row is created.
  const signInInput =
    input.modelSignIn === undefined
      ? undefined
      : {
          method: input.modelSignIn,
          value: input.modelSignInValue,
          baseUrl: input.modelSignInBaseUrl,
          secretId: input.modelSignInSecretId,
        };
  let signInRuntime: string | null = null;
  if (signInInput) {
    let problem: string | null;
    try {
      const { definition, secretId } = checkModelSignInInput(signInInput);
      signInRuntime = definition.runtime;
      problem = modelSignInUnfit(definition.id, {
        runtime: signInRuntime ?? input.agentRuntime ?? "claude",
        selfHosted: !inCluster,
        federated: Boolean(deps.anthropicFederationEnabled) && inCluster,
      });
      if (!problem && secretId && !input.mayUseAccountSecrets) {
        problem =
          "Only the account owner or an admin can use an account secret to sign in.";
      }
      if (!problem && !deps.modelSignInService) {
        problem = "Model sign-in cannot be saved on this deployment.";
      }
    } catch (err) {
      if (!(err instanceof UnprocessableEntityError)) throw err;
      problem = err.message;
    }
    if (problem) {
      return {
        ok: false,
        errorCode: "invalid_model_sign_in",
        errorMessage: problem,
      };
    }
  }
  const agentRuntime = signInRuntime ?? input.agentRuntime;
  // A credential given with the request chooses for itself: a template's
  // method must not leave it out.
  const hasRequestCredential = Boolean(
    input.claudeCodeOauthToken ||
      input.anthropicApiKey ||
      input.codexApiKey ||
      Object.keys(input.env ?? {}).some((k) =>
        MODEL_CREDENTIAL_ENV_NAMES.includes(k),
      ),
  );

  // WIF-2.1: federated (in-cluster) agents must never carry Anthropic
  // credentials — reject before any row is created.
  if (
    deps.anthropicFederationEnabled &&
    inCluster &&
    (input.claudeCodeOauthToken ||
      input.anthropicApiKey ||
      anthropicCredentialKeysIn(Object.keys(input.env ?? {})).length > 0)
  ) {
    return {
      ok: false,
      errorCode: ANTHROPIC_CREDENTIALS_BLOCKED_CODE,
      errorMessage: `${ANTHROPIC_CREDENTIALS_BLOCKED_CODE}: Claude credentials cannot be set on an agent that uses Anthropic workload identity federation`,
    };
  }

  // An explicit value on the request wins; otherwise the template's `setting`
  // supplies it (resolved in the create transaction, never for a detached
  // agent), else false.
  const explicitRestrictSlack =
    input.restrictSlackToMembersRaw === undefined
      ? undefined
      : input.restrictSlackToMembersRaw === "true";
  let restrictSlackToMembers = explicitRestrictSlack ?? false;
  // Same precedence for the other template-settable policy fields: an explicit
  // value wins, else the template's setting, else the column default (left
  // unset).
  const policy: Record<string, unknown> = {
    ...(input.reviewOnRequest !== undefined
      ? { reviewOnRequest: input.reviewOnRequest }
      : {}),
    ...(input.reviewRetentionDays !== undefined
      ? { reviewRetentionDays: input.reviewRetentionDays }
      : {}),
    // An explicit allowlist on the request wins over the template's list; it is
    // attached (and validated) below.
    ...(input.authorAllowlistRaw
      ? {
          reviewAuthorAllowlist: parseLines(input.authorAllowlistRaw, {
            dedup: true,
          }),
        }
      : {}),
    ...(input.patchAuthorAllowlistRaw
      ? {
          patchAuthorAllowlist: parseLines(input.patchAuthorAllowlistRaw, {
            dedup: true,
          }),
        }
      : {}),
  };
  // Template values this create actually seeded, recorded as last applied.
  let templateApplied: Record<string, unknown> | undefined;
  const ownerEmail = input.ownerEmail?.trim().toLowerCase() || undefined;

  let txResult: CreateAgentTxOutcome;
  try {
    txResult = await deps.agentService.runTransaction<CreateAgentTxOutcome>(
      async (tx) => {
        // Quota enforcement must precede the create so a rejected request
        // writes nothing. Skipped when tx is undefined (admin-ui.ts test
        // doubles without runTransaction pass no real transaction).
        // Every new agent carries an account: a platform admin who names
        // none gets the only account, or must choose one when there are
        // several (or none exist). No account resolved is a rejection.
        let accountId = input.accountId;
        if (
          accountId === undefined &&
          tx &&
          input.memberCreator?.platformAdmin
        ) {
          const accounts = await tx.account.findMany({
            select: { id: true },
            take: 2,
          });
          if (accounts.length === 1) {
            accountId = (accounts[0] as { id: string }).id;
          }
        }
        if (accountId === undefined) {
          return {
            ok: false,
            errorCode: "account_required",
            errorMessage: ACCOUNT_REQUIRED_MESSAGE,
          };
        }
        if (tx) {
          const denied = await checkAccountQuota(tx, accountId, {
            enforceQuota: input.memberCreator?.platformAdmin !== true,
          });
          if (denied) return { ok: false, errorCode: denied };
        }

        // CFGUX-8.4: the template's repos join the explicit ones (explicit wins
        // a folder-name collision) and are recorded as last applied.
        const explicitRepos = input.reposRaw ? parseLines(input.reposRaw) : [];
        const templateRepos: string[] = [];
        if (!input.templateDetached && deps.templateReconcile?.resolveRepos) {
          const wanted = await deps.templateReconcile.resolveRepos(
            { accountId, specialty },
            tx,
          );
          const onAgent = [...explicitRepos.filter(isOrgRepo)];
          for (const repo of wanted) {
            if (onAgent.includes(repo)) {
              templateRepos.push(repo);
            } else if (!repoNameCollides(repo, onAgent)) {
              onAgent.push(repo);
              templateRepos.push(repo);
            }
          }
          if (templateRepos.length > 0) {
            templateApplied = {
              ...(templateApplied ?? {}),
              [TEMPLATE_REPOS_RECORD_KEY]: templateRepos,
            };
          }
        }

        // CFGUX-10.2: the template's members go through the same account
        // membership and permission rules as an explicit email. One that
        // cannot be added is skipped (never fails the create) and left out of
        // the applied record, so Sync reports it as a conflict.
        const templateMembers: string[] = [];
        if (!input.templateDetached && deps.templateReconcile?.resolveMembers) {
          const wanted = await deps.templateReconcile.resolveMembers(
            { accountId, specialty },
            tx,
          );
          for (const email of wanted) {
            if (tx) {
              const ensured = await ensureAccountMember(tx, {
                email,
                agentAccountId: accountId,
                ...(input.memberCreator
                  ? { creator: input.memberCreator }
                  : {}),
              });
              if (!ensured.ok) continue;
            }
            templateMembers.push(email);
          }
          if (templateMembers.length > 0) {
            templateApplied = {
              ...(templateApplied ?? {}),
              [TEMPLATE_MEMBERS_RECORD_KEY]: templateMembers,
            };
          }
        }

        if (
          !input.templateDetached &&
          deps.templateReconcile?.resolveSettings
        ) {
          const settings = await deps.templateReconcile.resolveSettings(
            { accountId, specialty },
            tx,
          );
          // The runtime the agent will have: a request writes its runtime only
          // for codex, so otherwise a template's env row decides.
          let effectiveRuntime = agentRuntime ?? "claude";
          if (
            settings.modelSignIn !== undefined &&
            effectiveRuntime !== "codex"
          ) {
            effectiveRuntime =
              input.env?.[RUNTIME_ENV_KEY] ||
              (await deps.templateReconcile.resolveRuntime?.(
                { accountId, specialty },
                tx,
              )) ||
              "claude";
          }
          const applied: Record<string, unknown> = {};
          if (
            explicitRestrictSlack === undefined &&
            typeof settings.restrictSlackToMembers === "boolean"
          ) {
            restrictSlackToMembers = settings.restrictSlackToMembers;
            applied.restrictSlackToMembers = settings.restrictSlackToMembers;
          }
          for (const [key, value] of Object.entries(settings)) {
            if (key === "restrictSlackToMembers" || policy[key] !== undefined) {
              continue;
            }
            if (
              key === "modelSignIn" &&
              (signInInput ||
                hasRequestCredential ||
                !templateSignInFits(value, {
                  runtime: effectiveRuntime,
                  selfHosted: !inCluster,
                  federated:
                    Boolean(deps.anthropicFederationEnabled) && inCluster,
                }))
            ) {
              continue;
            }
            policy[key] = value;
            applied[key] = value;
          }
          if (Object.keys(applied).length > 0) {
            templateApplied = { ...(templateApplied ?? {}), ...applied };
          }
        }

        const agent = await deps.agentService.create(
          {
            name,
            selfHosted: !inCluster,
            specialty,
            restrictSlackToMembers,
            ...(policy as Partial<CreateAgentInput>),
            accountId,
            ...(ownerEmail !== undefined ? { ownerEmail } : {}),
            ...(templateApplied ? { templateApplied } : {}),
            ...(input.templateDetached ? { templateDetached: true } : {}),
          },
          tx,
        );

        // Seed AgentTool/AgentPlugin rows from the extension's defaults, else
        // the type's tools floor. Roll the agent row back on any seeding
        // failure so a retry with the same name doesn't collide with a
        // half-seeded agent. Members/repos have their own dedicated handling
        // below.
        //
        // ATP-2.2: an attached agent takes the resolved template (specialty
        // defaults + deployment/account layers) from the reconcile engine in
        // this same transaction; a detached agent (or a deployment without the
        // engine) gets the built-in specialty defaults copied directly.
        const seededEnvKeys = new Set<string>();
        try {
          if (deps.templateReconcile && !input.templateDetached) {
            await deps.templateReconcile.reconcile(agent.id, tx);
            if (tx) {
              const rows = await tx.agentEnv.findMany({
                where: { agentId: agent.id },
                select: { key: true },
              });
              for (const r of rows) seededEnvKeys.add(r.key);
            }
          } else {
            for (const pattern of extensionDefaults?.tools ??
              type?.tools ??
              []) {
              await deps.agentToolService.add(agent.id, pattern, tx);
            }
            for (const pluginName of resolveDefaultPlugins(
              extensionDefaults?.plugins,
            )) {
              await deps.agentPluginService.add(
                agent.id,
                pluginName,
                undefined,
                tx,
              );
            }
          }
        } catch (err) {
          console.error(
            "[agents] createAgent: tool/plugin seeding failed, rolling back:",
            err,
          );
          await deps.agentService.delete(agent.id, tx).catch((cleanupErr) => {
            console.error(
              "[agents] createAgent: failed to roll back agent after seeding error:",
              cleanupErr,
            );
          });
          throw new CreateTxRejected({ ok: false, errorCode: "seed_failed" });
        }

        // Attach repos if provided.
        if (input.reposRaw || templateRepos.length > 0) {
          const repos = [
            ...explicitRepos,
            ...templateRepos.filter((r) => !explicitRepos.includes(r)),
          ];
          const invalid = repos.filter((r) => !isOrgRepo(r));
          if (invalid.length > 0) {
            await deps.agentService.delete(agent.id, tx);
            throw new CreateTxRejected({
              ok: false,
              errorCode: "invalid_repo_format",
            });
          }
          const collision = describeRepoNameCollision(repos);
          if (collision) {
            await deps.agentService.delete(agent.id, tx);
            throw new CreateTxRejected({
              ok: false,
              errorCode: "repo_name_collision",
              errorMessage: collision,
            });
          }
          if (repos.length > 0) {
            await deps.agentService.updateFields(agent.id, { repos }, tx);
          }
        }

        // Attach authorAllowlist if provided.
        if (input.authorAllowlistRaw) {
          const authorAllowlist = parseLines(input.authorAllowlistRaw, {
            dedup: true,
          });
          const invalid = authorAllowlist.filter((l) => !isGithubLogin(l));
          if (invalid.length > 0) {
            await deps.agentService.delete(agent.id, tx);
            throw new CreateTxRejected({
              ok: false,
              errorCode: "invalid_author_allowlist_format",
            });
          }
          if (authorAllowlist.length > 0) {
            await deps.agentService.updateFields(
              agent.id,
              { reviewAuthorAllowlist: authorAllowlist },
              tx,
            );
          }
        }

        // Attach patchAuthorAllowlist if provided.
        if (input.patchAuthorAllowlistRaw) {
          const patchAuthorAllowlist = parseLines(
            input.patchAuthorAllowlistRaw,
            {
              dedup: true,
            },
          );
          const invalid = patchAuthorAllowlist.filter((l) => !isGithubLogin(l));
          if (invalid.length > 0) {
            await deps.agentService.delete(agent.id, tx);
            throw new CreateTxRejected({
              ok: false,
              errorCode: "invalid_author_allowlist_format",
            });
          }
          if (patchAuthorAllowlist.length > 0) {
            await deps.agentService.updateFields(
              agent.id,
              { patchAuthorAllowlist },
              tx,
            );
          }
        }

        // Attach member emails if provided. Each email first gets an
        // AccountMember (ensureAccountMember: reused if present, else created
        // under the account rule when the creator may). A failure throws so the
        // whole transaction, agent and any records created for earlier emails
        // included, rolls back. No format validation (mirrors the single-add
        // route); a duplicate add is ignored.
        if (input.memberEmailsRaw) {
          const memberEmails = parseLines(input.memberEmailsRaw, {
            lower: true,
            dedup: true,
          });
          for (const email of memberEmails) {
            if (tx) {
              const ensured = await ensureAccountMember(tx, {
                email,
                agentAccountId: accountId,
                ...(input.memberCreator
                  ? { creator: input.memberCreator }
                  : {}),
              });
              if (!ensured.ok) throw new MemberEnsureFailure(ensured);
            }
            try {
              await deps.agentMemberService.add(agent.id, email, tx);
            } catch {
              // unique constraint violation — already a member, ignore
            }
          }
        }

        // CFGUX-10.2: attach the template's members (already ensured above).
        const explicitMembers = new Set(
          input.memberEmailsRaw
            ? parseLines(input.memberEmailsRaw, { lower: true, dedup: true })
            : [],
        );
        for (const email of templateMembers) {
          if (explicitMembers.has(email)) continue;
          try {
            await deps.agentMemberService.add(agent.id, email, tx);
          } catch {
            // unique constraint violation or no account member: ignore
          }
        }

        return { ok: true, agent, seededEnvKeys };
      },
    );
  } catch (err) {
    if (err instanceof CreateTxRejected) {
      return {
        ok: false,
        errorCode: err.outcome.errorCode,
        errorMessage: err.outcome.errorMessage,
      };
    }
    if (err instanceof MemberEnsureFailure) {
      return {
        ok: false,
        errorCode:
          err.failure.code === "not_permitted"
            ? "member_not_permitted"
            : "member_account_unresolved",
        errorMessage: err.failure.message,
      };
    }
    throw err;
  }

  if (!txResult.ok) {
    return {
      ok: false,
      errorCode: txResult.errorCode,
      errorMessage: txResult.errorMessage,
    };
  }
  let agent = txResult.agent;

  // Store the Claude credentials before provisioning so the pod comes up
  // with them already in its env bundle rather than failing its first turn.
  // Deliberately outside the transaction above (AgentEnvService.patch runs
  // its own internal transaction) and not rolled back on failure, matching
  // pre-APA-1.1 behavior: an uncaught error here propagates to the caller,
  // leaving the already-committed agent row in place.
  // Non-secret defaults (e.g. ANTHROPIC_MODEL) are seeded alongside so they
  // show up in the agent's env view; the secret credentials below are
  // operator-supplied only and never defaulted.
  // A template env value for the same key replaces the built-in default;
  // explicit credentials below are written custom and always win.
  const initialEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(DEFAULT_AGENT_ENV)) {
    if (!txResult.seededEnvKeys.has(key)) initialEnv[key] = value;
  }
  Object.assign(initialEnv, input.env);
  if (input.claudeCodeOauthToken) {
    initialEnv.CLAUDE_CODE_OAUTH_TOKEN = input.claudeCodeOauthToken;
  }
  if (input.anthropicApiKey) {
    initialEnv.ANTHROPIC_API_KEY = input.anthropicApiKey;
  }
  if (agentRuntime === "codex") {
    initialEnv[RUNTIME_ENV_KEY] = "codex";
    delete initialEnv.ANTHROPIC_MODEL;
    if (input.codexModel) initialEnv[CODEX_MODEL_ENV_KEY] = input.codexModel;
    if (input.codexApiKey)
      initialEnv[CODEX_API_KEY_ENV_KEY] = input.codexApiKey;
  }
  await deps.agentEnvService.patch(
    agent.id,
    initialEnv,
    new Set(allSecretEnvVars()),
  );
  if (input.env?.GH_TOKEN) {
    await mirrorEnvWriteToRuntimeCredentials(
      deps.agentRuntimeCredentialService,
      agent.id,
      { set: { GH_TOKEN: input.env.GH_TOKEN } },
    );
  }
  // Before provisioning, like the credentials above. A choice that cannot be
  // saved removes the new agent rather than leaving it half made.
  if (signInInput && deps.modelSignInService) {
    try {
      await deps.modelSignInService.save(agent.id, signInInput, {
        mayUseAccountSecrets: input.mayUseAccountSecrets ?? false,
      });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      await deps.agentService.delete(agent.id);
      return {
        ok: false,
        errorCode: "invalid_model_sign_in",
        errorMessage: err.message,
      };
    }
    // The save changed the stored method and what is still missing.
    agent = (await deps.getAgentDetail?.(agent.id)) ?? agent;
  }

  if (deps.toolsTokenService) {
    try {
      await deps.toolsTokenService.ensureToolsToken(agent.id);
    } catch (err) {
      console.error(
        `[agents] createAgent: failed to mint tools token for agent ${agent.id} (non-fatal):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (inCluster) {
    // Kubernetes provisioning is an external side effect that cannot join
    // the DB transaction above — it runs after that transaction has already
    // committed. Roll the row back explicitly on failure so a retry with the
    // same name doesn't collide with a half-created agent.
    try {
      const provisionOpts = {
        slug: agent.name,
        accountId: agent.accountId,
        specialty: agent.specialty,
      };
      // CFGUX-8.6: template-seeded services are stored on the row above;
      // provision them with the agent, as POST /agents/{id}/provision does.
      if (agent.services != null && deps.provisioner.provisionWithServices) {
        await deps.provisioner.provisionWithServices(agent.id, {
          ...provisionOpts,
          services: normalizeStoredServices(agent.services),
        });
      } else {
        await deps.provisioner.provision(agent.id, provisionOpts);
      }
    } catch (err) {
      console.error(
        "[agents] createAgent: provisioning failed, rolling back:",
        err,
      );
      await deps.agentService.delete(agent.id).catch((cleanupErr) => {
        console.error(
          "[agents] createAgent: failed to roll back agent after provision error:",
          cleanupErr,
        );
      });
      return { ok: false, errorCode: "provision_failed" };
    }
  }

  // Best-effort, mirroring the same call at agent boot (agent/src/index.ts).
  // reconcileSystemCrons is a full three-pass reconcile, so a second run is a
  // no-op — and failing here would strand the operator next to a live agent.
  try {
    await deps.agentCronJobService.reconcileSystemCrons(agent.id);
  } catch (err) {
    console.error(
      "[agents] createAgent: failed to seed system crons (non-fatal):",
      err,
    );
  }

  return { ok: true, agent, restrictSlackToMembers };
}
