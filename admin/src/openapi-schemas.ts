/**
 * admin/src/openapi-schemas.ts
 * Zod schemas for the admin API — entity types, request bodies, and common
 * error shapes. Imported by route migrations (OAS-2.1, OAS-2.2).
 *
 * Import z from "@hono/zod-openapi" so .openapi() metadata is available.
 */

import { AGENT_CONDITION_TYPES } from "@app-vitals/agent-lib/agent-condition-types";
import { isGithubLogin } from "@app-vitals/agent-lib/github-login";
import { isOrgRepo } from "@app-vitals/agent-lib/org-repo";
import { z } from "@hono/zod-openapi";
import { AGENT_TEMPLATE_ITEM_KINDS } from "./agent-template-items.ts";

/** Retention bounds for `reviewRetentionDays` (0 keeps review files forever). */
const REVIEW_RETENTION_DAYS_MAX = 3650;

/** Whether a review is started when one is requested; default true. */
const reviewOnRequestField = z.boolean().optional().openapi({ example: true });

/** Days review files are kept; integer 0..3650, 0 keeps them forever; default 30. */
const reviewRetentionDaysField = z
  .number()
  .int()
  .min(0)
  .max(REVIEW_RETENTION_DAYS_MAX)
  .optional()
  .openapi({ example: 30 });

// ─── Common ───────────────────────────────────────────────────────────────────

export const ErrorSchema = z
  .object({
    error: z.string().openapi({ example: "not found" }),
  })
  .openapi("Error");

export type ErrorResponse = z.infer<typeof ErrorSchema>;

export const OkSchema = z
  .object({
    ok: z.literal(true),
  })
  .openapi("Ok");

// ─── Agent ────────────────────────────────────────────────────────────────────

/** Minimal Agent shape for list endpoints (GET /agents). */
export const AgentSummarySchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    name: z.string().openapi({ example: "Bodhi" }),
    selfHosted: z.boolean().openapi({ example: false }),
    specialty: z.string().openapi({ example: "specialist" }),
  })
  .openapi("AgentSummary");

/** AENV-2.3: a rejected services save (superset of ErrorSchema). */
export const ServicesRejectionSchema = z
  .object({
    error: z.string().openapi({ example: "not found" }),
    code: z.string().optional().openapi({ example: "image_not_allowlisted" }),
    image: z.string().optional().openapi({ example: "postgres:16" }),
    action: z
      .object({
        type: z.literal("add_to_allowlist"),
        image: z.string(),
      })
      .optional(),
    errors: z
      .array(
        z.object({
          code: z.string(),
          service: z.string().optional(),
          key: z.string().optional(),
          message: z.string(),
        }),
      )
      .optional(),
  })
  .openapi("ServicesRejection");

export const PatchAgentBodySchema = z
  .object({
    /**
     * Backfills agent.slackId for agents that completed Slack OAuth before
     * UAP-1.3 shipped (it is otherwise resolved automatically via auth.test
     * right after OAuth completes). Nullable so it can also be explicitly
     * cleared.
     */
    slackId: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "U0AALR8M69X" }),
    selfHosted: z.boolean().optional().openapi({ example: false }),
    /**
     * SAL-1.2: platform-admin only. Must name a known specialty type.
     */
    specialty: z.string().min(1).optional().openapi({ example: "specialist" }),
    repos: z
      .array(
        z.string().refine(isOrgRepo, {
          message: "each repo must be in org/repo format",
        }),
      )
      .optional()
      .openapi({ example: ["my-org/my-repo"] }),
    /**
     * GitHub logins permitted to trigger this agent's review/dev-task work.
     */
    reviewAuthorAllowlist: z
      .array(
        z.string().refine(isGithubLogin, {
          message: "each entry must be a valid GitHub login",
        }),
      )
      .optional()
      .openapi({ example: ["octocat"] }),
    /**
     * GitHub logins permitted to trigger patch runs for this agent.
     * Independent of reviewAuthorAllowlist.
     */
    patchAuthorAllowlist: z
      .array(
        z.string().refine(isGithubLogin, {
          message: "each entry must be a valid GitHub login",
        }),
      )
      .optional()
      .openapi({ example: ["octocat"] }),
    restrictSlackToMembers: z.boolean().optional().openapi({ example: false }),
    /**
     * AENV-2.3: the agent's compose-style services document (YAML text).
     * Validated, and every image must be on the account allowlist (422 with an
     * add-to-allowlist action otherwise). `null` clears the services.
     */
    services: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "services:\n  db:\n    image: postgres:16\n" }),
    /**
     * SSP-5.3: reassign the agent to another account (an agent always has
     * one, so it cannot be cleared). Platform admin only. Does not move
     * historical task-store rows.
     */
    accountId: z.string().min(1).optional().openapi({ example: "acct_123" }),
    /**
     * AENV-1.3: the account image the agent runs, or `null` to unassign.
     * Platform admin only. The image must belong to the agent's account (422).
     */
    imageId: z.string().min(1).nullable().optional().openapi({
      example: "clx3ghi",
      description:
        "Account image to assign; null unassigns. Must belong to the agent's account.",
    }),
    /**
     * COS-49.1: the Kubernetes ServiceAccount the agent's pod runs as
     * (RFC 1123 label). Platform admin only; `null` clears it. Rejected 409
     * unless SHIPWRIGHT_K8S_AGENT_POD_SERVICE_ACCOUNT_ENABLED is on, and 422
     * for agents with a per-agent federated identity.
     */
    podServiceAccountName: z
      .string()
      .max(63)
      .regex(
        /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/,
        "must be an RFC 1123 label (lowercase alphanumerics and '-', start and end alphanumeric)",
      )
      .nullable()
      .optional()
      .openapi({ example: "agent-pod-sa" }),
    /**
     * GHE-2.1: GitHub account whose repo access caps the agent (cap applied
     * later). Platform admin only; `null` clears it. Lower-cased on save;
     * syntax-checked (422) with no GitHub call.
     */
    githubUsername: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "octocat" }),
    /**
     * ATE-1.1: trial expiry timestamp. Nullable so it can also be explicitly
     * cleared. trialExpiryWarnedAt is intentionally NOT part of this schema —
     * it is written internally by ATE-2.1's warning check, not user-editable
     * via this route.
     */
    trialExpiresAt: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .openapi({ example: "2026-12-01T00:00:00.000Z" }),
    /**
     * APM-1.3: the six real agent-policy fields (APM-1.1 DB columns). No
     * extra bounds validation beyond int/boolean — matches the existing
     * looseness of this schema (e.g. no min/max on other numeric fields).
     */
    autoPostReviews: z.boolean().optional().openapi({ example: true }),
    allowSelfReview: z.boolean().optional().openapi({ example: false }),
    minConfidence: z.number().int().optional().openapi({ example: 75 }),
    maxFindings: z.number().int().optional().openapi({ example: 5 }),
    cleanupMergedWorktrees: z.boolean().optional().openapi({ example: true }),
    cleanupAfterDays: z.number().int().optional().openapi({ example: 14 }),
    reviewOnRequest: reviewOnRequestField,
    reviewRetentionDays: reviewRetentionDaysField,
  })
  .openapi("PatchAgentBody");

export const ModelSignInMethodSchema = z
  .enum([
    "claude_subscription",
    "claude_api_key",
    "gateway",
    "codex_api_key",
    "workload_identity",
    "host",
  ])
  .openapi("ModelSignInMethod");

/**
 * POST /agents request body — mirrors createAgent()'s CreateAgentFormInput
 * (admin/src/agents.ts, APA-1.1) field for field: raw, unparsed strings.
 * createAgent() owns all of the parsing (multi-line repo/allowlist/member
 * lists, dedup, format validation), so every optional field here stays a
 * plain string rather than a pre-parsed array — matching exactly what the
 * web UI form at /admin/agents/new submits.
 */
export const CreateAgentBodySchema = z
  .object({
    name: z.string().min(1).openapi({ example: "Bodhi" }),
    specialty: z.string().min(1).openapi({ example: "specialist" }),
    /**
     * "in-cluster" means K8s-provisioned; anything else (including absent)
     * means self-hosted.
     */
    runtime: z.string().optional().openapi({ example: "in-cluster" }),
    /** Newline-separated org/repo list. */
    reposRaw: z.string().optional().openapi({ example: "my-org/my-repo" }),
    /** Newline-separated GitHub logins allowed to trigger review/dev-task work. */
    authorAllowlistRaw: z.string().optional().openapi({ example: "octocat" }),
    /** Newline-separated GitHub logins allowed to trigger patch runs. */
    patchAuthorAllowlistRaw: z
      .string()
      .optional()
      .openapi({ example: "octocat" }),
    /** Newline-separated member emails. */
    memberEmailsRaw: z
      .string()
      .optional()
      .openapi({ example: "dev@example.com" }),
    /** Only the literal string "true" enables restrictSlackToMembers. */
    restrictSlackToMembersRaw: z
      .string()
      .optional()
      .openapi({ example: "true" }),
    claudeCodeOauthToken: z.string().optional(),
    anthropicApiKey: z.string().optional(),
    /**
     * Agent runtime the agent runs on (stored as SHIPWRIGHT_AGENT_RUNTIME).
     * Distinct from `runtime`, the deployment placement. Defaults to `claude`.
     */
    agentRuntime: z.enum(["claude", "codex"]).optional().openapi({
      example: "codex",
    }),
    /** Codex API key (stored encrypted as CODEX_API_KEY, never returned). Used with agentRuntime `codex`. */
    codexApiKey: z.string().optional(),
    /** Codex model (stored as CODEX_MODEL). Used with agentRuntime `codex`. */
    codexModel: z.string().optional(),
    /**
     * How the agent signs in to its model. Omitted: the template's method,
     * else none. `codex_api_key` and the Claude methods set the agent runtime.
     */
    modelSignIn: ModelSignInMethodSchema.optional(),
    /** The pasted credential of `modelSignIn`; format-checked, never returned. */
    modelSignInValue: z.string().optional(),
    /** Gateway address (`gateway` only). */
    modelSignInBaseUrl: z.string().optional(),
    /** An account secret to sign in with instead of a pasted value. */
    modelSignInSecretId: z.string().optional(),
    /**
     * Account for the new agent. Platform admins only: with one account it is
     * used when omitted, with several it must be given. Ignored for account
     * owners, whose agents always go to their own account.
     */
    accountId: z.string().min(1).optional().openapi({ example: "acct_123" }),
    /**
     * Explicit env values. They override the agent template per key and are
     * kept as the agent's own (never overwritten by a template reconcile).
     */
    env: z
      .record(z.string(), z.string())
      .optional()
      .openapi({ example: { ANTHROPIC_MODEL: "claude-opus-4-1" } }),
    /**
     * Opt out of the agent template: the agent gets only the built-in
     * specialty defaults and no later template writes.
     */
    templateDetached: z.boolean().optional().openapi({ example: false }),
    reviewOnRequest: reviewOnRequestField,
    reviewRetentionDays: reviewRetentionDaysField,
  })
  .openapi("CreateAgentBody");

/**
 * DELETE /agents/:id request body. Entirely optional — omit it (or the
 * xoxpToken field) to use the stored Slack config token when one resolves for
 * the agent's account (tokens are per account; nothing is inherited). With neither a pasted nor
 * a stored token, a present Slack app becomes a manual checklist entry instead
 * of a hard failure. A pasted xoxpToken wins over the stored token.
 */
export const DeleteAgentBodySchema = z
  .object({
    xoxpToken: z.string().optional().openapi({ example: "xoxp-user-token" }),
  })
  .openapi("DeleteAgentBody");

