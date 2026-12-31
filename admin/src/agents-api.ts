/**
 * agent/src/agents-api.ts
 * Admin CRUD API — OpenAPIHono app factory.
 *
 * Routes mounted at /agents/*. Full CRUD for:
 *   - Agent (create/read/update/delete — POST /agents (APA-2.1) and the web
 *     UI form at /admin/agents/new (see admin-ui.ts) both call the same
 *     createAgent() implementation (agents.ts, APA-1.1), so there is exactly
 *     one implementation of agent creation with two callers)
 *   - AgentEnv
 *   - AgentCronJob
 *   - AgentTool
 *   - AgentToken
 *   - AgentPlugin
 *
 * Routes are declared via createRoute() with Zod request/response schemas
 * (see openapi-schemas.ts). Malformed request bodies are rejected with 400 by
 * the OpenAPIHono defaultHook before reaching handlers.
 *
 * Auth: admin key (SHIPWRIGHT_ADMIN_API_KEYS) OR per-agent bearer token OR
 *       session cookie (httpOnly JWT, SHIPWRIGHT_SESSION_SECRET).
 * Cookie name: admin_session.
 */

import { CREDENTIAL_ROUTES_NOT_CONFIGURED_MESSAGE } from "@app-vitals/agent-lib/credential-source";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import {
  isPoolTimeoutError,
  type PoolLike,
  poolErrorContext,
  routeContextMiddleware,
} from "@app-vitals/agent-lib/pool-observability";
import { callerLabel } from "@app-vitals/agent-lib/request-context";
import type { RoutePolicyRule } from "@app-vitals/agent-lib/route-policy";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import { patternRouteResolver } from "@app-vitals/agent-lib/service-metrics";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { matchedRoutes } from "hono/route";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  ACCOUNT_CREATE_ERROR_MESSAGES,
  createAccountIdFromScope,
  getOwnerAgentSpecialty,
  isAccountCreateErrorCode,
} from "./account-agent-create.ts";
import type {
  AccountImageService,
  AccountRegistryService,
} from "./account-images.ts";
import {
  type ServicesMap,
  toServicesMap,
} from "./account-service-allowlist.ts";
import type { IsAdminSession } from "./admin-session.ts";
import { reconcileAgentAfterWorkloadChange } from "./agent-account-assignment.ts";
import {
  type AgentAskDeps,
  type AskChatClient,
  registerAgentAskRoutes,
} from "./agent-ask.ts";
import type { AgentChatTokenService } from "./agent-chat-tokens.ts";
import type { AgentConditionsService } from "./agent-conditions.ts";
import {
  type AgentCredentialRouteService,
  serializeAgentCredentialRoute,
} from "./agent-credential-routes.ts";
import type {
  AgentCronJobService,
  AgentCronJobWithRunSummary,
} from "./agent-cron-jobs.ts";
import type { AgentCronRunRecoveryService } from "./agent-cron-run-recovery.ts";
import type { AgentCronRunStatsService } from "./agent-cron-run-stats.ts";
import type { AgentCronRunService } from "./agent-cron-runs.ts";
import type { DeleteAgentFullyDeps } from "./agent-deletion.ts";
import { deleteAgentFully } from "./agent-deletion.ts";
import type { AgentEnvService } from "./agent-envs.ts";
import {
  type AgentGitHubAppService,
  serializeAgentGitHubApp,
} from "./agent-github-apps.ts";
import type { AgentGitHubInstallationsService } from "./agent-github-installations.ts";
import { IMAGE_UPDATED_REASON } from "./agent-image-assignment.ts";
import { AgentMarketplaceService } from "./agent-marketplaces.ts";
import { serializeAgentMcpServer } from "./agent-mcp-server-contract.ts";
import type { AgentMcpServerService } from "./agent-mcp-servers.ts";
import type { AgentMemberService } from "./agent-members.ts";
import type { AgentPluginService } from "./agent-plugins.ts";
import {
  type AgentProvisioner,
  hasPerAgentIdentity,
} from "./agent-provisioner.ts";
import type { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { runtimeEnvFieldsDescription } from "./agent-runtime-fields.ts";
import type { AgentServicesPreparer } from "./agent-services-preparer.ts";
import { AGENT_TEMPLATE_ITEM_KINDS } from "./agent-template-items.ts";
import type { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { type AgentTokenService, agentTokenKindOf } from "./agent-tokens.ts";
import type { AgentToolService } from "./agent-tools.ts";
import type {
  AgentToolsTokenService,
  ToolsTokenEnsurer,
} from "./agent-tools-token.ts";
import type { AgentService } from "./agents.ts";
import {
  createAgent,
  describeRepoNameCollision,
  resolveOwnerEmail,
} from "./agents.ts";
import {
  ANTHROPIC_CREDENTIALS_BLOCKED_CODE,
  AnthropicCredentialsBlockedError,
  anthropicCredentialKeysIn,
} from "./anthropic-credential-guard.ts";
import type { AdminApiKey, AdminAuthEnv, AdminScope } from "./api-auth.ts";
import {
  createAdminAuthFactory,
  isPlatformCaller,
  parseAdminApiKeys,
  requireAdminOrPlatformOps,
  requireAdminOrPlatformReader,
  requireScope,
} from "./api-auth.ts";
import {
  changesFor,
  presentKeys,
  safeRead,
  stageConfigAudit,
} from "./audit-config-detail.ts";
import { auditCallerLabel } from "./audit-context.ts";
import {
  describeEnvDelete,
  describeEnvWrite,
  snapshotEnv,
} from "./audit-env-detail.ts";
import { auditDetail, auditTarget } from "./audit-middleware.ts";
import {
  auditSettingsChange,
  readBeforeSettings,
} from "./audit-settings-diff.ts";
import {
  type CallerScopeResolver,
  memberOnlyCallerScopeResolver,
  scopeCanAdministerAgent,
  scopeCanConfigureAgent,
} from "./caller-scope.ts";
import type { ChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import type { ListExposedSecretKeys } from "./config-env.ts";
import {
  type CronRunNowDeps,
  registerCronRunNowRoutes,
} from "./cron-run-now.ts";
import {
  creatorFromScope,
  type MemberCreator,
} from "./ensure-account-member.ts";
import {
  ApiError,
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import { createGithubAppChecker } from "./github-app-checks.ts";
import type { GithubSyncService } from "./github-sync.ts";
import { normalizeGithubUsername } from "./github-username.ts";
import type { InstallationReposService } from "./installation-repos-service.ts";
import {
  assertManagedEnvWrite,
  MANAGED_ENV_NAMES_DESCRIPTION,
} from "./managed-env-names.ts";
import type { McpOAuthConnectService } from "./mcp-oauth-connect.ts";
import type { ModelSignInService } from "./model-sign-in-service.ts";
import {
  AddAgentReposBodySchema,
  AgentChatTokenUsageDailySchema,
  AgentConditionsSnapshotSchema,
  AgentCredentialRouteIdParamSchema,
  AgentCredentialRouteResolvedSchema,
  AgentCredentialRouteSchema,
  AgentCronJobSchema,
  AgentCronRunSchema,
  AgentEnvBodySchema,
  AgentEnvPatchBodySchema,
  AgentEnvResponseSchema,
  AgentGitHubAppIdParamSchema,
  AgentGitHubAppSchema,
  AgentGitHubInstallationsSnapshotSchema,
  AgentIdParamSchema,
  AgentMarketplaceSchema,
  AgentMcpServerIdParamSchema,
  AgentMcpServerResolvedSchema,
  AgentMcpServerSchema,
  AgentPluginSchema,
  AgentRepoParamSchema,
  AgentSummarySchema,
  AgentTokenSchema,
  AgentToolSchema,
  BakedMarketplacesResultSchema,
  ChatCredentialsWrapperSchema,
  ChatTokenStatsSchema,
  CreateAgentBodySchema,
  CreateAgentCredentialRouteBodySchema,
  CreateAgentCronJobBodySchema,
  CreateAgentCronRunBodySchema,
  CreateAgentGitHubAppBodySchema,
  CreateAgentMcpServerBodySchema,
  CreateAgentPluginBodySchema,
  CreateAgentTokenBodySchema,
  CreateAgentTokenResponseSchema,
  CreateAgentToolBodySchema,
  CreateChatCredentialBodySchema,
  CreateChatCredentialResponseSchema,
  CronIdParamSchema,
  CronRunIdParamSchema,
  CronRunOutcomesSchema,
  CronRunRecoveryReportSchema,
  CronRunsListSchema,
  CronRunTokenStatsSchema,
  CronsWithSummaryWrapperSchema,
  DeleteAgentBodySchema,
  DeleteAgentResultSchema,
  EnvKeyParamSchema,
  ErrorSchema,
  GithubAppGapSchema,
  InterruptedCronRunsSchema,
  ListCronRunsQuerySchema,
  MarkInterruptedCronRunsBodySchema,
  MarketplaceIdParamSchema,
  McpOAuthCallbackQuerySchema,
  McpOAuthCallbackResultSchema,
  McpOAuthDisconnectResultSchema,
  McpOAuthProbeBodySchema,
  McpOAuthProbeResultSchema,
  McpOAuthStartBodySchema,
  McpOAuthStartResultSchema,
  McpServerStatusReportResultSchema,
  type ModelBreakdownEntry,
  OkSchema,
  PatchAgentBodySchema,
  PatchAgentCronJobBodySchema,
  PatchAgentCronRunBodySchema,
  PatchAgentPluginBodySchema,
  PatchAgentToolBodySchema,
  PluginNameQuerySchema,
  PutAgentConditionsBodySchema,
  PutBakedMarketplacesBodySchema,
  PutGitHubInstallationsBodySchema,
  PutMcpServerStatusBodySchema,
  ServicesRejectionSchema,
  TemplateSecretStatusSchema,
  TokenIdParamSchema,
  ToolIdParamSchema,
  UpdateAgentCredentialRouteBodySchema,
  UpdateAgentGitHubAppBodySchema,
  UpdateAgentMcpServerBodySchema,
  UpsertAgentMarketplaceBodySchema,
  UpsertChatTokenDailyBodySchema,
} from "./openapi-schemas.ts";
import type { OpenWorkPort } from "./reconcile-open-work.ts";
import {
  blockRepoRemovalWork,
  previewRepoRemovalWork,
} from "./repo-removal-open-work.ts";
import type { SecretReferenceScope } from "./secret-references.ts";
import type { SelfServeConfig } from "./self-serve-config.ts";
import { normalizeStoredServices } from "./service-manifests.ts";
import type { ServiceReadinessState } from "./service-readiness.ts";
import type { SpecialtyDefaultsResolver } from "./specialty-defaults.ts";
import type { SpecialtyTypeResolver } from "./specialty-types.ts";
import { managedReconcileTargets } from "./startup-policy-reconcile.ts";
import {
  assertToolsTokenPreCheck,
  resolveAgentMintKind,
  type ToolsTokenPolicyRule,
} from "./tools-token-policy.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AdminDeps {
  agentService: Pick<
    AgentService,
    | "create"
    | "delete"
    | "list"
    | "getSummary"
    | "getDetail"
    | "exists"
    | "updateSelfHosted"
    // "updateFields" and "runTransaction" are only needed by createAgent()
    // (POST /agents, APA-2.1) — everything else in this file already went
    // through the narrower Pick above.
    | "updateFields"
    | "runTransaction"
  > &
    // PMK-1.4: optional so existing AdminDeps consumers stay valid; the
    // baked-marketplaces report route fails with a 500 when it is not wired.
    Partial<Pick<AgentService, "setBakedMarketplaces">>;
  agentEnvService: Pick<
    AgentEnvService,
    "upsert" | "patch" | "getByAgentId" | "deleteKey"
  >;
  /**
   * Names of the exposed secrets in an agent's config bundle, reported by
   * GET /agents/:id/envs to a key scoped to that agent. Optional (additive);
   * absent leaves the field out.
   */
  listExposedSecretKeys?: ListExposedSecretKeys;
  agentCronJobService: Pick<
    AgentCronJobService,
    | "list"
    | "listWithRunSummary"
    | "create"
    | "update"
    | "delete"
    | "reconcileSystemCrons"
    | "get"
    | "setEnabled"
    | "updatePreCheck"
  >;
  agentCronRunService: Pick<AgentCronRunService, "create" | "list" | "patch">;
  agentCronRunStatsService: Pick<
    AgentCronRunStatsService,
    "query" | "outcomes"
  >;
  /**
   * Report on the cron runs a restart cut off. Optional (additive); absent,
   * GET /agents/all/cron-runs/recovery 404s.
   */
  agentCronRunRecoveryService?: Pick<AgentCronRunRecoveryService, "report">;
  agentToolService: Pick<
    AgentToolService,
    "list" | "add" | "remove" | "toggle"
  >;
  agentTokenService: Pick<
    AgentTokenService,
    "create" | "listForAgent" | "revoke" | "validate"
  >;
  agentPluginService: Pick<
    AgentPluginService,
    "list" | "add" | "remove" | "removeByName"
  >;
  /**
   * PMK-1.2: remote plugin marketplaces. Optional (additive to the exported
   * AdminDeps): defaults to an AgentMarketplaceService over `prisma`.
   */
  agentMarketplaceService?: Pick<
    AgentMarketplaceService,
    "list" | "upsert" | "remove"
  >;
  /**
   * multi-github-apps 1.2: admin CRUD for the agent's GitHub Apps. Optional
   * (additive); absent means the /agents/{id}/github-apps routes answer 503.
   */
  agentGitHubAppService?: Pick<
    AgentGitHubAppService,
    "list" | "create" | "update" | "delete"
  >;
  /** Test seam for the GitHub App check on add (default: global fetch). */
  githubFetchFn?: typeof fetch;
  /**
   * Per-agent MCP servers. Optional (additive); absent means the
   * /agents/{id}/mcp-servers routes answer 503.
   */
  agentMcpServerService?: Pick<
    AgentMcpServerService,
    "list" | "create" | "update" | "delete" | "listResolved"
  >;
  /**
   * MCP setup UX 2.1: stores the proxy's per-server status report. Optional
   * (additive); absent means PUT /agents/{id}/mcp-servers/status answers 503.
   */
  agentMcpServerStatusService?: Pick<AgentMcpServerService, "reportStatus">;
  /**
   * Marks runs cut off by a restart. Optional (additive); absent means
   * POST /agents/{id}/cron-runs/interrupted answers 503.
   */
  agentCronRunInterruptionService?: Pick<
    AgentCronRunService,
    "markInterrupted"
  >;
  /**
   * Per-agent credential routes. Optional (additive); absent means the
   * /agents/{id}/credential-routes routes answer 503.
   */
  agentCredentialRouteService?: Pick<
    AgentCredentialRouteService,
    "list" | "create" | "update" | "delete" | "listResolved"
  >;
  /**
   * Per-agent runtime-only credentials (Slack tokens). Optional (additive);
   * absent means the /agents/{id}/runtime-credentials routes answer 503.
   */
  agentRuntimeCredentialService?: Pick<
    AgentRuntimeCredentialService,
    "list" | "set" | "delete" | "resolve"
  >;
  /**
   * MCP OAuth connect flow. Optional (additive); absent means the
   * /agents/{id}/mcp-oauth and .../mcp-servers/{serverId}/oauth routes answer 503.
   */
  mcpOAuthConnectService?: Pick<
    McpOAuthConnectService,
    "probe" | "start" | "callback" | "disconnect"
  >;
  agentMemberService: Pick<
    AgentMemberService,
    "add" | "listByAgentId" | "exists" | "listByEmail"
  >;
  /**
   * AENV-1.3: resolves an account image for PATCH /agents/{id} imageId.
   * Optional (additive); absent means an image cannot be assigned (409).
   */
  accountImageService?: Pick<AccountImageService, "get">;
  /** Lists an account's images for GET /agents/{id}/images; absent, the list is empty. */
  accountImageListService?: Pick<AccountImageService, "list">;
  /**
   * Resolves registry hosts for GET /agents/{id}/images. Optional: absent
   * (e.g. no encryption key), the host is reported as null.
   */
  accountRegistryService?: Pick<AccountRegistryService, "list">;
  /** Account-aware caller-scope resolver (SSP-2.1); defaults to AgentMember-only. */
  callerScopeResolver?: CallerScopeResolver;
  /**
   * Resolves a specialty name to its type record. Consumed
   * by POST /agents (createAgentRoute, APA-2.1) to seed AgentTool/AgentPlugin
   * rows from the resolved type during agent creation — the same
   * createAgent() call admin-ui.ts's POST /admin/agents form handler makes
   * with its own independently-constructed specialtyRegistry instance.
   * Required (not optional) because the route needs it unconditionally.
   */
  specialtyRegistry: SpecialtyTypeResolver;
  /** Extension-supplied specialty defaults, consulted before the built-in type. */
  specialtyDefaults?: SpecialtyDefaultsResolver;
  /** Mints and backfills per-agent tools-kind tokens (create, startup, reconcile). */
  toolsTokenService?: Pick<AgentToolsTokenService, "ensureAll"> &
    ToolsTokenEnsurer;

  /**
   * ATP-2.2: per-agent template reconcile engine. Optional (additive): backs
   * the /agents/{id}/template/* routes (503 when absent) and seeds the
   * resolved template inside POST /agents.
   */
  agentTemplateReconcileService?: Pick<
    AgentTemplateReconcileService,
    "reconcile" | "reset" | "setDetached"
  > &
    Partial<
      Pick<
        AgentTemplateReconcileService,
        "resolveSettings" | "resolveRepos" | "resolveMembers"
      >
    >;
  agentChatTokenService: Pick<
    AgentChatTokenService,
    "upsertDailyByModel" | "queryStats"
  >;
  agentGitHubInstallationsService: Pick<
    AgentGitHubInstallationsService,
    "push" | "get"
  >;
  /**
   * Backs PUT/GET /agents/:id/conditions. Optional (additive); absent means
   * the routes answer 503.
   */
  agentConditionsService?: Pick<AgentConditionsService, "push" | "get">;
  /**
   * IRM-1.7: optional host-supplied open-work port. When an agent's own repos
   * lose a repo (DELETE /agents/{id}/repos/{owner}/{name} or a PATCH that
   * drops repos) its open work there is blocked; absent means nothing is
   * listed or blocked.
   */
  openWork?: OpenWorkPort;
  /**
   * IRM-1.2: backs the admin-only GET /agents/:id/github-installation/repos
   * route. Optional (additive); absent means the enterprise Apps are not
   * wired and the route answers 503.
   */
  githubInstallationRepos?: Pick<InstallationReposService, "list">;
  /**
   * IRM-3.1: backs the admin-only /agents/:id/github-sync/{preview,apply}
   * routes. Optional (additive); absent means the enterprise Apps are not
   * wired and the routes answer 503.
   */
  githubSync?: Pick<GithubSyncService, "preview" | "apply">;
  /**
   * Retained solely as a pass-through to deleteAgentFully() (DELETE /agents/:id),
   * which has its own internal prisma.agent/prisma.agentEnv access — out of
   * scope for the AgentService migration. All other route handlers in this
   * file go through `agentService` instead of touching `prisma.agent.*`
   * directly.
   */
  prisma: Pick<PrismaClient, "agent" | "agentEnv">;
  /**
   * AENV-2.3: validates a services block against the account allowlist.
   * Optional (additive); PATCH with a non-null `services` is 422 without it.
   */
  agentServices?: Pick<AgentServicesPreparer, "prepare" | "save">;
  /**
   * Provisions (and tears down) the workload backing an agent. Defaults to a
   * no-op when Kubernetes provisioning is disabled (preserving create/delete
   * behavior without a cluster). See `agent-provisioner.ts`.
   */
  provisioner: AgentProvisioner;
  /**
   * Cleanup deps for the full delete-agent orchestration (DELETE /agents/:id
   * → deleteAgentFully()). Matches DeleteAgentFullyDeps's shapes exactly so
   * this app can pass them straight through. Production wiring in main.ts
   * defaults chatService to a no-op client and passes the extension-registered
   * serviceIntegrations (task-store: a no-op client) when their respective when their respective
   * URL/token env vars are unset (independent of SHIPWRIGHT_K8S_PROVISIONING),
   * so this stays required rather than optional — there is always a valid
   * (possibly no-op) value to inject.
   */
  serviceIntegrations: DeleteAgentFullyDeps["serviceIntegrations"];
  chatService: DeleteAgentFullyDeps["chatService"];
  slack: DeleteAgentFullyDeps["slack"];
  decrypt: DeleteAgentFullyDeps["decrypt"];
  /**
   * Optional stored Slack config token resolver (SCT-4.1; additive). When set,
   * DELETE /agents/:id deletes the Slack app with a minted token if no
   * xoxpToken is supplied. Absent keeps the paste-only behavior.
   */
  slackConfigTokens?: DeleteAgentFullyDeps["slackConfigTokens"];
  sessionSecret: string;
  /** Parsed SHIPWRIGHT_ADMIN_API_KEYS — optional; absent means env key auth is disabled. */
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Re-derives the session admin flag from the allow-list per request. */
  isAdminSession?: IsAdminSession;
  /** Extension-declared tools-token rules (tools-token-policy.ts). */
  toolsTokenPolicy?: readonly ToolsTokenPolicyRule[];
  /** Extension-declared runtime-token allow rules (tools-token-policy.ts). */
  runtimeTokenPolicy?: readonly RoutePolicyRule[];
  /**
   * Optional Sentry client for reporting unhandled errors. Undefined means
   * Sentry is not initialized (SENTRY_DSN unset) — onError simply skips the
   * capture call. Production wiring in main.ts passes the real `Sentry` from
   * `@sentry/bun` only when SENTRY_DSN is set.
   */
  sentryClient?: ErrorCapturingClient;
  /**
   * Admin's pg pool (PLO-1.3). When present, a pool-timeout error captured in
   * onError carries pool stats context plus route/server_name tags.
   */
  pool?: PoolLike;
  /** Resolved self-serve provisioning config (SSP-1.3). No consumers yet. */
  selfServe?: SelfServeConfig;
  /**
   * Chat-credential mint flag (SHIPWRIGHT_CHAT_TOKEN_MINT_ENABLED === "enabled",
   * see chat-credential-config.ts). Off (default) → the chat-credentials
   * routes 404.
   */
  chatCredentialsEnabled?: boolean;
  /**
   * Chat-service client behind the chat-credentials routes. Absent (chat
   * service not configured) → the routes 503. Distinct from `chatService`,
   * which is the always-present (possibly no-op) deletion-cleanup client.
   */
  chatCredentials?: Pick<
    ChatServiceProvisioningClient,
    "mintToken" | "revokeToken" | "listTokensForAgent"
  >;
  /** Saves `modelSignIn` on create; absent, a create naming one is rejected. */
  modelSignInService?: Pick<ModelSignInService, "save">;
  /** WIF-2.1: Anthropic federation is enabled; defaults to false. */
  anthropicFederationEnabled?: boolean;
  /**
   * COS-49.1: per-agent pod ServiceAccount flag
   * (SHIPWRIGHT_K8S_AGENT_POD_SERVICE_ACCOUNT_ENABLED). Off (default) -> PATCH
   * /agents/:id with podServiceAccountName returns 409.
   */
  podServiceAccountEnabled?: boolean;
  /**
   * Agent-to-agent ask (COS-31.1): flag + allowlist config, the AgentAsk
   * audit store and an injectable clock. Absent or flag off → the ask routes
   * 404. See agent-ask.ts.
   */
  agentAsk?: AgentAskDeps;
  /**
   * Cron run-now (COS-42.1): flag config, the stamp+audit store and an
   * injectable clock. Absent or flag off -> the run-now route 404s. See
   * cron-run-now.ts.
   */
  cronRunNow?: CronRunNowDeps;
  /**
   * Chat-service thread/message client behind POST /agents/:id/ask
   * (admin-boot wires the HttpChatClient the chat UI uses). Absent → the ask
   * route 503s, even with the flag on.
   */
  chatClient?: AskChatClient;
}

export type { AdminApiKey };
// Re-export for callers that need to build the map from an env string.
export { parseAdminApiKeys };

// ─── Response schema helpers ────────────────────────────────────────────────────

const ReconcileCronResultSchema = z
  .object({
    created: z.number().int(),
    updated: z.number().int(),
    deleted: z.number().int(),
  })
  .openapi("ReconcileCronResult");

const ReconcileAgentsResultSchema = z
  .object({
    recreated: z.array(z.string()),
    updated: z.array(z.string()),
    orphans: z.array(z.string()),
    failed: z.array(z.object({ agentId: z.string(), error: z.string() })),
    migrated: z.array(z.string()).openapi({
      description:
        "perAgent identity mode: agents moved (or, in a dry run, that would be moved) onto their own newly created identity",
    }),
    noOwner: z.array(z.string()).openapi({
      description:
        "perAgent identity mode: agents skipped because they have no owner; left unmodified",
    }),
    dryRun: z.boolean(),
  })
  .openapi("ReconcileAgentsResult");

const ReconcileAgentsQuerySchema = z
  .object({
    dryRun: z.enum(["true", "false"]).default("false").openapi({
      description:
        "Defaults to false (reconcile for real). Pass true to report what would be recreated, updated and moved to per-agent identity without changing anything.",
    }),
  })
  .openapi("ReconcileAgentsQuery");

const StripCredentialsQuerySchema = z
  .object({
    dryRun: z.enum(["true", "false"]).default("true").openapi({
      description:
        "Defaults to true (report only). Pass false to delete the keys.",
    }),
  })
  .openapi("StripCredentialsQuery");

const StripCredentialsResultSchema = z
  .object({
    dryRun: z.boolean(),
    agents: z.array(
      z.object({ agentId: z.string(), keys: z.array(z.string()) }),
    ),
  })
  .openapi("StripCredentialsResult");

const ProvisionAgentResultSchema = z
  .object({
    resourceName: z.string(),
    secretName: z.string(),
    deploymentName: z.string(),
  })
  .openapi("ProvisionAgentResult");

const ProvisionSkippedResultSchema = z
  .object({
    skipped: z.literal(true),
    reason: z.string(),
  })
  .openapi("ProvisionSkippedResult");

const ServiceReadinessSchema = z
  .object({
    service: z.string().openapi({ example: "db" }),
    state: z.enum(["ready", "not_ready", "missing"]),
  })
  .openapi("ServiceReadiness");

const GetAgentResultSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    slackId: z.string().nullable().optional(),
    selfHosted: z.boolean(),
    repos: z.array(z.string()),
    reviewAuthorAllowlist: z.array(z.string()),
    patchAuthorAllowlist: z.array(z.string()),
    restrictSlackToMembers: z.boolean(),
    specialty: z.string(),
    /** COS-49.1: the pod ServiceAccount; null when unset. */
    podServiceAccountName: z.string().nullable(),
    /** Owning account. Every agent belongs to one. */
    accountId: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    /**
     * Required env entries declared by the agent's type that have no
     * corresponding AgentEnv row yet. Each entry is either an env key or an
     * `A or B` any-of group — key names only, never values
     * (secrets_in_logs). Always present; informational only (ATS-4.2).
     */
    missingRequiredEnv: z.array(z.string()),
    modelSignIn: z.string().nullable().openapi({
      description: "The chosen model sign-in method; null when never chosen.",
      example: "claude_api_key",
    }),
    /**
     * Non-blocking warning surfaced when restrictSlackToMembers is set to
     * true on an agent with zero AgentMember rows — the save still succeeds,
     * this is informational only.
     */
    warning: z.string().optional(),
    /**
     * ATE-1.1: trial expiry tracking. trialExpiresAt is settable via
     * PATCH /agents/:id (see PatchAgentBodySchema). trialExpiryWarnedAt is
     * written internally by ATE-2.1's warning check — read-only via this
     * route, GET/PATCH responses only.
     */
    trialExpiresAt: z.string().datetime().nullable().optional(),
    trialExpiryWarnedAt: z.string().datetime().nullable().optional(),
    /** GHE-2.1: lower-cased GitHub login; null when unset. */
    githubUsername: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "octocat" }),
    /** AENV-1.3: the assigned account image; null when none. */
    imageId: z.string().nullable().optional().openapi({ example: "clx3ghi" }),
    /** AENV-2.3: normalized services map ({ name: { image: pinned ref, ... } }); null when none. */
    services: z.record(z.string(), z.unknown()).nullable().optional(),
    /**
     * AENV-3.4: readiness of each configured service pod, in services order.
     * Empty when the agent has no services. Only the GET /agents/{id} status
     * read fills it; a service whose state cannot be read is reported not_ready.
     */
    serviceReadiness: z
      .array(ServiceReadinessSchema)
      .optional()
      .openapi({ example: [{ service: "db", state: "ready" }] }),
    /**
     * PMK-1.4: names of the marketplaces baked into the agent's image, as last
     * reported by the runtime at boot. Read-only: only the runtime-authenticated
     * PUT /agents/:id/baked-marketplaces route writes it.
     */
    bakedMarketplaces: z
      .array(z.string())
      .optional()
      .openapi({ example: ["example-marketplace", "shipwright"] }),
    /** APM-1.3: the six real agent-policy fields (APM-1.1 DB columns). */
    autoPostReviews: z.boolean().openapi({ example: true }),
    allowSelfReview: z.boolean().openapi({ example: false }),
    minConfidence: z.number().int().openapi({ example: 75 }),
    maxFindings: z.number().int().openapi({ example: 5 }),
    cleanupMergedWorktrees: z.boolean().openapi({ example: true }),
    cleanupAfterDays: z.number().int().openapi({ example: 14 }),
    reviewOnRequest: z.boolean().openapi({ example: true }),
    reviewRetentionDays: z.number().int().openapi({ example: 30 }),
    /**
     * PAI-2.5: owner and Anthropic identity, so Platform and IT can trace an
     * agent to its Anthropic identity. Null when unset. k8sServiceAccountName
     * is deliberately not part of this response.
     */
    ownerEmail: z
      .string()
      .nullable()
      .openapi({ example: "jane.doe@example.com" }),
    anthropicIdentityName: z
      .string()
      .nullable()
      .openapi({ example: "shipwright-my-agent" }),
    anthropicServiceAccountId: z
      .string()
      .nullable()
      .openapi({ example: "svac_01ABC" }),
    anthropicFederationRuleId: z
      .string()
      .nullable()
      .openapi({ example: "fdrl_01XYZ" }),
  })
  .openapi("GetAgentResult");

