/**
 * admin/src/admin-boot.ts
 *
 * Admin platform boot sequence, exported as startAdmin(extensions). A consumer
 * entry (admin/src/main.ts for Shipwright) passes its AdminExtensions; with
 * none (or hookless ones) this is exactly the bare admin platform. See
 * admin-extension.ts for the seam and where each hook lands in the sequence.
 *
 * Boot order (pinned by admin-boot.boot-order.unit.test.ts):
 *   Sentry → migrations → Prisma → platform services → resolve extensions →
 *   routes (health, runtime API, admin API, accounts API, extension APIs,
 *   admin UI, extension UI) → all-types template conversion (awaited; a
 *   failure stops the boot) → platform sweepers → extension background
 *   passes → Bun.serve → graceful shutdown → template seed → tools-token and
 *   GitHub App backfills → startup policy reconcile.
 *
 * Route mount order (important — avoids shadowing):
 *   GET  /health                 — liveness check (no auth, DB-independent)
 *   GET  /health/ready           — readiness check (no auth, DB-aware)
 *   GET  /oauth/client-metadata.json — MCP OAuth client metadata document
 *                                  (no auth; public https base URL only)
 *   *    /agents/*               — runtime API  (admin key | per-agent bearer | session JWT)
 *                                  + admin CRUD API (admin key | per-agent bearer | session JWT)
 *   *    /admin/*                — admin UI       (session JWT)
 *
 * Both runtimeApp and adminApiApp serve routes under /agents/*.
 * They use non-overlapping sub-paths so Hono resolves them correctly:
 *   runtime  → GET  /agents/:id/config, GET /agents/:id/crons
 *   admin    → GET /agents/:id/crons/summary (enriched with run stats)
 *              POST/PATCH/DELETE /agents/:id/envs, /crons, /tools, /tokens, /plugins, /marketplaces
 *
 * This file must not import any coding module — main.ts is the only file
 * that wires a concrete extension in.
 */