/** A single manual operator reminder in DeleteAgentResult.manualStepsRequired. */
const ManualStepSchema = z
  .object({
    key: z.string().openapi({ example: "GH_TOKEN" }),
    message: z.string().openapi({
      example:
        "GH_TOKEN was not automatically revoked — rotate or revoke it manually.",
    }),
  })
  .openapi("ManualStep");

/** A single failed step in DeleteAgentResult.failed. */
const FailedStepSchema = z
  .object({
    step: z.string().openapi({ example: "k8s" }),
    error: z.string().openapi({ example: "k8s API timeout" }),
  })
  .openapi("FailedStep");

/**
 * DELETE /agents/:id response body — the outcome of deleteAgentFully().
 * `agentDeleted: false` means at least one automatable step failed and the
 * Agent row was intentionally preserved for a later retry (see
 * agent-deletion.ts for the full retry/idempotency contract).
 */
export const DeleteAgentResultSchema = z
  .object({
    agentDeleted: z.boolean().openapi({ example: true }),
    completed: z.array(z.string()).openapi({
      example: ["k8s", "task-store-tokens", "chat-service-tokens-and-threads"],
    }),
    failed: z.array(FailedStepSchema),
    manualStepsRequired: z.array(ManualStepSchema),
  })
  .openapi("DeleteAgentResult");

// ─── AgentCronJob ─────────────────────────────────────────────────────────────

export const AgentCronJobSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    schedule: z.string().openapi({ example: "0 9 * * 1-5" }),
    prompt: z.string().openapi({ example: "Run the morning brief." }),
    channel: z.string().nullable().openapi({ example: "C01234567" }),
    user: z.string().nullable().openapi({ example: "U0AALR8M69X" }),
    silent: z.boolean().openapi({ example: false }),
    enabled: z.boolean().openapi({ example: true }),
    preCheck: z
      .string()
      .nullable()
      .openapi({ example: "shipwright:check-dev-task.ts" }),
    name: z.string().nullable().openapi({ example: "morning-brief" }),
    system: z.boolean().openapi({ example: false }),
    parentCronId: z.string().nullable().openapi({ example: null }),
    runRequestedAt: z.string().datetime().nullable().openapi({
      example: null,
      description:
        "Set by POST .../run-now; the runtime honours it once while fresh (15 minutes) and run creation with commandVariant run-now clears it.",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentCronJob");

export type AgentCronJob = z.infer<typeof AgentCronJobSchema>;

export const CreateAgentCronJobBodySchema = z
  .object({
    schedule: z.string().openapi({ example: "0 9 * * 1-5" }),
    prompt: z.string().openapi({ example: "Run the morning brief." }),
    channel: z.string().nullable().optional().openapi({ example: "C01234567" }),
    user: z.string().nullable().optional().openapi({ example: "U0AALR8M69X" }),
    silent: z.boolean().optional().openapi({ example: false }),
    enabled: z.boolean().optional().openapi({ example: true }),
    preCheck: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "shipwright:check-dev-task.ts" }),
    name: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "morning-brief" }),
  })
  .openapi("CreateAgentCronJobBody");

/**
 * PATCH /agents/:id/crons/:cronId body.
 * schedule and prompt must be provided together (content update).
 * enabled and preCheck are orthogonal — each may be sent alone.
 */
export const PatchAgentCronJobBodySchema = z
  .object({
    schedule: z.string().optional().openapi({ example: "0 9 * * 1-5" }),
    prompt: z
      .string()
      .optional()
      .openapi({ example: "Run the morning brief." }),
    channel: z.string().nullable().optional().openapi({ example: "C01234567" }),
    user: z.string().nullable().optional().openapi({ example: "U0AALR8M69X" }),
    silent: z.boolean().optional().openapi({ example: false }),
    preCheck: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "shipwright:check-dev-task.ts" }),
    enabled: z.boolean().optional().openapi({ example: true }),
  })
  .openapi("PatchAgentCronJobBody");

// ─── Model breakdown entry ────────────────────────────────────────────────────

const ModelBreakdownEntrySchema = z
  .object({
    model: z.string().openapi({ example: "claude-sonnet-4-5" }),
    inputTokens: z.number().int().default(0).openapi({ example: 200 }),
    outputTokens: z.number().int().default(0).openapi({ example: 100 }),
    cacheReadTokens: z.number().int().default(0).openapi({ example: 8 }),
    cacheCreationTokens: z.number().int().default(0).openapi({ example: 4 }),
    costUsd: z.number().default(0).openapi({ example: 0.002 }),
  })
  .openapi("ModelBreakdownEntry");

export type ModelBreakdownEntry = z.infer<typeof ModelBreakdownEntrySchema>;

// ─── AgentCronRun ─────────────────────────────────────────────────────────────

const ContextBaselineEntrySchema = z
  .object({
    model: z.string().openapi({ example: "claude-sonnet-4-6" }),
    contextTokens: z.number().int().openapi({ example: 79188 }),
    inputTokens: z.number().int().openapi({ example: 2 }),
    cacheCreationTokens: z.number().int().openapi({ example: 41415 }),
    cacheReadTokens: z.number().int().openapi({ example: 37771 }),
  })
  .openapi("ContextBaselineEntry");

const SkillUsageEntrySchema = z
  .object({
    kind: z.enum(["skill", "agent", "root"]).openapi({ example: "skill" }),
    name: z.string().openapi({ example: "shipwright:task-store" }),
    invocations: z.number().int().openapi({ example: 1 }),
    turns: z.number().int().openapi({ example: 3 }),
    inputTokens: z.number().int().openapi({ example: 12 }),
    outputTokens: z.number().int().openapi({ example: 100 }),
    cacheReadTokens: z.number().int().openapi({ example: 219200 }),
    cacheCreationTokens: z.number().int().openapi({ example: 9300 }),
    invokeContextDelta: z.number().int().nullable().optional().openapi({
      example: 9103,
      description:
        "input + cacheCreation of the first usage-bearing turn after the skill's first invoke — the new context admitted when its body loaded. Null for root/agent rows.",
    }),
    model: z.string().nullable().optional().openapi({
      example: "haiku",
      description:
        "Model an Agent/Task dispatch requested via its `model` input. Null when no dispatch of this subagent type carried one, and for skill/root rows.",
    }),
  })
  .openapi("SkillUsageEntry");

export const AgentCronRunSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    cronId: z.string().openapi({ example: "clx0987654321" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    startedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T08:00:00.000Z" }),
    completedAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ example: "2026-01-01T08:00:05.000Z" }),
    skipped: z.boolean().openapi({ example: false }),
    skipReason: z
      .string()
      .nullable()
      .openapi({ example: "pre-check returned false" }),
    outcome: z.string().nullable().openapi({ example: "success" }),
    error: z.string().nullable().openapi({ example: null }),
    phaseId: z.string().nullable().openapi({
      example: "clx0987654321",
      description:
        "Child AgentCronJob id (FK) of the pipeline phase this run served (dev-task/review/patch/deploy). Null for legacy five-job crons or ticks with no phase attribution.",
    }),
    itemType: z.string().nullable().openapi({
      example: "task",
      description:
        'Work item type this run was dispatched against ("task" | "pr"). Null when the tick had no dispatch (skipped tick, empty queue).',
    }),
    itemId: z.string().nullable().openapi({
      example: "WLS-2.2",
      description:
        'Work item id this run was dispatched against (e.g. "WLS-2.2" or "acme/x#123"). Null when the tick had no dispatch.',
    }),
    commandVariant: z.string().nullable().openapi({
      example: "default",
      description:
        'Slash-command variant this dispatch ran ("default" | "alternate"). Null when the run had no variant attribution.',
    }),
    inputTokens: z.number().int().nullable().openapi({ example: 1234 }),
    outputTokens: z.number().int().nullable().openapi({ example: 567 }),
    cacheReadTokens: z.number().int().nullable().openapi({ example: 89 }),
    cacheCreationTokens: z.number().int().nullable().openapi({ example: 10 }),
    sessionId: z.string().nullable().openapi({
      example: "session-abc-123",
      description:
        "Agent session id this run was executed under. Null for runs with no recorded session.",
    }),
    lastHeartbeatAt: z.string().datetime().nullable().openapi({
      example: "2026-01-01T08:00:03.000Z",
      description:
        "Most recent debounced progress-push (recordProgress()) timestamp, sourced from the agent's injected Clock. Null for runs that never reported progress (short/legacy runs).",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T08:00:00.000Z" }),
    modelBreakdown: z.array(ModelBreakdownEntrySchema).optional(),
    contextBaseline: ContextBaselineEntrySchema.nullable().optional().openapi({
      description:
        "First-turn context baseline (null for resumed sessions and runs from older agent builds).",
    }),
    turns: z.number().int().nullable().optional().openapi({ example: 12 }),
    toolCalls: z.number().int().nullable().optional().openapi({ example: 7 }),
    contextFingerprint: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "abc123def456" }),
    pluginVersion: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "1.363.0" }),
    claudeCodeVersion: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2.1.285" }),
  })
  .openapi("AgentCronRun");

export const CronRunsListSchema = z
  .object({
    items: z.array(AgentCronRunSchema),
    total: z.number().int().openapi({ example: 42 }),
    limit: z.number().int().openapi({ example: 20 }),
    offset: z.number().int().openapi({ example: 0 }),
  })
  .openapi("CronRunsList");

export type CronRunsList = z.infer<typeof CronRunsListSchema>;

export const CreateAgentCronRunBodySchema = z
  .object({
    startedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T08:00:00.000Z" }),
    completedAt: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .openapi({ example: null }),
    skipped: z.boolean().optional().openapi({ example: false }),
    skipReason: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "pre-check returned false" }),
    outcome: z.string().nullable().optional().openapi({ example: "success" }),
    error: z.string().nullable().optional().openapi({ example: null }),
    phaseId: z.string().nullable().optional().openapi({
      example: "clx0987654321",
      description:
        "Child AgentCronJob id (FK) of the pipeline phase this run served (dev-task/review/patch/deploy)",
    }),
    itemType: z.string().nullable().optional().openapi({
      example: "task",
      description:
        'Work item type this run was dispatched against ("task" | "pr")',
    }),
    itemId: z.string().nullable().optional().openapi({
      example: "WLS-2.2",
      description:
        'Work item id this run was dispatched against (e.g. "WLS-2.2" or "acme/x#123")',
    }),
    commandVariant: z.string().nullable().optional().openapi({
      example: "alternate",
      description:
        'Slash-command variant this dispatch ran ("default" | "alternate")',
    }),
  })
  .openapi("CreateAgentCronRunBody");

/**
 * PATCH /agents/:id/crons/:cronId/runs/:runId body.
 * All fields are optional. At least one must be provided (enforced at the handler level).
 */