const CronWrapperSchema = z
  .object({ cron: AgentCronJobSchema })
  .openapi("CronWrapper");

const ToolWrapperSchema = z
  .object({ tool: AgentToolSchema })
  .openapi("ToolWrapper");

const ToolsWrapperSchema = z
  .object({ tools: z.array(AgentToolSchema) })
  .openapi("ToolsWrapper");

const TokensWrapperSchema = z
  .object({ tokens: z.array(AgentTokenSchema) })
  .openapi("TokensWrapper");

const PluginWrapperSchema = z
  .object({ plugin: AgentPluginSchema })
  .openapi("PluginWrapper");

const MarketplaceWrapperSchema = z
  .object({ marketplace: AgentMarketplaceSchema })
  .openapi("MarketplaceWrapper");

const MarketplacesWrapperSchema = z
  .object({ marketplaces: z.array(AgentMarketplaceSchema) })
  .openapi("MarketplacesWrapper");

const PluginsWrapperSchema = z
  .object({ plugins: z.array(AgentPluginSchema) })
  .openapi("PluginsWrapper");

const jsonError = {
  content: { "application/json": { schema: ErrorSchema } },
};

const GitHubInstallationsSnapshotWrapperSchema = z
  .object({ snapshot: AgentGitHubInstallationsSnapshotSchema })
  .openapi("GitHubInstallationsSnapshotWrapper");

const AgentConditionsSnapshotWrapperSchema = z
  .object({ snapshot: AgentConditionsSnapshotSchema })
  .openapi("AgentConditionsSnapshotWrapper");

const CONDITIONS_UNCONFIGURED = "Agent conditions are not configured";

const GITHUB_APPS_UNCONFIGURED = "GitHub Apps are not configured";

const RepoFullNameSchema = z
  .string()
  .regex(/^[^/\s]+\/[^/\s]+$/, "must be owner/repo");

const InstallationSyncDetailShape = {
  complete: z.boolean().optional().openapi({
    description:
      "Whether the cached crawl is complete. While false the list may be partial.",
  }),
  syncedAt: z
    .string()
    .optional()
    .openapi({ description: "When the completed crawl finished (ISO 8601)." }),
  reposSeen: z
    .number()
    .int()
    .optional()
    .openapi({ description: "Repos in the cache (the N of 'N of M')." }),
  totalCount: z
    .number()
    .int()
    .optional()
    .openapi({ description: "GitHub's repo count, when known (the M)." }),
  lastError: z.string().optional(),
  rateLimitResetAt: z
    .string()
    .optional()
    .openapi({ description: "When the GitHub rate limit resets (ISO 8601)." }),
  attempts: z
    .number()
    .int()
    .optional()
    .openapi({ description: "Failed refresh attempts; absent when zero." }),
  nextAttemptAt: z.string().optional().openapi({
    description: "Next refresh attempt while backing off (ISO 8601).",
  }),
  leaseHolder: z
    .string()
    .optional()
    .openapi({ description: "Holder of a live refresh lease, if any." }),
  lastTickAt: z
    .string()
    .optional()
    .openapi({ description: "Last refresh tick on the snapshot (ISO 8601)." }),
};

const AppsStateSchema = z.enum(["lookup_only", "lookup_missing"]).openapi({
  description:
    "Present only when an App role is missing: `lookup_only` (the enterprise installer App is not configured: repo access is visible but Sync and the agent App's installation repos are unavailable) or `lookup_missing` (the lookup App is not configured). `reason` carries the matching text.",
});

const GithubInstallationReposListSchema = z
  .object({
    appId: z.number().int(),
    appsState: AppsStateSchema.optional(),
    reason: z.string().optional().openapi({
      description:
        "Set with `appsState`: why the installation repos cannot be changed here. The listing is the cached lookup crawl.",
    }),
    ...InstallationSyncDetailShape,
    orgs: z.array(
      z.object({
        org: z.string(),
        ...InstallationSyncDetailShape,
        repos: z.array(
          z.object({
            fullName: z.string(),
            userCanPush: z.boolean().optional().openapi({
              description:
                "Whether the agent's bound GitHub user can push, from cached access rows. Omitted when no username is bound or the org's access data is incomplete (a missing or errored pair is never reported as false).",
            }),
            accessCheckedAt: z.string().optional().openapi({
              description:
                "When the bound user's access to this repo was last checked (ISO 8601), when a cached row exists.",
            }),
            accessAttempts: z.number().int().optional().openapi({
              description:
                "Failed access checks for this repo since the last success, when any.",
            }),
            accessError: z.string().optional().openapi({
              description: "Last access-check error for this repo, when any.",
            }),
          }),
        ),
      }),
    ),
  })
  .openapi("GithubInstallationReposList");

const OpenWorkItemSchema = z.object({
  id: z.string(),
  repo: z.string(),
  title: z.string().optional(),
});

const OrgSkipDetailSchema = z
  .object({
    lookupSnapshotFound: z.boolean().optional(),
    crawls: z
      .array(
        z.object({
          completedAt: z.string().nullable(),
          lastError: z.string().nullable().optional(),
          rateLimitResetAt: z.string().nullable().optional(),
        }),
      )
      .optional(),
    totalRepos: z.number().int().optional(),
    reposWithOkAccess: z.number().int().optional(),
    reposMissingAnswer: z.number().int().optional(),
    errorRows: z.number().int().optional(),
    terminalRows: z.number().int().optional(),
    maxAttempts: z.number().int().optional(),
    rowErrors: z.array(z.string()).optional(),
    oldestCheckedAt: z.string().optional(),
  })
  .openapi("GithubSyncOrgSkipDetail");

const SkippedOrgsSchema = z.array(
  z.object({
    org: z.string(),
    reason: z.string(),
    detail: OrgSkipDetailSchema.optional().openapi({
      description:
        "Why the org was skipped, for cached data: whether the lookup snapshot was found, each crawl's completedAt/lastError/rateLimitResetAt, repo and access-row counts, and the oldest-checked time when stale.",
    }),
  }),
);

const GithubSyncPreviewSchema = z
  .object({
    status: z.enum(["previewed", "skipped"]).openapi({
      description:
        "`skipped` (not an error) when no GitHub username is bound, the user is not found or unverified, the agent has no GitHub App, or the Apps are not configured; `reason` says why.",
    }),
    reason: z.string().optional(),
    appsState: AppsStateSchema.optional(),
    appAdds: z.array(z.string()).optional().openapi({
      description:
        "Repos the bound user can push to, in orgs the agent App is installed on with a complete access listing, that are not on the installation. No cap.",
    }),
    appRemoves: z.array(z.string()).optional().openapi({
      description: "Installation repos the bound user can no longer push to.",
    }),
    agentRemoves: z.array(z.string()).optional().openapi({
      description:
        "Configured agent repos the bound user can no longer push to. The agent's repos are never added to.",
    }),
    skippedOrgs: SkippedOrgsSchema.optional().openapi({
      description:
        "Orgs whose access listing is missing, partial or failed, whose cached access data is incomplete or stale, or whose lookup App is not installed or installed on selected repositories only, or whose agent App installation is on All repositories (uninstall and reinstall with selected repositories); nothing there is added or removed. `reason` says why (for stale data, when it was checked).",
    }),
    openWork: z.array(OpenWorkItemSchema).optional().openapi({
      description:
        "The agent's open tasks and PRs on the removed repos that the removals would block; empty when no open-work port is wired.",
    }),
    warnings: z.array(z.string()).optional(),
  })
  .openapi("GithubSyncPreview");

const GithubSyncApplyBodySchema = z
  .object({
    appAdds: z.array(RepoFullNameSchema).max(500).default([]).openapi({
      description:
        "Repos (owner/repo) the admin confirmed to add to the agent App's installation.",
    }),
    appRemoves: z.array(RepoFullNameSchema).max(500).default([]).openapi({
      description:
        "Repos the admin confirmed to remove from the agent App's installation.",
    }),
    agentRemoves: z.array(RepoFullNameSchema).max(500).default([]).openapi({
      description:
        "Repos the admin confirmed to remove from the agent's repos.",
    }),
    confirmRemovals: z.boolean().optional().openapi({
      description:
        "Required when more than 10 distinct repos would be removed.",
    }),
  })
  .openapi("GithubSyncApplyBody");

const GithubSyncApplyResultSchema = z
  .object({
    status: z.enum(["applied", "noop", "skipped"]),
    reason: z.string().optional(),
    appsState: AppsStateSchema.optional(),
    auditId: z.string().optional(),
    appAdds: z.array(z.string()).optional(),
    appRemoves: z.array(z.string()).optional(),
    agentRemoves: z.array(z.string()).optional(),
    notApplied: z
      .array(z.object({ repo: z.string(), reason: z.string() }))
      .optional()
      .openapi({
        description:
          "Confirmed repos left alone: access changed since the preview, the org was skipped, or the repo is not where the change expected it.",
      }),
    skippedOrgs: SkippedOrgsSchema.optional(),
    warnings: z.array(z.string()).optional(),
  })
  .openapi("GithubSyncApplyResult");

// ─── Route definitions ──────────────────────────────────────────────────────────

const reconcileAgentsRoute = createRoute({
  method: "post",
  path: "/agents/reconcile",
  summary: "Reconcile all agents' K8s state",
  description:
    "Admin or `platform.ops` key (`platform.read` keys, agent tokens and non-admin sessions get 403). Fleet-wide: reconciles Kubernetes Deployment state against all managed (non-self-hosted) agents in the DB, returning the recreated/updated deployments plus any orphaned deployments or per-agent failures. In perAgent Anthropic identity mode it also creates the missing identity of each existing agent that has an owner and moves its Deployment off the shared ServiceAccount (`migrated`); agents with no owner are listed in `noOwner` and left alone. Pass `dryRun=true` to only report: nothing is created, saved or patched.",
  request: { query: ReconcileAgentsQuerySchema },
  responses: {
    200: {
      description: "Reconciliation summary",
      content: { "application/json": { schema: ReconcileAgentsResultSchema } },
    },
    403: { description: "Forbidden", ...jsonError },
  },
});

const stripFederationCredentialsRoute = createRoute({
  method: "post",
  path: "/agents/federation/strip-credentials",
  summary: "Strip Anthropic credentials from agents' saved env bundles",
  description:
    "Admin-only, one-off migration (WIF-2.2) for moving a deployment to Anthropic workload identity federation. Deletes CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN from every non-self-hosted agent's stored env bundle. `dryRun` defaults to true: nothing is deleted and the response lists what would be. Only agents holding at least one of the keys are listed, so a second applied call returns an empty list. Values are never returned or logged.",
  request: { query: StripCredentialsQuerySchema },
  responses: {
    200: {
      description: "Agents (and key names) removed, or that would be removed",
      content: {
        "application/json": { schema: StripCredentialsResultSchema },
      },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
  },
});

const provisionAgentRoute = createRoute({
  method: "post",
  path: "/agents/{id}/provision",
  summary: "Provision an agent's K8s workload",
  description:
    'Admin-only. Provisions or re-provisions the Kubernetes workload for a single managed agent — idempotent, safe to call on an already-provisioned agent. For self-hosted agents, returns `{ skipped: true, reason: "self-hosted" }` with no K8s changes.',
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description:
        "Agent provisioned (or already-provisioned — idempotent), or skipped for self-hosted agents",
      content: {
        "application/json": {
          schema: z.union([
            ProvisionAgentResultSchema,
            ProvisionSkippedResultSchema,
          ]),
        },
      },
    },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent not found", ...jsonError },
  },
});

/** Optional account narrowing for the fleet-wide list and stats routes. */
const accountFilterQuerySchema = z
  .object({
    accountId: z.string().min(1).optional().openapi({ example: "acct_123" }),
  })
  .openapi("AccountFilterQuery");

const listAgentsRoute = createRoute({
  method: "get",
  path: "/agents",
  request: { query: accountFilterQuerySchema },
  summary: "List all agents",
  description:
    "Admin or a `platform.read` / `platform.ops` key. Returns every agent's `id`, `name`, `selfHosted`, and `specialty` — used for metrics name resolution. Optional `accountId` restricts the list to that account's agents; a non-admin caller naming an account other than its own gets 403.",
  responses: {
    200: {
      description: "List of agents",
      content: { "application/json": { schema: z.array(AgentSummarySchema) } },
    },
    403: { description: "Forbidden", ...jsonError },
  },
});

const createAgentRoute = createRoute({
  method: "post",
  path: "/agents",
  summary: "Create an agent",
  description:
    'Admin-only. Validates name/specialty, creates the Agent row, seeds AgentTool/AgentPlugin rows from the resolved type, attaches repos/allowlists/members, patches Claude credentials, and provisions Kubernetes when `runtime` is "in-cluster" — the same createAgent() implementation (APA-1.1) the web UI form at /admin/agents/new uses. Transactional: on any failure zero rows persist, and this route never returns a partial-success 200. Returns the created agent in the same shape as GET /agents/:id. A name managed elsewhere in `env` (a stored token, chat app value, model sign-in value or platform-minted name) is refused with 422.',
  request: {
    body: {
      content: { "application/json": { schema: CreateAgentBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Agent created",
      content: { "application/json": { schema: GetAgentResultSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
    422: { description: "A name in env is managed elsewhere", ...jsonError },
  },
});

const getAgentRoute = createRoute({
  method: "get",
  path: "/agents/{id}",
  summary: "Get an agent",
  description:
    "Admin or a `platform.read` / `platform.ops` key. Returns the full agent record including `selfHosted`, `repos`, `reviewAuthorAllowlist`, `patchAuthorAllowlist`, `restrictSlackToMembers`, `specialty`, `accountId`, and `missingRequiredEnv` — required env entries declared by the agent's type with no corresponding AgentEnv row yet (informational only); each entry is either an env key or an `A or B` any-of group (e.g. `CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY`) satisfied when any listed key is set. Model credentials are checked for the chosen sign-in method only (`modelSignIn`), and not at all for an agent whose method is inferred from what it has.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Full agent record",
      content: { "application/json": { schema: GetAgentResultSchema } },
    },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent not found", ...jsonError },
  },
});

const AgentImageSchema = z
  .object({
    id: z.string(),
    registryHost: z.string().nullable().openapi({ example: "ghcr.io" }),
    repository: z.string().openapi({ example: "my-org/agent" }),
    tag: z.string().openapi({ example: "1.2.3" }),
    digest: z.string().nullable(),
    digestState: z.enum(["resolved", "unresolved"]).openapi({
      description: "`resolved` once the tag has been pinned to a digest.",
    }),
    platformBaseVersion: z.string().nullable(),
  })
  .openapi("AgentImage");

const listAgentImagesRoute = createRoute({
  method: "get",
  path: "/agents/{id}/images",
  summary: "List the images available to an agent",
  description:
    "Read-only. Lists the images registered for the agent's account (the ones `imageId` on PATCH /agents/{id} accepts). Follows the generic agent read rule: anyone with access to the agent. Never returns credentials.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Images of the agent's account",
      content: {
        "application/json": {
          schema: z
            .object({ images: z.array(AgentImageSchema) })
            .openapi("AgentImageList"),
        },
      },
    },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent not found", ...jsonError },
  },
});

const resetAgentServiceRoute = createRoute({
  method: "post",
  path: "/agents/{id}/services/{service}/reset",
  summary: "Reset one of the agent's services",
  description:
    "Platform admins, agent members and the account owner (same access as PATCH /agents/{id}). Restarts the service's pods (a rollout restart), discarding its ephemeral data, and returns the service's readiness as read right after the restart (typically not_ready until the new pod is up; poll GET /agents/{id} `serviceReadiness`). 404 when the agent or the service is not found; 503 when this deployment has no service pods.",
  request: {
    params: AgentIdParamSchema.extend({
      service: z.string().openapi({ example: "db" }),
    }),
  },
  responses: {
    200: {
      description: "Service restarted",
      content: { "application/json": { schema: ServiceReadinessSchema } },
    },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent or service not found", ...jsonError },
    503: { description: "Service pods are not available", ...jsonError },
  },
});

const patchAgentRoute = createRoute({
  method: "patch",
  path: "/agents/{id}",
  summary: "Update an agent",
  description:
    "Updates `services` (platform admins, agent members and the account owner — a `platform.ops` key gets 403; a compose-style YAML document, or `null` to clear; every image must be on the account allowlist and is stored pinned to its approved digest), `selfHosted` (platform admin only to change — 403 otherwise; sending the current value is a no-op), `repos`, `reviewAuthorAllowlist`, `patchAuthorAllowlist`, `restrictSlackToMembers`, `slackId`, `trialExpiresAt` (platform admin only to change — 403 otherwise; sending the current value is a no-op; `null` clears it), `githubUsername` (platform admin only — 403 otherwise; `null` clears it; lower-cased on save; 422 for invalid GitHub login syntax; no GitHub call), `accountId` (platform admin only — 403 for session members; reassigns the agent, it cannot be cleared; reconciles the workload of in-cluster agents; does not move historical task-store rows), `imageId` (platform admins, agent members and the account owner — a `platform.ops` key gets 403; an image of the agent's effective account or `null` to clear; 422 otherwise), and/or `podServiceAccountName` (platform admin only — 403 otherwise; `null` clears it; 409 unless SHIPWRIGHT_K8S_AGENT_POD_SERVICE_ACCOUNT_ENABLED is on; 422 for agents with a per-agent federated identity; reconciles the workload so the pod is recreated under the new ServiceAccount). `specialty` (platform admin only — 403 otherwise; 422 when the type is unknown; a no-op when unchanged; otherwise persists the new type, reconciles the agent's system crons against it — system crons the new type does not declare are deleted, user crons survive — and reconciles the workload of in-cluster agents so the pod runs the image mapped to the new specialty). `trialExpiryWarnedAt` is not updatable via this route. `repos` here REPLACES the whole list; for incremental changes use `POST /agents/{id}/repos` (add) and `DELETE /agents/{id}/repos/{owner}/{name}` (remove). Returns the updated agent, including a `warning` field when `restrictSlackToMembers` is set true on an agent with zero members.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: { "application/json": { schema: PatchAgentBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Agent updated",
      content: { "application/json": { schema: GetAgentResultSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent not found", ...jsonError },
    409: {
      description:
        "podServiceAccountName supplied while the pod ServiceAccount flag is off",
      ...jsonError,
    },
    422: {
      description:
        "podServiceAccountName supplied for an agent with a per-agent federated identity, `specialty` naming an unknown type, or a `services` block that is invalid or names an image not on the account allowlist (code image_not_allowlisted, with the image and an add_to_allowlist action)",
      content: { "application/json": { schema: ServicesRejectionSchema } },
    },
  },
});

const addAgentReposRoute = createRoute({
  method: "post",
  path: "/agents/{id}/repos",
  summary: "Add repos to an agent",
  description:
    "Admin, the agent's own key, or platform.ops. Additive alternative to `PATCH /agents/{id}` (which replaces the whole `repos` array): unions the given `org/repo` entries into the agent's current list, preserving the order of existing entries and appending new ones. Idempotent — adding a repo the agent already has is a no-op. 400 when the resulting list has two repos sharing a basename. Returns the full updated agent.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: { "application/json": { schema: AddAgentReposBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Repos added (or already present)",
      content: { "application/json": { schema: GetAgentResultSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent not found", ...jsonError },
  },
});

const removeAgentRepoRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/repos/{owner}/{name}",
  summary: "Remove a repo from an agent",
  description:
    "Admin, the agent's own key, or platform.ops. Removes one `owner/name` repo from the agent's `repos`, preserving the order of the rest. The agent's open work on the repo is blocked through the optional open-work port (a failure there is a warning; the removal still succeeds), whoever the caller is; re-adding the repo never unblocks it. 404 when the agent does not have that repo. Returns the full updated agent.",
  request: { params: AgentRepoParamSchema },
  responses: {
    200: {
      description: "Repo removed",
      content: { "application/json": { schema: GetAgentResultSchema } },
    },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent or repo not found", ...jsonError },
  },
});

const repoRemovalPreviewRoute = createRoute({
  method: "get",
  path: "/agents/{id}/repos/{owner}/{name}/removal-preview",
  summary: "Preview the open work blocked by removing a repo from an agent",
  description:
    "Admin or session member. Read-only: lists the agent's open tasks and PRs that removing `owner/name` from its repos would block (via the optional open-work port); nothing is changed. `openWork` is empty when no port is wired; a port failure is reported in `warnings`. 404 when the agent does not have that repo.",
  request: { params: AgentRepoParamSchema },
  responses: {
    200: {
      description: "Open work that would be blocked",
      content: {
        "application/json": {
          schema: z.object({
            repo: z.string(),
            openWork: z.array(
              z.object({
                id: z.string(),
                repo: z.string(),
                title: z.string().optional(),
              }),
            ),
            warnings: z.array(z.string()),
          }),
        },
      },
    },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent or repo not found", ...jsonError },
  },
});

const deleteAgentRoute = createRoute({
  method: "delete",
  path: "/agents/{id}",
  summary: "Delete an agent",
  description:
    "Admin-only. Runs the full deleteAgentFully() teardown: deprovisions the K8s workload, removes the agent's per-agent Anthropic identity when it has one (federation rule, then Anthropic service account, then Kubernetes ServiceAccount), revokes task-store and chat-service tokens, deletes chat threads, and — if an `xoxpToken` is supplied, or a stored Slack config token resolves for the agent's account (else the deployment default) — deletes the Slack app. The Agent row (and its cascade-deleted child records) is deleted last, only if every automatable step succeeded; `agentDeleted: false` means the row was preserved and the call is safe to retry.",
  request: {
    params: AgentIdParamSchema,
    body: {
      required: false,
      content: { "application/json": { schema: DeleteAgentBodySchema } },
    },
  },
  responses: {
    200: {
      description:
        "Delete outcome — agentDeleted is false when a cleanup step failed; the Agent row is preserved for retry",
      content: { "application/json": { schema: DeleteAgentResultSchema } },
    },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Agent not found", ...jsonError },
  },
});

const upsertEnvsRoute = createRoute({
  method: "post",
  path: "/agents/{id}/envs",
  summary: "Replace all env vars",
  description: `Bulk-replaces all env vars for the agent atomically. Values are stored encrypted (AES-256-GCM). ${runtimeEnvFieldsDescription()} ${MANAGED_ENV_NAMES_DESCRIPTION}`,
  request: {
    params: AgentIdParamSchema,
    body: { content: { "application/json": { schema: AgentEnvBodySchema } } },
  },
  responses: {
    201: {
      description: "Env vars replaced",
      content: { "application/json": { schema: OkSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    422: { description: "A name is managed elsewhere", ...jsonError },
  },
});

const getEnvsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/envs",
  summary: "Get env vars",
  description:
    "Returns the agent's env vars. Non-secret values are decrypted; values flagged secret are masked as `***` and their keys listed in `secretKeys`. For a key scoped to the agent, `exposedSecretKeys` also names (never the values) the exposed secrets in its config bundle env; a name an env var overrides, or the bundle otherwise does not deliver as that secret, is not listed.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Decrypted env vars",
      content: { "application/json": { schema: AgentEnvResponseSchema } },
    },
  },
});

