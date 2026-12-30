/**
 * agent/src/api.ts
 * Hono runtime API — GET /:id/config and GET /:id/crons.
 *
 * Mounted at /agents/* via root.route("/agents", runtimeApp).
 * Hono v4's .route() strips the prefix before dispatching — routes must be
 * registered without the /agents prefix so they resolve correctly at
 * GET /agents/:id/config and GET /agents/:id/crons from the root.
 *
 * Auth: same admin-key / per-agent-token / session-cookie middleware as the
 * CRUD routes (SHIPWRIGHT_INTERNAL_API_KEY removed in UNI-1.2).
 * This is the endpoint the harness polls every 60s.
 *
 * NOTE: Auth middleware is scoped per-route (not global app.use("*")).
 * Using app.use("*") in a sub-app mounted via root.route("/agents", runtimeApp)
 * causes Hono v4 to hoist the middleware as a /agents/* guard in root — which
 * blocks all admin CRUD requests (POST/PATCH/DELETE /agents/:id/*) before they
 * reach the admin handlers. Per-route middleware confines the check to only the
 * two routes that need it.
 */

import type { RoutePolicyRule } from "@app-vitals/agent-lib/route-policy";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentCronJob } from "./agent-cron-jobs.ts";
import type { AgentEnvBundle } from "./agent-envs.ts";
import {
  type AgentConfigBundleApp,
  type AgentGitHubAppService,
  toConfigBundleApps,
} from "./agent-github-apps.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import { anthropicCredentialKeysIn } from "./anthropic-credential-guard.ts";
import {
  type AdminApiKey,
  type AdminScope,
  createAdminAuthFactory,
} from "./api-auth.ts";
import { loginFixPaths } from "./agent-login-fix-paths.ts";
import { composeModelSignInEnv } from "./model-sign-in-service.ts";
import {
  AGENT_PHASES,
  AgentConfigResponseSchema,
  AgentCronJobSchema,
  AgentIdParamSchema,
  RuntimeErrorSchema,
} from "./openapi-schemas.ts";
import {
  composeBundleEnv,
  type ExposedSecretStore,
  type ReferencedSecretStore,
} from "./secret-references.ts";
import {
  blankAppsForToolsToken,
  blankEnvForToolsToken,
  canReadConfigSecrets,
  canReceiveExposedSecrets,
  configCallerKind,
  isToolsKindScope,
  type ToolsTokenPolicyRule,
} from "./tools-token-policy.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AgentPlugin {
  marketplace: string;
  plugin: string;
}

export interface AgentConfigResponseFeatures {
  repoAccessCheck: boolean;
}

/** Admin console pages that fix a broken login. */
export interface AgentConfigFixLinks {
  modelLogin: string;
  githubLogin: string;
}