export const PatchAgentCronRunBodySchema = z
  .object({
    completedAt: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-01T08:05:00.000Z" }),
    outcome: z.string().nullable().optional().openapi({ example: "success" }),
    error: z.string().nullable().optional().openapi({ example: null }),
    skipped: z.boolean().optional().openapi({ example: false }),
    skipReason: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "pre-check returned false" }),
    inputTokens: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 1234 }),
    outputTokens: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 567 }),
    cacheReadTokens: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 89 }),
    cacheCreationTokens: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 10 }),
    sessionId: z.string().nullable().optional().openapi({
      example: "session-abc-123",
      description: "Agent session id this run was executed under.",
    }),
    lastHeartbeatAt: z.string().datetime().nullable().optional().openapi({
      example: "2026-01-01T08:00:03.000Z",
      description:
        "Most recent debounced progress-push (recordProgress()) timestamp, sourced from the agent's injected Clock.",
    }),
    modelBreakdown: z
      .array(ModelBreakdownEntrySchema)
      .optional()
      .openapi({ description: "Per-model token breakdown for this run" }),
    contextBaseline: ContextBaselineEntrySchema.optional().openapi({
      description:
        "First-turn context baseline: usage of the run's first assistant message. contextTokens = input + cacheCreation + cacheRead — the full always-loaded context independent of cache warmth. Omitted for resumed sessions.",
    }),
    turns: z.number().int().nullable().optional().openapi({
      example: 12,
      description: "Distinct usage-bearing assistant turns in the run.",
    }),
    toolCalls: z.number().int().nullable().optional().openapi({
      example: 7,
      description: "Distinct tool_use blocks in the run.",
    }),
    contextFingerprint: z.string().nullable().optional().openapi({
      example: "abc123def456",
      description:
        "sha256[:12] over the workspace's always-loaded markdown (CLAUDE.md, its @imports, no-`paths` rules) + plugin version. Groups runs by what the model was given.",
    }),
    pluginVersion: z.string().nullable().optional().openapi({
      example: "1.363.0",
    }),
    claudeCodeVersion: z.string().nullable().optional().openapi({
      example: "2.1.285",
    }),
    skillUsage: z.array(SkillUsageEntrySchema).optional().openapi({
      description:
        "Per-skill / per-subagent token attribution rows for this run; upserted per [kind, name].",
    }),
  })
  .openapi("PatchAgentCronRunBody");

/** POST /agents/:id/cron-runs/interrupted body. */
export const MarkInterruptedCronRunsBodySchema = z
  .object({
    startedBefore: z.string().datetime().openapi({
      example: "2026-01-01T08:00:00.000Z",
      description:
        "Only runs started before this time are marked (typically the agent's own start time).",
    }),
  })
  .openapi("MarkInterruptedCronRunsBody");

export const InterruptedCronRunSchema = z
  .object({
    id: z.string().openapi({ example: "clx1111111111" }),
    itemType: z.string().nullable().openapi({ example: "task" }),
    itemId: z.string().nullable().openapi({ example: "WLS-2.2" }),
    phaseId: z.string().nullable().openapi({ example: "clx0987654321" }),
    sessionId: z.string().nullable().openapi({ example: "session-abc-123" }),
    startedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T07:00:00.000Z" }),
    lastHeartbeatAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ example: "2026-01-01T07:00:03.000Z" }),
  })
  .openapi("InterruptedCronRun");

export const InterruptedCronRunsSchema = z
  .object({ runs: z.array(InterruptedCronRunSchema) })
  .openapi("InterruptedCronRuns");

export const ListCronRunsQuerySchema = z
  .object({
    limit: z
      .string()
      .optional()
      .transform((v) => (v ? Number.parseInt(v, 10) : 20))
      .openapi({ example: "20" }),
    offset: z
      .string()
      .optional()
      .transform((v) => (v ? Number.parseInt(v, 10) : 0))
      .openapi({ example: "0" }),
    /** Narrow to runs dispatched against this work item (e.g. "WLS-2.2" or "acme/x#123"). */
    itemId: z.string().optional().openapi({ example: "acme/x#123" }),
    /** Narrow to runs dispatched by this phase cron (a child AgentCronJob id). */
    phaseId: z.string().optional().openapi({ example: "clx1234567890" }),
  })
  .openapi("ListCronRunsQuery");

const CronRunLastRunSchema = z
  .object({
    startedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T08:00:00.000Z" }),
    completedAt: z.string().datetime().nullable().openapi({ example: null }),
    skipped: z.boolean().openapi({ example: false }),
    outcome: z.string().nullable().openapi({ example: "success" }),
  })
  .openapi("CronRunLastRun");

const AgentCronJobWithRunSummarySchema = AgentCronJobSchema.extend({
  lastRun: CronRunLastRunSchema.nullable().openapi({ example: null }),
  runCountToday: z.number().int().openapi({ example: 3 }),
}).openapi("AgentCronJobWithRunSummary");

export const CronsWithSummaryWrapperSchema = z
  .object({ crons: z.array(AgentCronJobWithRunSummarySchema) })
  .openapi("CronsWithSummaryWrapper");

// ─── AgentTool ────────────────────────────────────────────────────────────────

export const AgentToolSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    pattern: z.string().openapi({ example: "Read" }),
    enabled: z.boolean().openapi({ example: true }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentTool");

export type AgentTool = z.infer<typeof AgentToolSchema>;

export const CreateAgentToolBodySchema = z
  .object({
    pattern: z.string().min(1).openapi({ example: "Bash" }),
  })
  .openapi("CreateAgentToolBody");

export const PatchAgentToolBodySchema = z
  .object({
    enabled: z.boolean().openapi({ example: false }),
  })
  .openapi("PatchAgentToolBody");

// ─── AgentToken ───────────────────────────────────────────────────────────────

/**
 * Token metadata returned from list/create (never the hash).
 */
export const AgentTokenKindSchema = z
  .enum(["runtime", "tools"])
  .openapi("AgentTokenKind", {
    description:
      "What the token is for: `runtime` (the agent process) or `tools` (the model's own process).",
  });

export const AgentTokenSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    label: z.string().nullable().optional().openapi({ example: "ci-runner" }),
    kind: AgentTokenKindSchema,
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    revokedAt: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .openapi({ example: null }),
  })
  .openapi("AgentToken");

export type AgentToken = z.infer<typeof AgentTokenSchema>;

/**
 * POST /agents/:id/tokens → 201. rawToken is returned once and not stored.
 */
export const CreateAgentTokenResponseSchema = z
  .object({
    token: AgentTokenSchema,
    rawToken: z
      .string()
      .openapi({ example: "swt_v1_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" }),
  })
  .openapi("CreateAgentTokenResponse");

export const CreateAgentTokenBodySchema = z
  .object({
    label: z.string().optional().openapi({ example: "ci-runner" }),
    kind: AgentTokenKindSchema.optional().openapi({
      description: "Token kind; defaults to `runtime`.",
    }),
  })
  .openapi("CreateAgentTokenBody");

// ─── Chat credentials ─────────────────────────────────────────────────────────

/** Strict: an `agentId` (or any other) field is rejected with 400. */
export const CreateChatCredentialBodySchema = z
  .object({
    label: z.string().min(1).openapi({ example: "ask-caller" }),
  })
  .strict()
  .openapi("CreateChatCredentialBody");

export const CreateChatCredentialResponseSchema = z
  .object({
    tokenId: z.string().openapi({ example: "clx0987654321" }),
    rawToken: z.string().openapi({ example: "ct_xxxxxxxxxxxxxxxxxxxxxxxx" }),
    label: z.string().openapi({ example: "ask-caller" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
  })
  .openapi("CreateChatCredentialResponse");

export const ChatCredentialSchema = z
  .object({
    tokenId: z.string().openapi({ example: "clx0987654321" }),
    label: z.string().nullable().openapi({ example: "ask-caller" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
  })
  .openapi("ChatCredential");

export const ChatCredentialsWrapperSchema = z
  .object({ credentials: z.array(ChatCredentialSchema) })
  .openapi("ChatCredentialsWrapper");

// ─── Agent ask (COS-31.1) ─────────────────────────────────────────────────────

export const AgentAskBodySchema = z
  .object({
    from: z.string().min(1).openapi({
      description:
        "Id of the asking agent. An agent key may only ask as itself (`from` must equal its own id).",
      example: "clx0987654321",
    }),
    question: z.string().min(1).max(8000).openapi({
      description:
        "The question, posted as the thread's user message. Never stored or logged by admin.",
      example: "What is the deploy status of acme/web?",
    }),
    waitMs: z.number().int().min(0).max(60000).default(0).openapi({
      description:
        "How long to wait for the reply, polling once per second. 0 (default) returns `pending` immediately.",
      example: 0,
    }),
    depth: z.number().int().default(1).openapi({
      description: "Ask chain depth. Capped at 1: any other value is a 400.",
      example: 1,
    }),
    ttlSeconds: z.number().int().min(60).max(3600).default(600).openapi({
      description:
        "How long the ask stays relevant, in seconds. Recorded on the audit row.",
      example: 600,
    }),
  })
  .openapi("AgentAskBody");

export const CronRunNowResponseSchema = z
  .object({
    requestedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-10-26T12:00:00.000Z" }),
  })
  .openapi("CronRunNowResponse");

export const AgentAskResponseSchema = z
  .object({
    askId: z.string().openapi({ example: "clx1111111111" }),
    threadId: z.string().openapi({ example: "clx2222222222" }),
    status: z.enum(["replied", "pending"]).openapi({ example: "pending" }),
    reply: z.string().optional().openapi({
      description:
        "The agent's reply body; present only when status is `replied`.",
      example: "acme/web is deployed and green.",
    }),
  })
  .openapi("AgentAskResponse");

export const AgentAskRecordSchema = z
  .object({
    id: z.string().openapi({ example: "clx1111111111" }),
    fromAgentId: z.string().openapi({ example: "clx0987654321" }),
    toAgentId: z.string().openapi({ example: "clx1234567890" }),
    threadId: z.string().nullable().openapi({ example: "clx2222222222" }),
    depth: z.number().int().openapi({ example: 1 }),
    waitMs: z.number().int().openapi({ example: 0 }),
    ttlSeconds: z.number().int().openapi({ example: 600 }),
    status: z.string().openapi({
      description: "created | pending | replied | failed",
      example: "pending",
    }),
    callerLabel: z
      .string()
      .openapi({ example: "ops (platform.ops) [platform-ops]" }),
    createdAt: z.string().openapi({ example: "2026-10-25T12:00:00.000Z" }),
    repliedAt: z.string().nullable().openapi({ example: null }),
  })
  .openapi("AgentAskRecord");

export const AgentAskListSchema = z
  .object({
    asks: z.array(AgentAskRecordSchema),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    offset: z.number().int().openapi({ example: 0 }),
  })
  .openapi("AgentAskList");

export const ListAgentAsksQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(50).openapi({
      example: 50,
    }),
    offset: z.coerce.number().int().min(0).default(0).openapi({ example: 0 }),
  })
  .openapi("ListAgentAsksQuery");

// ─── AgentPlugin ──────────────────────────────────────────────────────────────

export const AgentPluginSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    name: z.string().openapi({ example: "@shipwright/plugin" }),
    version: z.string().nullable().optional().openapi({ example: "1.2.3" }),
    enabled: z.boolean().openapi({ example: true }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentPlugin");

export type AgentPlugin = z.infer<typeof AgentPluginSchema>;

export const CreateAgentPluginBodySchema = z
  .object({
    name: z.string().min(1).openapi({ example: "@shipwright/plugin" }),
    version: z.string().nullable().optional().openapi({ example: "1.2.3" }),
  })
  .openapi("CreateAgentPluginBody");

export const PatchAgentPluginBodySchema = z
  .object({
    version: z.string().nullable().optional().openapi({ example: "1.3.0" }),
  })
  .openapi("PatchAgentPluginBody");

// ─── AgentMarketplace ─────────────────────────────────────────────────────────

export const AgentMarketplaceSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    name: z.string().openapi({ example: "shipwright" }),
    source: z.string().openapi({ example: "app-vitals/shipwright" }),
    ref: z.string().nullable().openapi({ example: "main" }),
    rowSource: z
      .enum(["template", "custom"])
      .optional()
      .openapi({ example: "custom" }),
    enabled: z.boolean().optional().openapi({ example: true }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentMarketplace");

export type AgentMarketplace = z.infer<typeof AgentMarketplaceSchema>;

/**
 * `source` / `name` / `ref` are validated by AgentMarketplaceService (422), not
 * here — the Zod layer answers 400.
 */
export const UpsertAgentMarketplaceBodySchema = z
  .object({
    name: z.string().openapi({ example: "shipwright" }),
    source: z.string().openapi({
      description: "GitHub `owner/repo` or an https git URL",
      example: "app-vitals/shipwright",
    }),
    ref: z.string().nullable().optional().openapi({ example: "main" }),
  })
  .openapi("UpsertAgentMarketplaceBody");

// ─── AgentGitHubApp ───────────────────────────────────────────────────────────

/** Read shape: metadata plus key flags. Keys are write-only and never returned. */
export const AgentGitHubAppSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    appId: z.string().openapi({ example: "12345" }),
    slug: z.string().nullable().openapi({ example: "my-app" }),
    clientId: z
      .string()
      .nullable()
      .openapi({ example: "Iv1.abcdef0123456789" }),
    installationId: z.string().nullable().openapi({ example: "9876543" }),
    priority: z.number().int().openapi({ example: 0 }),
    hasPrivateKey: z.boolean().openapi({ example: true }),
    hasClientSecret: z.boolean().openapi({ example: false }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentGitHubApp");

/** A gap found when checking a GitHub App on add. A warning, never a refusal. */
export const GithubAppGapSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("bad_key") }),
    z.object({
      kind: z.literal("missing_permission"),
      permission: z.string().openapi({ example: "contents" }),
      required: z.enum(["read", "write"]),
    }),
    z.object({
      kind: z.literal("uncovered_repo"),
      repo: z.string().openapi({ example: "example-org/example-repo" }),
    }),
    z.object({ kind: z.literal("not_installed") }),
    z.object({ kind: z.literal("could_not_check") }),
  ])
  .openapi("GithubAppGap");

/** Field formats are validated by AgentGitHubAppService (422), not here. */
export const CreateAgentGitHubAppBodySchema = z
  .object({
    appId: z.string().openapi({ example: "12345" }),
    slug: z.string().nullable().optional().openapi({ example: "my-app" }),
    clientId: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "Iv1.abcdef0123456789" }),
    privateKey: z.string().openapi({
      description: "PEM private key. Write-only: never returned.",
    }),
    clientSecret: z.string().nullable().optional().openapi({
      description: "OAuth client secret. Write-only: never returned.",
    }),
    installationId: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "9876543" }),
    priority: z.number().int().optional().openapi({
      description:
        "Lowest wins when two apps are installed on the same owner. Defaults to one past the agent's highest.",
      example: 0,
    }),
  })
  .openapi("CreateAgentGitHubAppBody");