const patchEnvsRoute = createRoute({
  method: "patch",
  path: "/agents/{id}/envs",
  summary: "Update specific env vars",
  description: `Updates only the specified keys, leaving other existing env vars untouched. ${runtimeEnvFieldsDescription()} ${MANAGED_ENV_NAMES_DESCRIPTION}`,
  request: {
    params: AgentIdParamSchema,
    body: {
      content: { "application/json": { schema: AgentEnvPatchBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Env vars updated",
      content: { "application/json": { schema: OkSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    422: { description: "A name is managed elsewhere", ...jsonError },
  },
});

const deleteEnvKeyRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/envs/{key}",
  summary: "Delete an env var",
  description: "Deletes a single env var by key.",
  request: { params: EnvKeyParamSchema },
  responses: {
    204: { description: "Key deleted" },
  },
});

const GitHubAppWrapperSchema = z
  .object({ app: AgentGitHubAppSchema })
  .openapi("AgentGitHubAppWrapper");

const GitHubAppsWrapperSchema = z
  .object({ apps: z.array(AgentGitHubAppSchema) })
  .openapi("AgentGitHubAppsWrapper");

const GitHubAppCreatedSchema = z
  .object({
    app: AgentGitHubAppSchema,
    gaps: z.array(GithubAppGapSchema).optional(),
  })
  .openapi("AgentGitHubAppCreated");

const listGitHubAppsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/github-apps",
  summary: "List GitHub Apps",
  description:
    "Returns the agent's GitHub Apps in priority order (lowest wins). Private keys and client secrets are write-only: only `hasPrivateKey` / `hasClientSecret` flags are returned.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of GitHub Apps",
      content: { "application/json": { schema: GitHubAppsWrapperSchema } },
    },
    503: { description: "GitHub Apps not configured", ...jsonError },
  },
});

const createGitHubAppRoute = createRoute({
  method: "post",
  path: "/agents/{id}/github-apps",
  summary: "Add a GitHub App",
  description:
    "Adds a GitHub App to the agent. The private key and client secret are encrypted and never returned. The stored App is then checked against GitHub and any `gaps` (rejected key, missing permission, uncovered repo, not installed, could not check) are returned as warnings; they never refuse the add. 409 when the agent already has this `appId`; 422 on an invalid field.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: CreateAgentGitHubAppBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "GitHub App added",
      content: { "application/json": { schema: GitHubAppCreatedSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    409: { description: "App already added", ...jsonError },
    422: { description: "Invalid field", ...jsonError },
    503: { description: "GitHub Apps not configured", ...jsonError },
  },
});

const updateGitHubAppRoute = createRoute({
  method: "patch",
  path: "/agents/{id}/github-apps/{appRowId}",
  summary: "Update a GitHub App",
  description:
    "Partial update: omitted fields are unchanged, null clears a nullable field. `privateKey` / `clientSecret` replace the stored secret and are never returned.",
  request: {
    params: AgentGitHubAppIdParamSchema,
    body: {
      content: {
        "application/json": { schema: UpdateAgentGitHubAppBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "GitHub App updated",
      content: { "application/json": { schema: GitHubAppWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    404: { description: "GitHub App not found", ...jsonError },
    422: { description: "Invalid field", ...jsonError },
    503: { description: "GitHub Apps not configured", ...jsonError },
  },
});

const deleteGitHubAppRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/github-apps/{appRowId}",
  summary: "Remove a GitHub App",
  description:
    "Removes the app row by id. 404 when the id does not exist or belongs to a different agent.",
  request: { params: AgentGitHubAppIdParamSchema },
  responses: {
    204: { description: "GitHub App removed" },
    404: { description: "GitHub App not found", ...jsonError },
    503: { description: "GitHub Apps not configured", ...jsonError },
  },
});

const RuntimeCredentialNameParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  name: z.string().openapi({ example: "SLACK_BOT_TOKEN" }),
});

const AgentRuntimeCredentialSchema = z
  .object({
    name: z.string().openapi({ example: "SLACK_BOT_TOKEN" }),
    updatedAt: z.string(),
  })
  .openapi("AgentRuntimeCredential");

const RuntimeCredentialsWrapperSchema = z
  .object({ credentials: z.array(AgentRuntimeCredentialSchema) })
  .openapi("AgentRuntimeCredentialsWrapper");

const SetRuntimeCredentialsBodySchema = z
  .object({
    values: z.record(z.string(), z.string()).openapi({
      description:
        "Values by name. Only `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `GROQ_API_KEY`, `ELEVENLABS_API_KEY`, `SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN`, `SHIPWRIGHT_AGENT_TOOLS_API_KEY` and `GH_TOKEN` are accepted. Never returned.",
      example: { SLACK_BOT_TOKEN: "xoxb-..." },
    }),
  })
  .strict()
  .openapi("SetAgentRuntimeCredentialsBody");

const RuntimeCredentialsResolvedWrapperSchema = z
  .object({
    credentials: z.record(z.string(), z.string()).openapi({
      description: "Decrypted values by name. Never log.",
    }),
  })
  .openapi("AgentRuntimeCredentialsResolvedWrapper");

const listRuntimeCredentialsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/runtime-credentials",
  summary: "List runtime credentials",
  description:
    "Returns the names of the agent's runtime-only credentials (the Slack bot and app tokens, the Groq and ElevenLabs API keys) with their update time. Values are never returned.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Stored runtime credential names",
      content: {
        "application/json": { schema: RuntimeCredentialsWrapperSchema },
      },
    },
    503: { description: "Runtime credentials not configured", ...jsonError },
  },
});

const setRuntimeCredentialsRoute = createRoute({
  method: "put",
  path: "/agents/{id}/runtime-credentials",
  summary: "Set runtime credentials",
  description:
    "Stores the given runtime-only credentials (other stored names are unchanged). Values are encrypted and never returned; the response lists names only. 422 on an unknown name or an empty value. Only a member of the agent, its account owner or an admin may call this (403 otherwise).",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: SetRuntimeCredentialsBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Stored runtime credential names",
      content: {
        "application/json": { schema: RuntimeCredentialsWrapperSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    403: { description: "Only the agent owner or an admin", ...jsonError },
    422: { description: "Unknown name or empty value", ...jsonError },
    503: { description: "Runtime credentials not configured", ...jsonError },
  },
});

const deleteRuntimeCredentialRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/runtime-credentials/{name}",
  summary: "Remove a runtime credential",
  description:
    "Removes one runtime-only credential by name. 404 when it is not stored.",
  request: { params: RuntimeCredentialNameParamSchema },
  responses: {
    204: { description: "Runtime credential removed" },
    403: { description: "Only the agent owner or an admin", ...jsonError },
    404: { description: "Runtime credential not found", ...jsonError },
    503: { description: "Runtime credentials not configured", ...jsonError },
  },
});

const resolvedRuntimeCredentialsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/runtime-credentials/resolved",
  summary: "Resolve runtime credentials (runtime only)",
  description:
    "Returns the agent's runtime-only credentials decrypted, by name. Accepted only for the agent's own runtime-kind token: tools-kind tokens, other agents' tokens, admin keys and sessions get 403.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Decrypted runtime credentials by name",
      content: {
        "application/json": {
          schema: RuntimeCredentialsResolvedWrapperSchema,
        },
      },
    },
    403: { description: "Not a runtime-kind token", ...jsonError },
    503: { description: "Runtime credentials not configured", ...jsonError },
  },
});

const CredentialRouteWrapperSchema = z
  .object({
    route: AgentCredentialRouteSchema,
    warnings: z.array(z.string()).optional().openapi({
      description: "Present only when the write needs attention.",
    }),
  })
  .openapi("AgentCredentialRouteWrapper");

const CredentialRoutesWrapperSchema = z
  .object({ routes: z.array(AgentCredentialRouteSchema) })
  .openapi("AgentCredentialRoutesWrapper");

const CredentialRoutesResolvedWrapperSchema = z
  .object({ routes: z.array(AgentCredentialRouteResolvedSchema) })
  .openapi("AgentCredentialRoutesResolvedWrapper");

const listCredentialRoutesRoute = createRoute({
  method: "get",
  path: "/agents/{id}/credential-routes",
  summary: "List credential routes",
  description:
    "Returns the agent's credential routes by name. A literal credential is shown as `***`; its value is never returned. The platform route groups are on for every agent, with no operator step: the groups' routes (`api`: `task-store`, `admin`, `chat`; `git`: `git`, scoped to the agent's repos; `gh`: `gh`, on the GitHub API) are generated from code and listed with the id `platform:<name>`; they have no stored row (update and delete answer 404), and a stored route of the same name is left out.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of credential routes",
      content: {
        "application/json": { schema: CredentialRoutesWrapperSchema },
      },
    },
    503: { description: "Credential routes not configured", ...jsonError },
  },
});

const createCredentialRouteRoute = createRoute({
  method: "post",
  path: "/agents/{id}/credential-routes",
  summary: "Add a credential route",
  description:
    "Adds a credential route to the agent. The credential is a reference such as `secret:NAME`: a new literal `credentialValue` is a 422. 409 when the agent already has this `name`; 422 on an invalid or unknown field. Only the agent's owner or an admin may call this (403 otherwise).",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: CreateAgentCredentialRouteBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "Credential route added",
      content: { "application/json": { schema: CredentialRouteWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    403: { description: "Only the agent owner or an admin", ...jsonError },
    409: { description: "Name already used", ...jsonError },
    422: { description: "Invalid or unknown field", ...jsonError },
    503: { description: "Credential routes not configured", ...jsonError },
  },
});

const resolvedCredentialRoutesRoute = createRoute({
  method: "get",
  path: "/agents/{id}/credential-routes/resolved",
  summary: "Resolve credential routes (runtime only)",
  description:
    "Returns the agent's enabled credential routes with decrypted credentials, including the generated platform routes of its switched-on groups (same collision rule as the list). Accepted only for the agent's own runtime-kind token: tools-kind tokens, other agents' tokens, admin keys and sessions get 403.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Enabled credential routes with decrypted credentials",
      content: {
        "application/json": { schema: CredentialRoutesResolvedWrapperSchema },
      },
    },
    403: { description: "Not a runtime-kind token", ...jsonError },
    503: { description: "Credential routes not configured", ...jsonError },
  },
});

const updateCredentialRouteRoute = createRoute({
  method: "patch",
  path: "/agents/{id}/credential-routes/{routeId}",
  summary: "Update a credential route",
  description:
    "Partial update: omitted fields are unchanged. A stored literal is kept when `credentialValue` is omitted or `***`; a new literal, or a switch to `literal`, is a 422. For a new value use `credentialSource` `secret:NAME`, or move the stored one with `POST /agents/{id}/secret-moves`. Editing a route added by the agent's template (`source` `template`) makes it `custom`, so the template no longer changes it.",
  request: {
    params: AgentCredentialRouteIdParamSchema,
    body: {
      content: {
        "application/json": { schema: UpdateAgentCredentialRouteBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Credential route updated",
      content: { "application/json": { schema: CredentialRouteWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    403: { description: "Only the agent owner or an admin", ...jsonError },
    404: { description: "Credential route not found", ...jsonError },
    409: { description: "Name already used", ...jsonError },
    422: { description: "Invalid or unknown field", ...jsonError },
    503: { description: "Credential routes not configured", ...jsonError },
  },
});

const deleteCredentialRouteRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/credential-routes/{routeId}",
  summary: "Remove a credential route",
  description:
    "Removes the route by id. A route added by the agent's template (`source` `template`) is kept as a disabled custom tombstone with its literal cleared, so the template does not add it back. 404 when the id does not exist or belongs to a different agent.",
  request: { params: AgentCredentialRouteIdParamSchema },
  responses: {
    204: { description: "Credential route removed" },
    403: { description: "Only the agent owner or an admin", ...jsonError },
    404: { description: "Credential route not found", ...jsonError },
    503: { description: "Credential routes not configured", ...jsonError },
  },
});

const McpServerWrapperSchema = z
  .object({ server: AgentMcpServerSchema })
  .openapi("AgentMcpServerWrapper");

const McpServersWrapperSchema = z
  .object({ servers: z.array(AgentMcpServerSchema) })
  .openapi("AgentMcpServersWrapper");

const McpServersResolvedWrapperSchema = z
  .object({ servers: z.array(AgentMcpServerResolvedSchema) })
  .openapi("AgentMcpServersResolvedWrapper");

const listMcpServersRoute = createRoute({
  method: "get",
  path: "/agents/{id}/mcp-servers",
  summary: "List MCP servers",
  description:
    "Returns the agent's MCP servers by name. Credential values are masked as `***`; only the credential names are returned.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of MCP servers",
      content: { "application/json": { schema: McpServersWrapperSchema } },
    },
    503: { description: "MCP servers not configured", ...jsonError },
  },
});

const createMcpServerRoute = createRoute({
  method: "post",
  path: "/agents/{id}/mcp-servers",
  summary: "Add an MCP server",
  description:
    "Adds an MCP server to the agent. Credentials are encrypted and never returned. 409 when the agent already has this `name`; 422 on an invalid field. Only the agent's owner or an admin may call this (403 otherwise); `authorizedBy` is set from the caller.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: CreateAgentMcpServerBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "MCP server added",
      content: { "application/json": { schema: McpServerWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    409: { description: "Name already used", ...jsonError },
    422: { description: "Invalid field", ...jsonError },
    403: { description: "Only the agent owner or an admin", ...jsonError },
    503: { description: "MCP servers not configured", ...jsonError },
  },
});

const resolvedMcpServersRoute = createRoute({
  method: "get",
  path: "/agents/{id}/mcp-servers/resolved",
  summary: "Resolve MCP servers (runtime only)",
  description:
    "Returns the agent's enabled MCP servers with decrypted credentials. Accepted only for the agent's own runtime-kind token: tools-kind tokens, other agents' tokens, admin keys and sessions get 403.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Enabled MCP servers with decrypted credentials",
      content: {
        "application/json": { schema: McpServersResolvedWrapperSchema },
      },
    },
    403: { description: "Not a runtime-kind token", ...jsonError },
    503: { description: "MCP servers not configured", ...jsonError },
  },
});

const putMcpServerStatusRoute = createRoute({
  method: "put",
  path: "/agents/{id}/mcp-servers/status",
  summary: "Report MCP server backend status (runtime only)",
  description:
    "Runtime-only report from the agent's MCP proxy: each server's state (`connected`, `zero_tools`, `failed`, `needs_reconnect`) and, when connected, the tool names it advertises before the allowlist filter. Servers are matched by name; unknown names are ignored, and every other server of the agent loses its status. Read back as `backendStatus` on GET /agents/{id}/mcp-servers. Carries names only, never a setting or credential. Accepted only for the agent's own runtime-kind token: tools-kind tokens, other agents' tokens, admin keys and sessions get 403.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: PutMcpServerStatusBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Status stored",
      content: {
        "application/json": { schema: McpServerStatusReportResultSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    403: { description: "Not the agent's runtime-kind token", ...jsonError },
    422: { description: "Invalid state or server name", ...jsonError },
    503: { description: "MCP server status not configured", ...jsonError },
  },
});

const updateMcpServerRoute = createRoute({
  method: "patch",
  path: "/agents/{id}/mcp-servers/{serverId}",
  summary: "Update an MCP server",
  description:
    "Partial update: omitted fields are unchanged. `credentials` replaces the whole stored set and is never returned.",
  request: {
    params: AgentMcpServerIdParamSchema,
    body: {
      content: {
        "application/json": { schema: UpdateAgentMcpServerBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "MCP server updated",
      content: { "application/json": { schema: McpServerWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    404: { description: "MCP server not found", ...jsonError },
    409: { description: "Name already used", ...jsonError },
    422: { description: "Invalid field", ...jsonError },
    403: { description: "Only the agent owner or an admin", ...jsonError },
    503: { description: "MCP servers not configured", ...jsonError },
  },
});

const deleteMcpServerRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/mcp-servers/{serverId}",
  summary: "Remove an MCP server",
  description:
    "Removes the server by id. A server added by the agent's template (`source` `template`) is kept as a disabled custom tombstone with its credentials cleared, so the template does not add it back. 404 when the id does not exist or belongs to a different agent.",
  request: { params: AgentMcpServerIdParamSchema },
  responses: {
    204: { description: "MCP server removed" },
    404: { description: "MCP server not found", ...jsonError },
    403: { description: "Only the agent owner or an admin", ...jsonError },
    503: { description: "MCP servers not configured", ...jsonError },
  },
});

const mcpOAuthResponses = {
  400: { description: "Invalid state, issuer or response", ...jsonError },
  403: { description: "Only the agent owner or an admin", ...jsonError },
  404: { description: "MCP server not found", ...jsonError },
  422: { description: "Invalid or blocked request", ...jsonError },
  502: { description: "Provider or server unreachable", ...jsonError },
  503: { description: "MCP OAuth not configured", ...jsonError },
};

const probeMcpOAuthRoute = createRoute({
  method: "post",
  path: "/agents/{id}/mcp-oauth/probe",
  summary: "Probe an MCP server URL for its sign-in needs",
  description:
    "Reports whether the server needs OAuth, a pasted token or nothing, with the discovered issuer. The fetch is SSRF-guarded: blocked or unreachable URLs get 422 or 502. Only the agent's owner or an admin may call this.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: { "application/json": { schema: McpOAuthProbeBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Probe result",
      content: { "application/json": { schema: McpOAuthProbeResultSchema } },
    },
    ...mcpOAuthResponses,
  },
});

const startMcpOAuthRoute = createRoute({
  method: "post",
  path: "/agents/{id}/mcp-servers/{serverId}/oauth/start",
  summary: "Start an MCP OAuth sign-in",
  description:
    "Records the sign-in request and returns the provider's authorization URL. Only the agent's owner or an admin may call this.",
  request: {
    params: AgentMcpServerIdParamSchema,
    body: {
      content: { "application/json": { schema: McpOAuthStartBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Authorization URL",
      content: { "application/json": { schema: McpOAuthStartResultSchema } },
    },
    ...mcpOAuthResponses,
  },
});

const callbackMcpOAuthRoute = createRoute({
  method: "get",
  path: "/agents/{id}/mcp-servers/{serverId}/oauth/callback",
  summary: "Finish an MCP OAuth sign-in",
  description:
    "The provider redirects here. Validates state and iss, exchanges the code with the stored PKCE verifier and stores the tokens. The response never contains a code or token. Only the agent's owner or an admin may call this.",
  request: {
    params: AgentMcpServerIdParamSchema,
    query: McpOAuthCallbackQuerySchema,
  },
  responses: {
    200: {
      description: "Connected",
      content: { "application/json": { schema: McpOAuthCallbackResultSchema } },
    },
    ...mcpOAuthResponses,
  },
});

const disconnectMcpOAuthRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/mcp-servers/{serverId}/oauth",
  summary: "Disconnect an MCP OAuth sign-in",
  description:
    "Revokes the tokens at the provider (RFC 7009, best effort) and deletes the stored tokens either way; `revokeError` reports a failed revoke. Only the agent's owner or an admin may call this.",
  request: { params: AgentMcpServerIdParamSchema },
  responses: {
    200: {
      description: "Disconnected",
      content: {
        "application/json": { schema: McpOAuthDisconnectResultSchema },
      },
    },
    ...mcpOAuthResponses,
  },
});

const createCronRoute = createRoute({
  method: "post",
  path: "/agents/{id}/crons",
  summary: "Create a cron job",
  description:
    "Creates a cron job for the agent. `channel` and `user` are mutually exclusive delivery targets. Returns the created job including system-managed read-only fields (`id`, `system`, `parentCronId`, `createdAt`, `updatedAt`) — `parentCronId` is never settable by the caller.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: CreateAgentCronJobBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "Cron job created",
      content: { "application/json": { schema: CronWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
  },
});

const TemplateReconcileCountsSchema = z.object({
  created: z.number().int(),
  updated: z.number().int(),
  adopted: z.number().int(),
  deleted: z.number().int(),
});

const TemplateReconcileResultSchema = z
  .object({
    agentId: z.string(),
    status: z.enum(["reconciled", "detached", "unknown_specialty"]),
    counts: z.object({
      env: TemplateReconcileCountsSchema,
      tool: TemplateReconcileCountsSchema,
      plugin: TemplateReconcileCountsSchema,
      cron: TemplateReconcileCountsSchema,
      marketplace: TemplateReconcileCountsSchema.optional(),
      mcpServer: TemplateReconcileCountsSchema.optional(),
      credentialRoute: TemplateReconcileCountsSchema.optional(),
      phaseMethodology: TemplateReconcileCountsSchema.extend({
        failed: z.string().optional(),
        noop: z.boolean().optional(),
      }).optional(),
    }),
    systemCrons: z.object({
      created: z.number().int(),
      updated: z.number().int(),
      deleted: z.number().int(),
    }),
    conflicts: z.array(
      z.object({
        kind: z.enum(AGENT_TEMPLATE_ITEM_KINDS),
        key: z.string(),
        reason: z.enum([
          "cron_name_conflict",
          "invalid_cron_schedule",
          "denylisted_env_key",
          "marketplace_conflict",
          "phase_methodology_conflict",
          "image_deleted",
          "services_not_allowed",
          "member_not_addable",
          "npm_route_exists",
        ]),
      }),
    ),
    toolsEmptyGuarded: z.boolean(),
    rotated: z
      .array(
        z.object({
          kind: z.enum(AGENT_TEMPLATE_ITEM_KINDS),
          key: z.string(),
        }),
      )
      .optional()
      .openapi({
        description:
          "Template items whose shared credential this run replaced on the agent (a rotation), by kind and key only; never a value. Absent when none.",
      }),
    secrets: z.array(TemplateSecretStatusSchema).optional().openapi({
      description:
        "Where each secret the template's items need stands, by name only; never a value. Absent when they need none.",
    }),
    incomplete: z.boolean().optional().openapi({
      description:
        "Set with `secrets`: true when a required secret is missing.",
    }),
  })
  .openapi("TemplateReconcileResult");

const TemplateDetachResultSchema = z
  .object({ templateDetached: z.boolean() })
  .openapi("TemplateDetachResult");

const ResetTemplateBodySchema = z
  .object({
    kind: z.enum(AGENT_TEMPLATE_ITEM_KINDS).optional(),
    key: z.string().min(1).optional(),
  })
  .refine((b) => (b.kind === undefined) === (b.key === undefined), {
    message: "kind and key must be given together",
  })
  .openapi("ResetTemplateBody");

const templateRouteResponses = {
  200: {
    description: "Template reconcile summary",
    content: { "application/json": { schema: TemplateReconcileResultSchema } },
  },
};

const reconcileTemplateRoute = createRoute({
  method: "post",
  path: "/agents/{id}/template/reconcile",
  summary: "Reconcile the agent against its template",
  description:
    "Applies the agent's merged template (specialty defaults, deployment/account layers) to its env, tools, plugins, crons, MCP servers and custom credential routes in one transaction: adds missing items, updates template-sourced rows, removes orphans, and leaves custom rows and tombstones alone. A detached agent is left untouched (status `detached`). Called automatically on agent startup and when a template changes.",
  request: { params: AgentIdParamSchema },
  responses: templateRouteResponses,
});

const detachTemplateRoute = createRoute({
  method: "post",
  path: "/agents/{id}/template/detach",
  summary: "Detach the agent from its template",
  description:
    "Stops applying template writes to the agent. Existing rows stay as they are. Admin or session member only.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Agent detached",
      content: { "application/json": { schema: TemplateDetachResultSchema } },
    },
  },
});

const reattachTemplateRoute = createRoute({
  method: "post",
  path: "/agents/{id}/template/reattach",
  summary: "Reattach the agent to its template",
  description:
    "Clears the detach flag and reconciles the agent against its template. Custom rows are kept. Admin or session member only.",
  request: { params: AgentIdParamSchema },
  responses: templateRouteResponses,
});

const resetTemplateRoute = createRoute({
  method: "post",
  path: "/agents/{id}/template/reset",
  summary: "Reset the agent to its template",
  description:
    "Drops the agent's custom rows (overrides and tombstones) for every key its template defines, or only the one `kind`/`key` given, then reconciles so the template values return as template-sourced rows. 409 when the agent is detached. Admin or session member only.",
  request: {
    params: AgentIdParamSchema,
    body: {
      required: false,
      content: { "application/json": { schema: ResetTemplateBodySchema } },
    },
  },
  responses: templateRouteResponses,
});

const reconcileCronsRoute = createRoute({
  method: "post",
  path: "/agents/{id}/crons/reconcile",
  summary: "Reconcile system crons",
  description:
    "Reconciles the agent's system crons against the cron list supplied by the AdminExtension for its specialty. Runs in three passes within a single transaction: create-or-update matched-by-name system crons (preserving IDs so run history survives), link/unlink parent-child cron relationships, and delete orphaned system crons no longer in the defaults. Called automatically on agent startup; returns created/updated/deleted counts.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Reconciliation summary",
      content: { "application/json": { schema: ReconcileCronResultSchema } },
    },
  },
});