export interface AgentConfigResponse {
  /** Present only when the admin's public base URL is configured. */
  fixLinks?: AgentConfigFixLinks;
  env: Record<string, string>;
  allowedTools: string[];
  plugins: AgentPlugin[];
  /**
   * PMK-1.2: remote plugin marketplaces to register before plugin install.
   * Optional so existing fixtures/doubles built against this interface keep
   * compiling; the live handler always populates it (empty when none).
   */
  marketplaces?: Array<{ name: string; source: string; ref: string | null }>;
  repos: string[];
  reviewAuthorAllowlist: string[];
  patchAuthorAllowlist: string[];
  restrictSlackToMembers: boolean;
  memberEmails: string[];
  /**
   * ATE-3.1: ISO timestamp of trial expiry, or null/absent when no trial is
   * configured. Optional (rather than a required nullable field) so existing
   * fixtures/doubles built against this interface before ATE-3.1 keep
   * compiling unchanged. Read by agent/src/index.ts's syncConfig() to sync
   * agent-trial-expiry-ref.ts's live ref, which agent/src/runtime/slack.ts's
   * isTrialExpired() gate reads to block Slack access post-expiry.
   */
  trialExpiresAt?: string | null;
  /**
   * SSP-8.3: status of the agent's owning Account ('active' | 'suspended' |
   * 'trial_expired'), or null/absent when the agent has no account. Optional
   * for the same fixture-compat reason as trialExpiresAt. Read by
   * agent/src/index.ts's syncConfig() to drive slack.ts's isAccountPaused().
   */
  accountStatus?: string | null;
  /**
   * ARD-6.1: the agent's Specialty name (e.g. "specialist"), read by the agent
   * runtime to pick its workspace template directory.
   */
  specialty: string;
  /**
   * The agent's name and owning account id, tagged on the runtime's error
   * reports. Optional: an older admin does not send them.
   */
  agentName?: string;
  accountId?: string;
  /**
   * @deprecated Back-compat alias of `specialty` for pre-AGR-6.3 runtime
   * images (their entrypoint reads `config.typeName`). Remove once every
   * runtime image reads `specialty`.
   */
  typeName?: string;
  /**
   * PMC-1.1: phase -> subagentType (or null) map, covering all six pipeline
   * phases regardless of whether the agent has an explicit override row for
   * each — phases without a row default to null. The live handler always
   * populates this (see AgentConfigResponseSchema, which requires it), but
   * the TS interface field stays optional — mirroring trialExpiresAt above —
   * so existing fixtures/doubles built against this interface before PMC-1.1
   * (and lib/admin-types.ts's openapi-fetch `paths` type, regenerated
   * separately from admin/openapi.json) keep compiling unchanged.
   */
  phaseMethodology?: Record<string, string | null>;
  /**
   * APM-1.5: direct passthrough of the 6 agent-policy fields APM-1.1 added
   * to the Agent row. Required fields — no prior-fixture-compat concern
   * since they didn't exist before this task.
   */
  autoPostReviews: boolean;
  allowSelfReview: boolean;
  minConfidence: number;
  maxFindings: number;
  cleanupMergedWorktrees: boolean;
  cleanupAfterDays: number;
  /** Review request/retention settings; defaults (true, 30) when absent from the stored row; optional so older fixtures compile. */
  reviewOnRequest?: boolean;
  reviewRetentionDays?: number;
  /**
   * COS-43.1: feature flags the runtime acts on. Optional so fixtures built
   * before it keep compiling; the live handler always populates it.
   */
  features?: AgentConfigResponseFeatures;
  /**
   * multi-github-apps 1.2: the agent's GitHub Apps with decrypted keys.
   * Optional (additive); absent when the host did not wire the service.
   */
  apps?: AgentConfigBundleApp[];
}

interface AgentEnvServiceLike {
  getConfigBundle(agentId: string): Promise<AgentEnvBundle | null>;
}

interface AgentCronJobServiceLike {
  list(agentId: string): Promise<AgentCronJob[]>;
  listWithRunSummary?(agentId: string): Promise<
    Array<
      AgentCronJob & {
        lastRun: null | {
          startedAt: Date;
          completedAt: Date | null;
          skipped: boolean;
          outcome: string | null;
        };
        runCountToday: number;
      }
    >
  >;
}

interface AgentServiceLike {
  getById(agentId: string): Promise<{
    id: string;
    name?: string;
    accountId?: string | null;
    repos: string[];
    reviewAuthorAllowlist: string[];
    patchAuthorAllowlist: string[];
    restrictSlackToMembers: boolean;
    memberEmails: string[];
    /** ATE-3.1: optional so pre-existing test doubles built against this interface keep compiling unchanged. */
    trialExpiresAt?: Date | null;
    /** SSP-8.3: owning account status; optional for pre-existing test doubles. */
    accountStatus?: string | null;
    specialty: string;
    /** WIF-2.1: optional so pre-existing test doubles keep compiling; absent is treated as not self-hosted. */
    selfHosted?: boolean;
    /** The chosen model sign-in method; absent or null delivers as before. */
    modelSignIn?: string | null;
    modelSignInSecret?: string | null;
    modelSignInApprovedUrl?: string | null;
    anthropicFederationRuleId?: string | null;
    /** APM-1.5: the 6 agent-policy fields, direct-passthrough into the response. */
    autoPostReviews: boolean;
    allowSelfReview: boolean;
    minConfidence: number;
    maxFindings: number;
    cleanupMergedWorktrees: boolean;
    cleanupAfterDays: number;
    reviewOnRequest?: boolean;
    reviewRetentionDays?: number;
  } | null>;
}