export const UpdateAgentGitHubAppBodySchema = z
  .object({
    slug: z.string().nullable().optional(),
    clientId: z.string().nullable().optional(),
    privateKey: z
      .string()
      .optional()
      .openapi({ description: "Replaces the stored key. Write-only." }),
    clientSecret: z.string().nullable().optional().openapi({
      description: "Replaces the stored secret; null clears it. Write-only.",
    }),
    installationId: z.string().nullable().optional(),
    priority: z.number().int().optional(),
  })
  .openapi("UpdateAgentGitHubAppBody");

export const AgentGitHubAppIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  appRowId: z.string().openapi({ example: "clx0987654321" }),
});

/** One app in the config bundle. Carries keys: agent-authenticated route only. */
export const AgentConfigGitHubAppSchema = z
  .object({
    id: z.string(),
    appId: z.string().openapi({ example: "12345" }),
    slug: z.string().nullable(),
    clientId: z.string().nullable(),
    installationId: z.string().nullable(),
    priority: z.number().int(),
    privateKey: z.string(),
    clientSecret: z.string().nullable(),
  })
  .openapi("AgentConfigGitHubApp");

// ─── AgentMcpServer ───────────────────────────────────────────────────────────

const McpBuiltinKindSchema = z.enum(["slack"]).openapi({
  description:
    "Built-in kind of a `builtin` entry. Only `slack`, whose name is always `slack`.",
});

/** Non-secret settings of the built-in Slack entry. */
export const McpBuiltinSlackSettingsSchema = z
  .object({
    allowChannels: z.array(z.string()).openapi({
      description:
        "When non-empty, only these Slack channel ids may be used. Ids are uppercased and de-duplicated.",
      example: ["C0123456"],
    }),
    denyChannels: z.array(z.string()).openapi({
      description: "Slack channel ids that are always refused (deny wins).",
    }),
    allowBroadcast: z.boolean().openapi({
      description:
        "Allow channel, here, everyone and user-group mentions in outgoing text.",
    }),
    rateLimitPerMin: z.number().int().min(1).nullable().openapi({
      description:
        "Max calls per minute (positive integer); null keeps the runtime default.",
    }),
  })
  .openapi("McpBuiltinSlackSettings");

const McpBuiltinSlackSettingsInputSchema = z
  .object({
    allowChannels: z.array(z.string()).optional(),
    denyChannels: z.array(z.string()).optional(),
    allowBroadcast: z.boolean().optional(),
    rateLimitPerMin: z.number().nullable().optional(),
  })
  .openapi("McpBuiltinSlackSettingsInput");

const McpTransportSchema = z.enum(["stdio", "http", "builtin"]).openapi({
  description:
    "`stdio` runs `command` with `args`; `http` connects to `url`; `builtin` is a platform-provided backend (see `builtin`) with no credentials. Which fields apply is validated by the service (422).",
});

/** Read shape: credential values are masked as `***`, never returned. */
const McpServerBackendStateSchema = z
  .enum(["connected", "zero_tools", "failed", "needs_reconnect"])
  .openapi("McpServerBackendState", {
    description:
      "`connected`: exposes at least one allowlisted tool. `zero_tools`: connected, but no advertised tool is allowlisted (a blank allowlist exposes none). `failed`: connecting or listing tools failed. `needs_reconnect`: the server answered 401 and re-resolving did not help.",
  });

export const AgentMcpServerBackendStatusSchema = z
  .object({
    state: McpServerBackendStateSchema,
    tools: z.array(z.string()).openapi({
      description:
        "Tool names the server advertises, before the allowlist filter. Empty unless `connected` or `zero_tools`.",
      example: ["read_file", "search"],
    }),
    reportedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentMcpServerBackendStatus");

export const McpSecretHeaderRefSchema = z
  .object({
    secret: z.string().openapi({
      description: "Name of one of the agent's secrets.",
      example: "WIDGET_TOKEN",
    }),
    scheme: z.string().optional().openapi({
      description: "Auth scheme sent before the value.",
      example: "Bearer",
    }),
  })
  .openapi("McpSecretHeaderRef");

const secretHeadersDescription =
  "http only: header name to the secret sent under it, resolved on the server with the current value. A header that cannot be resolved is not sent. Only the account owner or an admin can point a server at a shared account secret (403 otherwise).";

export const AgentMcpServerSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    name: z.string().openapi({ example: "files" }),
    transport: McpTransportSchema,
    command: z.string().nullable().openapi({ example: "mcp-files" }),
    args: z.array(z.string()),
    url: z.string().nullable().openapi({ example: "https://mcp.example.com" }),
    toolAllowlist: z.array(z.string()).openapi({
      description: "Tool names this backend may expose. Empty exposes none.",
    }),
    enabled: z.boolean(),
    credentials: z.record(z.string(), z.string()).openapi({
      description: "Credential names mapped to the masked value `***`.",
      example: { API_KEY: "***" },
    }),
    secretHeaders: z
      .record(z.string(), McpSecretHeaderRefSchema)
      .optional()
      .openapi({
        description:
          "Secret references by header name (names only); absent when there are none.",
      }),
    authorizedBy: z.string().nullable().openapi({
      description:
        "The user who authorized the connection. Set by the server from the authenticated caller; never accepted from a request body.",
      example: "admin@example.com",
    }),
    identityLabel: z.string().nullable().openapi({
      description:
        "Free text naming the account the server connects as (for example a bot account).",
      example: "docs-bot",
    }),
    builtin: McpBuiltinKindSchema.nullable().optional(),
    settings: McpBuiltinSlackSettingsSchema.nullable().optional().openapi({
      description: "Non-secret settings of a built-in entry; null otherwise.",
    }),
    source: z.enum(["template", "custom"]).optional().openapi({
      description:
        "`template`: written and tracked by the agent's template. `custom` (every other row, and a disabled tombstone of a deleted template row): never changed by the template. Editing a template row makes it custom.",
    }),
    backendStatus: AgentMcpServerBackendStatusSchema.nullable()
      .optional()
      .openapi({
        description:
          "The agent's MCP proxy's last report for this server (state and advertised tool names); null when there is none, including for a disabled server. Never carries a setting or credential.",
      }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentMcpServer");

/** Field rules are validated by AgentMcpServerService (422), not here. */
export const CreateAgentMcpServerBodySchema = z
  .object({
    name: z.string().openapi({ example: "files" }),
    transport: McpTransportSchema,
    command: z.string().nullable().optional(),
    args: z.array(z.string()).optional(),
    url: z.string().nullable().optional(),
    toolAllowlist: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
    credentials: z.record(z.string(), z.string()).optional().openapi({
      description:
        "Credential name to value (env for stdio, headers for http). Write-only: encrypted at rest, never returned.",
    }),
    secretHeaders: z
      .record(z.string(), McpSecretHeaderRefSchema)
      .optional()
      .openapi({ description: secretHeadersDescription }),
    identityLabel: z.string().nullable().optional().openapi({
      description: "Optional free text: the account the server connects as.",
    }),
    builtin: McpBuiltinKindSchema.optional(),
    settings: McpBuiltinSlackSettingsInputSchema.optional().openapi({
      description:
        "Built-in entries only. Replaces the whole settings object; omitted fields take defaults. Credentials, command, args and url are rejected (422).",
    }),
  })
  .openapi("CreateAgentMcpServerBody");

export const UpdateAgentMcpServerBodySchema = z
  .object({
    name: z.string().optional(),
    transport: McpTransportSchema.optional(),
    command: z.string().nullable().optional(),
    args: z.array(z.string()).optional(),
    url: z.string().nullable().optional(),
    toolAllowlist: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
    credentials: z.record(z.string(), z.string()).optional().openapi({
      description:
        "Replaces the whole stored credential set; `{}` clears it. Write-only.",
    }),
    secretHeaders: z
      .record(z.string(), McpSecretHeaderRefSchema)
      .optional()
      .openapi({
        description: `Replaces the whole set of references; \`{}\` clears it. ${secretHeadersDescription}`,
      }),
    identityLabel: z.string().nullable().optional().openapi({
      description: "Free text; `null` clears it.",
    }),
    builtin: McpBuiltinKindSchema.optional(),
    settings: McpBuiltinSlackSettingsInputSchema.optional().openapi({
      description:
        "Built-in entries only. Replaces the whole settings object; omitted fields take defaults. Credentials, command, args and url are rejected (422).",
    }),
  })
  .openapi("UpdateAgentMcpServerBody");

export const AgentMcpServerIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  serverId: z.string().openapi({ example: "clx0987654321" }),
});

export const McpOAuthProbeBodySchema = z
  .object({
    url: z.string().openapi({ example: "https://mcp.example.com/mcp" }),
  })
  .openapi("McpOAuthProbeBody");

export const McpOAuthProbeResultSchema = z
  .object({
    authType: z.enum(["none", "oauth", "header"]).openapi({
      description:
        "`none`: no sign-in needed. `oauth`: the server supports OAuth. `header`: a pasted token or header is needed.",
    }),
    issuer: z.string().nullable(),
    scopes: z.array(z.string()),
    supportsAutoRegistration: z.boolean(),
  })
  .openapi("McpOAuthProbeResult");

export const McpOAuthStartBodySchema = z
  .object({
    clientId: z.string().nullable().optional().openapi({
      description:
        "OAuth client ID registered with the provider. Omit to reuse the one stored from an earlier connect.",
    }),
    clientSecret: z.string().nullable().optional().openapi({
      description: "Optional client secret. Write-only; never returned.",
    }),
  })
  .openapi("McpOAuthStartBody");

export const McpOAuthStartResultSchema = z
  .object({
    authorizationUrl: z.string(),
    expiresAt: z.string(),
  })
  .openapi("McpOAuthStartResult");

export const McpOAuthCallbackQuerySchema = z.object({
  state: z.string().optional(),
  code: z.string().optional(),
  iss: z.string().optional(),
  error: z.string().optional(),
});

export const McpOAuthCallbackResultSchema = z
  .object({
    serverId: z.string(),
    status: z.literal("connected"),
    scopes: z.array(z.string()),
    expiresAt: z.string().nullable(),
  })
  .openapi("McpOAuthCallbackResult");

export const McpOAuthDisconnectResultSchema = z
  .object({
    disconnected: z.literal(true),
    revoked: z.boolean(),
    revokeError: z.string().nullable(),
  })
  .openapi("McpOAuthDisconnectResult");

/** One server with decrypted credentials: runtime-kind agent token only. */
export const AgentMcpServerResolvedSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    transport: McpTransportSchema,
    command: z.string().nullable(),
    args: z.array(z.string()),
    url: z.string().nullable(),
    toolAllowlist: z.array(z.string()),
    credentials: z.record(z.string(), z.string()).openapi({
      description:
        "Decrypted credential values. Never log. Always `{}` for a built-in entry.",
    }),
    builtin: McpBuiltinKindSchema.optional(),
    settings: McpBuiltinSlackSettingsSchema.optional().openapi({
      description: "Built-in entries only: the non-secret settings.",
    }),
  })
  .openapi("AgentMcpServerResolved");