const patchCronRoute = createRoute({
  method: "patch",
  path: "/agents/{id}/crons/{cronId}",
  summary: "Update a cron job",
  description:
    "Updates a cron job. `schedule` and `prompt` must be provided together for a content update; `enabled` and `preCheck` are orthogonal and may be sent alone or combined with any other field. At least one field must be present — an empty body returns 400. System crons (`system: true`) reject `schedule`, `prompt`, and/or `preCheck` changes with 403; an enabled-only body is allowed and toggles the cron via the same path used for non-system crons.",
  request: {
    params: CronIdParamSchema,
    body: {
      content: { "application/json": { schema: PatchAgentCronJobBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Cron job updated",
      content: { "application/json": { schema: CronWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
  },
});

const deleteCronRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/crons/{cronId}",
  summary: "Delete a cron job",
  description:
    "Deletes a cron job. System crons (`system: true`) cannot be deleted and return 403.",
  request: { params: CronIdParamSchema },
  responses: {
    204: { description: "Cron job deleted" },
    403: { description: "Forbidden", ...jsonError },
  },
});

const listCronsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/crons/summary",
  summary: "List cron jobs with run summary",
  description:
    "Returns each cron job's last-run timestamp, outcome, and today's run count alongside its config — without full prompt text. Useful for dashboards.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of cron jobs with run summary",
      content: {
        "application/json": { schema: CronsWithSummaryWrapperSchema },
      },
    },
    403: { description: "Forbidden", ...jsonError },
  },
});

const createCronRunRoute = createRoute({
  method: "post",
  path: "/agents/{id}/crons/{cronId}/runs",
  summary: "Create a cron run record",
  description:
    "Records the start of a cron job execution, including optional skip/outcome data and dispatch attribution (`itemType`/`itemId`, write-once at creation).",
  request: {
    params: CronIdParamSchema,
    body: {
      content: {
        "application/json": { schema: CreateAgentCronRunBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "Run record created",
      content: {
        "application/json": {
          schema: z
            .object({ run: AgentCronRunSchema })
            .openapi("CronRunWrapper"),
        },
      },
    },
    400: { description: "Bad request", ...jsonError },
    404: { description: "Cron job not found", ...jsonError },
  },
});

const markInterruptedCronRunsRoute = createRoute({
  method: "post",
  path: "/agents/{id}/cron-runs/interrupted",
  summary: "Mark an agent's cut-off cron runs as interrupted",
  description:
    "Sets `outcome` to `interrupted` on this agent's runs that started before `startedBefore`, are not skipped, and have neither `completedAt` nor `outcome`. `completedAt` stays null. Returns the runs marked by this call, oldest first; a repeat call returns an empty list. An agent calls this at startup; other agents' tokens are rejected.",
  request: {
    params: AgentIdParamSchema,
    body: {
      required: true,
      content: {
        "application/json": { schema: MarkInterruptedCronRunsBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Runs marked by this call",
      content: {
        "application/json": { schema: InterruptedCronRunsSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
    503: { description: "Not available on this server", ...jsonError },
  },
});

const listCronRunsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/crons/{cronId}/runs",
  summary: "List cron runs",
  description:
    "Returns a paginated list of runs for a cron job (`limit` default 20, `offset` default 0). `itemId` and `phaseId` are optional server-side filters that combine with AND when both are supplied.",
  request: {
    params: CronIdParamSchema,
    query: ListCronRunsQuerySchema,
  },
  responses: {
    200: {
      description: "Paginated list of cron runs",
      content: { "application/json": { schema: CronRunsListSchema } },
    },
    404: { description: "Cron job not found", ...jsonError },
  },
});

const patchCronRunRoute = createRoute({
  method: "patch",
  path: "/agents/{id}/crons/{cronId}/runs/{runId}",
  summary: "Update a cron run record",
  description:
    "Records completion data after a run finishes — `completedAt`, `outcome`, `error`, `skipped`, `skipReason`, `sessionId`, and `modelBreakdown` (per-model token/cost entries, upserted per `[cronRunId, model]`). At least one field must be provided.",
  request: {
    params: CronRunIdParamSchema,
    body: {
      content: {
        "application/json": { schema: PatchAgentCronRunBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Run record updated",
      content: {
        "application/json": {
          schema: z
            .object({ run: AgentCronRunSchema })
            .openapi("PatchCronRunWrapper"),
        },
      },
    },
    400: { description: "Bad request", ...jsonError },
    404: { description: "Run not found or not owned by agent", ...jsonError },
  },
});

const createToolRoute = createRoute({
  method: "post",
  path: "/agents/{id}/tools",
  summary: "Add a tool pattern",
  description:
    'Adds an allowed-tool entry — a glob or exact Claude Code tool name (e.g. "Read", "Bash", "mcp__*") the agent can call.',
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: CreateAgentToolBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "Tool added",
      content: { "application/json": { schema: ToolWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
  },
});

const listToolsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/tools",
  summary: "List tool patterns",
  description:
    "Returns every allowed-tool entry for the agent, each with `id`, `pattern`, and `enabled`.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of tool patterns",
      content: { "application/json": { schema: ToolsWrapperSchema } },
    },
  },
});

const patchToolRoute = createRoute({
  method: "patch",
  path: "/agents/{id}/tools/{toolId}",
  summary: "Enable or disable a tool pattern",
  description: "Updates a tool entry's `pattern` and/or `enabled` state.",
  request: {
    params: ToolIdParamSchema,
    body: {
      content: { "application/json": { schema: PatchAgentToolBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Tool toggled",
      content: { "application/json": { schema: ToolWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
  },
});

const deleteToolRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/tools/{toolId}",
  summary: "Remove a tool pattern",
  description: "Deletes a tool entry from the agent's allowed-tools list.",
  request: { params: ToolIdParamSchema },
  responses: {
    204: { description: "Tool removed" },
  },
});

const createTokenRoute = createRoute({
  method: "post",
  path: "/agents/{id}/tokens",
  summary: "Create an API token",
  description:
    "Creates a per-agent bearer token for scoped API access. The raw token value is returned once in this response — only its SHA-256 hash is persisted, so it must be saved immediately.",
  request: {
    params: AgentIdParamSchema,
    body: {
      required: false,
      content: {
        "application/json": { schema: CreateAgentTokenBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "Token created (raw value returned once)",
      content: {
        "application/json": { schema: CreateAgentTokenResponseSchema },
      },
    },
  },
});

const listTokensRoute = createRoute({
  method: "get",
  path: "/agents/{id}/tokens",
  summary: "List API tokens",
  description:
    "Returns token metadata (hash excluded) for the agent — raw token values are never returned after creation.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of token metadata",
      content: { "application/json": { schema: TokensWrapperSchema } },
    },
  },
});

const deleteTokenRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/tokens/{tokenId}",
  summary: "Revoke an API token",
  description: "Soft-deletes the token by setting `revokedAt`.",
  request: { params: TokenIdParamSchema },
  responses: {
    204: { description: "Token revoked" },
  },
});

const chatCredentialErrors = {
  403: { description: "Forbidden", ...jsonError },
  404: {
    description: "Not found, or chat-credential minting disabled",
    ...jsonError,
  },
  503: { description: "Chat service not configured", ...jsonError },
};

const createChatCredentialRoute = createRoute({
  method: "post",
  path: "/agents/{id}/chat-credentials",
  summary: "Mint a chat credential",
  description:
    "Mints a chat-service token scoped to the agent in the path. `*` or `platform.ops` callers only — never the agent's own key. The body is closed: an `agentId` field is rejected with 400, so an unrestricted chat admin token cannot be minted here. The raw token is returned once and is never logged or stored by admin. 404 unless SHIPWRIGHT_CHAT_TOKEN_MINT_ENABLED is `enabled`.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: CreateChatCredentialBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "Credential minted (raw token returned once)",
      content: {
        "application/json": { schema: CreateChatCredentialResponseSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    ...chatCredentialErrors,
  },
});

const listChatCredentialsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/chat-credentials",
  summary: "List chat credentials",
  description:
    "Lists the chat-service tokens scoped to the agent (id and label only — raw values are never returned). `*` or `platform.ops` callers only.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Chat credential metadata",
      content: {
        "application/json": { schema: ChatCredentialsWrapperSchema },
      },
    },
    ...chatCredentialErrors,
  },
});

const deleteChatCredentialRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/chat-credentials/{tokenId}",
  summary: "Revoke a chat credential",
  description:
    "Revokes a chat-service token. 404 when the token is not scoped to the agent in the path. `*` or `platform.ops` callers only.",
  request: { params: TokenIdParamSchema },
  responses: {
    204: { description: "Credential revoked" },
    ...chatCredentialErrors,
  },
});

const createPluginRoute = createRoute({
  method: "post",
  path: "/agents/{id}/plugins",
  summary: "Install a plugin",
  description:
    "Adds a marketplace plugin for the agent. The same plugin rows are installed by whichever runtime (Claude Code or Codex) the agent runs.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: CreateAgentPluginBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "Plugin added",
      content: { "application/json": { schema: PluginWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
  },
});

const listPluginsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/plugins",
  summary: "List plugins",
  description: "Returns every plugin installed for the agent.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of plugins",
      content: { "application/json": { schema: PluginsWrapperSchema } },
    },
  },
});

const patchPluginRoute = createRoute({
  method: "patch",
  path: "/agents/{id}/plugins",
  summary: "Update a plugin",
  description:
    'Re-upserts the plugin identified by the required `name` query param with a new `version` and/or `enabled` state. Uses a query param rather than a path segment because a canonical plugin spec like "my-plugin@org/my-marketplace" can contain a literal "/" that would break path matching.',
  request: {
    params: AgentIdParamSchema,
    query: PluginNameQuerySchema,
    body: {
      content: { "application/json": { schema: PatchAgentPluginBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Plugin version updated",
      content: { "application/json": { schema: PluginWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
  },
});

const deletePluginRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/plugins",
  summary: "Remove a plugin",
  description:
    "Removes the plugin identified by the required `name` query param.",
  request: {
    params: AgentIdParamSchema,
    query: PluginNameQuerySchema,
  },
  responses: {
    204: { description: "Plugin removed" },
    400: { description: "Bad request", ...jsonError },
  },
});

const listMarketplacesRoute = createRoute({
  method: "get",
  path: "/agents/{id}/marketplaces",
  summary: "List marketplaces",
  description:
    "Returns every remote plugin marketplace configured for the agent.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of marketplaces",
      content: { "application/json": { schema: MarketplacesWrapperSchema } },
    },
  },
});

const upsertMarketplaceRoute = createRoute({
  method: "post",
  path: "/agents/{id}/marketplaces",
  summary: "Add or update a marketplace",
  description:
    "Upserts a remote plugin marketplace by `name`. `source` must be a GitHub `owner/repo` or an https git URL (no credentials); `ref` optionally pins a branch, tag or sha. 422 on an invalid `name`, `source` or `ref`.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: UpsertAgentMarketplaceBodySchema },
      },
    },
  },
  responses: {
    201: {
      description: "Marketplace added or updated",
      content: { "application/json": { schema: MarketplaceWrapperSchema } },
    },
    400: { description: "Bad request", ...jsonError },
    422: { description: "Invalid name, source or ref", ...jsonError },
  },
});

const deleteMarketplaceRoute = createRoute({
  method: "delete",
  path: "/agents/{id}/marketplaces/{marketplaceId}",
  summary: "Remove a marketplace",
  description:
    "Removes the marketplace row by id. 404 when the id does not exist or belongs to a different agent.",
  request: { params: MarketplaceIdParamSchema },
  responses: {
    204: { description: "Marketplace removed" },
    404: { description: "Marketplace not found", ...jsonError },
  },
});

const upsertChatTokenDailyRoute = createRoute({
  method: "post",
  path: "/agents/{id}/chat-tokens/daily",
  summary: "Record daily chat token usage",
  description:
    "Atomically accumulates Slack chat token usage into the existing rows for each `(agentId, date, model)` tuple, creating them if absent. Supply a `modelBreakdown` array to split a single day's usage across multiple models. Returns the updated daily rows, one per model.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: UpsertChatTokenDailyBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Updated daily chat token usage rows (one per model)",
      content: {
        "application/json": { schema: z.array(AgentChatTokenUsageDailySchema) },
      },
    },
    400: { description: "Bad request", ...jsonError },
    404: { description: "Agent not found", ...jsonError },
  },
});

const putGitHubInstallationsRoute = createRoute({
  method: "put",
  path: "/agents/{id}/github-installations",
  summary: "Replace the agent's GitHub installations snapshot",
  description:
    "Upserts the agent's single GitHub App installations snapshot (owner, installation id, state, sanitized lastError), replacing the prior list wholesale — an installation absent from the body is dropped. The body schema is closed: unknown fields (e.g. tokens) are rejected with 400.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: PutGitHubInstallationsBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Snapshot replaced",
      content: {
        "application/json": {
          schema: GitHubInstallationsSnapshotWrapperSchema,
        },
      },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — token does not own this agent",
      ...jsonError,
    },
  },
});

const putAgentConditionsRoute = createRoute({
  method: "put",
  path: "/agents/{id}/conditions",
  summary: "Replace the agent's reported conditions",
  description:
    "Runtime-only report, authenticated with the agent's own key. Replaces the stored list of current conditions wholesale; `reportedAt` is set by the server. Unknown types and fields are rejected with 400. Other callers, including another agent's key, get 403.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: PutAgentConditionsBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Conditions replaced",
      content: {
        "application/json": { schema: AgentConditionsSnapshotWrapperSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — only the agent's own key may report",
      ...jsonError,
    },
    503: { description: "Agent conditions are not configured", ...jsonError },
  },
});

const getAgentConditionsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/conditions",
  summary: "Get the agent's latest reported conditions",
  description:
    "Returns the most recently reported conditions, or 404 if the agent has never reported any.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Latest conditions",
      content: {
        "application/json": { schema: AgentConditionsSnapshotWrapperSchema },
      },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — token does not own this agent",
      ...jsonError,
    },
    404: { description: "No conditions reported yet", ...jsonError },
    503: { description: "Agent conditions are not configured", ...jsonError },
  },
});

const putBakedMarketplacesRoute = createRoute({
  method: "put",
  path: "/agents/{id}/baked-marketplaces",
  summary: "Report the marketplaces baked into the agent's image",
  description:
    "Runtime-only report, authenticated with the agent's own key. Overwrites the stored list of baked marketplace names (the image's current state); it is exposed read-only as `bakedMarketplaces` on GET /agents/{id}. Other callers, including another agent's key, get 403.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: PutBakedMarketplacesBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Baked marketplaces stored",
      content: {
        "application/json": { schema: BakedMarketplacesResultSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — only the agent's own key may report",
      ...jsonError,
    },
    404: { description: "Agent not found", ...jsonError },
  },
});

const getGitHubInstallationsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/github-installations",
  summary: "Get the latest GitHub installations snapshot",
  description:
    "Returns the most recently reported GitHub installations snapshot, or 404 if the agent has never reported one.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Latest GitHub installations snapshot",
      content: {
        "application/json": {
          schema: GitHubInstallationsSnapshotWrapperSchema,
        },
      },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: {
      description: "Forbidden — token does not own this agent",
      ...jsonError,
    },
    404: { description: "No snapshot reported yet", ...jsonError },
  },
});

const installationReposErrors = {
  401: { description: "Unauthorized", ...jsonError },
  403: { description: "Platform admin required", ...jsonError },
  404: { description: "Agent not found", ...jsonError },
  422: {
    description: "Agent has no GitHub App (its own GitHub App is not set up)",
    ...jsonError,
  },
  503: { description: "GitHub Apps are not configured", ...jsonError },
};

const listInstallationReposRoute = createRoute({
  method: "get",
  path: "/agents/{id}/github-installation/repos",
  summary: "List the repos on the agent App's installation",
  description:
    "Platform-admin only (session members, ops keys and agent keys get 403). Per org the agent's own GitHub App is installed on, lists the installation's repos from the background-synced cache; it makes no GitHub call. Sync detail (`complete`, `syncedAt`, `reposSeen`, `totalCount`, `lastError`, `rateLimitResetAt`) is reported per org and overall. When the agent has a bound githubUsername, each repo carries `userCanPush` from cached access rows only when that org's snapshot is complete and every repo has an answer; otherwise the field is omitted (never false). 404 for an unknown agent; 422 when the agent has no GitHub App.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Installation repos",
      content: {
        "application/json": { schema: GithubInstallationReposListSchema },
      },
    },
    ...installationReposErrors,
    502: { description: "GitHub unavailable or refused", ...jsonError },
  },
});

const syncErrors = {
  401: { description: "Unauthorized", ...jsonError },
  403: { description: "Platform admin required", ...jsonError },
  404: { description: "Agent not found", ...jsonError },
  502: { description: "GitHub unavailable or refused", ...jsonError },
  503: { description: "GitHub Apps are not configured", ...jsonError },
};

const githubSyncPreviewRoute = createRoute({
  method: "get",
  path: "/agents/{id}/github-sync/preview",
  summary: "Preview syncing the agent's GitHub access with its bound user",
  description:
    "Platform-admin only (session members, ops keys and agent keys get 403). Read-only: nothing is changed or audited. Lists (1) repos to add to the agent App's installation, (2) installation repos to remove and (3) agent repos to remove, based on what the bound githubUsername can push to, plus the agent's open tasks and PRs the removals would block (via the optional open-work port; a port failure is a warning). The agent's repos are never added to. Orgs whose access listing is missing, partial or failed, or whose lookup App is not installed or installed on selected repositories only, are skipped (adds included) and reported. 200 with `status: skipped` when the user is unbound, not found or unverified, the agent has no GitHub App, or the Apps are not configured.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Sync preview",
      content: { "application/json": { schema: GithubSyncPreviewSchema } },
    },
    ...syncErrors,
  },
});

const githubSyncApplyRoute = createRoute({
  method: "post",
  path: "/agents/{id}/github-sync/apply",
  summary: "Apply the confirmed sync changes",
  description:
    "Platform-admin only. Takes the exact lists the admin confirmed from the preview, re-checks each against the bound user's current access, and applies only what still qualifies: installation adds, installation removes, then agent-repo removes. Writes one audit entry (GitHubReconcileAudit, planHash `sync:apply`) and blocks the agent's open work on the removed repos through the optional open-work port (a failure there is a warning). Confirmed repos left alone are reported in `notApplied`. Same skip rules as the preview: a skipped call (200 `status: skipped`) changes and audits nothing; `noop` when nothing confirmed still applies. 422 when more than 10 repos would be removed without `confirmRemovals: true`. 502 when GitHub refuses (a failed audit entry records only what landed).",
  request: {
    params: AgentIdParamSchema,
    body: {
      required: true,
      content: { "application/json": { schema: GithubSyncApplyBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Sync result",
      content: { "application/json": { schema: GithubSyncApplyResultSchema } },
    },
    ...syncErrors,
    422: { description: "Removal cap needs confirmRemovals", ...jsonError },
  },
});

/** `from`/`to` ISO datetime bounds shared by the cron-run report routes. */
export const cronRunStatsQuerySchema = z
  .object({
    from: z
      .string()
      .datetime()
      .optional()
      .openapi({ example: "2026-01-01T00:00:00Z" }),
    to: z
      .string()
      .datetime()
      .optional()
      .openapi({ example: "2026-02-01T00:00:00Z" }),
  })
  .openapi("CronRunStatsQuery");

const cronRunTokenStatsRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/stats",
  summary: "Get aggregated cron-run token stats",
  description:
    "Admin or a `platform.read` / `platform.ops` key. Returns token usage and cost aggregated across all agents' cron runs, broken down by agent, cron, model, day, and pipeline phase. Optional `from`/`to` ISO datetime query params bound the range; optional `accountId` restricts the stats to that account's agents.",
  request: {
    query: cronRunStatsQuerySchema.extend(accountFilterQuerySchema.shape),
  },
  responses: {
    200: {
      description: "Aggregated cron-run token stats across all agents",
      content: { "application/json": { schema: CronRunTokenStatsSchema } },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden — requires admin scope", ...jsonError },
  },
});

const agentCronRunTokenStatsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/cron-runs/stats",
  summary: "Get aggregated cron-run token stats for one agent",
  description:
    "Same shape as GET /agents/all/cron-runs/stats, scoped to the given agent's runs. An agent's own bearer token may read its own stats; other agents' tokens are rejected. Optional `from`/`to` ISO datetime query params bound the range.",
  request: {
    params: z.object({ id: z.string() }),
    query: cronRunStatsQuerySchema,
  },
  responses: {
    200: {
      description: "Aggregated cron-run token stats for the agent",
      content: { "application/json": { schema: CronRunTokenStatsSchema } },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
  },
});

const cronRunOutcomesRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/outcomes",
  summary: "Get cron-run outcomes per phase and context fingerprint",
  description:
    "Admin or a `platform.read` / `platform.ops` key. Returns, per (phase, contextFingerprint): run, completed, failed, and skipped counts, a skipReasons histogram, avg and p50 duration, avg turns, avg tool calls, and avg first-turn context tokens. Optional `from`/`to` ISO datetime query params bound the range on startedAt.",
  request: {
    query: cronRunStatsQuerySchema,
  },
  responses: {
    200: {
      description: "Outcome series per (phase, contextFingerprint)",
      content: { "application/json": { schema: CronRunOutcomesSchema } },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden — requires admin scope", ...jsonError },
  },
});

const cronRunRecoveryRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/recovery",
  summary: "Report what happened to cron runs a restart cut off",
  description:
    "Admin or a `platform.read` / `platform.ops` key. A run is cut off when it is not skipped, has no completedAt, and either has outcome `interrupted` or has shown no sign of life (lastHeartbeatAt, else startedAt) for more than 2 hours. Each cut-off run is classified by the next run for the same item and phase on any agent: `resumed` (same session id), `startedOver` (another session id, split by same or other agent) or `notPickedUp` (no later run, or no item to match). `notPickedUp` is not always lost work: a merge run may be cut off after the merge itself succeeded. Counts are grouped by command and agent, with totals. `minutesLost` is start to last sign of life over the runs that started over; `maxInARow` is the most cut-offs in a row for one item. Optional `from` (inclusive) / `to` (exclusive) ISO datetime query params and `accountId` restrict which runs are reported, not where the next run is looked for.",
  request: {
    query: cronRunStatsQuerySchema.extend(accountFilterQuerySchema.shape),
  },
  responses: {
    200: {
      description: "Cut-off run counts by command and agent, with totals",
      content: {
        "application/json": { schema: CronRunRecoveryReportSchema },
      },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden — requires admin scope", ...jsonError },
    404: { description: "Report not available", ...jsonError },
  },
});