interface AgentPluginServiceLike {
  listEnabled(agentId: string): Promise<Array<{ name: string }>>;
}

interface AgentMarketplaceServiceLike {
  list(agentId: string): Promise<
    Array<{
      name: string;
      source: string;
      ref: string | null;
      /** TMK-2.1: false marks a tombstone, which the config bundle omits. */
      enabled?: boolean;
    }>
  >;
}

/** One desired phase-methodology entry of a template. */
export interface PhaseMethodologyTemplateEntry {
  phase: string;
  subagentType: string;
}

/**
 * What a template apply/reset did to the agent's template-tracked phase rows.
 * Optional return of applyTemplate/resetTemplate: a port that returns void
 * reports zero counts.
 */
export interface PhaseMethodologyApplyResult {
  created?: number;
  updated?: number;
  adopted?: number;
  deleted?: number;
  /** Phases left alone because a custom row differs from the template. */
  conflicts?: string[];
}

export interface AgentPhaseMethodologyServiceLike {
  list(
    agentId: string,
  ): Promise<Array<{ phase: string; subagentType: string | null }>>;
  /**
   * Optional (additive). Throws an Error (its message is returned to the
   * caller as a 422) for an unknown phase or an invalid subagent type. Absent
   * means every phaseMethodology template item is accepted unchecked.
   */
  validate?(phase: string, value: string): void;
  /** Optional (additive). Applies a template's entries to an agent. */
  applyTemplate?(
    agentId: string,
    desired: PhaseMethodologyTemplateEntry[],
  ): Promise<void | PhaseMethodologyApplyResult>;
  /**
   * Optional (additive). Resets an agent's entries to a template's. `desired`
   * is always the full merged template list; `only` (optional, additive)
   * narrows the custom-row drop to that one phase.
   */
  resetTemplate?(
    agentId: string,
    desired: PhaseMethodologyTemplateEntry[],
    only?: string,
  ): Promise<void | PhaseMethodologyApplyResult>;
}

export interface AgentRuntimeDeps {
  /**
   * multi-github-apps 1.2: optional (additive). When supplied the config
   * bundle gains an `apps` array; absent means the member is omitted.
   */
  agentGitHubAppService?: Pick<AgentGitHubAppService, "listCredentials">;
  agentEnvService: AgentEnvServiceLike;
  agentCronJobService: AgentCronJobServiceLike;
  agentService: AgentServiceLike;
  agentPluginService: AgentPluginServiceLike;
  /**
   * Optional (additive): supplies the exposed secrets added to the config env
   * for the agent's own runtime identity. Absent, none are added.
   */
  agentSecretService?: ExposedSecretStore;
  /**
   * Resolves the account secret an agent chose to sign in with. Absent, such a
   * secret is not delivered.
   */
  modelSignInSecretStore?: Pick<
    ReferencedSecretStore,
    "resolveReferencedSecrets"
  >;
  /**
   * PMK-1.2: optional. Absent → GET /agents/:id/config reports
   * `marketplaces: []`.
   */
  agentMarketplaceService?: AgentMarketplaceServiceLike;
  /**
   * Optional: supplied by an AdminExtension (the coding extension). Absent →
   * GET /agents/:id/config omits `phaseMethodology`.
   */
  agentPhaseMethodologyService?: AgentPhaseMethodologyServiceLike;
  /** Session secret for cookie auth (SHIPWRIGHT_SESSION_SECRET). */
  sessionSecret: string;
  /** Parsed SHIPWRIGHT_ADMIN_API_KEYS — optional; absent means env key auth is disabled. */
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Re-derives the session admin flag from the allow-list per request. */
  isAdminSession?: IsAdminSession;
  /** Extension-declared tools-token rules (tools-token-policy.ts). */
  toolsTokenPolicy?: readonly ToolsTokenPolicyRule[];
  /** Extension-declared runtime-token allow rules (tools-token-policy.ts). */
  runtimeTokenPolicy?: readonly RoutePolicyRule[];
  /** Token service for per-agent bearer token validation. */
  agentTokenService: Pick<AgentTokenService, "validate">;
  /** WIF-2.1: Anthropic federation is enabled; defaults to false. */
  anthropicFederationEnabled?: boolean;
  /**
   * COS-44.1: SHIPWRIGHT_AGENT_REPO_ACCESS_CHECK_ENABLED is on — surfaced to the
   * runtime as `features.repoAccessCheck` in the config bundle. Defaults to false.
   */
  repoAccessCheckEnabled?: boolean;
  /**
   * The configured SHIPWRIGHT_ADMIN_APP_BASE_URL, never a default. Absent, the
   * config bundle has no `fixLinks`.
   */
  adminAppBaseUrl?: string;
  /** The console offers model sign-in, so that is where a model login is fixed. */
  modelSignInAvailable?: boolean;
}