/** Body of the runtime-only MCP server status report. */
export const PutMcpServerStatusBodySchema = z
  .object({
    servers: z
      .array(
        z
          .object({
            name: z.string().max(64).openapi({ example: "files" }),
            state: McpServerBackendStateSchema,
            tools: z
              .array(z.string().max(256))
              .max(1000)
              .openapi({
                description:
                  "Advertised tool names, before the allowlist filter. Malformed names are dropped, the list is capped at 500.",
                example: ["read_file"],
              }),
          })
          .strict(),
      )
      .max(1000),
  })
  .strict()
  .openapi("PutMcpServerStatusBody");

export const McpServerStatusReportResultSchema = z
  .object({
    updated: z.number().int().openapi({
      description: "How many of the agent's servers the report matched.",
      example: 1,
    }),
  })
  .openapi("McpServerStatusReportResult");

// ─── AgentCredentialRoute ─────────────────────────────────────────────────────

const CredentialRouteKindSchema = z.enum(["http", "git", "gh", "npm"]).openapi({
  description:
    "`http` routes plain HTTP(S) calls, `git` git-over-https, `gh` GitHub API calls, `npm` a private package registry. `git`, `gh` and `npm` upstreams must be https. An `npm` route is read-only (policy methods GET and HEAD only), takes a `secret:NAME` source (a stored `literal` is kept), and an agent has at most one enabled (409 otherwise).",
});

const scopesDescription =
  "npm routes only, required there. The package scopes (`@name`, lower case) served by `upstream`, the private registry, with the credential.";

const publicUpstreamDescription =
  'npm routes only. The https registry for every other package, which gets no credential. Null or "" means https://registry.npmjs.org.';

export const CredentialRoutePolicySchema = z
  .object({
    methods: z.array(z.string()).openapi({
      description:
        'Allowed HTTP methods (GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS), or `["*"]` for all. Upper-cased and de-duplicated.',
      example: ["GET"],
    }),
    paths: z.array(z.string()).openapi({
      description:
        "Allowed path patterns: start with `/`; `*` is one whole segment; `**` is only allowed as the last segment.",
      example: ["/v1/**"],
    }),
    rules: z
      .array(z.object({ method: z.string(), path: z.string() }))
      .optional()
      .openapi({
        description:
          "Additive method/path pairs allowed on top of `methods x paths`. When given, `methods` and `paths` may be empty.",
      }),
  })
  .openapi("CredentialRoutePolicy");

const urlEnvVarDescription =
  "http routes only. An env variable the runtime sets to the route's broker address in the agent's env while the route is enabled. Reserved names (platform, runtime, shell, loader, git and proxy variables) are rejected, and a name another enabled route of the agent sets is a 409. An agent env var or exposed secret of the same name wins; a value inherited from the container is replaced. Null or \"\" sets none.";

const tokenEnvVarDescription =
  "Needs `urlEnvVar`. An env variable set to the placeholder token (never a real value), with the same name rules. Not set while an agent env var or exposed secret holds the `urlEnvVar` name.";

const credentialSourceDescription =
  "`platform:slack-bot`, `platform:groq` or `platform:elevenlabs` (a platform-held runtime credential), `github-app` (git and gh routes only), `secret:NAME` (one of the agent's secrets; http, git and npm routes only; the resolved endpoint serves it as a `literal`, with no value when it cannot be resolved; only the account owner or an admin can point a route at a shared account secret), `google-service-account:EMAIL` (http routes with an https `googleapis.com` upstream only; the admin service requests short-lived read-only access tokens for that Google service account with its own workload identity and the resolved endpoint serves the current one as a `literal`; an account outside the operator's allowlist, or any account when the allowlist is empty, is a 422) or `literal` (a value stored earlier: a route that has one keeps it, but a new literal or a switch to `literal` is a 422; use `secret:NAME`, or move the stored value into a secret with `POST /agents/{id}/secret-moves`).";

/** Read shape: a literal credential is masked as `***`, never returned. */
export const AgentCredentialRouteSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    name: z.string().openapi({ example: "widgets-api" }),
    kind: CredentialRouteKindSchema,
    upstream: z.string().openapi({ example: "https://api.example.com/" }),
    credentialSource: z.string().openapi({
      description: credentialSourceDescription,
      example: "literal",
    }),
    credentialValue: z.string().nullable().openapi({
      description: "`***` for a literal source; null otherwise.",
      example: "***",
    }),
    policy: CredentialRoutePolicySchema,
    enabled: z.boolean(),
    scopes: z
      .array(z.string())
      .optional()
      .openapi({ description: scopesDescription }),
    publicUpstream: z
      .string()
      .optional()
      .openapi({ description: publicUpstreamDescription }),
    urlEnvVar: z
      .string()
      .optional()
      .openapi({ description: urlEnvVarDescription }),
    tokenEnvVar: z
      .string()
      .optional()
      .openapi({ description: tokenEnvVarDescription }),
    source: z.enum(["template", "custom"]).optional().openapi({
      description:
        "Stored routes only. `template`: written and tracked by the agent's template. `custom` (every other stored route, and a disabled tombstone of a deleted template route): never changed by the template. Editing a template route makes it custom. Absent on generated platform routes.",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentCredentialRoute");

/**
 * Loose on purpose: unknown fields pass the schema and are rejected by
 * AgentCredentialRouteService with 422; field rules are validated there too.
 */
export const CreateAgentCredentialRouteBodySchema = z
  .looseObject({
    name: z.string().openapi({ example: "widgets-api" }),
    kind: CredentialRouteKindSchema,
    upstream: z.string().openapi({ example: "https://api.example.com" }),
    credentialSource: z
      .string()
      .openapi({ description: credentialSourceDescription }),
    credentialValue: z.string().optional().openapi({
      description:
        "Not accepted: a new literal is a 422. Create a secret and set `credentialSource` to `secret:NAME`.",
    }),
    policy: CredentialRoutePolicySchema,
    enabled: z.boolean().optional(),
    scopes: z
      .array(z.string())
      .optional()
      .openapi({ description: scopesDescription }),
    publicUpstream: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: publicUpstreamDescription }),
    urlEnvVar: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: urlEnvVarDescription }),
    tokenEnvVar: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: tokenEnvVarDescription }),
  })
  .openapi("CreateAgentCredentialRouteBody", {
    description: "Unknown fields are rejected with 422.",
  });

export const UpdateAgentCredentialRouteBodySchema = z
  .looseObject({
    name: z.string().optional(),
    kind: CredentialRouteKindSchema.optional(),
    upstream: z.string().optional(),
    credentialSource: z
      .string()
      .optional()
      .openapi({ description: credentialSourceDescription }),
    credentialValue: z.string().optional().openapi({
      description:
        "Only for a route that stores a literal: `***` (or omitting the field) keeps it, and any other value is a 422. To change the value, set `credentialSource` to `secret:NAME`, which clears the stored literal, or move it into a secret with `POST /agents/{id}/secret-moves`.",
    }),
    policy: CredentialRoutePolicySchema.optional(),
    enabled: z.boolean().optional(),
    scopes: z
      .array(z.string())
      .optional()
      .openapi({ description: scopesDescription }),
    publicUpstream: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: publicUpstreamDescription }),
    urlEnvVar: z
      .string()
      .nullable()
      .optional()
      .openapi({
        description: `Omitted keeps the stored name. ${urlEnvVarDescription}`,
      }),
    tokenEnvVar: z
      .string()
      .nullable()
      .optional()
      .openapi({
        description: `Omitted keeps the stored name. ${tokenEnvVarDescription}`,
      }),
  })
  .openapi("UpdateAgentCredentialRouteBody", {
    description: "Partial update. Unknown fields are rejected with 422.",
  });

export const AgentCredentialRouteIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  routeId: z.string().openapi({ example: "clx0987654321" }),
});

/** One route with its decrypted credential: runtime-kind agent token only. */
export const AgentCredentialRouteResolvedSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: CredentialRouteKindSchema,
    upstream: z.string(),
    policy: CredentialRoutePolicySchema,
    scopes: z
      .array(z.string())
      .optional()
      .openapi({ description: scopesDescription }),
    publicUpstream: z
      .string()
      .optional()
      .openapi({ description: publicUpstreamDescription }),
    credential: z
      .object({
        source: z.string(),
        value: z.string().nullable().openapi({
          description:
            "Decrypted value. Never log. Null for `github-app` or a platform credential that is not set.",
        }),
      })
      .openapi("AgentCredentialRouteResolvedCredential"),
  })
  .openapi("AgentCredentialRouteResolved");

// ─── Pipeline phases ────────────────────────────────────────────────────────────
//
// The six pipeline phases a methodology override can target — the keys of the
// runtime config's `phaseMethodology` map (AgentConfigResponse below; the
// override CRUD schemas live with the coding extension's API,
// coding/openapi-schemas-coding.ts). Must stay in lockstep with the phases the
// shipwright-loop cron can dispatch (PDR-4.1 added "plan-session"/"prd" to the
// wider pipeline) — see PMC-1.1.

export const AGENT_PHASES: readonly string[] = [
  "prd",
  "plan-session",
  "review",
  "patch",
  "deploy",
  "dev-task",
];

// ─── AgentEnv ─────────────────────────────────────────────────────────────────

/**
 * GET /agents/:id/envs response. Values are decrypted at the service layer.
 * Secret keys are masked as "***" in env and listed in secretKeys.
 * exposedSecretKeys is only reported to a caller scoped to the agent.
 */