import { join } from "node:path";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { registerGracefulShutdown } from "@app-vitals/agent-lib/graceful-shutdown";
import type { PoolLike } from "@app-vitals/agent-lib/pool-observability";
import {
  buildSentryInitOptions,
  initSentry,
} from "@app-vitals/agent-lib/sentry";
import {
  enableEventLoopLag,
  enablePoolMetrics,
  type MetricsHandle,
} from "@app-vitals/agent-lib/service-metrics";
import * as Sentry from "@sentry/bun";
import { sentry } from "@sentry/hono/bun";
import { Hono } from "hono";
import { AllowedServiceAdder } from "./account-allowed-services.ts";
import { createAccountCreatedNotifier } from "./account-created-notifier.ts";
import { AccountImageRegistration } from "./account-image-registration.ts";
import {
  AccountImageService,
  AccountRegistryService,
} from "./account-images.ts";
import { AccountInviteService } from "./account-invites.ts";
import { AccountLifecycle } from "./account-lifecycle.ts";
import { AccountMemberService } from "./account-members.ts";
import { AccountOnboardingService } from "./account-onboarding.ts";
import { AccountRepoLookupService } from "./account-repo-lookup.ts";
import { AccountServiceAllowlist } from "./account-service-allowlist.ts";
import { AccountTrialExpirySweeper } from "./account-trial-expiry-sweeper.ts";
import { AccountTrialWarningSweeper } from "./account-trial-warning-sweeper.ts";
import { AccountService } from "./accounts.ts";
import {
  buildDeletionClients,
  buildProvisioner,
  checkDbReady,
  checkEncryptionKeyForProduction,
  DEFAULT_PORT,
  DEFAULT_TRIAL_EXPIRY_WARNING_SWEEP_INTERVAL_MS,
  isAnthropicFederationEnabled,
  platformCredentialRouteUrls,
  resolveStartupReconcileMode,
  resolveTrialExpiryWarningDays,
  runMigrations,
} from "./admin-boot-config.ts";
import {
  type AdminExtension,
  type AdminExtensionContext,
  collectServiceIntegrations,
  collectSpecialtyDefaults,
  mountRouteContributions,
  resolveAdminExtensions,
  startBackgroundPasses,
  warnUndeclaredToolsRoutes,
  withExtensionAgentTypes,
} from "./admin-extension.ts";
import { createIsAdminSession } from "./admin-session.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { AgentAskService } from "./agent-ask.ts";
import { parseAgentAskConfig } from "./agent-ask-config.ts";
import { AgentChatTokenService } from "./agent-chat-tokens.ts";
import { AgentConditionsService } from "./agent-conditions.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentCronRunRecoveryService } from "./agent-cron-run-recovery.ts";
import { AgentCronRunStatsService } from "./agent-cron-run-stats.ts";
import { AgentCronRunService } from "./agent-cron-runs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import {
  AgentGitHubAppService,
  backfillAgentGitHubAppsFromEnv,
  dropCoveredLegacyGitHubAppEnv,
} from "./agent-github-apps.ts";
import { AgentGitHubInstallationsService } from "./agent-github-installations.ts";
import { agentImageApplier } from "./agent-image-assignment.ts";
import { AgentMarketplaceService } from "./agent-marketplaces.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { agentServicesApplier } from "./agent-services-assignment.ts";
import { AgentServicesPreparer } from "./agent-services-preparer.ts";
import {
  AgentSlackAppService,
  backfillSlackAppIds,
} from "./agent-slack-app.ts";
import { requireAllTypesConverted } from "./agent-template-all-types.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentToolsTokenService } from "./agent-tools-token.ts";
import { AgentService } from "./agents.ts";
import { parseAdminApiKeys } from "./agents-api.ts";
import { createAdminAuthFactory } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { AuditEventReader } from "./audit-events.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import {
  AUDIT_RETENTION_STARTUP_DELAY_MS,
  AuditRetentionSweeper,
  DEFAULT_AUDIT_RETENTION_SWEEP_INTERVAL_MS,
  resolveAuditRetentionDays,
} from "./audit-retention-sweeper.ts";
import {
  callerScopeDepsFromServices,
  createCallerScopeResolver,
} from "./caller-scope.ts";
import { parseChatApiConfig } from "./chat-api.ts";
import { parseChatCredentialConfig } from "./chat-credential-config.ts";
import { HttpChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import { SystemClock } from "./clock.ts";
import { createExposedSecretKeyLister } from "./config-env.ts";
import {
  consoleOriginCheck,
  parseConsoleOriginMode,
  warnRetiredSecurityModes,
} from "./console-origin-check.ts";
import {
  endedSessionCheck,
  PrismaEndedSessionStore,
} from "./console-session.ts";
import { CronRunNowService } from "./cron-run-now.ts";
import { parseCronRunNowConfig } from "./cron-run-now-config.ts";
import { isDevAuthAllowed } from "./dev-auth-guard.ts";
import { ensureAccountMember } from "./ensure-account-member.ts";
import { HttpGithubAppProvisioningClient } from "./github-app-provisioning-client.ts";
import {
  createGithubAccessPreview,
  createGithubLookupService,
} from "./github-enterprise-api.ts";
import { GitHubEnterpriseAppService } from "./github-enterprise-apps.ts";
import {
  createGithubInstallationRepos,
  createGithubSync,
  createStoredAppRefreshDiscovery,
  githubAppsStateProbe,
} from "./github-installation-wiring.ts";
import { createGithubRefreshAction } from "./github-refresh-action.ts";
import { GitHubRepoCacheService } from "./github-repo-cache.ts";
import {
  GithubRepoRefresher,
  resolveRefreshConfig,
} from "./github-repo-refresher.ts";
import { HttpGoogleAuthClient } from "./google-auth-client.ts";
import {
  GoogleServiceAccountTokenService,
  parseGoogleServiceAccountAllowlist,
} from "./google-service-account-tokens.ts";
import { HttpChatClient } from "./http-chat-client.ts";
import {
  PrismaInstallationAgents,
  PrismaInstallationAudit,
} from "./installation-ports.ts";
import {
  cimdRedirectUri,
  mountClientMetadataDocument,
} from "./mcp-oauth-cimd.ts";
import { McpOAuthConnectService } from "./mcp-oauth-connect.ts";
import { storeDcrClientCache } from "./mcp-oauth-dcr.ts";
import { systemDnsResolver } from "./mcp-oauth-ssrf.ts";
import { McpOAuthStore } from "./mcp-oauth-store.ts";
import { McpOAuthTokenResolver } from "./mcp-oauth-token-resolver.ts";
import { ModelSignInService } from "./model-sign-in-service.ts";
import { HttpOktaAuthClient } from "./okta-auth-client.ts";
import { collectPageHelp } from "./page-help.ts";
import { mountPlatformApis } from "./platform-routes.ts";
import { parsePodServiceAccountConfig } from "./pod-service-account-config.ts";
import { PrincipalLookupService } from "./principal-lookup.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { isPushEnabled } from "./push-sender.ts";
import { PushService } from "./push-service.ts";
import { resolveDigest } from "./registry-client.ts";
import { parseRepoAccessConfig } from "./repo-access-config.ts";
import { mountRequestMetrics } from "./request-metrics.ts";
import { SecretMoveService } from "./secret-moves.ts";
import { SecretStoreService } from "./secret-store.ts";
import { parseSelfServeConfig } from "./self-serve-config.ts";
import { SlackConfigTokenService } from "./slack-config-token.ts";
import { HttpSlackProvisioningClient } from "./slack-provisioning-client.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { runStartupPolicyReconcile } from "./startup-policy-reconcile.ts";
import { runTemplateSeed } from "./template-seed.ts";
import { createTimezoneResolver } from "./timezone-resolver.ts";
import {
  makeSecretTokenCrypto,
  makeStrictTokenCrypto,
} from "./token-crypto.ts";
import { createToolsTokenGuard } from "./tools-token-policy.ts";
import {
  resolveTrialExpirySweepIntervalMs,
  TrialExpirySweeper,
} from "./trial-expiry-sweeper.ts";
import { TrialExpiryWarningSweeper } from "./trial-expiry-warning-sweeper.ts";
import { UserPrefsService } from "./user-prefs.ts";

// startAdmin() is the process boot: it runs the real migration preflight,
// constructs a real PrismaClient (live DB connection), calls Bun.serve to bind
// an actual socket, and mounts every sub-app. This is process-wiring / real-I/O
// by design — its pure logic lives in admin-boot-config.ts (unit-tested via
// main.unit.test.ts) and admin-extension.ts (admin-extension.unit.test.ts),
// and its sequence is pinned structurally by admin-boot.boot-order.unit.test.ts.
// It is exercised in deployed environments (and via the smoke/integration
// suites of the services it wires together), not by a unit test — forcing a
// mock-heavy unit test here would mean re-implementing
// Bun.serve/PrismaClient/Hono routing as fakes without gaining real coverage
// of the wiring behavior itself.
export async function startAdmin(
  extensions: readonly AdminExtension[] = [],
): Promise<void> {
  // Initializes Sentry (no-op when SENTRY_DSN is unset) so that startup
  // failures below (e.g. a failed migration) are captured too. See
  // task-store's main.ts for the rationale on why re-initializing is safe.
  initSentry({ service: "admin" });
  // Metrics and error reports are sent only with Sentry configured.
  const sentryClient = process.env.SENTRY_DSN ? Sentry : undefined;

  const encryptionKeyCheck = checkEncryptionKeyForProduction(process.env);
  if (encryptionKeyCheck.warning) {
    console.warn(`[admin] ${encryptionKeyCheck.warning}`);
  }

  const port = Number(process.env.PORT ?? DEFAULT_PORT);

  console.log(`[admin] starting admin service on port ${port}`);

  // Run DB migrations as idempotent preflight
  await runMigrations();

  // Construct PrismaClient once at boot. Prisma 7 has no built-in query
  // engine, so this is a PrismaPg driver adapter over a pg.Pool built from
  // DATABASE_URL_SHIPWRIGHT_ADMIN — see prisma-client.ts. An unset URL throws
  // there (an empty connection string would otherwise make pg fall back to the
  // PG* env vars or localhost, silently pointing the service at a different
  // database); the top-level catch turns that into a named
  // "[admin] fatal startup error" and exit 1, matching how Prisma 6 refused to
  // construct a client without the env var.
  // Pool observability (PLO-1.3): hold tracking + waiting-clients monitor on
  // the admin pool, plus pool metrics; stopped on shutdown below.
  let adminPool: PoolLike | undefined;
  let stopPoolObservability: () => void = () => {};
  let poolMetrics: MetricsHandle | undefined;
  const prisma = createAdminPrismaClient(
    process.env.DATABASE_URL_SHIPWRIGHT_ADMIN ?? "",
    {
      onPoolObserved: ({ pool, stop }) => {
        adminPool = pool;
        stopPoolObservability = stop;
        poolMetrics = enablePoolMetrics(pool, sentryClient);
      },
    },
  );
  const eventLoopLag = enableEventLoopLag(sentryClient);

  // Shared by the extension context's githubLookup and the GHE routes below.
  const githubEnterpriseAppService = new GitHubEnterpriseAppService(
    prisma,
    makeStrictTokenCrypto(),
  );
  // One repo-snapshot cache shared by githubLookup (reads) and the background
  // GithubRepoRefresher (writes) so both see the same store.
  const githubRepoCache = new GitHubRepoCacheService(prisma);

  const accountServiceAllowlist = new AccountServiceAllowlist(prisma);

  // Construct TokenCrypto — reads SHIPWRIGHT_ENCRYPTION_KEY at call time
  const crypto = makeSecretTokenCrypto();

  const registryCrypto = makeStrictTokenCrypto();
  const accountRegistryService = registryCrypto
    ? new AccountRegistryService(prisma, registryCrypto)
    : null;
  const accountImageService = new AccountImageService(prisma);

  const allowedServiceAdder = new AllowedServiceAdder({
    prisma,
    allowlist: accountServiceAllowlist,
    crypto: registryCrypto ?? crypto,
    fetch: (url, init) => fetch(url, init),
  });

  // Construct all services with injected deps
  const anthropicFederationEnabled = isAnthropicFederationEnabled(process.env);
  const agentService = new AgentService(prisma, undefined, undefined, {
    crypto,
    anthropicFederationEnabled,
  });
  const agentEnvService = new AgentEnvService(
    prisma,
    crypto,
    undefined,
    anthropicFederationEnabled,
  );
  const agentGitHubAppService = new AgentGitHubAppService(prisma, crypto);
  const mcpOAuthTokenResolver = new McpOAuthTokenResolver({
    prisma,
    store: new McpOAuthStore(prisma, crypto),
    flow: { fetch, resolve: systemDnsResolver },
    clock: SystemClock(),
  });
  // One secret store for the API, Settings > Secrets, MCP secret headers and
  // credential routes. Strict crypto: without a key, writes answer 503.
  const secretStore = new SecretStoreService(prisma, makeStrictTokenCrypto());
  const modelSignInService = new ModelSignInService({
    agents: agentService,
    env: agentEnvService,
    secrets: secretStore,
    anthropicFederationEnabled,
  });
  const agentMcpServerService = new AgentMcpServerService(
    prisma,
    crypto,
    SystemClock(),
    mcpOAuthTokenResolver,
    secretStore,
  );
  const agentRuntimeCredentialService = new AgentRuntimeCredentialService(
    prisma,
    crypto,
    SystemClock(),
  );
  const slackApps = new AgentSlackAppService(prisma, crypto);
  // Extension-supplied specialty defaults (crons/tools/plugins), consulted by
  // the cron reconcile and create-time seeding before the built-in type.
  const specialtyDefaults = collectSpecialtyDefaults(extensions);
  const specialtyRegistry = withExtensionAgentTypes(
    new SpecialtyTypes(),
    extensions,
  );
  const agentCronJobService = new AgentCronJobService(
    prisma,
    undefined,
    undefined,
    specialtyDefaults,
  );
  // ATP-2.2: applies the agent template at create, boot and on template change.
  const templateReconcileService = new AgentTemplateReconcileService(
    prisma,
    crypto,
    specialtyRegistry,
    specialtyDefaults,
  );
  templateReconcileService.setSecretStore(secretStore);
  const agentCronRunService = new AgentCronRunService(prisma);
  const agentToolService = new AgentToolService(prisma);
  const agentTokenService = new AgentTokenService(prisma);
  // New and rotated tools tokens go to the runtime-only record, which is also
  // the only place they are read from. The env bundle is read only to adopt a
  // still-valid leftover token into the record instead of minting a second.
  const toolsTokenService = new AgentToolsTokenService(
    agentTokenService,
    agentRuntimeCredentialService,
    console,
    agentEnvService,
  );
  const agentPluginService = new AgentPluginService(prisma);
  const agentMarketplaceService = new AgentMarketplaceService(prisma);
  const agentMemberService = new AgentMemberService(prisma);
  // Account-aware caller scope (SSP-2.1). Owners get their account's agents
  // whether or not self-serve signup is enabled.
  const accountService = new AccountService(prisma);
  const callerScopeResolver = createCallerScopeResolver(
    callerScopeDepsFromServices({
      accountService,
      agentMemberService,
    }),
  );
  const agentChatTokenService = new AgentChatTokenService(prisma);
  const agentCronRunStatsService = new AgentCronRunStatsService(prisma);
  const agentCronRunRecoveryService = new AgentCronRunRecoveryService(
    prisma,
    SystemClock(),
  );
  const agentConditionsService = new AgentConditionsService(prisma);
  const agentGitHubInstallationsService = new AgentGitHubInstallationsService(
    prisma,
  );

  // Extension-registered service integrations (task-store, via the coding
  // extension): env-only, so resolved before the provisioner that mints their
  // tokens and the agent deletion that revokes them.
  const serviceIntegrations = collectServiceIntegrations(
    extensions,
    process.env,
  );

  // Credential routes. Platform routes (task-store, admin, chat) are generated
  // per agent while its group is switched on, pointing at the same URLs the
  // provisioner gives the agent pods.
  // Off unless the operator lists accounts; an invalid entry fails the boot.
  const googleServiceAccountTokens = new GoogleServiceAccountTokenService({
    allowlist: parseGoogleServiceAccountAllowlist(
      process.env.SHIPWRIGHT_GOOGLE_SERVICE_ACCOUNT_ALLOWLIST,
    ),
  });
  const agentCredentialRouteService = new AgentCredentialRouteService(
    prisma,
    crypto,
    SystemClock(),
    agentEnvService,
    { urls: platformCredentialRouteUrls(process.env, serviceIntegrations) },
    agentRuntimeCredentialService,
    secretStore,
    googleServiceAccountTokens,
  );

  // Real K8s provisioner when SHIPWRIGHT_K8S_PROVISIONING=enabled, else Noop.
  const provisioner = buildProvisioner(
    process.env,
    agentTokenService,
    prisma,
    serviceIntegrations,
  );
  // Resolved here so an invalid value fails boot like other provisioner config.
  const startupReconcileMode = resolveStartupReconcileMode(process.env);

  // Read config values at call time (no module-level env reads)
  const sessionSecret = process.env.SHIPWRIGHT_SESSION_SECRET ?? "";
  const googleClientId = process.env.GOOGLE_CLIENT_ID ?? "";
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET ?? "";
  const oktaIssuer = process.env.OKTA_ISSUER ?? "";
  const oktaClientId = process.env.OKTA_CLIENT_ID ?? "";
  const oktaClientSecret = process.env.OKTA_CLIENT_SECRET ?? "";
  const adminAllowedEmails = (process.env.SHIPWRIGHT_ADMIN_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  const isAdminSessionFn = createIsAdminSession({
    adminAllowedEmails,
    devAuthEnabled: isDevAuthAllowed(process.env),
  });
  const appBaseUrl =
    process.env.SHIPWRIGHT_ADMIN_APP_BASE_URL ?? `http://localhost:${port}`;
  const mcpOAuthCimdRedirectUri = cimdRedirectUri(appBaseUrl);
  // MCP OAuth connect flow: tokens need the strict crypto (no plain text), so
  // without SHIPWRIGHT_ENCRYPTION_KEY the routes answer 503.
  const mcpOAuthCrypto = makeStrictTokenCrypto();
  const mcpOAuthStore = mcpOAuthCrypto
    ? new McpOAuthStore(prisma, mcpOAuthCrypto)
    : undefined;
  const mcpOAuthConnectService = mcpOAuthStore
    ? new McpOAuthConnectService({
        store: mcpOAuthStore,
        servers: agentMcpServerService,
        flowDeps: {
          fetch,
          resolve: systemDnsResolver,
          clock: SystemClock(),
          random: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
        },
        appBaseUrl,
        // The provider redirects the browser to the session-authenticated UI route.
        callbackBasePath: "/admin/agents",
        cimdRedirectUri: mcpOAuthCimdRedirectUri,
        dcrClientCache: (serverId) =>
          storeDcrClientCache(mcpOAuthStore, serverId),
      })
    : undefined;
  // Read once at startup (not per-request) and interpolated into the
  // service worker's cache name — see admin/src/pwa.ts's
  // buildServiceWorkerBody. Falls back to "0.0.0" if version.txt is
  // missing so a broken read never blocks server startup.
  const appVersion = await Bun.file(
    join(import.meta.dir, "..", "..", "version.txt"),
  )
    .text()
    .then((v) => v.trim())
    .catch(() => "0.0.0");
  const adminApiKeys = parseAdminApiKeys(process.env.SHIPWRIGHT_ADMIN_API_KEYS);
  // Self-serve config (SSP-1.3), read once at startup. `enabled` controls only
  // open signup (an unknown verified user creating an account); the tenant pod
  // restrictions read the same env var in buildProvisioner.
  const selfServe = parseSelfServeConfig(process.env);
  // Account status transitions → cron lockdown/restore (SSP-8.2). Shared by
  // the /accounts PATCH handler, the admin UI and the account sweepers.
  const accountLifecycle = new AccountLifecycle({
    accounts: accountService,
    cronJobs: agentCronJobService,
  });

  const googleClient = new HttpGoogleAuthClient();
  // Constructed only when an issuer is configured — HttpOktaAuthClient requires
  // `issuer` in its constructor, and an empty issuer would produce nonsensical
  // (double-slash-free but bogus) endpoint URLs. When unset, oktaClient stays
  // undefined and both Okta routes redirect to /admin/login?error=server_error
  // without attempting any external call (see admin-ui.ts's AdminUIDeps doc).
  const oktaClient = oktaIssuer
    ? new HttpOktaAuthClient({ issuer: oktaIssuer })
    : undefined;
  const slackClient = new HttpSlackProvisioningClient();
  // Stored Slack config token (SCT-4.1): strict crypto (null without
  // SHIPWRIGHT_ENCRYPTION_KEY) and the same HTTP client as the rotate client.
  // Shared by agent create / connect-slack / sync-manifest / delete.
  const slackConfigTokens = new SlackConfigTokenService(
    prisma,
    makeStrictTokenCrypto(),
    undefined,
    slackClient,
  );
  const githubAppClient = new HttpGithubAppProvisioningClient();
  const slackConfigTokenService = new SlackConfigTokenService(
    prisma,
    makeStrictTokenCrypto(),
    undefined,
    slackClient,
  );

  // Chat-service client for deleteAgentFully() cleanup, shared by both delete
  // entry points (DELETE /agents/:id and the admin-ui danger zone) —
  // independent of SHIPWRIGHT_K8S_PROVISIONING (see buildDeletionClients doc
  // comment). Extension service integrations are cleaned up before it.
  const { chatService: deletionChatService } = buildDeletionClients(
    process.env,
  );

  // Chat-credential routes need a real chat-service client; the no-op
  // deletion client would mint nothing, so it stays absent (→ 503) unless
  // both env vars are set.
  const chatCredentialsClient =
    process.env.SHIPWRIGHT_CHAT_SERVICE_URL &&
    process.env.SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN
      ? new HttpChatServiceProvisioningClient(
          process.env.SHIPWRIGHT_CHAT_SERVICE_URL,
          process.env.SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN,
        )
      : undefined;

  // Thread/message chat client, shared by the /admin/chat UI and the agent
  // ask route (POST /agents/:id/ask). Built only when both
  // SHIPWRIGHT_CHAT_SERVICE_URL and SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN are
  // set; when absent the /admin/chat routes render in degraded mode and the
  // ask route 503s.
  const chatServiceUrl = process.env.SHIPWRIGHT_CHAT_SERVICE_URL;
  const chatServiceAdminToken = process.env.SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN;
  const chatClient =
    chatServiceUrl && chatServiceAdminToken
      ? new HttpChatClient(chatServiceUrl, chatServiceAdminToken)
      : undefined;

  // Agent-to-agent ask (COS-31.1). Throws at boot on a malformed allowlist.
  const agentAskConfig = parseAgentAskConfig(process.env);
  // Cron run-now (COS-42.1).
  const cronRunNowConfig = parseCronRunNowConfig(process.env);

  // Per-repo GitHub access check (COS-44.1): flag off by default.
  const repoAccessConfig = parseRepoAccessConfig(process.env);

  // Web Push (CFB-4.2). Enabled ONLY when public + private + subject are all
  // set — a partial config must not half-enable the feature. When disabled,
  // pushService is undefined, the push routes 503, and the toggle renders "".
  const vapidConfig = {
    publicKey: process.env.SHIPWRIGHT_ADMIN_VAPID_PUBLIC_KEY ?? "",
    privateKey: process.env.SHIPWRIGHT_ADMIN_VAPID_PRIVATE_KEY ?? "",
    subject: process.env.SHIPWRIGHT_ADMIN_VAPID_SUBJECT ?? "",
  };
  const pushWebhookToken = process.env.SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN;
  // Operator ceiling for how much detail a notification may reveal on a locked
  // screen. Defaults to "title" per the content policy.
  const pushMaxDetail = process.env.SHIPWRIGHT_ADMIN_PUSH_MAX_DETAIL ?? "title";
  const pushService = isPushEnabled(vapidConfig)
    ? new PushService(prisma as never, vapidConfig, fetch, pushMaxDetail)
    : undefined;

  // AEP-2.1: resolve the extensions once, after every platform service they
  // may build on exists and before any route is mounted. With no extensions
  // (or hookless ones) every contribution below is empty and the admin is the
  // bare platform.
  const resolveTimezone = createTimezoneResolver({
    userPrefs: new UserPrefsService(prisma),
    members: new AccountMemberService(prisma),
    deployment: process.env.SHIPWRIGHT_ADMIN_TZ,
  });
  const extensionContext: AdminExtensionContext = {
    resolveTimezone,
    env: process.env,
    prisma,
    sessionSecret,
    adminApiKeys,
    adminAllowedEmails,
    appBaseUrl,
    ...(sentryClient ? { sentryClient } : {}),
    ...(adminPool ? { pool: adminPool } : {}),
    ...(process.env.SHIPWRIGHT_ADMIN_TZ
      ? { timezone: process.env.SHIPWRIGHT_ADMIN_TZ }
      : {}),
    ...(pushService
      ? {
          push: {
            service: pushService,
            maxDetail: pushMaxDetail,
            vapidPublicKey: vapidConfig.publicKey,
          },
        }
      : {}),
    services: {
      agentService,
      agentEnvService,
      agentCronJobService,
      agentCronRunService,
      agentGitHubInstallationsService,
      agentTokenService,
      agentMemberService,
      accountService,
      callerScopeResolver,
      provisioner,
      githubLookup: createGithubLookupService({
        appService: githubEnterpriseAppService,
        cache: githubRepoCache,
      }),
    },
  };
  const resolvedExtensions = resolveAdminExtensions(
    extensions,
    extensionContext,
  );
  templateReconcileService.setPhaseMethodologyPort(
    resolvedExtensions.agentPhaseMethodologyService,
  );

  // Reassigned below, after Bun.serve() + registerGracefulShutdown() run —
  // the /health/ready handler only calls this at request time (well after
  // startAdmin() finishes its synchronous setup), so it always sees the
  // real graceful-shutdown flag once one exists.
  let isShuttingDown = (): boolean => false;

  const root = new Hono();

  // Request metrics, and method + route per request so held connections are
  // attributable (covers every sub-app, including admin UI and extension routes).
  mountRequestMetrics(root, sentryClient);

  // Request id, client ip and user agent for audit events (see audit-context.ts).
  root.use("*", auditContextMiddleware());

  // Admin audit trail: one event per mutating request to a mapped route of the
  // admin API and console apps, after the response is built (see
  // audit-middleware.ts and the action map in audit-actions.ts).
  const auditRecorder = new AuditRecorder({
    prisma,
    ...(sentryClient ? { reporter: sentryClient } : {}),
  });
  root.use(
    "*",
    auditMiddleware({
      recorder: auditRecorder,
      actions: AUDIT_ACTIONS,
      resolveAgentAccountId: async (agentId) =>
        (
          await prisma.agent.findUnique({
            where: { id: agentId },
            select: { accountId: true },
          })
        )?.accountId ?? null,
    }),
  );

  // Same-origin check for the console's cookie-authenticated unsafe requests
  // (enforced by default; SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK). After the
  // audit middleware so an enforced refusal is recorded as denied.
  warnRetiredSecurityModes(process.env, console.warn);
  root.use(
    "/admin/*",
    consoleOriginCheck({
      mode: parseConsoleOriginMode(
        process.env.SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK,
      ),
      appBaseUrl: process.env.SHIPWRIGHT_ADMIN_APP_BASE_URL,
    }),
  );

  // Signed-out console sessions: an ended cookie is treated as absent on every
  // route (platform and extension), with or without an Authorization header.
  const endedSessions = new PrismaEndedSessionStore(prisma);
  root.use("*", endedSessionCheck({ store: endedSessions, sessionSecret }));

  // Only mounted when SENTRY_DSN is set — a complete no-op otherwise, matching
  // the app's behavior with Sentry absent. `@sentry/hono`'s `sentry()`
  // middleware performs its own `Sentry.init` call internally, so this stays
  // the only Hono-level init site; it's mounted on the root app (rather than
  // inside a single sub-app) since root is the actual process entry composing
  // the full route tree (health, runtime API, admin API, admin UI).
  const sentryInitOptions = buildSentryInitOptions({ service: "admin" });
  if (sentryInitOptions) {
    root.use("*", sentry(root, sentryInitOptions));
  }

  // 1. Health checks — no auth
  //    /health       — liveness: process-alive only, independent of DB state.
  //                    A transient DB blip must never trigger a
  //                    liveness-driven restart.
  //    /health/ready — readiness: DB-aware. Used by the chart's readinessProbe
  //                    so Kubernetes doesn't route traffic to this pod before
  //                    the Cloud SQL proxy sidecar has finished connecting.
  root.get("/health", (c) => c.json({ status: "ok" }));
  root.get("/health/ready", async (c) => {
    // Once a shutdown signal has been received, fail readiness immediately
    // (no DB round-trip) so Kubernetes pulls this pod from Service endpoints
    // as early as possible — see lib/graceful-shutdown.ts.
    if (isShuttingDown()) {
      return c.json({ status: "unavailable" }, 503);
    }
    const ready = await checkDbReady(prisma);
    return c.json({ status: ready ? "ok" : "unavailable" }, ready ? 200 : 503);
  });

  // MCP OAuth client metadata document (CIMD): public on purpose, because the
  // authorization server fetches it anonymously. Mounted before every
  // authenticated app; absent without a public https base URL.
  mountClientMetadataDocument(root, {
    publicBaseUrl: appBaseUrl,
    redirectUri: mcpOAuthCimdRedirectUri,
  });

  // Redirect bare root to the login page — no handler exists at "/" otherwise.
  root.get("/", (c) => c.redirect("/admin/login", 302));

  // 2.-3b. Platform APIs, mounted in one place (platform-routes.ts):
  //    runtime API — root.route("/agents", runtimeApp) — then the admin CRUD API
  //    (root.route("/", adminApiApp)), flag-gated GET /doc, accounts
  //    (createAccountsApp(...)), principals, templates and github-enterprise.
  //    Runtime API: admin key | per-agent bearer | session JWT. Hono v4 strips
  //    the /agents prefix before dispatching, so its routes resolve at
  //    GET /agents/:id/config and GET /agents/:id/crons from root.
  //    Admin CRUD API (/agents/:id/*) MUST be mounted before admin-ui (/admin/*)
  //    to avoid shadowing.
  // Built before the admin API: the installation-repos service and Sync read the same Apps.
  // Strict crypto: no plain-text key storage.
  const githubAccess = createGithubAccessPreview({
    appService: githubEnterpriseAppService,
  });
  const githubInstallationRepos = createGithubInstallationRepos({
    prisma,
    appService: githubEnterpriseAppService,
    access: githubAccess,
  });
  const githubSync = createGithubSync({
    prisma,
    appService: githubEnterpriseAppService,
    access: githubAccess,
    openWork: resolvedExtensions.openWork,
  });
  // CFGUX-8.6: template services go through the agent API's services pipeline.
  const templateServicesPreparer = new AgentServicesPreparer({ prisma });
  const templateService = new AgentTemplateService(
    prisma,
    crypto,
    specialtyRegistry,
    templateReconcileService,
    resolvedExtensions.agentPhaseMethodologyService,
    accountImageService,
    templateServicesPreparer,
  );
  templateService.setSecretStore(secretStore);
  templateService.setGoogleServiceAccounts(googleServiceAccountTokens);
  // CFGUX-8.5: Sync assigns a template image through the agent image service.
  templateReconcileService.setImageApplier(
    agentImageApplier({ agentService, provisioner }),
  );
  templateReconcileService.setServicesApplier(
    agentServicesApplier({
      agentService,
      servicesPreparer: templateServicesPreparer,
      provisioner,
    }),
  );
  const accountImagesDeps = accountRegistryService
    ? {
        registries: accountRegistryService,
        images: accountImageService,
        registration: new AccountImageRegistration({
          registries: accountRegistryService,
          images: accountImageService,
          resolveDigest,
          fetch: (url, init) => fetch(url, init),
        }),
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
        callerScopeResolver,
      }
    : null;
  // GLC-2.4: the github-enterprise Refresh action marks the cache stale (DB
  // only). It asks the refresher (created further down) to re-discover through
  // this hook.
  const githubRefreshConfig = resolveRefreshConfig(process.env);
  let invalidateGithubDiscovery: () => void = () => {};
  const githubRefreshAction = createGithubRefreshAction({
    cache: githubRepoCache,
    stalenessCapMs: githubRefreshConfig.stalenessCapMs,
    onMarked: () => invalidateGithubDiscovery(),
  });
  const { adminApiApp, githubEnterpriseApp, accountImagesApp } =
    mountPlatformApis(root, {
      runtime: {
        agentEnvService,
        agentGitHubAppService,
        agentCronJobService,
        agentService,
        agentPluginService,
        agentMarketplaceService,
        agentSecretService: secretStore,
        modelSignInSecretStore: secretStore,
        ...(resolvedExtensions.agentPhaseMethodologyService
          ? {
              agentPhaseMethodologyService:
                resolvedExtensions.agentPhaseMethodologyService,
            }
          : {}),
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        toolsTokenPolicy: resolvedExtensions.toolsTokenPolicy,
        runtimeTokenPolicy: resolvedExtensions.runtimeTokenPolicy,
        agentTokenService,
        anthropicFederationEnabled,
        repoAccessCheckEnabled: repoAccessConfig.enabled,
        // Not appBaseUrl: its localhost default makes no usable link.
        adminAppBaseUrl: process.env.SHIPWRIGHT_ADMIN_APP_BASE_URL,
        modelSignInAvailable: true,
      },
      adminApi: {
        modelSignInService,
        listExposedSecretKeys: createExposedSecretKeyLister({
          agentService,
          agentEnvService,
          agentSecretService: secretStore,
          modelSignInSecretStore: secretStore,
          anthropicFederationEnabled,
        }),
        accountImageService,
        accountImageListService: accountImageService,
        ...(accountRegistryService ? { accountRegistryService } : {}),
        ...(resolvedExtensions.openWork
          ? { openWork: resolvedExtensions.openWork }
          : {}),
        githubInstallationRepos,
        githubSync,
        agentService,
        agentEnvService,
        agentGitHubAppService,
        agentMcpServerService,
        agentMcpServerStatusService: agentMcpServerService,
        agentCronRunInterruptionService: agentCronRunService,
        agentCredentialRouteService,
        agentRuntimeCredentialService,
        ...(mcpOAuthConnectService ? { mcpOAuthConnectService } : {}),
        agentCronJobService,
        agentCronRunService,
        agentCronRunStatsService,
        agentCronRunRecoveryService,
        agentToolService,
        agentTokenService,
        agentPluginService,
        agentMarketplaceService,
        agentMemberService,
        callerScopeResolver,
        specialtyRegistry,
        specialtyDefaults,
        agentChatTokenService,
        agentConditionsService,
        agentGitHubInstallationsService,
        prisma,
        agentServices: new AgentServicesPreparer({ prisma }),
        provisioner,
        serviceIntegrations,
        chatService: deletionChatService,
        slack: slackClient,
        decrypt: crypto.decrypt,
        slackConfigTokens,
        agentTemplateReconcileService: templateReconcileService,
        toolsTokenService,
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        toolsTokenPolicy: resolvedExtensions.toolsTokenPolicy,
        runtimeTokenPolicy: resolvedExtensions.runtimeTokenPolicy,
        sentryClient,
        pool: adminPool,
        selfServe,
        anthropicFederationEnabled,
        podServiceAccountEnabled: parsePodServiceAccountConfig(process.env)
          .enabled,
        chatCredentialsEnabled: parseChatCredentialConfig(process.env).enabled,
        ...(chatCredentialsClient
          ? { chatCredentials: chatCredentialsClient }
          : {}),
        agentAsk: {
          config: agentAskConfig,
          store: new AgentAskService(prisma),
        },
        cronRunNow: {
          config: cronRunNowConfig,
          store: new CronRunNowService(prisma),
        },
        ...(chatClient ? { chatClient } : {}),
        ...resolvedExtensions.apiDeps,
      },
      doc: {
        env: process.env,
        auth: createAdminAuthFactory({
          sessionSecret,
          agentTokenService,
          adminApiKeys,
          isAdminSession: isAdminSessionFn,
        })({ agentMemberService, callerScopeResolver }),
      },
      accounts: {
        accountService: new AccountService(prisma),
        accountLifecycle,
        selfServe,
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
      principals: {
        lookup: new PrincipalLookupService(prisma),
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
      auditEvents: {
        reader: new AuditEventReader(prisma),
        callerScopeResolver,
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
      // Registry credentials need the strict key: without it these routes stay
      // unmounted rather than storing a pull credential in plain text.
      ...(accountImagesDeps ? { accountImages: accountImagesDeps } : {}),
      secrets: {
        secrets: secretStore,
        secretMoves: new SecretMoveService({
          prisma,
          crypto,
          secrets: secretStore,
          runtimeCredentials: agentRuntimeCredentialService,
          routes: agentCredentialRouteService,
          readImageBaseVersion: async ({ accountId, imageId }) =>
            (await accountImageService.list(accountId)).find(
              (image) => image.id === imageId,
            )?.platformBaseVersion ?? null,
        }),
        modelSignIn: modelSignInService,
        templateSecrets: templateReconcileService,
        callerScopeResolver,
        getAgentAccountId: async (id) =>
          (await agentService.getDetail(id))?.accountId,
        toolsTokenPolicy: resolvedExtensions.toolsTokenPolicy,
        runtimeTokenPolicy: resolvedExtensions.runtimeTokenPolicy,
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
      accountAllowedServices: {
        allowlist: accountServiceAllowlist,
        adder: allowedServiceAdder,
        callerScopeResolver,
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
      accountRepoLookup: {
        lookup: new AccountRepoLookupService(prisma),
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
      templates: {
        templateService,
        secretMoves: templateService,
        callerScopeResolver,
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
      // Admin chat API (/chat-api): chat-scoped key only; answers 503 per
      // route while the chat service is not configured.
      chatApi: {
        ...(chatClient ? { chatClient } : {}),
        agents: agentService,
        callerScopeResolver,
        isAdminEmail: (email) =>
          isAdminSessionFn({ userId: "chat-api", email, isAdmin: false }),
        getAccountStatus: async (accountId) =>
          (await accountService.getById(accountId))?.status ?? null,
        config: parseChatApiConfig(process.env),
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
      githubEnterprise: {
        refreshAction: githubRefreshAction,
        uninstall: {
          agents: new PrismaInstallationAgents(prisma),
          audit: new PrismaInstallationAudit(prisma),
          ...(resolvedExtensions.openWork
            ? { openWork: resolvedExtensions.openWork }
            : {}),
        },
        appService: githubEnterpriseAppService,
        agentService,
        agentGitHubAppService,
        callerScopeResolver,
        sessionSecret,
        adminApiKeys,
        isAdminSession: isAdminSessionFn,
        agentTokenService,
      },
    });

  // 3c. Extension API routes — after every platform API, before the admin UI
  //     (same no-shadowing rule as the admin CRUD API above).
  //     Extension routes authenticate on their own, so the tools-token guard
  //     (registered after the platform APIs, so it only sees fall-through
  //     requests) applies the route policy to tools-kind bearers here.
  root.use(
    "/agents/*",
    createToolsTokenGuard({
      agentTokenService,
      adminApiKeys,
      extensionRules: resolvedExtensions.toolsTokenPolicy,
      runtimeRules: resolvedExtensions.runtimeTokenPolicy,
    }),
  );
  mountRouteContributions(root, resolvedExtensions.apiRoutes);
  warnUndeclaredToolsRoutes(
    resolvedExtensions.apiRoutes,
    resolvedExtensions.toolsTokenPolicy,
  );

  // 4. Admin UI — /admin/* — session JWT
  // Validate SHIPWRIGHT_ADMIN_TZ at startup — toLocaleDateString/toLocaleString
  // will throw RangeError at render time if the timezone is invalid, causing a 500
  // on every admin page. Catch it early with a clean error and exit.
  const adminTz = process.env.SHIPWRIGHT_ADMIN_TZ;
  if (adminTz) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: adminTz });
    } catch {
      console.error("[admin] Invalid SHIPWRIGHT_ADMIN_TZ:", adminTz);
      process.exit(1);
    }
  }

  const adminUIApp = createAdminUIApp({
    modelSignInService,
    prisma: prisma as never,
    auditEvents: new AuditEventReader(prisma),
    agentEnvService,
    agentGitHubAppService,
    agentCronJobService,
    agentToolService,
    agentTokenService,
    agentPluginService,
    agentMarketplaceService,
    agentMcpServerService,
    agentCredentialRouteService,
    agentRuntimeCredentialService,
    ...(mcpOAuthConnectService && mcpOAuthStore
      ? {
          mcpOAuthConnectService,
          mcpOAuthStore,
          mcpServerAuthorizer: agentMcpServerService,
        }
      : {}),
    agentMemberService,
    callerScopeResolver,
    agentService,
    provisioner,
    anthropicFederationEnabled,
    specialtyRegistry,
    specialtyDefaults,
    pageHelp: collectPageHelp(extensions),
    templateService,
    secretStore,
    agentSecretStore: secretStore,
    accountImageService,
    allowedServices: {
      allowlist: accountServiceAllowlist,
      adder: allowedServiceAdder,
      registries: new AccountRegistryService(
        prisma,
        makeStrictTokenCrypto() ?? crypto,
      ),
    },
    slackConfigToken: {
      tokens: slackConfigTokenService,
      rotateClient: slackClient,
      encryptionConfigured: () => makeStrictTokenCrypto() !== null,
    },
    templateReconcile: templateReconcileService,
    toolsTokenService,
    serviceIntegrations,
    chatService: deletionChatService,
    slack: slackClient,
    decrypt: crypto.decrypt,
    slackConfigTokens,
    agentSlackAppService: slackApps,
    sessionSecret,
    endedSessions,
    googleClientId,
    googleClientSecret,
    adminAllowedEmails,
    googleClient,
    oktaClientId,
    oktaClientSecret,
    oktaIssuer,
    ...(oktaClient ? { oktaClient } : {}),
    slackClient,
    githubAppClient,
    appBaseUrl,
    appVersion,
    devAuthEnabled: isDevAuthAllowed(process.env),
    selfServe,
    accountService,
    accountOnboarding: new AccountOnboardingService(
      prisma,
      selfServe.defaultMaxAgents,
    ),
    ...(() => {
      const accountCreatedNotifier = createAccountCreatedNotifier({
        ...(pushService ? { pushService } : {}),
        adminEmails: adminAllowedEmails,
      });
      return accountCreatedNotifier ? { accountCreatedNotifier } : {};
    })(),
    githubEnterpriseApi: (path, init) =>
      githubEnterpriseApp.request(path, init),
    ...(accountImagesApp
      ? {
          accountImagesApi: (path: string, init?: RequestInit) =>
            accountImagesApp.request(path, init),
          ...(appVersion !== "0.0.0"
            ? { latestPlatformVersion: appVersion }
            : {}),
        }
      : {}),
    githubAppsState: githubAppsStateProbe({
      appService: githubEnterpriseAppService,
    }),
    installRepoChoices: (agentId, orgs) =>
      githubSync.installRepoChoices(agentId, orgs),
    agentsApi: (path, init) => adminApiApp.request(path, init),
    ensureAccountMember: (input) =>
      prisma.$transaction((tx) => ensureAccountMember(tx, input)),
    accountServices: {
      accounts: new AccountService(prisma),
      members: new AccountMemberService(prisma),
      invites: new AccountInviteService(prisma),
      lifecycle: accountLifecycle,
    },
    timezone: adminTz,
    userPrefs: new UserPrefsService(prisma),
    ...(chatClient ? { chatClient } : {}),
    ...(pushService
      ? {
          pushService,
          vapidPublicKey: vapidConfig.publicKey,
          ...(pushWebhookToken ? { pushWebhookToken } : {}),
        }
      : {}),
    ...(resolvedExtensions.agentDetailCards.length > 0
      ? { agentDetailCards: resolvedExtensions.agentDetailCards }
      : {}),
    ...(resolvedExtensions.settingsNavItems.length > 0
      ? { settingsNavItems: resolvedExtensions.settingsNavItems }
      : {}),
    ...(resolvedExtensions.toolbarSlot
      ? { toolbarSlot: resolvedExtensions.toolbarSlot }
      : {}),
    ...resolvedExtensions.uiDeps,
  });
  root.route("/", adminUIApp);

  // 4b. Extension admin UI routes — after the platform UI.
  mountRouteContributions(root, resolvedExtensions.adminUiRoutes);

  // All-types templates become per-type ones (agent-template-all-types.ts).
  // Nothing reads an all-types template any more, so this must finish before
  // anything can reconcile an agent or resolve a secret: no background work
  // and no serving until then. A failure rejects startAdmin().
  await requireAllTypesConverted({
    prisma,
    registry: specialtyRegistry,
    recorder: auditRecorder,
    logger: console,
  });

  // Trial-expiry warning sweeper (ATE-2.1) — warns an agent's own Slack alert
  // channel once, shortly BEFORE its trial lapses. Registered HERE, never
  // inside createAdminUIApp()/createAdminApp(), which must stay
  // side-effect-free (same rule as the session alert sweeper's registration).
  // Unlike the session alert sweeper, this one needs no external service
  // config to be meaningful — its only dependencies (Prisma, AgentService,
  // AgentEnvService) are always constructed above — so it always starts.
  {
    const trialExpiryWarningSweeper = new TrialExpiryWarningSweeper({
      prisma: prisma as never,
      agentService,
      agentEnvService,
      runtimeCredentials: agentRuntimeCredentialService,
      warningDays: resolveTrialExpiryWarningDays(process.env),
    });
    setInterval(() => {
      trialExpiryWarningSweeper
        .tick()
        .catch((err) =>
          console.error("[trial-expiry-warning-sweeper] tick error:", err),
        );
    }, DEFAULT_TRIAL_EXPIRY_WARNING_SWEEP_INTERVAL_MS);
    console.log(
      `[admin] trial expiry warning sweeper started (interval: ${DEFAULT_TRIAL_EXPIRY_WARNING_SWEEP_INTERVAL_MS}ms)`,
    );
  }

  // Trial-expiry sweeper (ATE-3.1) — the lockdown half, running AFTER the
  // warning sweeper above has had its say: disables every enabled AgentCronJob
  // belonging to an agent whose trialExpiresAt has passed. Registered HERE,
  // never inside createAdminUIApp(), same rule as the session alert sweeper
  // above. Reuses the same agentCronJobService instance constructed earlier
  // in this function — no HTTP self-call, just the service's setEnabled(),
  // the identical method the PATCH /agents/:id/crons/:cronId route calls.
  // Deliberately does NOT deprovision the agent (no deleteAgentFully()) — see
  // trial-expiry-sweeper.ts's header comment.
  {
    const trialExpirySweeper = new TrialExpirySweeper({ agentCronJobService });
    const trialExpirySweepIntervalMs = resolveTrialExpirySweepIntervalMs(
      process.env,
    );
    setInterval(() => {
      trialExpirySweeper
        .tick()
        .catch((err) =>
          console.error("[trial-expiry-sweeper] tick error:", err),
        );
    }, trialExpirySweepIntervalMs);
    console.log(
      `[admin] trial expiry sweeper started (interval: ${trialExpirySweepIntervalMs}ms)`,
    );
  }

  // Audit retention sweeper — daily, deletes AdminAuditEvent rows older than
  // SHIPWRIGHT_ADMIN_AUDIT_RETENTION_DAYS (default 365; 0 keeps forever) in
  // bounded batches. Registered HERE, never inside an app factory.
  {
    const auditRetentionSweeper = new AuditRetentionSweeper({
      prisma: prisma.adminAuditEvent,
      retentionDays: resolveAuditRetentionDays(process.env),
    });
    const runAuditRetentionTick = () => {
      auditRetentionSweeper
        .tick()
        .catch((err) =>
          console.error("[audit-retention-sweeper] tick error:", err),
        );
    };
    // One sweep shortly after boot: the daily interval resets on every
    // restart, so without it a service restarted more than once a day would
    // never sweep.
    setTimeout(runAuditRetentionTick, AUDIT_RETENTION_STARTUP_DELAY_MS).unref();
    setInterval(
      runAuditRetentionTick,
      DEFAULT_AUDIT_RETENTION_SWEEP_INTERVAL_MS,
    );
    console.log(
      `[admin] audit retention sweeper started (interval: ${DEFAULT_AUDIT_RETENTION_SWEEP_INTERVAL_MS}ms, first sweep in ${AUDIT_RETENTION_STARTUP_DELAY_MS}ms)`,
    );
  }

  // Account trial sweepers (SSP-8.2) — the account-level counterparts of the
  // two per-agent sweepers above (which keep running unchanged). Accounts
  // exist whether or not self-serve signup is enabled, so they always run.
  // Same cadences as the per-agent pair: hourly warning, minutely
  // expiry/lockdown. Registered HERE, never inside an app factory. No
  // deleteAgentFully call anywhere.
  {
    const accountTrialWarningSweeper = new AccountTrialWarningSweeper({
      accounts: accountService,
      agentEnvService,
      runtimeCredentials: agentRuntimeCredentialService,
      warningDays: resolveTrialExpiryWarningDays(process.env),
    });
    setInterval(() => {
      accountTrialWarningSweeper
        .tick()
        .catch((err) =>
          console.error("[account-trial-warning-sweeper] tick error:", err),
        );
    }, DEFAULT_TRIAL_EXPIRY_WARNING_SWEEP_INTERVAL_MS);

    const accountTrialExpirySweeper = new AccountTrialExpirySweeper({
      accounts: accountService,
      lifecycle: accountLifecycle,
    });
    const accountTrialExpiryIntervalMs = resolveTrialExpirySweepIntervalMs(
      process.env,
    );
    setInterval(() => {
      accountTrialExpirySweeper
        .tick()
        .catch((err) =>
          console.error("[account-trial-expiry-sweeper] tick error:", err),
        );
    }, accountTrialExpiryIntervalMs);
    console.log(
      `[admin] account trial sweepers started (warning: ${DEFAULT_TRIAL_EXPIRY_WARNING_SWEEP_INTERVAL_MS}ms, expiry: ${accountTrialExpiryIntervalMs}ms)`,
    );
  }

  // GitHub repo/access cache refresher (GLC-1.4) — keeps the repo cache and
  // per-user access rows current in the background so no request path calls
  // GitHub. Registered HERE, never inside an app factory, like the sweepers
  // above. Each tick is bounded by its time budget, a tick still running makes
  // the next a no-op, and the per-org snapshot lease lets only one admin
  // replica work an org at a time. Without stored GitHub Apps discovery finds
  // nothing and every tick is idle.
  {
    const githubRepoRefresher = new GithubRepoRefresher({
      discovery: createStoredAppRefreshDiscovery({
        prisma,
        appService: githubEnterpriseAppService,
        store: githubRepoCache,
        clock: SystemClock(),
      }),
      store: githubRepoCache,
      config: githubRefreshConfig,
    });
    invalidateGithubDiscovery = () => githubRepoRefresher.invalidateDiscovery();
    setInterval(() => {
      githubRepoRefresher
        .tick()
        .catch((err) =>
          console.error("[github-repo-refresher] tick error:", err),
        );
    }, githubRefreshConfig.intervalMs);
    console.log(
      `[admin] github repo refresher started (interval: ${githubRefreshConfig.intervalMs}ms, ttl: ${githubRefreshConfig.ttlMs}ms, staleness cap: ${githubRefreshConfig.stalenessCapMs}ms, budget: ${githubRefreshConfig.timeBudgetMs}ms)`,
    );
  }

  // Extension background passes (AEP-2.1) — after every platform sweeper,
  // same "registered here, never inside an app factory" rule.
  startBackgroundPasses(resolvedExtensions.backgroundPasses);

  const server = Bun.serve({ fetch: root.fetch, port });

  const shutdown = registerGracefulShutdown({
    server,
    cleanup: [
      async () => {
        // Metrics wrap pool.connect last, so they unwrap first.
        poolMetrics?.stop();
        eventLoopLag.stop();
        stopPoolObservability();
      },
      () => prisma.$disconnect(),
    ],
    serviceName: "admin",
  });
  isShuttingDown = shutdown.isShuttingDown;

  console.log(`[admin] admin service listening on port ${port}`);

  // Slack app details: moves old SLACK_APP_ID/CLIENT_ID/CLIENT_SECRET/
  // SIGNING_SECRET env rows into them, then looks up the app id of connected
  // agents that have none. Fire-and-forget: it never delays or fails startup.
  void slackApps
    .moveFromEnv(console)
    .catch((err) =>
      console.error("[admin] slack app env move failed:", errorMessage(err)),
    )
    .then(() =>
      backfillSlackAppIds({
        prisma,
        slackApps,
        runtimeCredentials: agentRuntimeCredentialService,
        agentEnvs: agentEnvService,
        slack: slackClient,
        logger: console,
        ...(sentryClient ? { reporter: sentryClient } : {}),
      }),
    )
    .catch((err) =>
      console.error("[admin] slack app id backfill failed:", errorMessage(err)),
    );

  // The template seed (TMK-3.2) applies SHIPWRIGHT_TEMPLATE_SEED (Helm
  // admin.templateSeed) to the bootstrap account's templates through the
  // template service, whose fan-out reconciles the agents. Fire-and-forget: it
  // never throws (an invalid seed logs one error and writes nothing) and must
  // not delay serving.
  void runTemplateSeed({
    raw: process.env.SHIPWRIGHT_TEMPLATE_SEED,
    templateService,
    logger: console,
  });

  // Tools-token backfill: every non-self-hosted agent gets a tools-kind token
  // and env row. Fire-and-forget; per-agent failures are logged, never thrown.
  void agentService
    .list()
    .then((agents) =>
      toolsTokenService.ensureAll(agents.filter((a) => !a.selfHosted)),
    )
    .catch((err) =>
      console.error("[admin] tools token backfill failed:", errorMessage(err)),
    );

  // GitHub App backfill (multi-github-apps 1.1) then safe drop (1.11): copies
  // each agent's legacy GH_APP_* env rows into AgentGitHubApp, and only then
  // deletes the legacy rows of agents the table now covers (uncovered agents
  // are skipped and logged, their rows kept). Runs here, after migrations, not
  // in the migration SQL (consumers' additive-migration guards reject
  // INSERT/DELETE). Idempotent. Fire-and-forget, never fatal to boot; a failed
  // backfill skips the drop.
  void backfillAgentGitHubAppsFromEnv({
    prisma,
    crypto,
    logger: console,
  })
    .then(() =>
      dropCoveredLegacyGitHubAppEnv({ prisma, crypto, logger: console }),
    )
    .catch((err) =>
      console.error("[admin] github app backfill failed:", errorMessage(err)),
    );

  // Policy-only reconcile (ACP-1.3): a Claude policy change restarts admin via
  // the chart's policy-hash env var, so rolling only the agents whose policy
  // wiring drifted happens here. Runs even with no policy configured so agents
  // lose the mount once it is disabled. With
  // SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE=full it also moves drifted agents
  // onto the configured image, env, resources and probes. Fire-and-forget: it
  // never throws and must not delay serving.
  void runStartupPolicyReconcile({
    agentService,
    provisioner,
    logger: console,
    mode: startupReconcileMode,
  });
}