// ─── Route definitions ────────────────────────────────────────────────────────

const getConfigRoute = createRoute({
  method: "get",
  path: "/:id/config",
  tags: ["runtime"],
  summary: "Get agent config bundle",
  description:
    "Returns the agent's full runtime config bundle — decrypted env vars, allowed-tools patterns, installed plugins (with derived marketplace), scoped repos, review/patch author allowlists, and Slack membership-restriction settings. Polled by the agent harness on startup and during its config sync loop. Returns 404 if the agent doesn't exist.",
  security: [{ bearerAuth: [] }],
  request: {
    params: AgentIdParamSchema,
  },
  responses: {
    200: {
      description: "Agent config bundle",
      content: { "application/json": { schema: AgentConfigResponseSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: RuntimeErrorSchema } },
    },
    404: {
      description: "Agent not found",
      content: { "application/json": { schema: RuntimeErrorSchema } },
    },
  },
});

const getCronsRoute = createRoute({
  method: "get",
  path: "/:id/crons",
  tags: ["runtime"],
  summary: "List agent cron jobs",
  description:
    "Returns the agent's cron jobs as a plain array (not wrapped), used by the agent harness's scheduler. Returns 404 if the agent doesn't exist.",
  security: [{ bearerAuth: [] }],
  request: {
    params: AgentIdParamSchema,
  },
  responses: {
    200: {
      description: "Array of cron jobs",
      content: {
        "application/json": { schema: z.array(AgentCronJobSchema) },
      },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: RuntimeErrorSchema } },
    },
    404: {
      description: "Agent not found",
      content: { "application/json": { schema: RuntimeErrorSchema } },
    },
  },
});

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Creates the OpenAPIHono runtime API app.
 *
 * Inject real services for production; inject mocks for tests.
 */