const agentCronRunOutcomesRoute = createRoute({
  method: "get",
  path: "/agents/{id}/cron-runs/outcomes",
  summary:
    "Get cron-run outcomes per phase and context fingerprint for one agent",
  description:
    "Same shape as GET /agents/all/cron-runs/outcomes, scoped to the given agent's runs. An agent's own bearer token may read its own outcomes; other agents' tokens are rejected. Optional `from`/`to` ISO datetime query params bound the range on startedAt.",
  request: {
    params: z.object({ id: z.string() }),
    query: cronRunStatsQuerySchema,
  },
  responses: {
    200: {
      description:
        "Outcome series per (phase, contextFingerprint) for the agent",
      content: { "application/json": { schema: CronRunOutcomesSchema } },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
  },
});

const chatTokenDailyStatsQuerySchema = z
  .object({
    from: z.string().date().optional().openapi({ example: "2026-01-01" }),
    to: z.string().date().optional().openapi({ example: "2026-02-01" }),
  })
  .openapi("ChatTokenDailyStatsQuery");

const chatTokenDailyStatsRoute = createRoute({
  method: "get",
  path: "/agents/chat-tokens/daily/stats",
  summary: "Get aggregated chat token daily stats",
  description:
    "Admin or a `platform.read` / `platform.ops` key. Returns Slack chat token usage aggregated across all agents, broken down by agent, model, and day. Optional `from`/`to` YYYY-MM-DD query params bound the range; optional `accountId` restricts the stats to that account's agents.",
  request: {
    query: chatTokenDailyStatsQuerySchema.extend(
      accountFilterQuerySchema.shape,
    ),
  },
  responses: {
    200: {
      description: "Aggregated chat token daily stats across all agents",
      content: { "application/json": { schema: ChatTokenStatsSchema } },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden — requires admin scope", ...jsonError },
  },
});

const selfChatTokenDailyStatsRoute = createRoute({
  method: "get",
  path: "/agents/{id}/chat-tokens/daily/stats",
  summary: "Get this agent's chat token daily stats",
  description:
    "Self-serve variant of the fleet-wide chat token daily stats, scoped to the agent in the path. Access is gated by the generic agent-route auth (an agent's own bearer token, an admin, or a member session) — no admin scope required. Same response shape and optional `from`/`to` params as GET /agents/chat-tokens/daily/stats.",
  request: {
    params: AgentIdParamSchema,
    query: chatTokenDailyStatsQuerySchema,
  },
  responses: {
    200: {
      description: "Chat token daily stats for this agent only",
      content: { "application/json": { schema: ChatTokenStatsSchema } },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
  },
});

// ─── App factory ──────────────────────────────────────────────────────────────

/**
 * The admin API's OpenAPIHono app: a 400 for request-validation failures
 * (defaultHook) and the shared error mapping (onError). Exported so extension
 * API apps (AEP-3.2) answer validation failures and errors exactly like the
 * platform API. `pool`, when given, attaches pg pool stats to pool-timeout
 * captures (PLO-1.3).
 */
export function createAdminApiHono(
  sentryClient?: ErrorCapturingClient,
  pool?: PoolLike,
): OpenAPIHono<AdminAuthEnv> {
  const app = new OpenAPIHono<AdminAuthEnv>({
    // Fires when Zod request validation fails — surface a 400 with the issues.
    defaultHook: (result, c) => {
      if (!result.success) {
        const message = result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join(", ");
        return c.json({ error: message }, 400);
      }
    },
  });

  // Record method + matched route so pool diagnostics can name the route.
  app.use("*", routeContextMiddleware(patternRouteResolver(matchedRoutes)));

  // Capture an unhandled error. Pool-timeout errors additionally carry pool
  // stats + route/server_name (PLO-1.3); every other error is captured as-is.
  const captureUnhandled = (err: unknown) => {
    if (!sentryClient) return;
    if (pool && sentryClient.withScope && isPoolTimeoutError(err)) {
      const ctx = poolErrorContext(pool);
      void sentryClient.withScope(async (scope) => {
        scope.setContext?.("pg_pool", ctx);
        scope.setTag("server_name", "admin");
        if (typeof ctx.route === "string") scope.setTag("route", ctx.route);
        sentryClient.captureException(err);
      });
      return;
    }
    sentryClient.captureException(err);
  };

  app.onError((err, c) => {
    if (err instanceof ApiError && err.statusCode < 500) {
      return c.json(
        {
          error: err.message,
          ...(err instanceof AnthropicCredentialsBlockedError && {
            code: err.code,
          }),
        },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 422,
      );
    }
    if (err instanceof ApiError) {
      captureUnhandled(err);
      return c.json({ error: err.message }, err.statusCode as 500 | 502);
    }
    // zod-openapi 1.x throws an HTTPException for request-shape problems —
    // 415 for a non-JSON Content-Type on a JSON-body route, 400 for an
    // unparseable body. Client errors: respond with the exception's status.
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    captureUnhandled(err);
    console.error(
      "[agents-api]",
      `unhandled error (caller: ${callerLabel(c.get("caller"), c.get("scope")?.kind)}):`,
      err,
    );
    return c.json({ error: "Internal server error" }, 500);
  });

  return app;
}

export function createAdminApp(deps: AdminDeps): OpenAPIHono<AdminAuthEnv> {
  const {
    agentService,
    agentEnvService,
    agentCronJobService,
    agentCronRunService,
    agentCronRunStatsService,
    agentCronRunRecoveryService,
    agentToolService,
    agentTokenService,
    agentPluginService,
    agentMemberService,
    specialtyRegistry,
    specialtyDefaults,
    agentChatTokenService,
    agentGitHubInstallationsService,
    prisma,
    provisioner,
    serviceIntegrations,
    chatService,
    slack,
    decrypt,
    slackConfigTokens,
    sessionSecret,
    adminApiKeys,
    isAdminSession,
    sentryClient,
    pool,
  } = deps;
  const callerScopeResolver =
    deps.callerScopeResolver ??
    memberOnlyCallerScopeResolver(agentMemberService);

  const app = createAdminApiHono(sentryClient, pool);

  const authMiddleware = createAdminAuthFactory({
    sessionSecret,
    agentTokenService,
    adminApiKeys,
    isAdminSession,
  })({
    agentMemberService,
    callerScopeResolver,
    getAgentAccountId: async (id) =>
      (await agentService.getDetail(id))?.accountId,
    toolsTokenPolicy: deps.toolsTokenPolicy,
    runtimeTokenPolicy: deps.runtimeTokenPolicy,
  });

  // Platform readers/operators (platform.read / platform.ops admin keys): the
  // auth middleware has already enforced the method and PLATFORM_OPS_ROUTES
  // allowlist, so handlers only widen their reader checks for them
  // (`isPlatformCaller`, imported from api-auth.ts).

  // Admin, a platform reader/operator, or a session-cookie caller (membership
  // of the route's agent already enforced by the auth middleware). Bearer
  // non-admins stay denied.
  const isAdminOrSessionMember = (c: {
    get: (k: "isAdmin" | "callerEmail" | "scope") => unknown;
  }) =>
    c.get("isAdmin") === true ||
    c.get("callerEmail") !== undefined ||
    isPlatformCaller(c);

  // Apply combined auth (bearer token OR session cookie) to all /agents/* routes.
  app.use("/agents/*", authMiddleware);

  // /agents/* covers all /agents/… paths with at least one trailing segment
  // (e.g. /agents/:id, /agents/:id/crons). Only the zero-segment paths
  // (/agents and /agents/reconcile) are not covered above — apply auth to them
  // explicitly.
  app.use("/agents", authMiddleware);
  app.use("/agents/reconcile", authMiddleware);

  // ─── Agents ────────────────────────────────────────────────────────────────

  // POST /agents/reconcile — reconcile K8s Deployment state against the DB (admin or platform.ops)
  app.openapi(reconcileAgentsRoute, async (c) => {
    requireAdminOrPlatformOps(
      c,
      "Only admin bearers, platform.ops keys and admin session users can reconcile agents",
    );
    const dryRun = c.req.valid("query").dryRun === "true";
    const agents = await agentService.list();
    const result = await provisioner.reconcile(
      managedReconcileTargets(agents),
      { dryRun },
    );
    // Backfill tools tokens for managed agents; per-agent failures are logged
    // inside ensureAll and never fail the reconcile.
    if (!dryRun && deps.toolsTokenService) {
      await deps.toolsTokenService.ensureAll(
        agents.filter((a) => !a.selfHosted),
      );
    }
    return c.json(result, 200);
  });

  // POST /agents/federation/strip-credentials — WIF-2.2 migration (admin only).
  // Static path "federation" must be registered before any /agents/:id/* routes
  // so the literal is never matched as an agentId.
  app.openapi(stripFederationCredentialsRoute, async (c) => {
    if (c.get("isAdmin") !== true) {
      throw new ForbiddenError(
        "Only admin bearers and session users can strip federation credentials",
      );
    }
    const dryRun = c.req.valid("query").dryRun !== "false";
    const agents: Array<{ agentId: string; keys: string[] }> = [];
    for (const agent of await agentService.list()) {
      if (agent.selfHosted) continue;
      const bundle = await agentEnvService.getByAgentId(agent.id);
      if (bundle === null) continue;
      const keys = anthropicCredentialKeysIn(Object.keys(bundle.env));
      if (keys.length === 0) continue;
      if (!dryRun) {
        for (const key of keys) await agentEnvService.deleteKey(agent.id, key);
        console.log(
          `[agents-api] stripped Anthropic credentials from agent ${agent.id}: ${keys.join(", ")}`,
        );
      }
      agents.push({ agentId: agent.id, keys });
    }
    return c.json({ dryRun, agents }, 200);
  });

  // POST /agents/:id/provision — provision a single agent's K8s workload (admin only).
  // Idempotent: safe to call on an already-provisioned agent.
  app.openapi(provisionAgentRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError(
        "Only admin bearers and session users can provision agents",
      );
    }
    const { id: agentId } = c.req.valid("param");

    const agent = await agentService.getSummary(agentId);
    if (!agent) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }

    if (agent.selfHosted) {
      return c.json({ skipped: true as const, reason: "self-hosted" }, 200);
    }

    const provisionOpts = {
      slug: agent.name,
      accountId: agent.accountId,
      specialty: agent.specialty,
    };
    // Stored services (AENV-3.3) go through provisionWithServices, which
    // creates their pods before the agent Deployment.
    const { resourceName, secretName, deploymentName } =
      agent.services !== undefined && provisioner.provisionWithServices
        ? await provisioner.provisionWithServices(agent.id, {
            ...provisionOpts,
            services: normalizeStoredServices(agent.services),
          })
        : await provisioner.provision(agent.id, provisionOpts);
    return c.json({ resourceName, secretName, deploymentName }, 200);
  });

  // GET /agents/:id — get full agent record including selfHosted and repos
  app.openapi(getAgentRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError("Admin access required to get agent");
    }
    const { id: agentId } = c.req.valid("param");
    const agent = await agentService.getDetail(agentId);
    if (!agent) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const serviceNames = Object.keys(toServicesMap(agent.services) ?? {});
    return c.json(
      {
        ...serializeAgent(agent),
        serviceReadiness: await readServiceReadiness(agentId, serviceNames),
      },
      200,
    );
  });

  // GET /agents/:id/images — images registered for the agent's account.
  app.openapi(listAgentImagesRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError("Admin access required to list agent images");
    }
    const { id: agentId } = c.req.valid("param");
    const agent = await agentService.getDetail(agentId);
    if (!agent) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    if (!agent.accountId || !deps.accountImageListService) {
      return c.json({ images: [] }, 200);
    }
    const [images, registries] = await Promise.all([
      deps.accountImageListService.list(agent.accountId),
      deps.accountRegistryService?.list(agent.accountId) ?? [],
    ]);
    const hosts = new Map(registries.map((r) => [r.id, r.host]));
    return c.json(
      {
        images: images.map((i) => ({
          id: i.id,
          registryHost: hosts.get(i.registryId) ?? null,
          repository: i.repository,
          tag: i.tag,
          digest: i.digest,
          digestState: i.digest
            ? ("resolved" as const)
            : ("unresolved" as const),
          platformBaseVersion: i.platformBaseVersion,
        })),
      },
      200,
    );
  });

  // AENV-3.4: readiness of each configured service. A provisioner that cannot
  // report, or a failed read, never fails the status read: the services are
  // reported not_ready (not confirmed ready) rather than dropped.
  async function readServiceReadiness(
    agentId: string,
    serviceNames: string[],
  ): Promise<Array<{ service: string; state: ServiceReadinessState }>> {
    if (serviceNames.length === 0) return [];
    try {
      if (provisioner.serviceReadiness) {
        return await provisioner.serviceReadiness(agentId, serviceNames);
      }
    } catch {
      // fall through to not_ready
    }
    return serviceNames.map((service) => ({
      service,
      state: "not_ready" as const,
    }));
  }

  // POST /agents/:id/services/:service/reset — AENV-3.4. Same gate as PATCH;
  // the auth middleware already scopes session members to the agent's account.
  app.openapi(resetAgentServiceRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError("Admin access required to reset a service");
    }
    requireScope(c, "ops");
    const { id: agentId, service } = c.req.valid("param");
    const agent = await agentService.getDetail(agentId);
    if (!agent) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    if (!Object.hasOwn(toServicesMap(agent.services) ?? {}, service)) {
      throw new NotFoundError(`agent ${agentId} has no service ${service}`);
    }
    if (!provisioner.resetService) {
      throw new ApiError(503, "service pods are not available");
    }
    await provisioner.resetService(agentId, service);
    const [readiness] = await readServiceReadiness(agentId, [service]);
    return c.json(readiness ?? { service, state: "not_ready" as const }, 200);
  });

  // PATCH /agents/:id — update agent fields (selfHosted, repos)
  app.openapi(patchAgentRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError("Admin access required to update agent");
    }
    requireScope(c, "ops");
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");

    // `services` and `imageId` choose what code the agent runs: a platform.ops
    // key (not admin, no session) is refused before any DB work.
    if (c.get("isAdmin") !== true && c.get("callerEmail") === undefined) {
      if (body.services !== undefined) {
        throw new ForbiddenError("Access required to change services");
      }
      if (body.imageId !== undefined) {
        throw new ForbiddenError("Access required to change imageId");
      }
    }

    const existing = await agentService.exists(agentId);
    if (!existing) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    // SSP-5.3: assigning an agent to an account is platform-admin only —
    // session members (admitted by isAdminOrSessionMember) must not move
    // agents between tenants.
    if (body.accountId !== undefined) {
      if (c.get("isAdmin") !== true) {
        throw new ForbiddenError("Admin access required to change accountId");
      }
    }
    // AENV-1.3: image assignment — platform admins and session callers the
    // auth middleware admitted for management (members, account owner); the
    // image must belong to the agent's effective account (the one in the body
    // when it moves the agent). A foreign or unknown id is the same 422.
    if (body.imageId !== undefined) {
      if (c.get("isAdmin") !== true && c.get("callerEmail") === undefined) {
        throw new ForbiddenError("Access required to change imageId");
      }
      if (body.imageId !== null) {
        const current = await agentService.getDetail(agentId);
        if (!current) {
          throw new NotFoundError(`agent ${agentId} not found`);
        }
        if (!deps.accountImageService) {
          throw new ConflictError("image assignment is not configured");
        }
        const effectiveAccountId = body.accountId ?? current.accountId;
        const found = await deps.accountImageService
          .get(effectiveAccountId as string, body.imageId)
          .then(
            () => true,
            (err: unknown) => {
              if (err instanceof NotFoundError) return false;
              throw err;
            },
          );
        if (!found) {
          throw new UnprocessableEntityError(
            "imageId must name an image of the agent's account",
          );
        }
      }
    } else if (body.accountId !== undefined) {
      // Moving an agent that has an image would leave it pointing at the old
      // account's image: the caller must set or clear imageId in the same PATCH.
      const current = await agentService.getDetail(agentId);
      if (!current) {
        throw new NotFoundError(`agent ${agentId} not found`);
      }
      if (current.imageId != null && body.accountId !== current.accountId) {
        throw new UnprocessableEntityError(
          "changing accountId requires imageId (set or null) while the agent has an image assigned",
        );
      }
    }
    // selfHosted — platform-admin only to change: a self-hosted agent may mint
    // runtime tokens (resolveMintKind), which read env and GitHub App
    // credentials from /config. Echoing the current value stays allowed.
    if (body.selfHosted !== undefined && c.get("isAdmin") !== true) {
      const current = await agentService.getDetail(agentId);
      if (!current) {
        throw new NotFoundError(`agent ${agentId} not found`);
      }
      if (current.selfHosted !== body.selfHosted) {
        throw new ForbiddenError("Admin access required to change selfHosted");
      }
    }
    // trialExpiresAt — platform-admin only to change. Echoing the current
    // value stays allowed.
    if (body.trialExpiresAt !== undefined && c.get("isAdmin") !== true) {
      const current = await agentService.getDetail(agentId);
      if (!current) {
        throw new NotFoundError(`agent ${agentId} not found`);
      }
      const requested =
        body.trialExpiresAt === null
          ? null
          : new Date(body.trialExpiresAt).getTime();
      if ((current.trialExpiresAt?.getTime() ?? null) !== requested) {
        throw new ForbiddenError(
          "Admin access required to change trialExpiresAt",
        );
      }
    }
    // GHE-2.1: githubUsername — platform-admin only; syntax check only (no
    // GitHub call). Stored lower-cased.
    let githubUsername: string | null | undefined;
    if (body.githubUsername !== undefined) {
      if (c.get("isAdmin") !== true) {
        throw new ForbiddenError(
          "Admin access required to change githubUsername",
        );
      }
      if (body.githubUsername === null) {
        githubUsername = null;
      } else {
        const normalized = normalizeGithubUsername(body.githubUsername);
        if (normalized === null) {
          throw new UnprocessableEntityError(
            "githubUsername must be a valid GitHub login (alphanumerics and single hyphens, no leading or trailing hyphen, max 39 characters)",
          );
        }
        githubUsername = normalized;
      }
    }
    // SAL-1.2: specialty change — platform-admin only, known type only.
    let previousSpecialty: string | undefined;
    if (body.specialty !== undefined) {
      if (c.get("isAdmin") !== true) {
        throw new ForbiddenError("Admin access required to change specialty");
      }
      if (!specialtyRegistry.tryGetType(body.specialty)) {
        throw new UnprocessableEntityError(
          `unknown specialty "${body.specialty}"`,
        );
      }
      const current = await agentService.getDetail(agentId);
      if (!current) {
        throw new NotFoundError(`agent ${agentId} not found`);
      }
      if (current.specialty !== body.specialty) {
        previousSpecialty = current.specialty;
      }
    }
    // COS-49.1: pod ServiceAccount — platform-admin only, flag-gated, and not
    // for agents whose federated identity owns the ServiceAccount.
    let previousPodServiceAccountName: string | null = null;
    if (body.podServiceAccountName !== undefined) {
      if (c.get("isAdmin") !== true) {
        throw new ForbiddenError(
          "Admin access required to change podServiceAccountName",
        );
      }
      if (deps.podServiceAccountEnabled !== true) {
        throw new ConflictError(
          "podServiceAccountName cannot be changed: SHIPWRIGHT_K8S_AGENT_POD_SERVICE_ACCOUNT_ENABLED is not enabled",
        );
      }
      const current = await agentService.getDetail(agentId);
      if (!current) {
        throw new NotFoundError(`agent ${agentId} not found`);
      }
      if (
        hasPerAgentIdentity({
          ownerEmail: current.ownerEmail ?? null,
          anthropicIdentityName: current.anthropicIdentityName ?? null,
          anthropicServiceAccountId: current.anthropicServiceAccountId ?? null,
          anthropicFederationRuleId: current.anthropicFederationRuleId ?? null,
          k8sServiceAccountName: current.k8sServiceAccountName ?? null,
        })
      ) {
        throw new UnprocessableEntityError(
          "podServiceAccountName cannot be set on an agent with a per-agent federated identity (federation owns its ServiceAccount)",
        );
      }
      previousPodServiceAccountName = current.podServiceAccountName ?? null;
    }
    // AENV-2.3: validate the services block and pin every image to its
    // allowlisted digest before anything is written.
    let services: ServicesMap | null | undefined;
    if (body.services !== undefined) {
      if (!deps.agentServices) {
        throw new UnprocessableEntityError(
          "services are not available on this deployment",
        );
      }
      if (body.services === null) {
        services = null;
      } else {
        const current = await agentService.getDetail(agentId);
        if (!current?.accountId) {
          throw new NotFoundError(`agent ${agentId} not found`);
        }
        const prepared = await deps.agentServices.prepare(
          current.accountId,
          body.services,
        );
        if (!prepared.ok) return c.json(prepared.rejection, 422);
        services = prepared.services;
      }
    }
    const collision =
      body.repos !== undefined ? describeRepoNameCollision(body.repos) : null;
    if (collision) {
      throw new BadRequestError(collision);
    }
    const droppedRepos =
      body.repos !== undefined
        ? ((await agentService.getDetail(agentId))?.repos ?? []).filter(
            (r) => !body.repos?.includes(r),
          )
        : [];
    const before = await readBeforeSettings(() =>
      agentService.getDetail(agentId),
    );
    // AENV-9.1: a saved image only reaches the pod through a reconcile, so
    // remember the value being replaced.
    const previousImageId =
      body.imageId !== undefined
        ? ((await agentService.getDetail(agentId))?.imageId ?? null)
        : undefined;
    const updated = await agentService
      .updateSelfHosted(agentId, {
        selfHosted: body.selfHosted,
        ...(body.podServiceAccountName !== undefined
          ? { podServiceAccountName: body.podServiceAccountName }
          : {}),
        ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
        ...(body.imageId !== undefined ? { imageId: body.imageId } : {}),
        ...(previousSpecialty !== undefined
          ? { specialty: body.specialty }
          : {}),
        ...(body.repos !== undefined ? { repos: body.repos } : {}),
        ...(body.reviewAuthorAllowlist !== undefined
          ? { reviewAuthorAllowlist: body.reviewAuthorAllowlist }
          : {}),
        ...(body.patchAuthorAllowlist !== undefined
          ? { patchAuthorAllowlist: body.patchAuthorAllowlist }
          : {}),
        ...(body.restrictSlackToMembers !== undefined
          ? { restrictSlackToMembers: body.restrictSlackToMembers }
          : {}),
        ...(body.slackId !== undefined ? { slackId: body.slackId } : {}),
        ...(githubUsername !== undefined ? { githubUsername } : {}),
        ...(body.trialExpiresAt !== undefined
          ? {
              trialExpiresAt: body.trialExpiresAt
                ? new Date(body.trialExpiresAt)
                : null,
            }
          : {}),
        ...(body.autoPostReviews !== undefined
          ? { autoPostReviews: body.autoPostReviews }
          : {}),
        ...(body.allowSelfReview !== undefined
          ? { allowSelfReview: body.allowSelfReview }
          : {}),
        ...(body.minConfidence !== undefined
          ? { minConfidence: body.minConfidence }
          : {}),
        ...(body.maxFindings !== undefined
          ? { maxFindings: body.maxFindings }
          : {}),
        ...(body.cleanupMergedWorktrees !== undefined
          ? { cleanupMergedWorktrees: body.cleanupMergedWorktrees }
          : {}),
        ...(body.cleanupAfterDays !== undefined
          ? { cleanupAfterDays: body.cleanupAfterDays }
          : {}),
        ...(body.reviewOnRequest !== undefined
          ? { reviewOnRequest: body.reviewOnRequest }
          : {}),
        ...(body.reviewRetentionDays !== undefined
          ? { reviewRetentionDays: body.reviewRetentionDays }
          : {}),
      })
      .catch((err: unknown) => {
        // FK violation: Agent.accountId references a nonexistent Account.
        if ((err as { code?: string } | null)?.code === "P2003") {
          throw new NotFoundError(`account ${body.accountId} not found`);
        }
        throw err;
      });
    const agent =
      services !== undefined && deps.agentServices
        ? {
            ...updated,
            services: await deps.agentServices.save(agentId, services),
          }
        : updated;
    auditSettingsChange(c, before, agent, {
      keys: Object.keys(body).filter(
        (k) => body[k as keyof typeof body] !== undefined,
      ),
    });
    const slackWarning = await computeRestrictSlackToMembersWarning(
      agentMemberService,
      agentId,
      agent.restrictSlackToMembers,
    );
    if (githubUsername !== undefined) {
      // Audit: caller name and agent id only — never the username value.
      console.info(
        `[agents-api] githubUsername changed: agent=${agentId} caller=${c.get("caller")?.name ?? "anonymous"}`,
      );
    }
    let specialtyWarning: string | undefined;
    if (previousSpecialty !== undefined) {
      // Audit: ids and names only — never the caller's key.
      console.info(
        `[agents-api] specialty changed: agent=${agentId} old=${previousSpecialty} new=${agent.specialty} caller=${c.get("caller")?.name ?? "anonymous"}`,
      );
      const warnings: string[] = [];
      try {
        await agentCronJobService.reconcileSystemCrons(agentId);
      } catch (err) {
        const message = errorMessage(err);
        warnings.push(
          `specialty updated, but reconciling system crons failed: ${message}`,
        );
      }
      specialtyWarning = warnings.join("; ") || undefined;
    }
    const podSaChanged =
      body.podServiceAccountName !== undefined &&
      body.podServiceAccountName !== previousPodServiceAccountName;
    if (body.podServiceAccountName !== undefined) {
      // Audit: ids and names only — never the caller's key.
      console.info(
        `[agents-api] podServiceAccountName changed: agent=${agentId} old=${previousPodServiceAccountName ?? "null"} new=${body.podServiceAccountName ?? "null"} caller=${c.get("caller")?.name ?? "anonymous"}`,
      );
    }
    // One reconcile for everything that changed the workload inputs.
    const workloadReasons = [
      ...(body.accountId !== undefined ? ["account updated"] : []),
      ...(body.imageId !== undefined && body.imageId !== previousImageId
        ? [IMAGE_UPDATED_REASON]
        : []),
      ...(services !== undefined ? ["services updated"] : []),
      ...(previousSpecialty !== undefined ? ["specialty updated"] : []),
      ...(podSaChanged ? ["pod service account updated"] : []),
    ];
    const workloadWarning =
      workloadReasons.length > 0
        ? await reconcileAgentAfterWorkloadChange(
            provisioner,
            agent,
            workloadReasons,
            podSaChanged ? previousPodServiceAccountName : undefined,
          )
        : undefined;
    const blockWarnings = await blockRepoRemovalWork(
      deps.openWork,
      agentId,
      droppedRepos,
    );
    const warning =
      [slackWarning, workloadWarning, specialtyWarning, ...blockWarnings]
        .filter(Boolean)
        .join("; ") || undefined;
    return c.json(serializeAgent(agent, warning), 200);
  });

  // POST /agents/:id/repos — additive repo attach (same gating as PATCH).
  // Registered with the other /agents/:id routes; no static /agents/repos
  // route exists, and "/agents/{id}/repos" has an extra segment so it cannot
  // shadow or be shadowed by the single-segment "/agents/{id}".
  app.openapi(addAgentReposRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError("Admin access required to update agent");
    }
    requireScope(c, "ops");
    const { id: agentId } = c.req.valid("param");
    const { repos: toAdd } = c.req.valid("json");
    const current = await agentService.getDetail(agentId);
    if (!current) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const merged = [...new Set([...current.repos, ...toAdd])];
    const collision = describeRepoNameCollision(merged);
    if (collision) {
      throw new BadRequestError(collision);
    }
    const agent = await agentService.updateSelfHosted(agentId, {
      selfHosted: current.selfHosted,
      repos: merged,
    });
    auditSettingsChange(c, current, agent, { ids: toAdd });
    return c.json(serializeAgent(agent), 200);
  });

  // DELETE /agents/:id/repos/:owner/:name — remove one repo.
  app.openapi(removeAgentRepoRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError("Admin access required to update agent");
    }
    requireScope(c, "ops");
    const { id: agentId, owner, name } = c.req.valid("param");
    const current = await agentService.getDetail(agentId);
    if (!current) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const repo = `${owner}/${name}`;
    if (!current.repos.includes(repo)) {
      throw new NotFoundError(`agent ${agentId} does not have repo ${repo}`);
    }
    const agent = await agentService.updateSelfHosted(agentId, {
      selfHosted: current.selfHosted,
      repos: current.repos.filter((r) => r !== repo),
    });
    auditSettingsChange(c, current, agent, { ids: [repo] });
    const warning =
      (await blockRepoRemovalWork(deps.openWork, agentId, [repo])).join("; ") ||
      undefined;
    return c.json(serializeAgent(agent, warning), 200);
  });

  // GET /agents/:id/repos/:owner/:name/removal-preview — read-only.
  app.openapi(repoRemovalPreviewRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError("Admin access required to preview repo removal");
    }
    const { id: agentId, owner, name } = c.req.valid("param");
    const current = await agentService.getDetail(agentId);
    if (!current) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const repo = `${owner}/${name}`;
    if (!current.repos.includes(repo)) {
      throw new NotFoundError(`agent ${agentId} does not have repo ${repo}`);
    }
    const { openWork, warnings } = await previewRepoRemovalWork(
      deps.openWork,
      agentId,
      [repo],
    );
    return c.json({ repo, openWork, warnings }, 200);
  });

  // DELETE /agents/:id — delete an agent and tear down its workload (admin only)
  app.openapi(deleteAgentRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError(
        "Only admin bearers and session users can delete agents",
      );
    }
    const { id: agentId } = c.req.valid("param");

    // Body is optional — an absent/empty body is the common case (most
    // current callers don't send one) and simply means no xoxpToken.
    const body = c.req.valid("json");

    // Full teardown: K8s workload, task-store + chat-service tokens/threads,
    // optional Slack app deletion, then the Agent row itself (deleted last,
    // only if every automatable step succeeded). deleteAgentFully() does its
    // own findUnique and throws NotFoundError for an unknown id (→ 404 via
    // the existing onError handler), so no separate pre-check is needed here.
    // It catches per-step teardown failures internally and reports them in
    // the result rather than throwing, so this call is intentionally NOT
    // wrapped in try/catch — a 500 here would only mean a genuinely
    // unexpected error, which should propagate like any other ApiError.
    const result = await deleteAgentFully(
      agentId,
      {
        prisma,
        provisioner,
        serviceIntegrations,
        chatService,
        slack,
        decrypt,
        ...(slackConfigTokens ? { slackConfigTokens } : {}),
      },
      { xoxpToken: body?.xoxpToken },
    );

    return c.json(result, 200);
  });

  // GET /agents — list all agents (id + name + selfHosted) for metrics name resolution.
  app.openapi(listAgentsRoute, async (c) => {
    const email = c.get("callerEmail");
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError("Admin access required to list agents");
    }
    const { accountId: accountFilter } = c.req.valid("query");
    // list() also selects the owner and identity IDs for reconcile targets;
    // they are not part of this response.
    const agents = (await agentService.list()).map(
      ({
        ownerEmail: _o,
        anthropicIdentityName: _n,
        anthropicServiceAccountId: _s,
        anthropicFederationRuleId: _r,
        k8sServiceAccountName: _k,
        ...summary
      }) => summary,
    );
    const inAccount = <T extends { accountId?: string | null }>(rows: T[]) =>
      accountFilter === undefined
        ? rows
        : rows.filter((a) => a.accountId === accountFilter);
    if (c.get("isAdmin") === true || email === undefined) {
      return c.json(inAccount(agents), 200);
    }
    // Non-admin session: only agents the caller has an AgentMember row for.
    const scope = await callerScopeResolver(email, false);
    if (
      accountFilter !== undefined &&
      (scope.kind !== "scoped" || scope.accountId !== accountFilter)
    ) {
      throw new ForbiddenError("Cannot filter by another account");
    }
    const memberAgentIds = new Set(scope.kind === "all" ? [] : scope.agentIds);
    return c.json(
      inAccount(agents.filter((a) => memberAgentIds.has(a.id))),
      200,
    );
  });

  // POST /agents — create a new agent (admin only). Delegates to createAgent()
  // (agents.ts, APA-1.1) — the same implementation admin-ui.ts's POST
  // /admin/agents form handler calls, so this route is a second caller, not a
  // second implementation.
  app.openapi(createAgentRoute, async (c) => {
    const body = c.req.valid("json");

    // SSP-4.2: platform admins keep today's behavior (and may create
    // unassigned agents). A session user with an account (flag on) may create
    // agents in THEIR account only: accountId comes from the resolved scope —
    // never the body — and the type is forced to the self-serve specialty.
    // Admins may name an account (body.accountId); with none named,
    // createAgent() picks the only account or asks for a choice.
    let accountId: string | undefined = body.accountId;
    let memberCreator: MemberCreator = {
      platformAdmin: true,
      ownerOfAccountId: null,
    };
    if (c.get("isAdmin") !== true) {
      const email = c.get("callerEmail");
      const callerScope =
        email === undefined
          ? undefined
          : await callerScopeResolver(email, false);
      if (callerScope) memberCreator = creatorFromScope(callerScope);
      const callerAccountId =
        callerScope === undefined
          ? null
          : createAccountIdFromScope(callerScope);
      if (callerAccountId === null) {
        throw new ForbiddenError(
          "Owner or admin access required to create agent",
        );
      }
      accountId = callerAccountId;
    }

    const result = await createAgent(
      {
        // Bind each method explicitly rather than spreading `agentService`:
        // in production this is a real AgentService instance whose methods
        // live on the prototype, and object spread copies only own
        // enumerable properties — it would silently drop
        // create/delete/updateFields/runTransaction and throw at the first
        // call. Mirrors admin-ui.ts's POST /admin/agents wiring exactly.
        agentService: {
          create: agentService.create.bind(agentService),
          delete: agentService.delete.bind(agentService),
          updateFields: agentService.updateFields.bind(agentService),
          runTransaction: agentService.runTransaction.bind(agentService),
        },
        agentToolService,
        agentPluginService,
        agentMemberService,
        agentEnvService,
        ...(deps.agentRuntimeCredentialService
          ? {
              agentRuntimeCredentialService: deps.agentRuntimeCredentialService,
            }
          : {}),
        agentCronJobService,
        provisioner,
        specialtyRegistry,
        specialtyDefaults,
        anthropicFederationEnabled: deps.anthropicFederationEnabled,
        ...(deps.modelSignInService
          ? { modelSignInService: deps.modelSignInService }
          : {}),
        getAgentDetail: agentService.getDetail.bind(agentService),
        ...(deps.toolsTokenService
          ? { toolsTokenService: deps.toolsTokenService }
          : {}),
        ...(deps.agentTemplateReconcileService
          ? {
              // Passed whole, not method by method: createAgent() calls each
              // as a method, and a list here would drop newer optional ones.
              templateReconcile: deps.agentTemplateReconcileService,
            }
          : {}),
      },
      {
        name: body.name,
        specialty:
          c.get("isAdmin") === true ? body.specialty : getOwnerAgentSpecialty(),
        ...(accountId !== undefined ? { accountId } : {}),
        // PAI-1.2: owner comes from the authenticated caller only; the body
        // schema has no owner field, so a client-supplied one is stripped.
        ownerEmail: resolveOwnerEmail(c.get("callerEmail"), c.get("caller")),
        runtime: body.runtime,
        reposRaw: body.reposRaw,
        authorAllowlistRaw: body.authorAllowlistRaw,
        patchAuthorAllowlistRaw: body.patchAuthorAllowlistRaw,
        memberEmailsRaw: body.memberEmailsRaw,
        restrictSlackToMembersRaw: body.restrictSlackToMembersRaw,
        ...(body.reviewOnRequest !== undefined
          ? { reviewOnRequest: body.reviewOnRequest }
          : {}),
        ...(body.reviewRetentionDays !== undefined
          ? { reviewRetentionDays: body.reviewRetentionDays }
          : {}),
        claudeCodeOauthToken: body.claudeCodeOauthToken,
        anthropicApiKey: body.anthropicApiKey,
        ...(body.agentRuntime !== undefined
          ? { agentRuntime: body.agentRuntime }
          : {}),
        ...(body.codexApiKey ? { codexApiKey: body.codexApiKey } : {}),
        ...(body.codexModel ? { codexModel: body.codexModel } : {}),
        memberCreator,
        ...(body.modelSignIn !== undefined
          ? {
              modelSignIn: body.modelSignIn,
              modelSignInValue: body.modelSignInValue,
              modelSignInBaseUrl: body.modelSignInBaseUrl,
              modelSignInSecretId: body.modelSignInSecretId,
              // Only admins and account owners get past the check above.
              mayUseAccountSecrets: true,
            }
          : {}),
        ...(body.templateDetached ? { templateDetached: true } : {}),
        ...(body.env ? { env: body.env } : {}),
      },
    );

    if (!result.ok) {
      // createAgent()'s transactional design guarantees zero rows persist on
      // any of these failure codes — no partial-success 200, no redundant
      // cleanup needed here.
      if (isAccountCreateErrorCode(result.errorCode)) {
        throw new ForbiddenError(
          ACCOUNT_CREATE_ERROR_MESSAGES[result.errorCode],
        );
      }
      if (result.errorCode === "member_not_permitted") {
        throw new ForbiddenError(
          result.errorMessage ?? "Not permitted to add this member.",
        );
      }
      if (result.errorCode === "managed_env_name") {
        throw new UnprocessableEntityError(result.errorMessage);
      }
      if (result.errorCode === ANTHROPIC_CREDENTIALS_BLOCKED_CODE) {
        throw new AnthropicCredentialsBlockedError([
          ...(body.claudeCodeOauthToken ? ["CLAUDE_CODE_OAUTH_TOKEN"] : []),
          ...(body.anthropicApiKey ? ["ANTHROPIC_API_KEY"] : []),
        ]);
      }
      throw new BadRequestError(
        result.errorMessage ?? `create agent failed: ${result.errorCode}`,
      );
    }

    auditTarget(c, { agentId: result.agent.id, targetId: result.agent.id });
    return c.json(serializeAgent(result.agent), 200);
  });

  // ─── Env vars ──────────────────────────────────────────────────────────────

  /** The variables to write for a caller's env (managed-env-names.ts). */
  const managedEnvWrite = (
    agentId: string,
    env: Record<string, string>,
    secretKeys?: ReadonlySet<string>,
  ) =>
    assertManagedEnvWrite({
      agentId,
      env,
      secretKeys,
      store: agentEnvService,
      listRoutes: deps.agentCredentialRouteService
        ? async () =>
            (await deps.agentCredentialRouteService?.list(agentId)) ?? []
        : undefined,
      isFederated: async () =>
        deps.anthropicFederationEnabled === true &&
        (await agentService.getDetail(agentId))?.selfHosted === false,
    });

  // POST /agents/:id/envs — replace all env vars (bulk upsert)
  app.openapi(upsertEnvsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    // Refuses names managed elsewhere. A replace that omits a leftover one
    // deletes only the variable.
    const { env } = await managedEnvWrite(agentId, body);
    const before = await snapshotEnv(agentEnvService, agentId);
    await agentEnvService.upsert(agentId, env);
    auditDetail(
      c,
      describeEnvWrite(before, { keys: Object.keys(body), replaceAll: true }),
    );
    return c.json({ ok: true } as const, 201);
  });

  // GET /agents/:id/envs — get all env vars (decrypted, secret values masked)
  app.openapi(getEnvsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const result = await agentEnvService.getByAgentId(agentId);
    const scope = c.get("scope");
    const exposedSecretKeys =
      scope?.kind === "agent" && scope.agentId === agentId
        ? await deps.listExposedSecretKeys?.(agentId)
        : undefined;
    return c.json(
      {
        env: result?.env ?? {},
        secretKeys: result?.secretKeys ?? [],
        ...(exposedSecretKeys ? { exposedSecretKeys } : {}),
      },
      200,
    );
  });

  // PATCH /agents/:id/envs — update specific keys (without replacing all)
  app.openapi(patchEnvsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const { env, secretKeys } = await managedEnvWrite(
      agentId,
      body.env,
      body.secretKeys && new Set(body.secretKeys),
    );
    const before = await snapshotEnv(agentEnvService, agentId);
    await agentEnvService.patch(agentId, env, secretKeys);
    auditDetail(
      c,
      describeEnvWrite(before, {
        keys: Object.keys(env),
        secretKeys,
      }),
    );
    return c.json({ ok: true } as const, 200);
  });

  // DELETE /agents/:id/envs/:key — delete a single key
  app.openapi(deleteEnvKeyRoute, async (c) => {
    const { id: agentId, key } = c.req.valid("param");
    const before = await snapshotEnv(agentEnvService, agentId);
    await agentEnvService.deleteKey(agentId, key);
    auditDetail(c, describeEnvDelete(before, key));
    return c.body(null, 204);
  });

  // ─── Cron jobs ─────────────────────────────────────────────────────────────

  // POST /agents/:id/crons — create a cron job
  app.openapi(createCronRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    assertToolsTokenPreCheck(c.get("scope"), body.preCheck);
    const cron = await agentCronJobService.create(agentId, body);
    stageConfigAudit(
      c,
      {
        keys: presentKeys(body),
        label: cron.name,
        changed: { schedule: cron.schedule, enabled: cron.enabled },
      },
      { targetId: cron.id },
    );
    return c.json({ cron: serializeCron(cron) }, 201);
  });

  // ─── Agent template (ATP-2.2) ──────────────────────────────────────────────

  const templateEngine = () => {
    if (!deps.agentTemplateReconcileService) {
      throw new ApiError(503, "agent templates are not configured");
    }
    return deps.agentTemplateReconcileService;
  };

  // POST /agents/:id/template/reconcile — also what agent boot calls
  app.openapi(reconcileTemplateRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const result = await templateEngine().reconcile(agentId);
    // CFGUX-10.5: rotated shared credentials, by key only.
    if (result.rotated?.length) {
      auditDetail(c, { rotated: result.rotated.map((r) => r.key) });
    }
    return c.json(result, 200);
  });

  app.openapi(detachTemplateRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError(
        "Only admin bearers and session users can detach an agent from its template",
      );
    }
    const { id: agentId } = c.req.valid("param");
    await templateEngine().setDetached(agentId, true);
    return c.json({ templateDetached: true }, 200);
  });

  app.openapi(reattachTemplateRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError(
        "Only admin bearers and session users can reattach an agent to its template",
      );
    }
    const { id: agentId } = c.req.valid("param");
    const engine = templateEngine();
    await engine.setDetached(agentId, false);
    return c.json(await engine.reconcile(agentId), 200);
  });

  app.openapi(resetTemplateRoute, async (c) => {
    if (!isAdminOrSessionMember(c)) {
      throw new ForbiddenError(
        "Only admin bearers and session users can reset an agent to its template",
      );
    }
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    if (body?.kind !== undefined && body.key !== undefined) {
      auditDetail(c, { keys: [body.kind], ids: [body.key] });
    }
    const only =
      body?.kind !== undefined && body.key !== undefined
        ? { kind: body.kind, key: body.key }
        : undefined;
    return c.json(await templateEngine().reset(agentId, only), 200);
  });

  // POST /agents/:id/crons/reconcile — static path must precede /:cronId routes
  app.openapi(reconcileCronsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const result = await agentCronJobService.reconcileSystemCrons(agentId);
    return c.json(result, 200);
  });

  // PATCH /agents/:id/crons/:cronId — update a cron job
  //
  // schedule and prompt must be provided together (content update).
  // enabled and preCheck are orthogonal — each may be sent alone or combined
  // with a content update or with each other. Empty body returns 400.
  // System crons (system: true) reject schedule/prompt/preCheck changes with
  // 403, but an enabled-only body is allowed through to setEnabled().
  // These are business-logic checks (not schema-level), so they remain manual.
  app.openapi(patchCronRoute, async (c) => {
    const { id: agentId, cronId } = c.req.valid("param");
    const body = c.req.valid("json");
    assertToolsTokenPreCheck(c.get("scope"), body.preCheck);

    const hasSchedule = body.schedule != null;
    const hasPrompt = body.prompt != null;
    const hasEnabled = body.enabled !== undefined;
    const hasPreCheck = body.preCheck !== undefined;

    if (!hasSchedule && !hasPrompt && !hasEnabled && !hasPreCheck) {
      throw new BadRequestError(
        "provide at least one field: schedule+prompt, enabled, or preCheck",
      );
    }
    if (hasSchedule !== hasPrompt) {
      throw new BadRequestError(
        "schedule and prompt must be provided together",
      );
    }

    const existing = await agentCronJobService.get(agentId, cronId);
    if (existing.system && (hasSchedule || hasPrompt || hasPreCheck)) {
      throw new ForbiddenError(
        "system crons cannot have schedule, prompt, or preCheck updated",
      );
    }

    let cron: Awaited<ReturnType<AgentCronJobService["update"]>> | undefined;
    if (hasSchedule && hasPrompt) {
      // Content update — preCheck and enabled are folded into update()
      cron = await agentCronJobService.update(agentId, cronId, {
        schedule: body.schedule as string,
        prompt: body.prompt as string,
        channel: body.channel,
        user: body.user,
        silent: body.silent,
        preCheck: body.preCheck,
        enabled: body.enabled,
      });
    } else {
      // Orthogonal-field-only update — apply each independently
      if (hasPreCheck) {
        cron = await agentCronJobService.updatePreCheck(
          agentId,
          cronId,
          body.preCheck as string | null,
        );
      }
      if (hasEnabled) {
        cron = await agentCronJobService.setEnabled(
          agentId,
          cronId,
          body.enabled as boolean,
        );
      }
      // When both ran, fetch final state so the response reflects all writes.
      if (hasPreCheck && hasEnabled) {
        cron = await agentCronJobService.get(agentId, cronId);
      }
    }

    // Narrowing: cron is always set here since at least one update ran (guarded
    // above), but TypeScript cannot prove it through the disjoint if-blocks.
    if (cron === undefined) {
      throw new BadRequestError(
        "provide at least one field: schedule+prompt, enabled, or preCheck",
      );
    }

    stageConfigAudit(c, {
      keys: presentKeys(body),
      label: existing.name,
      changes: changesFor(["schedule", "enabled"], existing, cron),
    });
    return c.json({ cron: serializeCron(cron) }, 200);
  });

  // DELETE /agents/:id/crons/:cronId — delete a cron job
  app.openapi(deleteCronRoute, async (c) => {
    const { id: agentId, cronId } = c.req.valid("param");
    const cron = await agentCronJobService.get(agentId, cronId);
    if (cron.system) {
      throw new ForbiddenError("system crons cannot be deleted");
    }
    await agentCronJobService.delete(agentId, cronId);
    stageConfigAudit(c, { label: cron.name });
    return c.body(null, 204);
  });

  // GET /agents/:id/crons — list cron jobs with run summary
  app.openapi(listCronsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const jobs = await agentCronJobService.listWithRunSummary(agentId);
    return c.json({ crons: jobs.map(serializeCronWithSummary) }, 200);
  });

  // POST /agents/:id/crons/:cronId/runs — create a cron run record
  // Static path /runs suffix must follow the :cronId param routes
  app.openapi(createCronRunRoute, async (c) => {
    const { id: agentId, cronId } = c.req.valid("param");
    const body = c.req.valid("json");
    const run = await agentCronRunService.create(cronId, agentId, {
      startedAt: new Date(body.startedAt),
      completedAt: body.completedAt ? new Date(body.completedAt) : null,
      skipped: body.skipped,
      skipReason: body.skipReason,
      outcome: body.outcome,
      error: body.error,
      phaseId: body.phaseId,
      itemType: body.itemType,
      itemId: body.itemId,
      commandVariant: body.commandVariant,
    });
    return c.json({ run: serializeCronRun(run) }, 201);
  });

  // POST /agents/:id/cron-runs/interrupted — mark runs cut off by a restart
  app.openapi(markInterruptedCronRunsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const { startedBefore } = c.req.valid("json");
    const svc = deps.agentCronRunInterruptionService;
    if (!svc) {
      throw new ApiError(503, "marking interrupted runs is not available");
    }
    const runs = await svc.markInterrupted(agentId, new Date(startedBefore));
    return c.json(
      {
        runs: runs.map((run) => ({
          ...run,
          startedAt: run.startedAt.toISOString(),
          lastHeartbeatAt: run.lastHeartbeatAt?.toISOString() ?? null,
        })),
      },
      200,
    );
  });

  // GET /agents/:id/crons/:cronId/runs — list cron runs (paginated)
  app.openapi(listCronRunsRoute, async (c) => {
    const { id: agentId, cronId } = c.req.valid("param");
    const { limit, offset, itemId, phaseId } = c.req.valid("query");
    const result = await agentCronRunService.list(cronId, agentId, {
      limit,
      offset,
      itemId,
      phaseId,
    });
    return c.json(
      {
        items: result.items.map(serializeCronRun),
        total: result.total,
        limit: result.limit,
        offset: result.offset,
      },
      200,
    );
  });

  // PATCH /agents/:id/crons/:cronId/runs/:runId — update a cron run record
  app.openapi(patchCronRunRoute, async (c) => {
    const { id: agentId, cronId, runId } = c.req.valid("param");
    const body = c.req.valid("json");

    // At least one field must be provided
    if (Object.keys(body).length === 0) {
      throw new BadRequestError("provide at least one field to update");
    }

    const run = await agentCronRunService.patch(runId, agentId, cronId, {
      ...(body.completedAt !== undefined && {
        completedAt: body.completedAt ? new Date(body.completedAt) : null,
      }),
      ...(body.outcome !== undefined && { outcome: body.outcome }),
      ...(body.error !== undefined && { error: body.error }),
      ...(body.skipped !== undefined && { skipped: body.skipped }),
      ...(body.skipReason !== undefined && { skipReason: body.skipReason }),
      ...(body.inputTokens !== undefined && { inputTokens: body.inputTokens }),
      ...(body.outputTokens !== undefined && {
        outputTokens: body.outputTokens,
      }),
      ...(body.cacheReadTokens !== undefined && {
        cacheReadTokens: body.cacheReadTokens,
      }),
      ...(body.cacheCreationTokens !== undefined && {
        cacheCreationTokens: body.cacheCreationTokens,
      }),
      ...(body.sessionId !== undefined && { sessionId: body.sessionId }),
      ...(body.lastHeartbeatAt !== undefined && {
        lastHeartbeatAt: body.lastHeartbeatAt
          ? new Date(body.lastHeartbeatAt)
          : null,
      }),
      ...(body.modelBreakdown !== undefined && {
        modelBreakdown: body.modelBreakdown,
      }),
      ...(body.contextBaseline !== undefined && {
        contextBaseline: body.contextBaseline,
      }),
      ...(body.turns !== undefined && { turns: body.turns }),
      ...(body.toolCalls !== undefined && { toolCalls: body.toolCalls }),
      ...(body.contextFingerprint !== undefined && {
        contextFingerprint: body.contextFingerprint,
      }),
      ...(body.pluginVersion !== undefined && {
        pluginVersion: body.pluginVersion,
      }),
      ...(body.claudeCodeVersion !== undefined && {
        claudeCodeVersion: body.claudeCodeVersion,
      }),
      ...(body.skillUsage !== undefined && { skillUsage: body.skillUsage }),
    });

    return c.json({ run: serializeCronRun(run) }, 200);
  });

  // ─── Tools ─────────────────────────────────────────────────────────────────

  // POST /agents/:id/tools — add a tool pattern
  app.openapi(createToolRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const tool = await agentToolService.add(agentId, body.pattern);
    stageConfigAudit(
      c,
      { label: tool.pattern, changed: { enabled: tool.enabled } },
      { targetId: tool.id },
    );
    return c.json({ tool: serializeTool(tool) }, 201);
  });

  // GET /agents/:id/tools — list tool patterns
  app.openapi(listToolsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const tools = await agentToolService.list(agentId);
    return c.json({ tools: tools.map(serializeTool) }, 200);
  });

  // PATCH /agents/:id/tools/:toolId — enable or disable a tool pattern
  app.openapi(patchToolRoute, async (c) => {
    const { id: agentId, toolId } = c.req.valid("param");
    const body = c.req.valid("json");
    const before = await safeRead(() => agentToolService.list(agentId));
    const tool = await agentToolService.toggle(agentId, toolId, body.enabled);
    stageConfigAudit(c, {
      label: tool.pattern,
      changes: changesFor(
        ["enabled"],
        before?.find((t) => t.id === toolId),
        tool,
      ),
    });
    return c.json({ tool: serializeTool(tool) }, 200);
  });

  // DELETE /agents/:id/tools/:toolId — remove a tool pattern
  app.openapi(deleteToolRoute, async (c) => {
    const { id: agentId, toolId } = c.req.valid("param");
    const before = await safeRead(() => agentToolService.list(agentId));
    await agentToolService.remove(agentId, toolId);
    stageConfigAudit(c, {
      label: before?.find((t) => t.id === toolId)?.pattern,
    });
    return c.body(null, 204);
  });

  // ─── Tokens ────────────────────────────────────────────────────────────────

  // POST /agents/:id/tokens — create a token (returns raw once)
  app.openapi(createTokenRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const agent = await agentService.getDetail(agentId);
    const kind = await resolveAgentMintKind({
      isAdmin: c.get("isAdmin") === true,
      callerEmail: c.get("callerEmail"),
      selfHosted: agent?.selfHosted === true,
      agentAccountId: agent?.accountId,
      callerScopeResolver,
      requested: body?.kind,
    });
    const { token, rawToken } = await agentTokenService.create(
      agentId,
      body?.label,
      kind,
    );
    auditDetail(c, {
      tokenId: token.id,
      kind: agentTokenKindOf(token.kind),
      ...(token.label ? { label: token.label } : {}),
    });
    // Return the token record (without the hashed token value) + rawToken
    const { token: _hash, ...tokenMeta } = token;
    return c.json(
      {
        token: {
          ...tokenMeta,
          kind: agentTokenKindOf(tokenMeta.kind),
          createdAt: tokenMeta.createdAt.toISOString(),
          revokedAt: tokenMeta.revokedAt
            ? tokenMeta.revokedAt.toISOString()
            : null,
        },
        rawToken,
      },
      201,
    );
  });

  // GET /agents/:id/tokens — list tokens (hash metadata only)
  app.openapi(listTokensRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const records = await agentTokenService.listForAgent(agentId);
    // Never expose the stored hash — return only metadata
    const tokens = records.map(({ token: _hash, ...meta }) => ({
      ...meta,
      kind: agentTokenKindOf(meta.kind),
      createdAt: meta.createdAt.toISOString(),
      revokedAt: meta.revokedAt ? meta.revokedAt.toISOString() : null,
    }));
    return c.json({ tokens }, 200);
  });

  // DELETE /agents/:id/tokens/:tokenId — revoke a token
  app.openapi(deleteTokenRoute, async (c) => {
    const { id: agentId, tokenId } = c.req.valid("param");
    // Best-effort lookup for audit detail only — a failed read must never
    // turn a successful revoke into a 500 (audit falls back to {tokenId}).
    let existing:
      | Awaited<ReturnType<typeof agentTokenService.listForAgent>>[number]
      | undefined;
    try {
      existing = (await agentTokenService.listForAgent(agentId)).find(
        (t) => t.id === tokenId,
      );
    } catch {
      existing = undefined;
    }
    await agentTokenService.revoke(tokenId, agentId);
    auditDetail(
      c,
      existing
        ? {
            tokenId,
            kind: agentTokenKindOf(existing.kind),
            ...(existing.label ? { label: existing.label } : {}),
          }
        : { tokenId },
    );
    return c.body(null, 204);
  });

  // ─── Chat credentials ──────────────────────────────────────────────────────

  // Shared gate: flag (404 when off) → caller (`*` / platform.ops only, never
  // an agent's own key) → client wired (503). Returns the client.
  const chatCredentialClient = (c: {
    get: (k: "isAdmin" | "scope") => unknown;
  }) => {
    if (!deps.chatCredentialsEnabled) throw new NotFoundError();
    const kind = (c.get("scope") as AdminScope | undefined)?.kind;
    if (c.get("isAdmin") !== true && kind !== "platform-ops") {
      throw new ForbiddenError(
        "Only * and platform.ops callers can manage chat credentials",
      );
    }
    return deps.chatCredentials ?? null;
  };
  const chatCredentialsUnavailable = { error: "Chat service not configured" };

  // POST /agents/:id/chat-credentials — mint a chat token scoped to the agent
  app.openapi(createChatCredentialRoute, async (c) => {
    const client = chatCredentialClient(c);
    if (!client) return c.json(chatCredentialsUnavailable, 503);
    const { id: agentId } = c.req.valid("param");
    const { label } = c.req.valid("json");
    if (!(await agentService.exists(agentId))) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const { id: tokenId, rawToken } = await client.mintToken(label, agentId);
    auditDetail(c, { tokenId, kind: "chat", ...(label ? { label } : {}) });
    // Never log rawToken.
    console.log(
      JSON.stringify({
        event: "chat-credential.mint",
        agentId,
        tokenId,
        label,
        callerLabel: callerLabel(c.get("caller"), c.get("scope")?.kind),
      }),
    );
    return c.json({ tokenId, rawToken, label, agentId }, 201);
  });

  // GET /agents/:id/chat-credentials — list (no raw values)
  app.openapi(listChatCredentialsRoute, async (c) => {
    const client = chatCredentialClient(c);
    if (!client) return c.json(chatCredentialsUnavailable, 503);
    const { id: agentId } = c.req.valid("param");
    const tokens = await client.listTokensForAgent(agentId);
    return c.json(
      {
        credentials: tokens.map((t) => ({
          tokenId: t.id,
          label: t.label ?? null,
          agentId,
        })),
      },
      200,
    );
  });

  // DELETE /agents/:id/chat-credentials/:tokenId — revoke
  app.openapi(deleteChatCredentialRoute, async (c) => {
    const client = chatCredentialClient(c);
    if (!client) return c.json(chatCredentialsUnavailable, 503);
    const { id: agentId, tokenId } = c.req.valid("param");
    // Only tokens scoped to this agent may be revoked through its path.
    const tokens = await client.listTokensForAgent(agentId);
    const token = tokens.find((t) => t.id === tokenId);
    if (!token) {
      throw new NotFoundError(
        `chat credential ${tokenId} not found for agent ${agentId}`,
      );
    }
    await client.revokeToken(tokenId);
    auditDetail(c, {
      tokenId,
      kind: "chat",
      ...(token.label ? { label: token.label } : {}),
    });
    console.log(
      JSON.stringify({
        event: "chat-credential.revoke",
        agentId,
        tokenId,
        label: token.label ?? null,
        callerLabel: callerLabel(c.get("caller"), c.get("scope")?.kind),
      }),
    );
    return c.body(null, 204);
  });

  // ─── Agent ask (COS-31.1) ─────────────────────────────────────────────────

  registerAgentAskRoutes(app, {
    agentAsk: deps.agentAsk,
    chatClient: deps.chatClient,
    agentService,
  });

  // ─── Cron run-now (COS-42.1) ──────────────────────────────────────────────

  registerCronRunNowRoutes(app, { cronRunNow: deps.cronRunNow });

  // ─── Plugins ───────────────────────────────────────────────────────────────

  // POST /agents/:id/plugins — add a plugin
  app.openapi(createPluginRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const plugin = await agentPluginService.add(
      agentId,
      body.name,
      body.version,
    );
    stageConfigAudit(
      c,
      { ids: [plugin.name], keys: presentKeys({ version: body.version }) },
      { targetId: plugin.id },
    );
    return c.json({ plugin: serializePlugin(plugin) }, 201);
  });

  // GET /agents/:id/plugins — list plugins
  app.openapi(listPluginsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const plugins = await agentPluginService.list(agentId);
    return c.json({ plugins: plugins.map(serializePlugin) }, 200);
  });

  // PATCH /agents/:id/plugins?name=<name> — update plugin version (re-upsert)
  // Uses a query param rather than a path segment because a canonical spec like
  // "my-plugin@org/my-marketplace" can contain a literal "/" that breaks path
  // matching. The name param is validated by Zod (PluginNameQuerySchema).
  app.openapi(patchPluginRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const { name } = c.req.valid("query");
    const body = c.req.valid("json");
    const plugin = await agentPluginService.add(agentId, name, body.version);
    stageConfigAudit(
      c,
      { ids: [plugin.name], keys: ["version"] },
      { targetId: plugin.id },
    );
    return c.json({ plugin: serializePlugin(plugin) }, 200);
  });

  // DELETE /agents/:id/plugins?name=<name> — remove a plugin by name
  app.openapi(deletePluginRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const { name } = c.req.valid("query");
    await agentPluginService.removeByName(agentId, name);
    stageConfigAudit(c, { ids: [name] });
    return c.body(null, 204);
  });

  // ─── Marketplaces (PMK-1.2) ────────────────────────────────────────────────
  // Auth is the shared /agents/* middleware: the agent's own key, a platform
  // admin and authorised session members pass; other agents' keys get 403.
  // No route here writes the runtime-reported baked-marketplace list (PMK-1.4).

  const agentMarketplaceService =
    deps.agentMarketplaceService ??
    new AgentMarketplaceService(prisma as PrismaClient);

  app.openapi(listMarketplacesRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const rows = await agentMarketplaceService.list(agentId);
    return c.json({ marketplaces: rows.map(serializeMarketplace) }, 200);
  });

  app.openapi(upsertMarketplaceRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const row = await agentMarketplaceService.upsert(agentId, body);
    // Names only: a source URL can embed credentials.
    stageConfigAudit(
      c,
      { ids: [row.name], keys: presentKeys(body) },
      { targetId: row.id },
    );
    return c.json({ marketplace: serializeMarketplace(row) }, 201);
  });

  app.openapi(deleteMarketplaceRoute, async (c) => {
    const { id: agentId, marketplaceId } = c.req.valid("param");
    const before = await safeRead(() => agentMarketplaceService.list(agentId));
    await agentMarketplaceService.remove(agentId, marketplaceId);
    stageConfigAudit(c, {
      ids: [before?.find((m) => m.id === marketplaceId)?.name],
    });
    return c.body(null, 204);
  });

  // ─── GitHub Apps (multi-github-apps 1.2) ───────────────────────────────────
  // Keys are write-only: every response goes through serializeAgentGitHubApp.

  const gitHubAppService = () => {
    if (!deps.agentGitHubAppService) {
      throw new ApiError(503, "GitHub Apps are not configured");
    }
    return deps.agentGitHubAppService;
  };

  app.openapi(listGitHubAppsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const rows = await gitHubAppService().list(agentId);
    return c.json({ apps: rows.map(serializeAgentGitHubApp) }, 200);
  });

  const checkGithubApp = createGithubAppChecker({
    agentService,
    agentMarketplaceService,
    fetchFn: deps.githubFetchFn,
  });

  app.openapi(createGitHubAppRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const row = await gitHubAppService().create(agentId, body);
    const gaps = await checkGithubApp(agentId, body);
    return c.json({ app: serializeAgentGitHubApp(row), gaps }, 201);
  });

  app.openapi(updateGitHubAppRoute, async (c) => {
    const { id: agentId, appRowId } = c.req.valid("param");
    const row = await gitHubAppService().update(
      agentId,
      appRowId,
      c.req.valid("json"),
    );
    return c.json({ app: serializeAgentGitHubApp(row) }, 200);
  });

  app.openapi(deleteGitHubAppRoute, async (c) => {
    const { id: agentId, appRowId } = c.req.valid("param");
    if (!(await gitHubAppService().delete(agentId, appRowId))) {
      throw new NotFoundError("GitHub App not found");
    }
    return c.body(null, 204);
  });

  // ─── MCP servers ───────────────────────────────────────────────────────────
  // Credentials are write-only: every admin response goes through
  // serializeAgentMcpServer; only /resolved returns values, to runtime tokens.

  const mcpServerService = () => {
    if (!deps.agentMcpServerService) {
      throw new ApiError(503, "MCP servers are not configured");
    }
    return deps.agentMcpServerService;
  };

  app.openapi(listMcpServersRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const rows = await mcpServerService().list(agentId);
    return c.json({ servers: rows.map(serializeAgentMcpServer) }, 200);
  });

  // Writes: anyone who may configure the agent (a member of it, the owning
  // account's owner, or a platform admin). Agent tokens, platform keys and
  // non-members get 403. Reads follow the generic agent read rules.
  // Returns what the caller may do with secret references: only an admin or the
  // owner of the agent's account chooses where a shared secret is sent.
  const assertCanManageMcp = async (
    c: {
      get: (k: "isAdmin" | "callerEmail") => unknown;
    },
    agentId: string,
  ): Promise<SecretReferenceScope> => {
    if (c.get("isAdmin") === true) return { mayUseAccountSecrets: true };
    const email = c.get("callerEmail") as string | undefined;
    if (email) {
      const [scope, agent] = await Promise.all([
        callerScopeResolver(email, false),
        agentService.getDetail(agentId),
      ]);
      if (scopeCanConfigureAgent(scope, agentId, agent?.accountId)) {
        return {
          mayUseAccountSecrets: scopeCanAdministerAgent(
            scope,
            agent?.accountId,
          ),
        };
      }
    }
    throw new ForbiddenError(
      "Only a member of the agent, its account owner or an admin can change MCP servers",
    );
  };

  // Server-side identity of the caller authorizing a write; never from a body.
  const mcpAuthorizer = (c: {
    get: (k: "callerEmail" | "caller") => unknown;
  }): string | null =>
    (c.get("callerEmail") as string | undefined) ??
    (c.get("caller") as { name: string } | undefined)?.name ??
    null;

  // The signed-in user behind an OAuth sign-in; null for API-key callers.
  const mcpOAuthUser = (c: {
    get: (k: "callerEmail") => unknown;
  }): string | null => (c.get("callerEmail") as string | undefined) ?? null;

  app.openapi(createMcpServerRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const secretScope = await assertCanManageMcp(c, agentId);
    const body = c.req.valid("json");
    const row = await mcpServerService().create(
      agentId,
      body,
      mcpAuthorizer(c),
      secretScope,
    );
    // Field names only: never a URL, command argument, credential or header.
    stageConfigAudit(
      c,
      { label: row.name, keys: presentKeys(body), ids: [row.transport] },
      { targetId: row.id },
    );
    return c.json({ server: serializeAgentMcpServer(row) }, 201);
  });

  // Runtime-only: the middleware already rejects other agents' tokens and the
  // tools policy rejects tools-kind; this check also refuses admin keys and
  // sessions, which carry no runtime-kind token.
  app.openapi(resolvedMcpServersRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const scope = c.get("scope");
    if (
      scope?.kind !== "agent" ||
      scope.agentId !== agentId ||
      scope.tokenKind !== "runtime"
    ) {
      throw new ForbiddenError(
        "Only the agent's runtime token can resolve MCP servers",
      );
    }
    const servers = await mcpServerService().listResolved(agentId);
    return c.json({ servers }, 200);
  });

  // Runtime-only, like /resolved: the proxy's per-server status report.
  app.openapi(putMcpServerStatusRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const scope = c.get("scope");
    if (
      scope?.kind !== "agent" ||
      scope.agentId !== agentId ||
      scope.tokenKind !== "runtime"
    ) {
      throw new ForbiddenError(
        "Only the agent's runtime token can report MCP server status",
      );
    }
    const svc = deps.agentMcpServerStatusService;
    if (!svc) throw new ApiError(503, "MCP server status is not configured");
    const { servers } = c.req.valid("json");
    const updated = await svc.reportStatus(agentId, servers);
    return c.json({ updated }, 200);
  });

  app.openapi(updateMcpServerRoute, async (c) => {
    const { id: agentId, serverId } = c.req.valid("param");
    const secretScope = await assertCanManageMcp(c, agentId);
    const body = c.req.valid("json");
    const row = await mcpServerService().update(
      agentId,
      serverId,
      body,
      mcpAuthorizer(c),
      secretScope,
    );
    stageConfigAudit(c, {
      label: row.name,
      keys: presentKeys(body),
      ...(typeof body.enabled === "boolean"
        ? { changed: { enabled: row.enabled } }
        : {}),
    });
    return c.json({ server: serializeAgentMcpServer(row) }, 200);
  });

  app.openapi(deleteMcpServerRoute, async (c) => {
    const { id: agentId, serverId } = c.req.valid("param");
    await assertCanManageMcp(c, agentId);
    const before = await safeRead(() => mcpServerService().list(agentId));
    stageConfigAudit(c, {
      label: before?.find((s) => s.id === serverId)?.name,
    });
    if (!(await mcpServerService().delete(agentId, serverId))) {
      throw new NotFoundError("MCP server not found");
    }
    return c.body(null, 204);
  });

  // ─── Credential routes ─────────────────────────────────────────────────────
  // Literal credentials are write-only: every admin response goes through
  // serializeAgentCredentialRoute; only /resolved returns values, to runtime
  // tokens. Writes follow the MCP server rule (owner or admin).

  const credentialRouteService = () => {
    if (!deps.agentCredentialRouteService) {
      throw new ApiError(503, CREDENTIAL_ROUTES_NOT_CONFIGURED_MESSAGE);
    }
    return deps.agentCredentialRouteService;
  };

  app.openapi(listCredentialRoutesRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const rows = await credentialRouteService().list(agentId);
    return c.json({ routes: rows.map(serializeAgentCredentialRoute) }, 200);
  });

  app.openapi(createCredentialRouteRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const secretScope = await assertCanManageMcp(c, agentId);
    const row = await credentialRouteService().create(
      agentId,
      c.req.valid("json") as never,
      secretScope,
    );
    return c.json({ route: serializeAgentCredentialRoute(row) }, 201);
  });

  app.openapi(resolvedCredentialRoutesRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const scope = c.get("scope");
    if (
      scope?.kind !== "agent" ||
      scope.agentId !== agentId ||
      scope.tokenKind !== "runtime"
    ) {
      throw new ForbiddenError(
        "Only the agent's runtime token can resolve credential routes",
      );
    }
    const routes = await credentialRouteService().listResolved(agentId);
    return c.json({ routes }, 200);
  });

  app.openapi(updateCredentialRouteRoute, async (c) => {
    const { id: agentId, routeId } = c.req.valid("param");
    const secretScope = await assertCanManageMcp(c, agentId);
    const row = await credentialRouteService().update(
      agentId,
      routeId,
      c.req.valid("json") as never,
      secretScope,
    );
    return c.json({ route: serializeAgentCredentialRoute(row) }, 200);
  });

  app.openapi(deleteCredentialRouteRoute, async (c) => {
    const { id: agentId, routeId } = c.req.valid("param");
    await assertCanManageMcp(c, agentId);
    if (!(await credentialRouteService().delete(agentId, routeId))) {
      throw new NotFoundError("Credential route not found");
    }
    return c.body(null, 204);
  });

  // ─── Runtime credentials ───────────────────────────────────────────────────
  // Write-only for operators: reads and writes return names only; only
  // /resolved returns values, to the agent's own runtime-kind token. Writes
  // follow the MCP server rule.

  const runtimeCredentialService = () => {
    if (!deps.agentRuntimeCredentialService) {
      throw new ApiError(503, "Runtime credentials are not configured");
    }
    return deps.agentRuntimeCredentialService;
  };

  app.openapi(listRuntimeCredentialsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const credentials = await runtimeCredentialService().list(agentId);
    return c.json({ credentials }, 200);
  });

  app.openapi(setRuntimeCredentialsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    await assertCanManageMcp(c, agentId);
    const { values } = c.req.valid("json");
    const credentials = await runtimeCredentialService().set(agentId, values);
    // Names only, never a value.
    stageConfigAudit(c, { keys: Object.keys(values).sort() });
    return c.json({ credentials }, 200);
  });

  app.openapi(deleteRuntimeCredentialRoute, async (c) => {
    const { id: agentId, name } = c.req.valid("param");
    await assertCanManageMcp(c, agentId);
    stageConfigAudit(c, { keys: [name] });
    if ((await runtimeCredentialService().delete(agentId, [name])) === 0) {
      throw new NotFoundError("Runtime credential not found");
    }
    return c.body(null, 204);
  });

  // Runtime-only, like /mcp-servers/resolved.
  app.openapi(resolvedRuntimeCredentialsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const scope = c.get("scope");
    if (
      scope?.kind !== "agent" ||
      scope.agentId !== agentId ||
      scope.tokenKind !== "runtime"
    ) {
      throw new ForbiddenError(
        "Only the agent's runtime token can resolve runtime credentials",
      );
    }
    const credentials = await runtimeCredentialService().resolve(agentId);
    return c.json({ credentials }, 200);
  });

  // ─── MCP OAuth connect ────────────────────────────────────────────────────
  // Same owner-or-admin rule as the MCP server writes. Nothing returned here
  // carries a code, token or secret.

  const mcpOAuthService = () => {
    if (!deps.mcpOAuthConnectService) {
      throw new ApiError(503, "MCP OAuth is not configured");
    }
    return deps.mcpOAuthConnectService;
  };

  app.openapi(probeMcpOAuthRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    await assertCanManageMcp(c, agentId);
    const { url } = c.req.valid("json");
    // The probed URL is never recorded: it can carry credentials.
    stageConfigAudit(c, { keys: ["url"] });
    return c.json(await mcpOAuthService().probe(url), 200);
  });

  app.openapi(startMcpOAuthRoute, async (c) => {
    const { id: agentId, serverId } = c.req.valid("param");
    await assertCanManageMcp(c, agentId);
    const body = c.req.valid("json");
    // Which inputs were supplied, never their values.
    stageConfigAudit(c, {
      keys: presentKeys({
        clientId: body.clientId || undefined,
        clientSecret: body.clientSecret || undefined,
      }),
    });
    const out = await mcpOAuthService().start(agentId, serverId, {
      clientId: body.clientId,
      clientSecret: body.clientSecret,
      createdBy: mcpOAuthUser(c),
    });
    return c.json(
      {
        authorizationUrl: out.authorizationUrl,
        expiresAt: out.expiresAt.toISOString(),
      },
      200,
    );
  });

  app.openapi(callbackMcpOAuthRoute, async (c) => {
    const { id: agentId, serverId } = c.req.valid("param");
    await assertCanManageMcp(c, agentId);
    const params = new URL(c.req.url).searchParams;
    const out = await mcpOAuthService().callback(agentId, serverId, params, {
      email: mcpOAuthUser(c),
      isAdmin: c.get("isAdmin") === true,
    });
    return c.json(
      {
        serverId: out.serverId,
        status: out.status,
        scopes: out.scopes,
        expiresAt: out.expiresAt ? out.expiresAt.toISOString() : null,
      },
      200,
    );
  });

  app.openapi(disconnectMcpOAuthRoute, async (c) => {
    const { id: agentId, serverId } = c.req.valid("param");
    await assertCanManageMcp(c, agentId);
    return c.json(await mcpOAuthService().disconnect(agentId, serverId), 200);
  });

  // ─── Cron-run token stats ──────────────────────────────────────────────────

  // GET /agents/all/cron-runs/stats — aggregated token stats across all agents
  // Static path "all" must be registered before any /:id routes to prevent
  // the literal "all" being matched as an agentId.
  app.openapi(cronRunTokenStatsRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    const { from, to, accountId } = c.req.valid("query");
    const stats = await agentCronRunStatsService.query(
      from,
      to,
      undefined,
      accountId,
    );
    return c.json(stats, 200);
  });

  // GET /agents/all/cron-runs/outcomes — per-(phase, contextFingerprint) outcomes
  app.openapi(cronRunOutcomesRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    const { from, to } = c.req.valid("query");
    const outcomes = await agentCronRunStatsService.outcomes(from, to);
    return c.json(outcomes, 200);
  });

  // GET /agents/all/cron-runs/recovery — what happened to cut-off runs
  app.openapi(cronRunRecoveryRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    if (!agentCronRunRecoveryService) {
      return c.json({ error: "Not found" }, 404);
    }
    const { from, to, accountId } = c.req.valid("query");
    const report = await agentCronRunRecoveryService.report(
      from,
      to,
      accountId,
    );
    return c.json(report, 200);
  });

  // GET /agents/:id/cron-runs/stats — self-serve stats for one agent. Auth is the
  // generic agentId-match middleware (api-auth.ts); registered after the static
  // /agents/all/... routes so it cannot swallow them.
  app.openapi(agentCronRunTokenStatsRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { from, to } = c.req.valid("query");
    const stats = await agentCronRunStatsService.query(from, to, id);
    return c.json(stats, 200);
  });

  // GET /agents/:id/cron-runs/outcomes — self-serve outcomes for one agent. Auth is
  // the generic agentId-match middleware (api-auth.ts); registered after the
  // static /agents/all/... routes so it cannot swallow them.
  app.openapi(agentCronRunOutcomesRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { from, to } = c.req.valid("query");
    const outcomes = await agentCronRunStatsService.outcomes(from, to, id);
    return c.json(outcomes, 200);
  });

  // GET /agents/chat-tokens/daily/stats — aggregated daily chat token stats
  // Static path "chat-tokens" must be registered before any /:id routes to
  // prevent "chat-tokens" from being matched as an agentId.
  app.openapi(chatTokenDailyStatsRoute, async (c) => {
    requireAdminOrPlatformReader(c);
    const { from, to, accountId } = c.req.valid("query");
    const stats = await agentChatTokenService.queryStats(
      from,
      to,
      undefined,
      accountId,
    );
    return c.json(stats, 200);
  });

  // GET /agents/{id}/chat-tokens/daily/stats — same stats scoped to one agent.
  // No isAdmin check: the generic agent-route auth middleware already rejects
  // a bearer whose agentId doesn't match the path. Registered after the static
  // /agents/chat-tokens/... route above.
  app.openapi(selfChatTokenDailyStatsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const { from, to } = c.req.valid("query");
    const stats = await agentChatTokenService.queryStats(from, to, agentId);
    return c.json(stats, 200);
  });

  // ─── Chat token usage ──────────────────────────────────────────────────────

  // POST /agents/:id/chat-tokens/daily — atomically accumulate daily chat token usage per model
  app.openapi(upsertChatTokenDailyRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const rows = await Promise.all(
      body.modelBreakdown.map((entry) =>
        agentChatTokenService.upsertDailyByModel(
          agentId,
          body.date,
          entry.model,
          {
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
            cacheReadTokens: entry.cacheReadTokens,
            cacheCreationTokens: entry.cacheCreationTokens,
            costUsd: entry.costUsd,
          },
        ),
      ),
    );
    return c.json(rows.map(serializeChatTokenDaily), 200);
  });

  // ─── GitHub installations snapshot ─────────────────────────────────────────

  // PUT /agents/:id/github-installations — replace-all upsert of the single row
  app.openapi(putGitHubInstallationsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const snapshot = await agentGitHubInstallationsService.push(agentId, {
      reportedAt: new Date(body.reportedAt),
      installations: body.installations,
      repoAccess: body.repos,
    });
    return c.json(
      { snapshot: serializeGitHubInstallationsSnapshot(snapshot) },
      200,
    );
  });

  // PUT /agents/:id/conditions — replace-all, the agent's own key only.
  app.openapi(putAgentConditionsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const scope = c.get("scope") as AdminScope | undefined;
    if (scope?.kind !== "agent" || scope.agentId !== agentId) {
      throw new ForbiddenError(
        "Only the agent's own key may report conditions",
      );
    }
    if (!deps.agentConditionsService) {
      return c.json({ error: CONDITIONS_UNCONFIGURED }, 503);
    }
    const snapshot = await deps.agentConditionsService.push(agentId, {
      reportedAt: new Date(),
      conditions: c.req.valid("json").conditions,
    });
    return c.json(
      { snapshot: serializeAgentConditionsSnapshot(snapshot) },
      200,
    );
  });

  // PUT /agents/:id/baked-marketplaces — runtime report (PMK-1.4), overwrite.
  // Restricted to the agent's own key: admins, members and other agents' keys
  // never write this value.
  app.openapi(putBakedMarketplacesRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const scope = c.get("scope") as AdminScope | undefined;
    if (scope?.kind !== "agent" || scope.agentId !== agentId) {
      throw new ForbiddenError(
        "Only the agent's own key may report baked marketplaces",
      );
    }
    if (!agentService.setBakedMarketplaces) {
      throw new Error("agentService.setBakedMarketplaces is not wired");
    }
    const { names } = c.req.valid("json");
    const stored = await agentService.setBakedMarketplaces(agentId, [
      ...new Set(names),
    ]);
    if (!stored) throw new NotFoundError(`agent ${agentId} not found`);
    stageConfigAudit(c, { ids: stored });
    return c.json({ bakedMarketplaces: stored }, 200);
  });

  // /agents/:id/github-installation/repos — IRM-1.2. Platform admin only;
  // responses carry repo names and ids, never tokens.
  const installationReposService = (c: {
    get(k: "isAdmin"): boolean | undefined;
  }) => {
    if (c.get("isAdmin") !== true) {
      throw new ForbiddenError(
        "Admin access required to list installation repos",
      );
    }
    const svc = deps.githubInstallationRepos;
    if (!svc) throw new ApiError(503, GITHUB_APPS_UNCONFIGURED);
    return svc;
  };
  const installationFailure = (
    agentId: string,
    result:
      | { status: "agent_not_found" }
      | { status: "no_app_id"; reason: string },
  ): never => {
    if (result.status === "agent_not_found") {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    throw new UnprocessableEntityError(result.reason);
  };

  app.openapi(listInstallationReposRoute, async (c) => {
    const svc = installationReposService(c);
    const { id: agentId } = c.req.valid("param");
    const result = await svc.list(agentId);
    if (result.status === "skipped") {
      // No installation matched: the listing stays empty (additive shape).
      return c.json({ appId: result.appId, orgs: [] }, 200);
    }
    if (result.status !== "ok") return installationFailure(agentId, result);
    const { status: _status, ...body } = result;
    return c.json(body, 200);
  });

  // /agents/:id/github-sync/{preview,apply} — IRM-3.1. Platform admin only;
  // responses carry repo names and ids, never tokens.
  const syncService = (c: { get(k: "isAdmin"): boolean | undefined }) => {
    if (c.get("isAdmin") !== true) {
      throw new ForbiddenError("Admin access required to sync GitHub repos");
    }
    const svc = deps.githubSync;
    if (!svc) throw new ApiError(503, GITHUB_APPS_UNCONFIGURED);
    return svc;
  };

  app.openapi(githubSyncPreviewRoute, async (c) => {
    const svc = syncService(c);
    const { id: agentId } = c.req.valid("param");
    const result = await svc.preview(agentId);
    if (result.status === "agent_not_found") {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    if (result.status === "skipped") {
      return c.json(
        {
          status: "skipped" as const,
          reason: result.reason,
          ...(result.appsState ? { appsState: result.appsState } : {}),
        },
        200,
      );
    }
    const { plan } = result;
    return c.json(
      {
        status: "previewed" as const,
        appAdds: plan.appAdds,
        appRemoves: plan.appRemoves,
        agentRemoves: plan.agentRemoves,
        skippedOrgs: plan.skippedOrgs,
        openWork: result.openWork,
        warnings: result.warnings,
      },
      200,
    );
  });

  app.openapi(githubSyncApplyRoute, async (c) => {
    const svc = syncService(c);
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const caller = auditCallerLabel(c);
    const result = await svc.apply({
      agentId,
      caller,
      appAdds: body.appAdds,
      appRemoves: body.appRemoves,
      agentRemoves: body.agentRemoves,
      confirmRemovals: body.confirmRemovals,
    });
    switch (result.status) {
      case "agent_not_found":
        throw new NotFoundError(`agent ${agentId} not found`);
      case "skipped":
        return c.json(
          {
            status: "skipped" as const,
            reason: result.reason,
            ...(result.appsState ? { appsState: result.appsState } : {}),
          },
          200,
        );
      case "removal_cap":
        throw new UnprocessableEntityError(
          `${result.removals} repos would be removed; resend with confirmRemovals: true to apply`,
        );
      case "failed":
        console.log(
          `[agents-api] github sync failed: agent=${agentId} audit=${result.auditId} caller=${caller}`,
        );
        throw new BadGatewayError(
          `GitHub refused the sync; audit ${result.auditId} records the failure: ${result.error}`,
        );
      case "noop":
      case "applied": {
        const { plan } = result;
        if (result.status === "applied") {
          console.log(
            `[agents-api] github sync applied: agent=${agentId} audit=${result.auditId} caller=${caller}`,
          );
        }
        return c.json(
          {
            status: result.status,
            ...(result.status === "applied" ? { auditId: result.auditId } : {}),
            appAdds: plan.appAdds,
            appRemoves: plan.appRemoves,
            agentRemoves: plan.agentRemoves,
            notApplied: plan.notApplied,
            skippedOrgs: plan.skippedOrgs,
            warnings:
              result.status === "applied"
                ? [...plan.warnings, ...result.warnings]
                : plan.warnings,
          },
          200,
        );
      }
    }
  });

  // GET /agents/:id/github-installations — latest snapshot, 404 if none yet
  app.openapi(getGitHubInstallationsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const snapshot = await agentGitHubInstallationsService.get(agentId);
    if (!snapshot) {
      throw new NotFoundError(
        `no github-installations snapshot for agent ${agentId}`,
      );
    }
    return c.json(
      { snapshot: serializeGitHubInstallationsSnapshot(snapshot) },
      200,
    );
  });

  // GET /agents/:id/conditions — latest snapshot, 404 if none yet
  app.openapi(getAgentConditionsRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    if (!deps.agentConditionsService) {
      return c.json({ error: CONDITIONS_UNCONFIGURED }, 503);
    }
    const snapshot = await deps.agentConditionsService.get(agentId);
    if (!snapshot) {
      throw new NotFoundError(`no conditions reported for agent ${agentId}`);
    }
    return c.json(
      { snapshot: serializeAgentConditionsSnapshot(snapshot) },
      200,
    );
  });

  return app;
}