export const AgentEnvResponseSchema = z
  .object({
    env: z
      .record(z.string(), z.string())
      .openapi({ example: { MY_VAR: "value" } }),
    secretKeys: z.array(z.string()).openapi({ example: ["MY_SECRET"] }),
    exposedSecretKeys: z
      .array(z.string())
      .optional()
      .openapi({
        description:
          "Names of the exposed secrets in the agent's config bundle env, never values. Present only for a key scoped to this agent.",
        example: ["MY_EXPOSED_SECRET"],
      }),
  })
  .openapi("AgentEnvResponse");

/**
 * POST /agents/:id/envs body — a plain key/value map (full replace).
 */
export const AgentEnvBodySchema = z
  .record(z.string(), z.string())
  .openapi("AgentEnvBody");

/**
 * PATCH /agents/:id/envs body — partial update with optional secret designation.
 * `env` is a map of key/value pairs to upsert.
 * `secretKeys` lists which keys should be flagged as secret (masked in GET responses).
 */
export const AgentEnvPatchBodySchema = z
  .object({
    env: z
      .record(z.string(), z.string())
      .openapi({ example: { MY_VAR: "value" } }),
    secretKeys: z
      .array(z.string())
      .optional()
      .openapi({ example: ["MY_SECRET"] }),
  })
  .openapi("AgentEnvPatchBody");

// ─── AgentGitHubInstallationsSnapshot ─────────────────────────────────────────

/**
 * One GitHub App installation as reported by an agent. The schema is CLOSED
 * (.strict()): unknown fields — notably tokens or other credentials — are
 * rejected with 400 rather than silently stored.
 */
const GitHubInstallationSchema = z
  .object({
    owner: z.string().min(1).max(200).openapi({ example: "app-vitals" }),
    installationId: z.number().int().positive().openapi({ example: 12345678 }),
    state: z.string().min(1).max(50).openapi({
      description:
        'Installation state, e.g. "ok", "broken", or "shadowed" (a higher-priority app owns the same owner).',
      example: "active",
    }),
    appId: z.string().min(1).max(100).optional().openapi({
      description:
        "GitHub App id this installation belongs to. Omitted by older agents, which are treated as the single legacy app.",
      example: "123456",
    }),
    slug: z.string().min(1).max(200).optional().openapi({
      description: "GitHub App slug, when the agent knows it.",
      example: "my-agent-app",
    }),
    lastError: z.string().max(500).nullable().optional().openapi({
      description:
        "Sanitized last error message (max 500 chars). Must not contain credentials.",
      example: "installation suspended",
    }),
  })
  .strict()
  .openapi("GitHubInstallation");

/**
 * One per-repo access probe result (COS-44.1). CLOSED (.strict()) like the
 * installation schema: tokens and other credentials are rejected, never stored.
 * `error` is a fixed class, not free text.
 */
const RepoAccessEntrySchema = z
  .object({
    repo: z.string().min(1).max(200).openapi({ example: "agent" }),
    owner: z.string().min(1).max(200).openapi({ example: "app-vitals" }),
    read: z.boolean().openapi({ example: true }),
    write: z.boolean().openapi({ example: false }),
    checkedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    error: z
      .enum(["not_found", "forbidden", "rate_limited", "network"])
      .optional()
      .openapi({
        description:
          "Why the probe could not read the repo; absent when the probe succeeded.",
        example: "not_found",
      }),
  })
  .strict()
  .openapi("RepoAccessEntry");

/**
 * PUT /agents/:id/github-installations body. Replace-all: the installations
 * array overwrites whatever was previously stored.
 */
export const PutGitHubInstallationsBodySchema = z
  .object({
    reportedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    installations: z
      .array(GitHubInstallationSchema)
      .superRefine((rows, ctx) => {
        const seen = new Set<string>();
        rows.forEach((r, index) => {
          const key = `${r.appId ?? ""}\u0000${r.owner.toLowerCase()}`;
          if (seen.has(key)) {
            ctx.addIssue({
              code: "custom",
              path: [index],
              message: "duplicate installation for the same app and owner",
            });
          }
          seen.add(key);
        });
      }),
    repos: z.array(RepoAccessEntrySchema).optional().openapi({
      description:
        "Per-repo access probe result (COS-44.1). Omit to leave the stored result unchanged; send [] to clear it.",
    }),
  })
  .strict()
  .openapi("PutGitHubInstallationsBody");

export const AgentGitHubInstallationsSnapshotSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    reportedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    installations: z.array(GitHubInstallationSchema),
    repoAccess: z.array(RepoAccessEntrySchema).nullable().openapi({
      description:
        "Latest per-repo access probe result; null until a runtime with the repo-access check enabled reports one.",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentGitHubInstallationsSnapshot");

// ─── AgentConditionsSnapshot ────────────────────────────────────────────────

/** One condition as reported by the runtime. CLOSED (.strict()). */
const AgentConditionEntrySchema = z
  .object({
    type: z
      .enum(AGENT_CONDITION_TYPES as [string, ...string[]])
      .openapi({ example: "github-rate-limit" }),
    runtime: z
      .enum(["claude", "codex"])
      .optional()
      .openapi({ description: "Model runtime the condition applies to." }),
    startedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    endsAt: z
      .string()
      .datetime()
      .optional()
      .openapi({ example: "2026-01-01T01:00:00.000Z" }),
  })
  .strict()
  .openapi("AgentConditionEntry");

/** PUT /agents/:id/conditions body. Replace-all. */
export const PutAgentConditionsBodySchema = z
  .object({ conditions: z.array(AgentConditionEntrySchema).max(100) })
  .strict()
  .openapi("PutAgentConditionsBody");

export const AgentConditionsSnapshotSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    reportedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    conditions: z.array(AgentConditionEntrySchema),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentConditionsSnapshot");

// ─── Path param schemas ───────────────────────────────────────────────────────

/**
 * PUT /agents/:id/baked-marketplaces body (PMK-1.4). Runtime-only report:
 * `names` overwrites the stored list.
 */
export const PutBakedMarketplacesBodySchema = z
  .object({
    names: z
      .array(z.string().min(1).max(255))
      .max(100)
      .openapi({ example: ["example-marketplace", "shipwright"] }),
  })
  .strict()
  .openapi("PutBakedMarketplacesBody");

export const BakedMarketplacesResultSchema = z
  .object({
    bakedMarketplaces: z
      .array(z.string())
      .openapi({ example: ["example-marketplace"] }),
  })
  .openapi("BakedMarketplacesResult");

export const AgentIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
});

export const AddAgentReposBodySchema = z
  .object({
    repos: z
      .array(
        z.string().refine(isOrgRepo, {
          message: "each repo must be in org/repo format",
        }),
      )
      .openapi({ example: ["my-org/my-repo"] }),
  })
  .openapi("AddAgentReposBody");

export const AgentRepoParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  owner: z.string().openapi({ example: "my-org" }),
  name: z.string().openapi({ example: "my-repo" }),
});

export const CronIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  cronId: z.string().openapi({ example: "clx0987654321" }),
});

export const CronRunIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  cronId: z.string().openapi({ example: "clx0987654321" }),
  runId: z.string().openapi({ example: "clx1111111111" }),
});

export const ToolIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  toolId: z.string().openapi({ example: "clx0987654321" }),
});

export const TokenIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  tokenId: z.string().openapi({ example: "clx0987654321" }),
});

export const MarketplaceIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  marketplaceId: z.string().openapi({ example: "clx0987654321" }),
});

export const EnvKeyParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  key: z.string().openapi({ example: "MY_VAR" }),
});

export const PluginNameQuerySchema = z.object({
  name: z.string().openapi({ example: "@shipwright/plugin" }),
});

// ─── AgentChatTokenUsageDailyByModel ─────────────────────────────────────────

/** One entry in the per-model breakdown sent to POST /agents/:id/chat-tokens/daily. */
const ChatTokenModelEntrySchema = z
  .object({
    model: z.string().openapi({ example: "claude-sonnet-4-5" }),
    inputTokens: z.number().int().min(0).openapi({ example: 100 }),
    outputTokens: z.number().int().min(0).openapi({ example: 50 }),
    cacheReadTokens: z.number().int().min(0).openapi({ example: 10 }),
    cacheCreationTokens: z.number().int().min(0).openapi({ example: 5 }),
    costUsd: z.number().min(0).openapi({ example: 0.0012 }),
  })
  .openapi("ChatTokenModelEntry");

/**
 * POST /agents/:id/chat-tokens/daily request body.
 * date is YYYY-MM-DD; modelBreakdown carries per-model additive increments.
 */
export const UpsertChatTokenDailyBodySchema = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be in YYYY-MM-DD format")
      .openapi({ example: "2026-01-15" }),
    modelBreakdown: z
      .array(ChatTokenModelEntrySchema)
      .min(1)
      .openapi({ description: "Per-model token usage increments" }),
  })
  .openapi("UpsertChatTokenDailyBody");

export type UpsertChatTokenDailyBody = z.infer<
  typeof UpsertChatTokenDailyBodySchema
>;

/** Serialized AgentChatTokenUsageDailyByModel row returned by the upsert endpoint. */
export const AgentChatTokenUsageDailySchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    date: z.string().openapi({ example: "2026-01-15" }),
    model: z.string().openapi({ example: "claude-sonnet-4-5" }),
    inputTokens: z.number().int().openapi({ example: 100 }),
    outputTokens: z.number().int().openapi({ example: 50 }),
    cacheReadTokens: z.number().int().openapi({ example: 10 }),
    cacheCreationTokens: z.number().int().openapi({ example: 5 }),
    costUsd: z.number().openapi({ example: 0.0012 }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-15T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-15T12:00:00.000Z" }),
  })
  .openapi("AgentChatTokenUsageDailyByModel");

// ─── CronRunTokenStats ────────────────────────────────────────────────────────

/**
 * A single rolled-up token aggregate (totals row or per-dimension bucket).
 */
const TokenAggregateSchema = z
  .object({
    input: z.number().int().openapi({ example: 600 }),
    output: z.number().int().openapi({ example: 300 }),
    cacheRead: z.number().int().openapi({ example: 60 }),
    cacheCreation: z.number().int().openapi({ example: 30 }),
    total: z.number().int().openapi({ example: 990 }),
    costUsd: z.number().optional().openapi({ example: 0.006 }),
  })
  .openapi("TokenAggregate");

/** A token aggregate keyed by a single grouping value (e.g. agentId). */
const KeyedTokenAggregateSchema = TokenAggregateSchema.extend({
  key: z.string().openapi({ example: "agent-id-123" }),
}).openapi("KeyedTokenAggregate");

/**
 * A token aggregate keyed by two grouping values (e.g. agentId + cronName).
 * `phase` is populated on byCron/byCronModel rows (WL-3.5): the pipeline
 * phase (dev-task/review/patch/deploy) the row's runs served, or null for
 * legacy runs that predate phase tracking. Omitted/undefined on dimensions
 * that don't group by phase (e.g. byModel).
 */
const DoubleKeyedTokenAggregateSchema = TokenAggregateSchema.extend({
  key1: z.string().openapi({ example: "agent-id-123" }),
  key2: z.string().openapi({ example: "morning-brief" }),
  phase: z.string().nullable().optional().openapi({ example: "dev-task" }),
}).openapi("DoubleKeyedTokenAggregate");

/** A token aggregate bucketed by day (YYYY-MM-DD). */
const DailyTokenAggregateSchema = TokenAggregateSchema.extend({
  period: z.string().openapi({ example: "2026-01-10" }),
}).openapi("DailyTokenAggregate");