export function createAgentRuntimeApp(deps: AgentRuntimeDeps): OpenAPIHono {
  const {
    agentEnvService,
    agentCronJobService,
    agentService,
    agentPluginService,
    agentPhaseMethodologyService,
  } = deps;

  const app = new OpenAPIHono();

  const fixLinksFor = (baseUrl: string, id: string): AgentConfigFixLinks => {
    const agentUrl = `${baseUrl.replace(/\/+$/, "")}/admin/agents/${encodeURIComponent(id)}`;
    return loginFixPaths(
      (section) => `${agentUrl}/${section}`,
      deps.modelSignInAvailable === true,
    );
  };

  // Auth middleware — applied per-route, NOT as app.use("*").
  // See file-level comment for why global middleware is avoided here.
  const requireAuth = createAdminAuthFactory({
    sessionSecret: deps.sessionSecret,
    adminApiKeys: deps.adminApiKeys,
    isAdminSession: deps.isAdminSession,
    agentTokenService: deps.agentTokenService,
  })({
    toolsTokenPolicy: deps.toolsTokenPolicy,
    runtimeTokenPolicy: deps.runtimeTokenPolicy,
  });

  // ─── GET /:id/config ─────────────────────────────────────────────────────
  //     Reachable from root as GET /agents/:id/config (Hono v4 strips prefix)

  app.use("/:id/config", requireAuth);

  app.openapi(getConfigRoute, async (c) => {
    const { id } = c.req.valid("param");

    // Check agent existence
    const agent = await agentService.getById(id);
    if (!agent) {
      return c.json({ error: "Not found" }, 404);
    }

    // Fetch env bundle, plugins, and phase-methodology overrides in parallel
    const [
      bundle,
      plugins,
      marketplaceRows,
      phaseMethodologyRows,
      appCredentials,
    ] = await Promise.all([
      agentEnvService.getConfigBundle(id),
      agentPluginService.listEnabled(id),
      deps.agentMarketplaceService?.list(id),
      agentPhaseMethodologyService?.list(id),
      deps.agentGitHubAppService?.listCredentials(id),
    ]);

    // WIF-2.1: with federation enabled, a non-self-hosted agent must never be
    // handed Anthropic credentials, even ones already stored in its bundle
    // (the agent re-reads this endpoint every 60s). Log names only.
    // Tools-kind tokens never receive the env values (the auth middleware has
    // set the scope; the app has no typed Env, hence the cast).
    const scope = (
      c as unknown as { get(k: "scope"): AdminScope | undefined }
    ).get("scope");
    const isAdminCaller =
      (c as unknown as { get(k: "isAdmin"): boolean | undefined }).get(
        "isAdmin",
      ) === true;
    const secretsAllowed = canReadConfigSecrets(scope, isAdminCaller, id);
    if (!secretsAllowed && !isToolsKindScope(scope)) {
      console.warn(
        `[api] withheld config env and GitHub App credentials from ${configCallerKind(scope, isAdminCaller)} caller for agent ${id}`,
      );
    }
    let env = secretsAllowed
      ? blankEnvForToolsToken(scope, bundle?.env ?? {})
      : {};
    if (canReceiveExposedSecrets(scope, id)) {
      env = await composeBundleEnv({
        agentId: id,
        env,
        store: deps.agentSecretService,
      });
    }
    // A chosen sign-in method delivers its own credential and no other.
    env = await composeModelSignInEnv({
      agentId: id,
      env,
      agent,
      anthropicFederationEnabled: deps.anthropicFederationEnabled,
      ...(canReceiveExposedSecrets(scope, id)
        ? { store: deps.modelSignInSecretStore }
        : {}),
    });
    if (deps.anthropicFederationEnabled && !agent.selfHosted) {
      const blocked = anthropicCredentialKeysIn(Object.keys(env));
      if (blocked.length > 0) {
        console.warn(
          `[api] stripped Anthropic credentials from agent ${id} config under federation: ${blocked.join(", ")}`,
        );
        env = Object.fromEntries(
          Object.entries(env).filter(([k]) => !blocked.includes(k)),
        );
      }
    }

    // Every phase defaults to null; override rows (if any) fill in the rest.
    const phaseMethodology: Record<string, string | null> = Object.fromEntries(
      AGENT_PHASES.map((phase) => [phase, null]),
    );
    for (const row of phaseMethodologyRows ?? []) {
      phaseMethodology[row.phase] = row.subagentType;
    }

    // Not annotated as `: AgentConfigResponse` — that interface's
    // phaseMethodology field is deliberately optional (see its doc comment)
    // for downstream consumer/fixture compatibility, but this handler always
    // populates every field, so leaving the literal un-annotated lets it
    // infer the fully-required shape the route's Zod response schema (which
    // requires phaseMethodology) expects. `c.json()` below still structurally
    // checks this literal against that schema-derived type.
    const response = {
      env,
      allowedTools: bundle?.allowedTools ?? [],
      plugins: plugins.map((p) => {
        // The stored name is the canonical Claude plugin spec — exactly what
        // you'd pass to `claude plugin install`: "<plugin>@<marketplace>"
        // (e.g. "shipwright@shipwright"), or a bare "<plugin>" that defaults to
        // the bundled "shipwright" marketplace. The harness reassembles
        // "<plugin>@<marketplace>" from these two fields.
        const at = p.name.indexOf("@");
        return at === -1
          ? { marketplace: "shipwright", plugin: p.name }
          : { plugin: p.name.slice(0, at), marketplace: p.name.slice(at + 1) };
      }),
      marketplaces: (marketplaceRows ?? [])
        .filter((m) => m.enabled !== false)
        .map((m) => ({
          name: m.name,
          source: m.source,
          ref: m.ref,
        })),
      repos: agent.repos,
      reviewAuthorAllowlist: agent.reviewAuthorAllowlist,
      patchAuthorAllowlist: agent.patchAuthorAllowlist,
      restrictSlackToMembers: agent.restrictSlackToMembers ?? false,
      memberEmails: agent.memberEmails ?? [],
      trialExpiresAt: agent.trialExpiresAt
        ? agent.trialExpiresAt.toISOString()
        : null,
      accountStatus: agent.accountStatus ?? null,
      specialty: agent.specialty,
      ...(agent.name ? { agentName: agent.name } : {}),
      ...(agent.accountId ? { accountId: agent.accountId } : {}),
      // DEPRECATED (AGR-6.3): back-compat alias for pre-AGR-6.3 runtime images,
      // whose entrypoint only reads `config.typeName` to set
      // SHIPWRIGHT_AGENT_TYPE. Without it those pods silently fall back to
      // coding templates. Remove in a follow-up once all images have rolled.
      typeName: agent.specialty,
      // Omitted entirely when no phase-methodology service was supplied
      // (platform-only admin, no coding extension).
      ...(agentPhaseMethodologyService ? { phaseMethodology } : {}),
      ...(deps.adminAppBaseUrl
        ? { fixLinks: fixLinksFor(deps.adminAppBaseUrl, id) }
        : {}),
      // APM-1.5: direct passthrough — the DB column always has a value
      // (Prisma schema default), so no `??` fallback is needed.
      autoPostReviews: agent.autoPostReviews,
      allowSelfReview: agent.allowSelfReview,
      minConfidence: agent.minConfidence,
      maxFindings: agent.maxFindings,
      cleanupMergedWorktrees: agent.cleanupMergedWorktrees,
      cleanupAfterDays: agent.cleanupAfterDays,
      reviewOnRequest: agent.reviewOnRequest ?? true,
      reviewRetentionDays: agent.reviewRetentionDays ?? 30,
      features: {
        repoAccessCheck: deps.repoAccessCheckEnabled === true,
      },
      // Keys travel here only (agent-authenticated route); tools-kind tokens
      // get none. Omitted when the service is not wired.
      ...(appCredentials
        ? {
            apps: secretsAllowed
              ? blankAppsForToolsToken(
                  scope,
                  toConfigBundleApps(appCredentials),
                )
              : [],
          }
        : {}),
    };

    // The route's Zod schema requires phaseMethodology; a platform-only admin
    // omits it, so the response is asserted to the schema-derived shape.
    return c.json(
      response as typeof response & {
        phaseMethodology: Record<string, string | null>;
      },
      200,
    );
  });

  // ─── GET /:id/crons ──────────────────────────────────────────────────────
  //     Reachable from root as GET /agents/:id/crons (Hono v4 strips prefix)

  app.use("/:id/crons", requireAuth);

  app.openapi(getCronsRoute, async (c) => {
    const { id } = c.req.valid("param");

    // Check agent existence
    const agent = await agentService.getById(id);
    if (!agent) {
      return c.json({ error: "Not found" }, 404);
    }

    const crons = await agentCronJobService.list(id);
    return c.json(crons, 200);
  });

  return app;
}