// ─── Serializers ────────────────────────────────────────────────────────────────
//
// Prisma returns Date objects; the Zod response schemas expect ISO strings.
// These helpers normalize date fields so c.json() output matches the schema.

function serializeCron(cron: {
  createdAt: Date;
  updatedAt: Date;
  runRequestedAt?: Date | null;
  [k: string]: unknown;
}): z.infer<typeof AgentCronJobSchema> {
  return {
    ...cron,
    runRequestedAt: cron.runRequestedAt?.toISOString() ?? null,
    createdAt: cron.createdAt.toISOString(),
    updatedAt: cron.updatedAt.toISOString(),
  } as z.infer<typeof AgentCronJobSchema>;
}

function serializeCronWithSummary(job: AgentCronJobWithRunSummary): z.infer<
  typeof AgentCronJobSchema
> & {
  lastRun: {
    startedAt: string;
    completedAt: string | null;
    skipped: boolean;
    outcome: string | null;
  } | null;
  runCountToday: number;
} {
  return {
    id: job.id,
    agentId: job.agentId,
    schedule: job.schedule,
    prompt: job.prompt,
    channel: job.channel,
    user: job.user,
    silent: job.silent,
    enabled: job.enabled,
    preCheck: job.preCheck,
    name: job.name,
    system: job.system,
    parentCronId: job.parentCronId,
    runRequestedAt: job.runRequestedAt?.toISOString() ?? null,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    lastRun: job.lastRun
      ? {
          startedAt: job.lastRun.startedAt.toISOString(),
          completedAt: job.lastRun.completedAt
            ? job.lastRun.completedAt.toISOString()
            : null,
          skipped: job.lastRun.skipped,
          outcome: job.lastRun.outcome,
        }
      : null,
    runCountToday: job.runCountToday,
  } as ReturnType<typeof serializeCronWithSummary>;
}