/** Per-(kind, name) skill / subagent usage rollup (PAU-1.6). */
const SkillUsageAggregateSchema = z
  .object({
    kind: z.string().openapi({ example: "skill" }),
    name: z.string().openapi({ example: "shipwright:dev-task" }),
    runs: z.number().int().openapi({ example: 4 }),
    invocations: z.number().int().openapi({ example: 5 }),
    turns: z.number().int().openapi({ example: 40 }),
    input: z.number().int().openapi({ example: 600 }),
    output: z.number().int().openapi({ example: 300 }),
    cacheRead: z.number().int().openapi({ example: 60 }),
    cacheCreation: z.number().int().openapi({ example: 30 }),
    avgInvokeContextDelta: z.number().nullable().openapi({ example: 1200 }),
  })
  .openapi("SkillUsageAggregate");

/** First-turn context baseline per (contextFingerprint, baselineModel, phase). */
const ContextBaselineAggregateSchema = z
  .object({
    contextFingerprint: z.string().nullable().openapi({ example: "a1b2c3" }),
    baselineModel: z
      .string()
      .nullable()
      .openapi({ example: "claude-sonnet-5-6" }),
    phase: z.string().nullable().openapi({ example: "dev-task" }),
    runs: z.number().int().openapi({ example: 12 }),
    avgContextTokens: z.number().openapi({ example: 24000 }),
    minContextTokens: z.number().int().openapi({ example: 23000 }),
    maxContextTokens: z.number().int().openapi({ example: 25000 }),
    avgTurns: z.number().nullable().openapi({ example: 30 }),
    avgToolCalls: z.number().nullable().openapi({ example: 55 }),
    firstSeen: z.string().openapi({ example: "2026-01-10T09:00:00.000Z" }),
    lastSeen: z.string().openapi({ example: "2026-01-15T09:00:00.000Z" }),
  })
  .openapi("ContextBaselineAggregate");

/**
 * Response shape for GET /agents/all/cron-runs/stats.
 * Matches the CronRunTokenStats interface in admin-metrics-client.ts exactly.
 */
export const CronRunTokenStatsSchema = z
  .object({
    totals: TokenAggregateSchema,
    byAgent: z.array(KeyedTokenAggregateSchema),
    byCron: z.array(DoubleKeyedTokenAggregateSchema),
    byModel: z.array(DoubleKeyedTokenAggregateSchema),
    daily: z.array(DailyTokenAggregateSchema),
    byCronModel: z.array(DoubleKeyedTokenAggregateSchema),
    /** Keyed by phase (dev-task/review/patch/deploy). Runs with a null phase are excluded. */
    byPhase: z.array(KeyedTokenAggregateSchema),
    /** Per (kind, name); skipped runs excluded. */
    bySkill: z.array(SkillUsageAggregateSchema).optional(),
    /** Per (fingerprint, model, phase); skipped runs included, runs without a baseline excluded. */
    baselines: z.array(ContextBaselineAggregateSchema).optional(),
  })
  .openapi("CronRunTokenStats");

/** One (phase, contextFingerprint) outcome series for GET /agents/all/cron-runs/outcomes. */
const CronRunOutcomeSeriesSchema = z
  .object({
    phase: z.string().nullable().openapi({ example: "dev-task" }),
    contextFingerprint: z
      .string()
      .nullable()
      .openapi({ example: "a1b2c3d4e5f6" }),
    runs: z.number().int(),
    completed: z.number().int(),
    failed: z.number().int(),
    skipped: z.number().int(),
    skipReasons: z
      .record(z.string(), z.number().int())
      .openapi({ example: { "no-ready-task": 3 } }),
    avgDurationMs: z.number().nullable(),
    p50DurationMs: z.number().nullable(),
    avgTurns: z.number().nullable(),
    avgToolCalls: z.number().nullable(),
    avgContextTokens: z.number().nullable(),
  })
  .openapi("CronRunOutcomeSeries");

/** Response shape for GET /agents/all/cron-runs/outcomes. */
export const CronRunOutcomesSchema = z
  .object({ series: z.array(CronRunOutcomeSeriesSchema) })
  .openapi("CronRunOutcomes");

const cronRunRecoveryCounts = {
  runs: z.number().int().openapi({ example: 40 }),
  cutOff: z.number().int().openapi({ example: 5 }),
  resumed: z.number().int().openapi({ example: 2 }),
  startedOver: z.object({
    sameAgent: z.number().int().openapi({ example: 1 }),
    otherAgent: z.number().int().openapi({ example: 1 }),
  }),
  notPickedUp: z.number().int().openapi({ example: 1 }),
  minutesLost: z.number().openapi({ example: 37.5 }),
  maxInARow: z.number().int().openapi({ example: 2 }),
};

/** One (command, agent) row of GET /agents/all/cron-runs/recovery. */
const CronRunRecoveryGroupSchema = z
  .object({
    command: z.string().nullable().openapi({ example: "dev-task" }),
    agentId: z.string(),
    ...cronRunRecoveryCounts,
  })
  .openapi("CronRunRecoveryGroup");

/** Response shape for GET /agents/all/cron-runs/recovery. */
export const CronRunRecoveryReportSchema = z
  .object({
    groups: z.array(CronRunRecoveryGroupSchema),
    totals: z.object(cronRunRecoveryCounts),
  })
  .openapi("CronRunRecoveryReport");

/**
 * Response shape for GET /agents/chat-tokens/daily/stats.
 * Matches the ChatTokenStats interface in admin-metrics-client.ts exactly.
 * byModel carries per-(agentId, model) groupings; no byCron dimension.
 */
export const ChatTokenStatsSchema = z
  .object({
    totals: TokenAggregateSchema,
    byAgent: z.array(KeyedTokenAggregateSchema),
    byModel: z.array(DoubleKeyedTokenAggregateSchema),
    daily: z.array(DailyTokenAggregateSchema),
  })
  .openapi("ChatTokenStats");

// ─── AgentConfig (runtime GET /agents/:id/config response) ───────────────────

const AgentConfigPluginSchema = z
  .object({
    marketplace: z.string().openapi({ example: "shipwright" }),
    plugin: z.string().openapi({ example: "shipwright" }),
  })
  .openapi("AgentConfigPlugin");

const AgentConfigMarketplaceSchema = z
  .object({
    name: z.string().openapi({ example: "shipwright" }),
    source: z.string().openapi({ example: "app-vitals/shipwright" }),
    ref: z.string().nullable().openapi({ example: "main" }),
  })
  .openapi("AgentConfigMarketplace");

const AgentConfigFixLinksSchema = z
  .object({
    modelLogin: z.string().openapi({
      example:
        "https://admin.example.com/admin/agents/abc/connections#model-sign-in",
    }),
    githubLogin: z.string().openapi({
      example:
        "https://admin.example.com/admin/agents/abc/connections#github-connection",
    }),
  })
  .openapi("AgentConfigFixLinks");

export const AgentConfigResponseSchema = z
  .object({
    /** Set only when the admin's public base URL is configured. */
    fixLinks: AgentConfigFixLinksSchema.optional(),
    env: z
      .record(z.string(), z.string())
      .openapi({ example: { SLACK_BOT_TOKEN: "xoxb-..." } }),
    allowedTools: z.array(z.string()).openapi({ example: ["Read", "Write"] }),
    plugins: z.array(AgentConfigPluginSchema),
    /**
     * PMK-1.2: remote plugin marketplaces to register before plugin install.
     * Optional so existing fixtures/doubles keep compiling; the handler
     * always populates it (empty array when the agent has none).
     */
    marketplaces: z.array(AgentConfigMarketplaceSchema).optional(),
    /**
     * multi-github-apps 1.2: the agent's GitHub Apps with decrypted keys, in
     * priority order. The only source of the agent's GitHub App credentials;
     * optional in the type for older fixtures. Empty for tools-kind tokens.
     */
    apps: z.array(AgentConfigGitHubAppSchema).optional(),
    repos: z.array(z.string()).openapi({ example: ["org/repo1", "org/repo2"] }),
    reviewAuthorAllowlist: z
      .array(z.string())
      .openapi({ example: ["octocat"] }),
    patchAuthorAllowlist: z.array(z.string()).openapi({ example: ["octocat"] }),
    /**
     * APM-1.5: direct passthrough of the 6 agent-policy fields APM-1.1 added
     * to the Agent row — required, populated by the handler unconditionally.
     */
    autoPostReviews: z.boolean().openapi({ example: true }),
    allowSelfReview: z.boolean().openapi({ example: false }),
    minConfidence: z.number().int().openapi({ example: 75 }),
    maxFindings: z.number().int().openapi({ example: 5 }),
    cleanupMergedWorktrees: z.boolean().openapi({ example: true }),
    cleanupAfterDays: z.number().int().openapi({ example: 14 }),
    reviewOnRequest: z.boolean().optional().openapi({ example: true }),
    reviewRetentionDays: z.number().int().optional().openapi({ example: 30 }),
    restrictSlackToMembers: z.boolean().openapi({ example: false }),
    memberEmails: z.array(z.string()).openapi({ example: ["dev@example.com"] }),
    /**
     * ATE-3.1: ISO timestamp of trial expiry, or null when no trial is
     * configured. Optional — mirrors AgentConfigResponse's own
     * trialExpiresAt (admin/src/api.ts) being optional rather than required.
     */
    trialExpiresAt: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .openapi({ example: "2026-12-01T00:00:00.000Z" }),
    /**
     * SSP-8.3: status of the agent's owning Account, or null when the agent
     * has no account. The agent runtime pauses Slack for 'suspended' and
     * 'trial_expired'. Optional, mirroring trialExpiresAt.
     */
    accountStatus: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "active" }),
    /**
     * ARD-6.1: the agent's Specialty name, used by the runtime to pick its
     * workspace template directory.
     */
    specialty: z.string().openapi({ example: "specialist" }),
    /**
     * The agent's name and owning account id, tagged on the runtime's error
     * reports. Optional (additive).
     */
    agentName: z.string().optional().openapi({ example: "Example Agent" }),
    accountId: z.string().optional().openapi({ example: "acct_123" }),
    /**
     * DEPRECATED back-compat alias of `specialty` (always equal to it). Kept
     * only for pre-AGR-6.3 runtime images, whose entrypoint reads
     * `config.typeName` to set SHIPWRIGHT_AGENT_TYPE. Remove in a follow-up
     * once every runtime image reads `specialty`.
     */
    typeName: z
      .string()
      .optional()
      .openapi({ example: "specialist", deprecated: true }),
    /**
     * PMC-1.1: phase -> subagentType (or null) map, covering all six pipeline
     * phases (see AGENT_PHASES) regardless of whether the agent has an
     * explicit override row for each — phases without a row default to null.
     */
    phaseMethodology: z.record(z.string(), z.string().nullable()).openapi({
      example: {
        prd: null,
        "plan-session": null,
        review: "shipwright:code-reviewer",
        patch: null,
        deploy: null,
        "dev-task": null,
      },
    }),
    /**
     * COS-43.1: feature flags the runtime acts on. Optional (additive) so an
     * older runtime or fixture that omits it keeps working; the handler
     * always populates it.
     */
    features: z
      .object({
        repoAccessCheck: z.boolean().openapi({
          description: "Reserved for the repo-access check (COS-44.1).",
          example: false,
        }),
      })
      .optional()
      .openapi("AgentConfigFeatures"),
  })
  .openapi("AgentConfigResponse");

// Simple error shape for runtime API responses (no status field)
export const RuntimeErrorSchema = z
  .object({
    error: z.string().openapi({ example: "Not found" }),
  })
  .openapi("RuntimeError");