function serializeCronRun(run: {
  id: string;
  cronId: string;
  agentId: string;
  startedAt: Date;
  completedAt: Date | null;
  skipped: boolean;
  skipReason: string | null;
  outcome: string | null;
  error: string | null;
  phaseId: string | null;
  itemType: string | null;
  itemId: string | null;
  commandVariant: string | null;
  sessionId: string | null;
  lastHeartbeatAt: Date | null;
  createdAt: Date;
  modelBreakdown?: ModelBreakdownEntry[];
  baselineModel?: string | null;
  baselineContextTokens?: number | null;
  baselineInputTokens?: number | null;
  baselineCacheCreationTokens?: number | null;
  baselineCacheReadTokens?: number | null;
  turns?: number | null;
  toolCalls?: number | null;
  contextFingerprint?: string | null;
  pluginVersion?: string | null;
  claudeCodeVersion?: string | null;
}): z.infer<typeof AgentCronRunSchema> {
  // The baseline is reported as one object; null unless every column is set
  // (an older agent build, or a resumed session, leaves them all null).
  const contextBaseline =
    run.baselineModel != null &&
    run.baselineContextTokens != null &&
    run.baselineInputTokens != null &&
    run.baselineCacheCreationTokens != null &&
    run.baselineCacheReadTokens != null
      ? {
          model: run.baselineModel,
          contextTokens: run.baselineContextTokens,
          inputTokens: run.baselineInputTokens,
          cacheCreationTokens: run.baselineCacheCreationTokens,
          cacheReadTokens: run.baselineCacheReadTokens,
        }
      : null;
  // Token totals are no longer columns on AgentCronRun — they're summed from
  // the per-model breakdown, the sole source of truth post-consolidation.
  // A run with no breakdown rows reports null (unknown), not zero.
  const breakdown = run.modelBreakdown ?? [];
  const tokenTotals =
    breakdown.length === 0
      ? {
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheCreationTokens: null,
        }
      : {
          inputTokens: breakdown.reduce((sum, m) => sum + m.inputTokens, 0),
          outputTokens: breakdown.reduce((sum, m) => sum + m.outputTokens, 0),
          cacheReadTokens: breakdown.reduce(
            (sum, m) => sum + m.cacheReadTokens,
            0,
          ),
          cacheCreationTokens: breakdown.reduce(
            (sum, m) => sum + m.cacheCreationTokens,
            0,
          ),
        };

  return {
    id: run.id,
    cronId: run.cronId,
    agentId: run.agentId,
    startedAt: run.startedAt.toISOString(),
    completedAt: run.completedAt ? run.completedAt.toISOString() : null,
    skipped: run.skipped,
    skipReason: run.skipReason,
    outcome: run.outcome,
    error: run.error,
    phaseId: run.phaseId,
    itemType: run.itemType,
    itemId: run.itemId,
    commandVariant: run.commandVariant,
    sessionId: run.sessionId,
    lastHeartbeatAt: run.lastHeartbeatAt
      ? run.lastHeartbeatAt.toISOString()
      : null,
    ...tokenTotals,
    createdAt: run.createdAt.toISOString(),
    contextBaseline,
    turns: run.turns ?? null,
    toolCalls: run.toolCalls ?? null,
    contextFingerprint: run.contextFingerprint ?? null,
    pluginVersion: run.pluginVersion ?? null,
    claudeCodeVersion: run.claudeCodeVersion ?? null,
    ...(run.modelBreakdown !== undefined && {
      modelBreakdown: run.modelBreakdown.map((entry) => ({
        model: entry.model,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheCreationTokens: entry.cacheCreationTokens,
        costUsd: entry.costUsd,
      })),
    }),
  };
}

function serializeTool(tool: {
  createdAt: Date;
  [k: string]: unknown;
}): z.infer<typeof AgentToolSchema> {
  return {
    ...tool,
    createdAt: tool.createdAt.toISOString(),
  } as z.infer<typeof AgentToolSchema>;
}

function serializeMarketplace(row: {
  id: string;
  agentId: string;
  name: string;
  source: string;
  ref: string | null;
  rowSource?: string;
  enabled?: boolean;
  createdAt: Date;
  updatedAt: Date;
}): z.infer<typeof AgentMarketplaceSchema> {
  return {
    ...row,
    rowSource: row.rowSource === "template" ? "template" : "custom",
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializePlugin(plugin: {
  createdAt: Date;
  updatedAt: Date;
  [k: string]: unknown;
}): z.infer<typeof AgentPluginSchema> {
  return {
    ...plugin,
    createdAt: plugin.createdAt.toISOString(),
    updatedAt: plugin.updatedAt.toISOString(),
  } as z.infer<typeof AgentPluginSchema>;
}

function serializeAgent(
  agent: {
    id: string;
    name: string;
    slackId: string | null | undefined;
    selfHosted: boolean;
    repos?: string[];
    reviewAuthorAllowlist?: string[];
    patchAuthorAllowlist?: string[];
    restrictSlackToMembers?: boolean;
    specialty: string;
    accountId?: string;
    podServiceAccountName?: string | null;
    createdAt: Date;
    updatedAt: Date;
    missingRequiredEnv?: string[];
    trialExpiresAt?: Date | null;
    trialExpiryWarnedAt?: Date | null;
    githubUsername?: string | null;
    imageId?: string | null;
    services?: unknown;
    bakedMarketplaces?: string[];
    autoPostReviews?: boolean;
    allowSelfReview?: boolean;
    minConfidence?: number;
    maxFindings?: number;
    cleanupMergedWorktrees?: boolean;
    cleanupAfterDays?: number;
    reviewOnRequest?: boolean;
    reviewRetentionDays?: number;
    ownerEmail?: string | null;
    anthropicIdentityName?: string | null;
    anthropicServiceAccountId?: string | null;
    anthropicFederationRuleId?: string | null;
    modelSignIn?: string | null;
  },
  warning?: string,
): z.infer<typeof GetAgentResultSchema> {
  return {
    id: agent.id,
    name: agent.name,
    slackId: agent.slackId,
    selfHosted: agent.selfHosted,
    repos: agent.repos ?? [],
    reviewAuthorAllowlist: agent.reviewAuthorAllowlist ?? [],
    patchAuthorAllowlist: agent.patchAuthorAllowlist ?? [],
    restrictSlackToMembers: agent.restrictSlackToMembers ?? false,
    specialty: agent.specialty,
    // Always set in the database; the fallback only covers narrow test doubles.
    accountId: agent.accountId ?? "",
    podServiceAccountName: agent.podServiceAccountName ?? null,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    missingRequiredEnv: agent.missingRequiredEnv ?? [],
    trialExpiresAt: agent.trialExpiresAt
      ? agent.trialExpiresAt.toISOString()
      : null,
    trialExpiryWarnedAt: agent.trialExpiryWarnedAt
      ? agent.trialExpiryWarnedAt.toISOString()
      : null,
    githubUsername: agent.githubUsername ?? null,
    imageId: agent.imageId ?? null,
    services: toServicesMap(agent.services),
    bakedMarketplaces: agent.bakedMarketplaces ?? [],
    autoPostReviews: agent.autoPostReviews ?? true,
    allowSelfReview: agent.allowSelfReview ?? false,
    minConfidence: agent.minConfidence ?? 75,
    maxFindings: agent.maxFindings ?? 5,
    cleanupMergedWorktrees: agent.cleanupMergedWorktrees ?? true,
    cleanupAfterDays: agent.cleanupAfterDays ?? 14,
    reviewOnRequest: agent.reviewOnRequest ?? true,
    reviewRetentionDays: agent.reviewRetentionDays ?? 30,
    ownerEmail: agent.ownerEmail ?? null,
    anthropicIdentityName: agent.anthropicIdentityName ?? null,
    anthropicServiceAccountId: agent.anthropicServiceAccountId ?? null,
    anthropicFederationRuleId: agent.anthropicFederationRuleId ?? null,
    modelSignIn: agent.modelSignIn ?? null,
    ...(warning !== undefined ? { warning } : {}),
  };
}

/**
 * Computes the non-blocking "no members" warning surfaced when
 * restrictSlackToMembers is true on an agent with zero AgentMember rows.
 * Never blocks the create/update it's called after — callers await this
 * strictly to enrich the response, not to gate persistence. Returns
 * undefined (no warning) when the flag is false or the agent has at least
 * one member.
 */
async function computeRestrictSlackToMembersWarning(
  agentMemberService: Pick<AgentMemberService, "listByAgentId">,
  agentId: string,
  restrictSlackToMembers: boolean,
): Promise<string | undefined> {
  if (!restrictSlackToMembers) return undefined;
  const members = await agentMemberService.listByAgentId(agentId);
  if (members.length > 0) return undefined;
  return "this agent has no members — enabling this will block all Slack senders";
}

function serializeGitHubInstallationsSnapshot(snapshot: {
  id: string;
  agentId: string;
  reportedAt: Date;
  installations: unknown;
  repoAccess: unknown;
  createdAt: Date;
}): z.infer<typeof AgentGitHubInstallationsSnapshotSchema> {
  return {
    id: snapshot.id,
    agentId: snapshot.agentId,
    reportedAt: snapshot.reportedAt.toISOString(),
    installations: snapshot.installations as z.infer<
      typeof AgentGitHubInstallationsSnapshotSchema
    >["installations"],
    repoAccess: (snapshot.repoAccess ?? null) as z.infer<
      typeof AgentGitHubInstallationsSnapshotSchema
    >["repoAccess"],
    createdAt: snapshot.createdAt.toISOString(),
  };
}

function serializeAgentConditionsSnapshot(snapshot: {
  id: string;
  agentId: string;
  reportedAt: Date;
  conditions: unknown;
  createdAt: Date;
}): z.infer<typeof AgentConditionsSnapshotSchema> {
  return {
    id: snapshot.id,
    agentId: snapshot.agentId,
    reportedAt: snapshot.reportedAt.toISOString(),
    conditions: snapshot.conditions as z.infer<
      typeof AgentConditionsSnapshotSchema
    >["conditions"],
    createdAt: snapshot.createdAt.toISOString(),
  };
}

function serializeChatTokenDaily(row: {
  id: string;
  agentId: string;
  date: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  createdAt: Date;
  updatedAt: Date;
}): z.infer<typeof AgentChatTokenUsageDailySchema> {
  return {
    id: row.id,
    agentId: row.agentId,
    date: row.date,
    model: row.model,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    costUsd: row.costUsd,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