// ─── Accounts (SSP-5.1) ───────────────────────────────────────────────────────

export const AccountIdParamSchema = z.object({
  id: z
    .string()
    .min(1)
    .openapi({ param: { name: "id", in: "path" }, example: "clx1abc" }),
});

const AccountStatusSchema = z.enum(["active", "suspended", "trial_expired"]);

export const AccountResponseSchema = z
  .object({
    id: z.string().openapi({ example: "clx1abc" }),
    name: z.string().openapi({ example: "Acme" }),
    status: AccountStatusSchema,
    maxAgents: z.number().int().openapi({ example: 3 }),
    plan: z.string().nullable(),
    trialExpiresAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    agentCount: z.number().int().openapi({ example: 1 }),
    memberCount: z.number().int().openapi({ example: 2 }),
  })
  .openapi("Account");

export const AccountsListResponseSchema = z
  .object({ accounts: z.array(AccountResponseSchema) })
  .openapi("AccountsList");

export const CreateAccountBodySchema = z
  .object({
    name: z.string().trim().min(1).openapi({ example: "Acme" }),
    ownerEmail: z.string().trim().email().openapi({ example: "o@acme.com" }),
    maxAgents: z.number().int().min(0).openapi({ example: 3 }),
    plan: z.string().nullable().optional(),
    trialExpiresAt: z.string().datetime().nullable().optional(),
  })
  .openapi("CreateAccountBody");

export const PatchAccountBodySchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    maxAgents: z.number().int().min(0).optional(),
    plan: z.string().nullable().optional(),
    status: AccountStatusSchema.optional(),
    trialExpiresAt: z.string().datetime().nullable().optional(),
  })
  .openapi("PatchAccountBody");

// ─── Agent templates (ATP-1.3) ────────────────────────────────────────────────

export const TemplateItemKindSchema = z
  .enum(AGENT_TEMPLATE_ITEM_KINDS)
  .openapi("TemplateItemKind");

const TemplateItemBaseSchema = z.object({
  kind: TemplateItemKindSchema,
  key: z.string().openapi({
    description:
      "Env var name, tool pattern, plugin name, cron name or agent setting name (cron items need a stable, non-empty name).",
    example: "LINEAR_API_KEY",
  }),
  payload: z
    .record(z.string(), z.unknown())
    .optional()
    .openapi({
      description:
        'Kind-specific fields. env: {value, secret?}; tool: {enabled?}; plugin: {version?, enabled?}; cron: {schedule, prompt, channel?, user?, silent?, enabled?, preCheck?}; marketplace: {source, ref?} (key = marketplace name); setting: {value: boolean} (key = an allowlisted agent field, currently restrictSlackToMembers; applied only when an agent is created, never to existing agents); phaseMethodology: {subagentType: string} (key = phase name; validated by the coding extension when installed, 422 for an unknown phase or invalid value); mcpServer: {transport, command?, args?, url?, toolAllowlist?, authType?: none|header|oauth, enabled?, credentials?, settings?, secretHeaders?, secretScope?} (key = server name; same rules as POST /agents/:id/mcp-servers, 422 otherwise; credentials only with authType header and returned masked as "***", sending "***" back keeps the stored value; oauth is http only; builtin must be named slack with no command, url or credentials; secretHeaders (http only, header name to {secret, scheme?}) need secretScope shared|agent, and no value); credentialRoute: {kind: http|git|gh|npm, upstream, policy: {methods, paths, rules?}, enabled?, scopes? and publicUpstream? (npm only; one enabled npm item per template), credentialSource: secret:NAME (literal, or omitted, only to keep a stored literal), credentialValue?, secretScope?, urlEnvVar?, tokenEnvVar?} (omitting both env variable names keeps the stored ones, null clears them; key = route name; same rules as POST /agents/:id/credential-routes, 422 otherwise; the source must be secret:NAME, or google-service-account:EMAIL on an http item with an https googleapis.com upstream and an account in the operator\'s allowlist (a new literal is a 422, and agent-env:, github-app and platform: sources are rejected); POST /templates/{id}/secret-moves moves a stored literal into a secret; secret:NAME takes secretScope shared (the account secret of that name, which the template then attaches with delivery broker; 422 when the account has none) or agent (each agent supplies its own) and never a credentialValue, the name may not be a platform-generated route name (task-store, admin, chat, git, gh); a stored credentialValue is returned masked as "***", and sending "***" back keeps it).',
      example: { value: "lin_abc", secret: true },
    }),
});

export const TemplateItemInputSchema =
  TemplateItemBaseSchema.openapi("TemplateItemInput");

export const TemplateItemSchema = TemplateItemBaseSchema.extend({
  payload: z.record(z.string(), z.unknown()).openapi({
    description:
      'Secret env values, MCP server credential values and credential route literals are returned masked as "***".',
  }),
  updatedAt: z
    .string()
    .datetime()
    .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  managedBy: z.string().optional().openapi({
    description:
      'Set to "helm" on items applied from SHIPWRIGHT_TEMPLATE_SEED (Helm values); absent on hand-added items. Seeded items stay editable, but the next admin boot overwrites them.',
    example: "helm",
  }),
}).openapi("TemplateItem");

export const AgentTemplateSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    accountId: z.string().nullable().openapi({ example: null }),
    specialty: z.string().nullable().openapi({ example: "specialist" }),
    items: z.array(TemplateItemSchema),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentTemplate");

export const AgentTemplatesListSchema = z
  .object({ templates: z.array(AgentTemplateSchema) })
  .openapi("AgentTemplatesList");

export const ListTemplatesQuerySchema = z.object({
  accountId: z.string().optional().openapi({ example: "clx1234567890" }),
  specialty: z.string().optional().openapi({ example: "specialist" }),
});

export const PutTemplateBodySchema = z
  .object({
    accountId: z.string().nullable().optional().openapi({
      description:
        "Owning account. Templates are per account with no deployment-wide scope: platform admins must name one (422 when null or omitted). Account callers may omit it or send their own account.",
    }),
    specialty: z.string().nullable().optional().openapi({
      description:
        "Agent type (specialty) the template applies to. Required: null or omitted is a 422.",
    }),
    items: z.array(TemplateItemInputSchema),
  })
  .openapi("PutTemplateBody");

export const TemplateIdParamSchema = z.object({
  id: z.string().openapi({ param: { name: "id", in: "path" } }),
});

export const TemplateItemKeyQuerySchema = z.object({
  kind: TemplateItemKindSchema,
  key: z.string().min(1),
});

// ─── Principals (ACM-1.1) ─────────────────────────────────────────────────────

export const PrincipalSchema = z
  .object({
    id: z.string().openapi({ example: "clx1abc" }),
    type: z.enum(["user", "agent"]),
    email: z
      .string()
      .nullable()
      .openapi({ description: "null for agents", example: "o@acme.com" }),
    accountId: z.string().nullable().optional().openapi({
      description:
        "Account the user belongs to; null for users without membership (e.g. platform admins), omitted for agents",
      example: "clx1acc",
    }),
    role: z.enum(["owner", "member"]).nullable().optional().openapi({
      description:
        "Membership role; null for users without membership (e.g. platform admins), omitted for agents",
    }),
  })
  .openapi("Principal");

export const PrincipalLookupBodySchema = z
  .object({ ids: z.array(z.string().min(1)).max(500) })
  .openapi("PrincipalLookupBody");

export const PrincipalLookupResponseSchema = z
  .object({
    principals: z.array(PrincipalSchema),
    notFound: z.array(z.string()),
  })
  .openapi("PrincipalLookupResponse");

export const PrincipalByEmailQuerySchema = z.object({
  email: z
    .string()
    .min(1)
    .openapi({ param: { name: "email", in: "query" }, example: "o@acme.com" }),
});

// ─── Account lookup by repo (MA-2.5) ──────────────────────────────────────────

export const AccountRepoLookupBodySchema = z
  .object({ repos: z.array(z.string().min(1)).max(500) })
  .openapi("AccountRepoLookupBody");

export const AccountRepoLookupResponseSchema = z
  .object({
    repos: z.array(
      z.object({
        repo: z.string().openapi({ example: "acme/widgets" }),
        accountIds: z.array(z.string()).openapi({ example: ["acct-a"] }),
      }),
    ),
    singleAccount: z.boolean(),
    singleAccountId: z
      .string()
      .nullable()
      .openapi({ description: "Set only when singleAccount is true" }),
  })
  .openapi("AccountRepoLookupResponse");

// ─── Audit events (read API) ──────────────────────────────────────────────────

/**
 * Strict: an unknown query parameter is a 400, not silently ignored (a
 * misspelled filter would otherwise return the unfiltered trail).
 */
export const ListAuditEventsQuerySchema = z
  .object({
    agentId: z.string().min(1).optional(),
    accountId: z.string().min(1).optional(),
    actorName: z.string().min(1).optional(),
    action: z.string().min(1).optional().openapi({ example: "agent.env.set" }),
    outcome: z.enum(["success", "denied", "failed"]).optional(),
    from: z.string().datetime().optional().openapi({
      description: "Inclusive lower bound on createdAt",
      example: "2026-01-01T00:00:00Z",
    }),
    to: z.string().datetime().optional().openapi({
      description: "Exclusive upper bound on createdAt",
      example: "2026-02-01T00:00:00Z",
    }),
    limit: z.coerce.number().int().min(1).max(200).default(50).openapi({
      description: "Page size (max 200)",
      example: 50,
    }),
    cursor: z.string().min(1).optional().openapi({
      description: "nextCursor from the previous page",
    }),
  })
  .strict()
  .openapi("ListAuditEventsQuery");

export const AuditEventSchema = z
  .object({
    id: z.string(),
    createdAt: z.string().datetime(),
    actorKind: z.enum([
      "admin",
      "platform-read",
      "platform-ops",
      "agent",
      "session",
      "system",
    ]),
    actorName: z.string(),
    actorEmail: z.string().nullable(),
    actorScope: z.string(),
    action: z.string(),
    targetType: z.string(),
    targetId: z.string().nullable(),
    agentId: z.string().nullable(),
    accountId: z.string().nullable(),
    outcome: z.enum(["success", "denied", "failed"]),
    statusCode: z.number().int(),
    ip: z.string(),
    forwardedFor: z
      .string()
      .nullable()
      .openapi({ description: "Unverified client-supplied chain" }),
    userAgent: z.string(),
    requestId: z.string(),
    detail: z.unknown().openapi({
      description: "Typed detail: key names and ids only, never secret values",
    }),
  })
  .openapi("AuditEvent");

export const AuditEventsListResponseSchema = z
  .object({
    events: z.array(AuditEventSchema),
    nextCursor: z.string().nullable().openapi({
      description: "Pass as `cursor` for the next page; null on the last page",
    }),
  })
  .openapi("AuditEventsListResponse");

/** One secret a template item needs, for one agent. Names only. */
export const TemplateSecretStatusSchema = z
  .object({
    kind: z.enum(["credentialRoute", "mcpServer"]),
    key: z.string().openapi({ description: "The route or server name." }),
    name: z.string().openapi({ example: "WIDGET_TOKEN" }),
    scope: z.enum(["shared", "agent"]).openapi({
      description:
        "`shared`: the template references an account secret. `agent`: each agent supplies its own.",
    }),
    status: z.enum(["agent", "shared", "missing"]).openapi({
      description: "Whose secret is used; `missing` when there is none.",
    }),
    overridesShared: z.boolean().optional().openapi({
      description: "The agent's own secret replaces the shared one.",
    }),
  })
  .openapi("TemplateSecretStatus");
