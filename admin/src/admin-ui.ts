/**
 * agent/src/admin-ui.ts
 * Admin UI — server-rendered Hono app factory.
 *
 * Routes:
 *   GET  /admin/login                 — login page (Google sign-in button)
 *   GET  /admin/auth/google           — redirect to Google OAuth consent
 *   GET  /admin/auth/callback         — Google OAuth callback → set session cookie
 *   GET  /admin/auth/okta             — redirect to Okta OIDC consent
 *   GET  /admin/auth/okta/callback    — Okta OAuth callback → set session cookie
 *   POST /admin/logout                — end the session, clear cookie → login
 *   GET  /admin/agents                — list all agents (auth required)
 *   GET  /admin/agents/:id            — agent detail (auth required)
 *   POST /admin/agents/:id/envs       — add/update env var (auth required)
 *   POST /admin/agents/:id/envs/delete — delete env var (auth required)
 *   GET  /admin/provision             — 302 redirect to /admin/agents/new (legacy entry point)
 *
 * Auth: httpOnly JWT cookie named "admin_session".
 * Login is OAuth (Google or Okta) — no password, no DB user lookup. Both
 * providers share a common post-auth step (completeLogin()): verified-email
 * check, admin-allowlist/AgentMember-fallback check, session JWT + cookie.
 * Allowed users are controlled by the adminAllowedEmails allowlist in deps.
 */

import { join } from "node:path";
import { GOOGLE_SERVICE_ACCOUNT_SOURCE_PREFIX } from "@app-vitals/agent-lib/credential-source";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { isGithubLogin } from "@app-vitals/agent-lib/github-login";
import { isOrgRepo } from "@app-vitals/agent-lib/org-repo";
import { allSecretEnvVars } from "@app-vitals/agent-lib/secret-env-vars";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { sign, verify } from "hono/jwt";
import {
  canCreateAgent,
  createAccountIdFromScope,
  getOwnerAgentSpecialty,
} from "./account-agent-create.ts";
import type { AccountCreatedNotifier } from "./account-created-notifier.ts";
import { fireAccountCreatedNotification } from "./account-created-notifier.ts";
import type { AccountImageService } from "./account-images.ts";
import type { AccountInviteService } from "./account-invites.ts";
import type { AccountLifecycle } from "./account-lifecycle.ts";
import type { AccountMemberService } from "./account-members.ts";
import type { AccountOnboardingService } from "./account-onboarding.ts";
import { toServicesMap } from "./account-service-allowlist.ts";
import type { AccountService } from "./accounts.ts";
import {
  type AgentDetailCardSection,
  type AgentDetailCardSlot,
  renderAgentDetailCardSlots,
  type SettingsNavContribution,
  type ToolbarSlotResolver,
} from "./admin-extension.ts";
import { isAdminSession } from "./admin-session.ts";
import { registerAccountRoutes } from "./admin-ui-account.ts";
import {
  runWithHeaderLogo,
  runWithToolbarAudience,
} from "./admin-ui-account-nav.ts";
import { renderZeroQuotaNotice } from "./admin-ui-account-pages.ts";
import { resolveAdminAccountId } from "./admin-ui-account-selection.ts";
import { registerAdminAccountsRoutes } from "./admin-ui-accounts.ts";
import { agentSettingLinks } from "./admin-ui-agent-setting-links.ts";
import {
  type AdminAllowedServicesRouteDeps,
  registerAdminAllowedServicesRoutes,
} from "./admin-ui-allowed-services.ts";
import {
  agentServicesSource,
  type ParsedServicesRejection,
  parseServicesRejection,
} from "./admin-ui-allowed-services-pages.ts";
import { registerAdminAuditEventsRoutes } from "./admin-ui-audit-events.ts";
import {
  type AgentSecretsUiStore,
  registerAgentSecretRoutes,
  registerConnectionTokenRoutes,
  type SecretChoice,
  withSecret,
} from "./admin-ui-connections.ts";
import type { AgentSecretsView } from "./admin-ui-connections-pages.ts";
import {
  defaultNpmPolicy,
  ignoredCredentialInput,
  readCredentialRouteForm,
  routeApprovalToken,
  toCredentialRouteItem,
} from "./admin-ui-credential-routes.ts";
import {
  type GithubAppCardApp,
  type GithubAppCardInstallation,
  renderGithubAppGaps,
} from "./admin-ui-github-apps-card.ts";
import { registerAdminGithubEnterpriseRoutes } from "./admin-ui-github-enterprise.ts";
import type { GheOrgs } from "./admin-ui-github-enterprise-pages.ts";
import {
  type GithubUninstallPreviewView,
  MAX_INSTALL_REPOSITORIES,
  renderGithubAccessError,
  renderGithubOrgsFragment,
  renderGithubUninstallConfirm,
} from "./admin-ui-github-identity-pages.ts";
import {
  type AccountImagesApi,
  registerAdminImagesRoutes,
} from "./admin-ui-images.ts";
import {
  type AgentImageOption,
  agentImageSource,
  renderAgentImageCard,
} from "./admin-ui-images-pages.ts";
import {
  actuallyBlockedWork,
  type GithubSyncApplyView,
  type GithubSyncPreviewView,
  type InstallationReposView,
  type InstallationSyncView,
  type OpenWorkView,
  type RepoRemovalPreviewView,
  renderInstallationReposBody,
  renderInstallationReposError,
  renderRepoRemovalConfirm,
  renderRepoRemovalResult,
  renderSyncConfirm,
  renderSyncResult,
} from "./admin-ui-installation-repos-pages.ts";
import {
  buildHeaderCredentials,
  type McpCardOptions,
  mcpApprovalToken,
  parseCredentialLines,
  parseProbeStep,
  readBuiltinSlackForm,
  readMcpServerForm,
} from "./admin-ui-mcp-servers.ts";
import {
  modelSignInFromForm,
  registerModelSignInRoute,
} from "./admin-ui-model-sign-in.ts";
import {
  AGENT_SECTIONS,
  type AgentDetail,
  type AgentOption,
  type AgentSection,
  agentSectionPath,
  chatRetryBodies,
  deriveAgentSetupSteps,
  isAgentSection,
  type NewAgentTemplateItem,
  RETIRED_AGENT_SECTION_REDIRECTS,
  type RenderAgentDetailPageOptionsConditions,
  renderAgentDetailPage,
  renderAgentSetupPage,
  renderAgentsPage,
  renderChatMessageBubble,
  renderChatPage,
  renderChatThreadPage,
  renderGithubAppInstalledPage,
  renderGithubAppInstallPage,
  renderGithubAppManifestRedirectPage,
  renderLoginPage,
  renderNewLocalAgentPage,
  renderProvisionCompletePage,
  renderProvisionXappTokenPage,
  renderTemplateResetConfirmPage,
  renderTemplateSyncPage,
  settingsRedirectSection,
  type TemplateSettingClassification,
} from "./admin-ui-pages.ts";
import { registerAdminPreferencesRoutes } from "./admin-ui-preferences.ts";
import {
  type AdminSecretsRouteDeps,
  registerAdminSecretsRoutes,
} from "./admin-ui-secrets.ts";
import type { AgentSettingLink } from "./admin-ui-setting-link-render.ts";
import {
  buildSettingsNav,
  filterSettingsNavForRole,
  firstVisibleSettingsItem,
  SETTINGS_NAV_CONTEXT_KEY,
  type SettingsNav,
  withoutAccountItem,
} from "./admin-ui-settings-layout.ts";
import {
  type AdminSlackConfigTokenRouteDeps,
  registerAdminSlackConfigTokenRoutes,
} from "./admin-ui-slack-config-token.ts";
import { registerAdminTemplatesRoutes } from "./admin-ui-templates.ts";
import type {
  AgentCredentialRouteService,
  CredentialRouteKind,
} from "./agent-credential-routes.ts";
import { validateCredentialRouteInput } from "./agent-credential-routes.ts";
import type { AgentCronJobService } from "./agent-cron-jobs.ts";
import type { DeleteAgentFullyDeps } from "./agent-deletion.ts";
import { deleteAgentFully } from "./agent-deletion.ts";
import type { ManualStep } from "./agent-deletion-checklist.ts";
import type { AgentEnvService } from "./agent-envs.ts";
import type { AgentGitHubAppService } from "./agent-github-apps.ts";
import {
  type AgentMarketplaceService,
  isUnpinnedMarketplaceRef,
} from "./agent-marketplaces.ts";
import {
  type CreateAgentMcpServerInput,
  serializeAgentMcpServer,
  validateMcpServerInput,
} from "./agent-mcp-server-contract.ts";
import type { AgentMcpServerService } from "./agent-mcp-servers.ts";
import {
  type AgentMemberService,
  NoAccountMemberError,
} from "./agent-members.ts";
import type { AgentPluginService } from "./agent-plugins.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import type { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import {
  type AgentSlackAppService,
  SLACK_APP_ID_RE,
  type SlackAppDetails,
} from "./agent-slack-app.ts";
import type { TemplateLayerLookup } from "./agent-source-label.ts";
import { classifyTemplateSettings } from "./agent-template-fields.ts";
import type { TemplateLayer } from "./agent-template-merge.ts";
import type { AgentTemplateService } from "./agent-templates.ts";
import { type AgentTokenService, agentTokenKindOf } from "./agent-tokens.ts";
import type { AgentToolService } from "./agent-tools.ts";
import type { ToolsTokenEnsurer } from "./agent-tools-token.ts";
import type { AgentService, TemplateReconcileDep } from "./agents.ts";
import {
  ACCOUNT_REQUIRED_MESSAGE,
  createAgent,
  describeRepoNameCollision,
} from "./agents.ts";
import { AnthropicCredentialsBlockedError } from "./anthropic-credential-guard.ts";
import {
  audioContentTypeForFilename,
  validateAttachment,
} from "./attachment-validation.ts";
import {
  changesFor,
  presentKeys,
  safeRead,
  stageConfigAudit,
} from "./audit-config-detail.ts";
import {
  describeEnvDelete,
  describeEnvWrite,
  snapshotEnv,
} from "./audit-env-detail.ts";
import type { AuditEventReader } from "./audit-events.ts";
import { auditMemberChange } from "./audit-membership-detail.ts";
import { auditDetail, auditTarget } from "./audit-middleware.ts";
import {
  auditSettingsChange,
  readBeforeSettings,
} from "./audit-settings-diff.ts";
import {
  type CallerScopeResolver,
  memberOnlyCallerScopeResolver,
  scopeCanAdministerAgent,
  scopeCanConfigureAccount,
  scopeCanConfigureAgent,
  scopeIncludesAgent,
  type ViewerRole,
} from "./caller-scope.ts";
import { createChatAccess } from "./chat-access.ts";
import {
  ENDED_SESSION_RETENTION_MS,
  type EndedSessionStore,
  newSessionId,
  sessionIdFor,
} from "./console-session.ts";
import { buildCronHelpLookup } from "./cron-help.ts";
import { PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX } from "./default-credential-routes.ts";
import {
  creatorFromScope,
  type EnsureAccountMemberResult,
  type MemberCreator,
} from "./ensure-account-member.ts";
import {
  ApiError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import { createGithubAppChecker } from "./github-app-checks.ts";
import type {
  GithubAppsState,
  GithubAppsStateFn,
} from "./github-apps-state.ts";
import {
  GITHUB_PROVISION_STATE_COOKIE,
  GITHUB_PROVISION_STATE_TTL_SECONDS,
  GithubProvisioningService,
} from "./github-provisioning-service.ts";
import type { GoogleAuthClient } from "./google-auth-client.ts";
import {
  type ChatClient,
  type ChatMessageAuthorship,
  type ChatThread,
  filterSince,
  listMessagePage,
  MessageTooLongError,
  toPolledMessage,
} from "./http-chat-client.ts";
import { parseByteRange } from "./http-range.ts";
import {
  assertManagedEnvWrite,
  ManagedEnvNameError,
  RouteEnvNameError,
} from "./managed-env-names.ts";
import { SLACK_BUILTIN_NAME } from "./mcp-builtin-slack.ts";
import { CIMD_CALLBACK_PATH, parseCimdState } from "./mcp-oauth-cimd.ts";
import type { McpOAuthConnectService } from "./mcp-oauth-connect.ts";
import type { McpOAuthStore } from "./mcp-oauth-store.ts";
import type {
  ModelSignInInput,
  ModelSignInService,
} from "./model-sign-in-service.ts";
import {
  googleKeySource as defaultGoogleKeySource,
  GOOGLE_ISSUERS,
  oktaKeySource as makeOktaKeySource,
  OidcIdTokenError,
  OidcKeyCache,
  type OidcKeySource,
  validateIdToken,
} from "./oidc-id-token.ts";
import {
  deriveCodeChallenge,
  generateCodeVerifier,
  generateOidcNonce,
  type OAuthStatePayload,
  parseOAuthStateCookie,
} from "./oidc-pkce.ts";
import type { OktaAuthClient } from "./okta-auth-client.ts";
import type { PageHelpLookup } from "./page-help.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";
import type { PushService } from "./push-service.ts";
import {
  buildManifest,
  buildOfflinePageHtml,
  buildServiceWorkerBody,
  getPrecacheList,
  PWA_ASSETS_DIR,
  PWA_ICONS,
  renderPwaHeadTags,
  sanitizeStartUrl,
} from "./pwa.ts";
import { secretsEqual } from "./secrets-equal.ts";
import type { SelfServeConfig } from "./self-serve-config.ts";
import type { ServiceReadiness } from "./service-readiness.ts";
import { servicesToComposeText } from "./services-compose-text.ts";
import {
  SETUP_RESUME_COOKIE,
  SETUP_RESUME_TTL_SECONDS,
  signSetupResume,
  verifySetupResume,
} from "./setup-resume.ts";
import {
  hasStoredSlackConfigToken,
  resolveSlackConfigTokenRequirement,
  type SlackConfigTokenResolver,
  withSlackConfigToken,
} from "./slack-config-token.ts";
import type { AppManifest } from "./slack-provisioning-client.ts";
import {
  AGENT_BOT_SCOPES,
  buildAgentManifest,
} from "./slack-provisioning-client.ts";
import {
  type DeferredGithubState,
  PROVISION_STATE_COOKIE,
  PROVISION_STATE_TTL_SECONDS,
  SlackProvisioningService,
} from "./slack-provisioning-service.ts";
import type { SpecialtyDefaultsResolver } from "./specialty-defaults.ts";
import {
  type SpecialtyTypeResolver,
  SpecialtyTypes,
} from "./specialty-types.ts";
import {
  createTimezoneResolver,
  DEFAULT_TIMEZONE,
  TIMEZONE_COOKIE,
} from "./timezone-resolver.ts";
import { resolveAgentMintKind } from "./tools-token-policy.ts";
import type { UserPrefsService } from "./user-prefs.ts";

/** Threads per page in the console chat lists (list page and sidebar). */
const CHAT_THREAD_PAGE_SIZE = 50;

export interface AdminUIEnvVariables {
  userEmail: string;
  isAdmin: boolean;
  settingsNav?: SettingsNav;
  /** Account an owner is pinned to; set only by owner-aware routes. */
  ownedAccountId?: string;
  /** Display timezone resolved for this request (user, cookie, default). */
  timezone?: string;
}

export type AdminUIEnv = {
  Variables: AdminUIEnvVariables;
};

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Narrow interface for the admin UI's Slack dependency.
 * Deliberately narrower than the full SlackProvisioningClient
 * in slack-provisioning-client.ts — only this surface is needed here.
 */
export interface AdminUISlackClient {
  createAppManifest(
    xoxpToken: string,
    manifest: AppManifest,
  ): Promise<{
    appId: string;
    oauthRedirectUrl: string;
    clientId: string;
    clientSecret: string;
    signingSecret: string;
  }>;
  updateAppManifest(
    xoxpToken: string,
    appId: string,
    manifest: AppManifest,
  ): Promise<void>;
  exchangeOAuthCode(
    code: string,
    clientId: string,
    clientSecret: string,
    redirectUri: string,
  ): Promise<{ botToken: string }>;
  authTest(botToken: string): Promise<{ userId: string; teamId?: string }>;
}

/**
 * Narrow interface for the admin UI's GitHub App provisioning dependency.
 * Mirrors AdminUISlackClient's DI pattern — deliberately narrower than the
 * full GithubAppProvisioningClient in github-app-provisioning-client.ts.
 */
export interface AdminUIGithubAppClient {
  exchangeManifestCode(code: string): Promise<{
    appId: string;
    slug: string;
    pem: string;
    clientId: string;
    clientSecret: string;
  }>;
}

interface PrismaAgentLike {
  findMany(args?: object): Promise<
    Array<{
      id: string;
      name: string;
      slackId: string | null;
      createdAt: Date;
      updatedAt?: Date;
      repos?: string[];
    }>
  >;
  findUnique(args: { where: { id: string } }): Promise<{
    id: string;
    name: string;
    slackId: string | null;
    selfHosted: boolean;
    createdAt: Date;
    updatedAt: Date;
    repos: string[];
  } | null>;
  create(args: {
    data: { name: string; slackId?: string | null; selfHosted?: boolean };
  }): Promise<{
    id: string;
    name: string;
    slackId: string | null;
    createdAt: Date;
    updatedAt: Date;
    repos: string[];
  }>;
  update(args: { where: { id: string }; data: { repos: string[] } }): Promise<{
    id: string;
    name: string;
    slackId: string | null;
    createdAt: Date;
    updatedAt: Date;
    repos: string[];
  }>;
  delete(args: { where: { id: string } }): Promise<{
    id: string;
    name: string;
    slackId: string | null;
    createdAt: Date;
    updatedAt: Date;
    repos: string[];
  }>;
}

interface PrismaLike {
  agent: PrismaAgentLike;
  agentEnv: {
    findMany(args: {
      where: { agentId: string };
      select: { key: true; value: true; secret: true };
    }): Promise<{ key: string; value: string; secret: boolean }[]>;
  };
  agentPlugin: {
    findMany(args: { where: { agentId: string; enabled: boolean } }): Promise<
      Array<{
        id: string;
        name: string;
        version: string | null;
        enabled: boolean;
      }>
    >;
  };
  agentMember: {
    findMany(args: {
      where: { memberId?: string; agentId?: string };
    }): Promise<Array<{ id: string; agentId: string; createdAt: Date }>>;
    findUnique(args: { where: unknown }): Promise<{
      id: string;
      agentId: string;
    } | null>;
    create(args: { data: unknown }): Promise<{ id: string; agentId: string }>;
    deleteMany(args: { where: { id: string; agentId: string } }): Promise<{
      count: number;
    }>;
  };
}

export interface AdminUIDepsAccountServices {
  accounts: Pick<
    AccountService,
    | "getByMemberEmail"
    | "update"
    | "countAgents"
    | "listWithCounts"
    | "getWithCounts"
    | "listAgents"
  >;
  members: Pick<
    AccountMemberService,
    "listByAccount" | "getByEmail" | "add" | "remove" | "promote" | "demote"
  >;
  invites: Pick<AccountInviteService, "create" | "listPending" | "revoke">;
  /** SSP-8.2: admin account edits + suspend/reactivate side effects. */
  lifecycle: Pick<AccountLifecycle, "update">;
}

export interface AdminUIDeps {
  prisma: PrismaLike;
  /**
   * The agents' Slack app details (agent-slack-app.ts): saved at connect, read
   * by manifest sync and reinstall, and entered on the agent page. Absent, the
   * sync reports that no app ID is stored.
   */
  agentSlackAppService?: Pick<AgentSlackAppService, "read" | "save" | "view">;
  /**
   * The AgentGitHubApp table. Pages and provisioning read the agent's GitHub
   * App from it and write it.
   */
  agentGitHubAppService: Pick<
    AgentGitHubAppService,
    "getPrimary" | "applyAppPatch" | "create"
  >;
  agentEnvService: Pick<
    AgentEnvService,
    "getByAgentId" | "upsert" | "patch" | "deleteKey" | "getConfigBundle"
  >;
  agentCronJobService: Pick<
    AgentCronJobService,
    | "list"
    | "listWithRunSummary"
    | "create"
    | "update"
    | "setEnabled"
    | "delete"
    | "get"
    | "reconcileSystemCrons"
  >;
  /**
   * Optional extension card slots (AEP-2.1, admin-extension.ts) rendered on
   * the agent detail page at each slot's placement (header or a section tab); absent renders none.
   */
  agentDetailCards?: readonly AgentDetailCardSlot[];
  /**
   * Optional extension items for the settings sidebar (SGL-2.1/2.2,
   * ResolvedAdminExtensions.settingsNavItems); absent adds none.
   */
  settingsNavItems?: readonly SettingsNavContribution[];
  /**
   * Optional per-request navbar slot (ResolvedAdminExtensions.toolbarSlot);
   * absent leaves the navbar unchanged.
   */
  toolbarSlot?: ToolbarSlotResolver;
  /**
   * True when an extension mounts /admin/agents/:id/queue-activity (the coding
   * extension, AEP-3.6); the agents list and agent detail render their Queue &
   * Activity / Logs links only then. Absent renders none.
   */
  queueActivityLinks?: boolean;
  /**
   * Name of the cookie that persists the navbar account selection. When set,
   * a platform admin's Agents and Chat pages default to that account; an
   * explicit ?account= (alias ?accountId=) overrides it. Absent: all accounts.
   */
  accountCookieName?: string;
  agentToolService: Pick<
    AgentToolService,
    "list" | "add" | "toggle" | "remove"
  >;
  agentTokenService: Pick<
    AgentTokenService,
    "listForAgent" | "create" | "revoke"
  >;
  /** `remove` is optional (additive to the exported AdminUIDeps); absent makes the remove route a no-op. */
  agentPluginService: Pick<AgentPluginService, "list" | "add"> &
    Partial<Pick<AgentPluginService, "remove">>;
  /**
   * PMK-1.5: remote marketplaces for the agent page. Optional (additive to the
   * exported AdminUIDeps); absent hides the add/remove routes' effect and
   * lists no remote rows.
   */
  agentMarketplaceService?: Pick<
    AgentMarketplaceService,
    "list" | "upsert" | "remove"
  >;
  /**
   * MCP servers card on the Connections section. Optional (additive to the
   * exported AdminUIDeps); absent hides the card and 404s its routes.
   */
  agentMcpServerService?: Pick<
    AgentMcpServerService,
    "list" | "create" | "update" | "delete"
  >;
  /**
   * Credential routes card on the Environment & repos section. Optional (additive
   * to the exported AdminUIDeps); absent hides the card.
   */
  agentCredentialRouteService?: Pick<AgentCredentialRouteService, "list">;
  /**
   * Runtime-only credential record (Slack tokens). Optional (additive); when
   * present Slack connect writes the tokens there and the connect signals
   * also read its names. Absent keeps the env bundle writes.
   */
  agentRuntimeCredentialService?: Pick<
    AgentRuntimeCredentialService,
    "set" | "names" | "delete"
  >;
  /** Records who completed an OAuth sign-in. Optional (additive). */
  mcpServerAuthorizer?: Pick<AgentMcpServerService, "markAuthorized">;
  /**
   * MCP OAuth connect (MCP-1.3). Optional (additive); absent hides the
   * probe/Connect UI and 404s its routes.
   */
  mcpOAuthConnectService?: Pick<
    McpOAuthConnectService,
    "probe" | "start" | "callback" | "disconnect" | "redirectUri"
  >;
  /** Connection status per server, for the list badge. */
  mcpOAuthStore?: Pick<McpOAuthStore, "getConnection">;
  agentMemberService: Pick<
    AgentMemberService,
    "listByEmail" | "exists" | "add" | "remove" | "listByAgentId"
  >;
  /**
   * Account-aware caller-scope resolver (SSP-2.1). Defaults to the
   * AgentMember-only resolver, i.e. today's behavior with the flag off.
   */
  callerScopeResolver?: CallerScopeResolver;
  /**
   * Account lookups for the new-agent form's remaining-quota display
   * (SSP-4.2). Absent → the quota line is omitted.
   */
  accountService?: Pick<
    AccountService,
    "getById" | "countAgents" | "listAgentIds"
  >;
  agentService: Pick<
    AgentService,
    | "listAll"
    | "listByIds"
    | "searchByName"
    | "listOptions"
    | "create"
    | "delete"
    | "getDetail"
    | "updateFields"
  > & {
    /**
     * Runs a function inside a single interactive Prisma transaction — see
     * AgentService.runTransaction(). Optional here (unlike the rest of this
     * Pick) so the many existing test doubles for routes that never touch
     * agent creation don't all need to implement it: POST /admin/agents
     * (the only caller, via createAgent() in agents.ts) falls back to a
     * non-transactional passthrough when it's absent. Every production
     * wiring (main.ts) always supplies the real AgentService method.
     */
    runTransaction?: AgentService["runTransaction"];
  };
  provisioner: AgentProvisioner;
  /** WIF-2.1: Anthropic federation is enabled; defaults to false. */
  anthropicFederationEnabled?: boolean;
  /** Saves the model sign-in setting; absent hides it. */
  modelSignInService?: Pick<ModelSignInService, "save">;
  /**
   * Resolves an agent's specialty to its type record and lists
   * the registry's built-in types (for the new-specialty picker).
   * Defaults to a disk-backed SpecialtyTypes, matching the DI pattern
   * already used by agents-api.ts's AdminDeps.
   */
  specialtyRegistry?: SpecialtyTypeResolver;
  /** Extension-supplied specialty defaults, consulted before the built-in type. */
  specialtyDefaults?: SpecialtyDefaultsResolver;
  /** Extension-supplied page-level help (page-help.ts); absent shows none. */
  pageHelp?: PageHelpLookup;
  /** ATP-2.2: seeds the resolved agent template inside the create transaction. */
  templateReconcile?: TemplateReconcileDep;
  /** Mints the tools-kind token for a newly created agent. */
  toolsTokenService?: ToolsTokenEnsurer;
  /**
   * Cleanup deps for the full delete-agent orchestration (POST
   * /admin/agents/:id/delete → deleteAgentFully()). Matches
   * DeleteAgentFullyDeps's shapes exactly, mirroring agents-api.ts's AdminDeps
   * so both delete entry points share the same production wiring in main.ts.
   */
  serviceIntegrations: DeleteAgentFullyDeps["serviceIntegrations"];
  chatService: DeleteAgentFullyDeps["chatService"];
  slack: DeleteAgentFullyDeps["slack"];
  decrypt: DeleteAgentFullyDeps["decrypt"];
  sessionSecret: string;
  googleClient: GoogleAuthClient;
  googleClientId: string;
  googleClientSecret: string;
  /**
   * Okta OIDC client for GET /admin/auth/okta and GET /admin/auth/okta/callback.
   * Optional — when oktaClientId/oktaIssuer are unset (or oktaClient is absent),
   * both Okta routes redirect to /admin/login?error=server_error without
   * attempting any external call, mirroring Google's own missing-config guard.
   */
  oktaClient?: OktaAuthClient;
  oktaClientId?: string;
  oktaClientSecret?: string;
  oktaIssuer?: string;
  /**
   * Optional OIDC signing-key cache used to validate the ID token on the
   * Google and Okta login callbacks (additive). Defaults to a shared
   * in-memory `OidcKeyCache` that fetches over the network; tests inject one
   * whose fetch function serves a test key set.
   */
  oidcKeyCache?: OidcKeyCache;
  /** Optional override of Google's ID-token key source (default: pinned Google JWKS). */
  googleKeySource?: OidcKeySource;
  /** Optional override of Okta's ID-token key source (default: discovery from `oktaIssuer`). */
  oktaKeySource?: OidcKeySource;
  adminAllowedEmails: string[];
  slackClient: AdminUISlackClient;
  /**
   * Optional stored Slack config token resolver (SCT-4.1; additive). When set,
   * the create / connect-slack / sync-manifest / delete flows mint an access
   * token from the agent's account row (else the default row) whenever no
   * xoxpToken was pasted. Absent keeps the paste-only behavior.
   */
  slackConfigTokens?: SlackConfigTokenResolver;
  /**
   * GitHub App manifest-flow provisioning client, used by the auto-provision
   * sub-flow under ghAuthMode=app: GET /admin/provision/github-app/complete
   * exchanges the manifest-flow code via exchangeManifestCode().
   */
  githubAppClient: AdminUIGithubAppClient;
  /** Test seam for the GitHub App check on add (default: global fetch). */
  githubFetchFn?: typeof fetch;
  appBaseUrl: string;
  /** Enable the /admin/dev-login route. Hard-blocked in production regardless of this value. */
  devAuthEnabled?: boolean;
  /**
   * Resolved self-serve config (SSP-1.3). `enabled` controls only open signup
   * (an unknown verified Google user creating an account); `contactEmail` is
   * shown on the agent-limit notices.
   */
  selfServe?: SelfServeConfig;
  /**
   * First-login account resolution (SSP-3.1), consulted by the Google callback
   * only, for a verified email with no AgentMember rows. Signup on
   * (selfServe.enabled): provisionForEmail (join, existing or create). Signup
   * off: joinForEmail (join or existing, never create); without it the
   * caller gets 403. Absent → 403.
   */
  accountOnboarding?: Pick<AccountOnboardingService, "provisionForEmail"> &
    Partial<Pick<AccountOnboardingService, "joinForEmail">>;
  /**
   * GHE-1.4: the GHE-1.3 /github-enterprise API app's `request`. Optional
   * (additive): when absent the Settings page and its nav entry are not
   * registered.
   */
  /**
   * ATP-2.3: the template service behind Settings > Templates. Optional;
   * absent → no /admin/settings/templates routes.
   */
  templateService?: Pick<
    AgentTemplateService,
    "list" | "replace" | "putItem" | "deleteItem" | "delete"
  >;
  /**
   * The secret store behind Settings > Secrets. Optional; absent → no
   * /admin/settings/secrets routes and no nav entry (also needs
   * accountServices to pick the account).
   */
  secretStore?: AdminSecretsRouteDeps["secretStore"];
  /**
   * Secrets on the agent page's Connections tab. Optional (additive); absent
   * hides the secret controls and 404s their routes.
   */
  agentSecretStore?: AgentSecretsUiStore;
  /**
   * AENV-2.4: Settings > Allowed services. Optional; absent → no
   * /admin/settings/allowed-services routes and no nav entry (also needs
   * accountServices to pick the account).
   */
  allowedServices?: Pick<
    AdminAllowedServicesRouteDeps,
    "allowlist" | "adder" | "registries"
  >;
  /**
   * SCT-3.1: Settings > Slack config token. Optional; absent → no
   * /admin/settings/slack-config-token routes and no nav entry.
   */
  slackConfigToken?: Pick<
    AdminSlackConfigTokenRouteDeps,
    "tokens" | "rotateClient" | "encryptionConfigured"
  >;
  /**
   * Cached repo names the bound user can push to, per org, for the org Install
   * picker. Cache only (no GitHub call). Optional: absent = no pre-fill.
   */
  installRepoChoices?: (
    agentId: string,
    orgs: string[],
  ) => Promise<Record<string, string[]>>;
  /**
   * Audit trail reader for GET /admin/audit-events (platform admins only).
   * Optional (additive): absent = no route and no nav entry.
   */
  auditEvents?: Pick<AuditEventReader, "list">;
  /**
   * AENV-1.5: calls the account registries/images API app. Optional
   * (additive): absent = no registry/image pages and no agent image card.
   */
  accountImagesApi?: AccountImagesApi;
  /** CFGUX-8.5: lists an account's images for the template page's image select. Optional (additive). */
  accountImageService?: Pick<AccountImageService, "list">;
  /** Latest platform release version, for the image drift flag. */
  latestPlatformVersion?: string;
  githubEnterpriseApi?: (
    path: string,
    init?: RequestInit,
  ) => Response | Promise<Response>;
  /**
   * Resolves the GitHub Apps state for an account (own App wins, else the
   * deployment-wide one, per role). Optional (additive): absent = no state.
   */
  githubAppsState?: GithubAppsStateFn;
  /**
   * GHE-2.5: the admin API app's `request` (PATCH /agents/:id).
   * Optional (additive): absent hides the GitHub username row.
   */
  agentsApi?: (
    path: string,
    init?: RequestInit,
  ) => Response | Promise<Response>;
  /** Best-effort operator push on auto-created accounts (SSP-3.3). */
  accountCreatedNotifier?: AccountCreatedNotifier;
  /**
   * Ensures an email has an AccountMember before it is added to an agent
   * (ensureAccountMember). Absent → the add route skips the step and an email
   * without a record is saved with a null memberId, the pre-fix behavior.
   */
  ensureAccountMember?: (input: {
    email: string;
    agentAccountId: string | null;
    creator?: MemberCreator;
  }) => Promise<EnsureAccountMemberResult>;
  /**
   * Account page + nav services (SSP-3.2), independent of the self-serve
   * setting; absent → no /admin/account(s) routes, no nav entry, no quota
   * notice and no Account column.
   */
  accountServices?: AdminUIDepsAccountServices;
  /**
   * IANA timezone name for date/time display in the admin UI.
   * Defaults to "America/Los_Angeles" when absent.
   */
  timezone?: string;
  /**
   * Per-user preferences store. When present (with `accountServices`), the
   * display timezone is resolved per request from the user's saved setting,
   * then the browser `tz` cookie, then `timezone`, and Settings > Preferences
   * is registered. Absent: the fixed `timezone` is used for every request.
   */
  userPrefs?: Pick<UserPrefsService, "getTimezone" | "upsertByMemberId">;
  /**
   * Extra `?error=` codes (code → message) an extension's routes redirect to
   * the agent detail page with — merged over the platform's own codes.
   */
  agentDetailErrorMessages?: Record<string, string>;
  /**
   * Chat service client for the /admin/chat routes.
   * When absent, all chat routes render in degraded mode (notice, no table/messages).
   */
  chatClient?: ChatClient;
  /**
   * Base directory the PWA shell's icon route reads committed PNGs from.
   * Injectable for tests; defaults to the committed admin/pwa-assets/icons
   * dir (see admin/src/pwa.ts's PWA_ASSETS_DIR, populated by the
   * one-time/on-demand scripts/build-pwa-icons.ts).
   */
  pwaAssetsDir?: string;
  /**
   * Optional same-origin path (e.g. "/admin/icons/icon-192.png") of a logo
   * rendered beside the toolbar wordmark. Unset = no logo; non-same-origin
   * values are ignored at render time.
   */
  headerLogoUrl?: string;
  /**
   * App version string interpolated into the service worker's cache name
   * (see admin/src/pwa.ts's buildServiceWorkerBody) so a version bump busts
   * any previously installed cache. Read once from version.txt at startup —
   * matches the "inject time via a Clock" isolation convention rather than
   * reading the file inside the route handler.
   */
  appVersion?: string;
  /**
   * Web Push (CFB-4.2). All three are set together or none: main.ts only wires
   * them when isPushEnabled() is true (public + private + subject all set), so
   * when push is not fully configured pushService is undefined, the routes 503,
   * and the toggle renders "" (page degrades to the CFB-3.2 page).
   */
  pushService?: PushService;
  /** VAPID PUBLIC key — sent to the browser (NOT a secret). "" disables the toggle. */
  vapidPublicKey?: string;
  /** Shared token the chat service presents to the push-notify webhook. */
  pushWebhookToken?: string;
  /**
   * Record of signed-out sessions; POST /admin/logout writes to it. admin-boot
   * wires it together with the root `endedSessionCheck`. Unset, sign-out only
   * clears the browser's cookie.
   */
  endedSessions?: EndedSessionStore;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const SESSION_COOKIE = "admin_session";
const OAUTH_STATE_COOKIE = "oauth_state";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
// Sliding idle timeout: every session (Google, Okta, dev-login) lives 7 days
// and is re-issued by the auth middleware once its token is older than
// SESSION_RENEW_AFTER_SECONDS, so an active user never gets signed out.
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const SESSION_RENEW_AFTER_SECONDS = 60 * 60; // 1 hour (renewal throttle)
const OAUTH_STATE_TTL_SECONDS = 600; // 10 min

// ─── Auth helpers ─────────────────────────────────────────────────────────────

async function createSessionToken(
  secret: string,
  userId: string,
  email: string,
  isAdmin: boolean,
  sid: string,
  nowSeconds?: number,
): Promise<string> {
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  return sign(
    {
      userId,
      email,
      isAdmin,
      sid,
      iat: now,
      exp: now + SESSION_TTL_SECONDS,
    },
    secret,
    "HS256",
  );
}

async function getSessionUser(
  token: string,
  secret: string,
): Promise<{
  userId: string;
  email: string;
  isAdmin: boolean;
  sid: string;
  iat: number | undefined;
} | null> {
  try {
    const payload = (await verify(token, secret, "HS256")) as Record<
      string,
      unknown
    >;
    if (
      typeof payload.userId === "string" &&
      payload.userId.length > 0 &&
      typeof payload.email === "string" &&
      payload.email.length > 0
    ) {
      return {
        userId: payload.userId,
        email: payload.email,
        isAdmin: payload.isAdmin === true,
        sid: sessionIdFor({ sid: payload.sid, email: payload.email }),
        iat: typeof payload.iat === "number" ? payload.iat : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

// ─── Auth middleware ──────────────────────────────────────────────────────────

/** Placeholder origin used only to check where a relative value resolves. */
const RETURN_TO_BASE_ORIGIN = "http://return-to.invalid";

/**
 * Accepts a `returnTo` value only when it is a same-origin relative path:
 * must start with a single "/", hold no backslash or control character (URL
 * parsers drop some of them before resolving), and resolve to the same origin.
 */
export function validateReturnTo(
  raw: string | undefined | null,
): string | undefined {
  if (!raw?.startsWith("/") || raw.startsWith("//")) return undefined;
  if (raw.includes("\\") || /\p{Cc}/u.test(raw)) return undefined;
  try {
    const resolved = new URL(raw, RETURN_TO_BASE_ORIGIN);
    return resolved.origin === RETURN_TO_BASE_ORIGIN ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** True for browser page navigations (as opposed to fetch/XHR calls). */
function isNavigationRequest(c: Context): boolean {
  if (c.req.header("Sec-Fetch-Mode") === "navigate") return true;
  return (
    c.req.method === "GET" &&
    (c.req.header("Accept") ?? "").includes("text/html")
  );
}

export interface UIAuthMiddlewareOptions {
  /** Current admin allowlist; isAdmin is re-derived from it on renewal. */
  adminAllowedEmails?: string[];
  /** Set the Secure flag on the renewed cookie (appBaseUrl is https). */
  secureCookie?: boolean;
  /** Keep the dev-login session (userId "dev") admin on renewal. */
  devAuthEnabled?: boolean;
  /** Injectable clock (epoch ms) for tests. */
  now?: () => number;
}

export function createUIAuthMiddleware(
  sessionSecret: string,
  options: UIAuthMiddlewareOptions = {},
): MiddlewareHandler<AdminUIEnv> {
  const {
    adminAllowedEmails,
    secureCookie = false,
    devAuthEnabled = false,
    now = Date.now,
  } = options;
  return async (c, next) => {
    const sessionToken = getCookie(c, SESSION_COOKIE);
    const user = sessionToken
      ? await getSessionUser(sessionToken, sessionSecret)
      : null;
    if (!user) {
      if (!isNavigationRequest(c)) {
        return c.json({ error: "signed_out" }, 401);
      }
      const url = new URL(c.req.url);
      const returnTo =
        c.req.method === "GET"
          ? validateReturnTo(url.pathname + url.search)
          : undefined;
      return c.redirect(
        returnTo
          ? `/admin/login?returnTo=${encodeURIComponent(returnTo)}`
          : "/admin/login",
        302,
      );
    }
    // Re-derived from the allow-list on every request when it was supplied.
    const isAdmin = adminAllowedEmails
      ? isAdminSession({ adminAllowedEmails, devAuthEnabled }, user)
      : user.isAdmin;
    const nowSec = Math.floor(now() / 1000);
    // Sliding renewal: only when the caller supplied the allowlist (so the
    // admin claim can be re-derived rather than copied from the old token).
    if (
      adminAllowedEmails &&
      user.iat !== undefined &&
      nowSec - user.iat > SESSION_RENEW_AFTER_SECONDS
    ) {
      const renewed = await createSessionToken(
        sessionSecret,
        user.userId,
        user.email,
        isAdmin,
        user.sid,
        nowSec,
      );
      setCookie(c, SESSION_COOKIE, renewed, {
        httpOnly: true,
        secure: secureCookie,
        sameSite: "Lax",
        maxAge: SESSION_TTL_SECONDS,
        path: "/",
      });
    }
    c.set("userEmail", user.email);
    c.set("isAdmin", isAdmin);
    return next();
  };
}

// ─── Back-link validation ───────────────────────────────────────────────────

// Shared allowlist resolver: a `from` query param is only honored as a back
// link when it matches the given same-origin pattern. Rejects protocol-relative
// (//evil.com), absolute (https://evil.com), javascript:, and any other-path
// values — those fall back to the given default so a "← X" anchor can never be
// used as an open-redirect/phishing hop off the admin domain.
export function resolveBackHref(
  fromParam: string | undefined,
  pattern: RegExp,
  fallback: string,
): string {
  if (fromParam && pattern.test(fromParam)) {
    return fromParam;
  }
  return fallback;
}

/**
 * Redirects to the agent detail page, appending the zero-members warning
 * query param when restrictSlackToMembers was just enabled on an agent with
 * no AgentMember rows. Non-blocking — the caller's save already succeeded;
 * this only decides which redirect target to use.
 */
async function redirectWithMembersWarning(
  c: Context<AdminUIEnv>,
  agentMemberService: Pick<AgentMemberService, "listByAgentId">,
  agentId: string,
  restrictSlackToMembers: boolean,
  section: AgentSection,
) {
  if (restrictSlackToMembers) {
    const members = await agentMemberService.listByAgentId(agentId);
    if (members.length === 0) {
      return c.redirect(
        agentSectionPath(agentId, section, {
          warning: "restrict_slack_no_members",
        }),
        302,
      );
    }
  }
  return c.redirect(agentSectionPath(agentId, section), 302);
}

/** How a render of the agent page differs from a plain tab view. */
interface AgentSectionView {
  /** A token just created, shown once. */
  newToken?: string;
  /** Extension card placements to render; absent renders them all. */
  cardPlacements?: readonly AgentDetailCardSection[];
}

// ─── HTML helper ──────────────────────────────────────────────────────────────

/** Renders an admin page body as an HTML Response (see createHtmlResponder). */
export type AdminHtmlResponder = (
  content: string,
  opts?: { includePwaTags?: boolean; status?: number },
) => Response;

/**
 * The admin UI's HTML response helper, shared by the platform UI and extension
 * UIs (AEP-3.2) so every admin page gets the same head tags and headers.
 */
export function createHtmlResponder(appBaseUrl: string): AdminHtmlResponder {
  // Precomputed once per app instance (not per-request): the manifest link +
  // SW-registration script, gated on appBaseUrl being https (see
  // admin/src/pwa.ts's renderPwaHeadTags — "" when the gate fails, e.g. a
  // home-lab operator on plain HTTP).
  const pwaHeadTags = renderPwaHeadTags(appBaseUrl);

  /**
   * Splices the PWA head tags in just before </head> so every rendered
   * admin page gets the manifest link + SW registration site-wide, without
   * threading appBaseUrl through every render*Page function. A no-op when
   * pwaHeadTags is "" (non-https appBaseUrl).
   */
  function injectPwaHeadTags(content: string): string {
    if (!pwaHeadTags) return content;
    return content.replace("</head>", `  ${pwaHeadTags}\n</head>`);
  }

  /**
   * `includePwaTags` defaults to true for every /admin/* page. The opt-out is
   * for an extension's unauthenticated pages outside /admin/ — the manifest's
   * scope is /admin/, and such a page must never reference /admin/ URLs.
   */
  return (content, opts) => {
    const body =
      opts?.includePwaTags === false ? content : injectPwaHeadTags(content);
    return new Response(body, {
      status: opts?.status ?? 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        // CSP is out of scope (would need unsafe-inline today and buys
        // nothing here) — these three are the low-risk, high-value headers
        // for a server-rendered admin console.
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
        "X-Frame-Options": "DENY",
      },
    });
  };
}

// ─── Agent access ─────────────────────────────────────────────────────────────

/** Case-insensitive name order, id as stable tiebreak; returns a new array. */
/**
 * Authorship for a message the signed-in person sends from the console. The
 * session carries no display name, so only the email is stored; the agent's
 * prompt prefix and the bubble fall back to it.
 */
function consoleAuthorship(userEmail: string): ChatMessageAuthorship {
  return { authorEmail: userEmail, origin: "console" };
}

function sortAgentsByName<T extends { id: string; name: string }>(
  agents: readonly T[],
): T[] {
  return [...agents].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.id.localeCompare(b.id),
  );
}

export interface CreateAgentAccessChecksOptions {
  agentService: Pick<AgentService, "listAll" | "listByIds">;
  callerScopeResolver: CallerScopeResolver;
}

/**
 * Agent access checks shared by the platform UI and extension UIs (AEP-3.2).
 * resolveAccessibleAgents: admins see the full fleet, non-admins only the
 * agents in their caller scope; both are sorted case-insensitively by name
 * (id tiebreak). assertAgentAccess: admins always, others when the agent is in scope.
 */
export function createAgentAccessChecks(deps: CreateAgentAccessChecksOptions) {
  const { agentService, callerScopeResolver } = deps;
  return {
    async resolveAccessibleAgents(
      userEmail: string,
      isAdmin: boolean,
    ): Promise<Awaited<ReturnType<AgentService["listAll"]>>> {
      if (isAdmin) {
        return sortAgentsByName(await agentService.listAll());
      }
      const scope = await callerScopeResolver(userEmail, false);
      return sortAgentsByName(
        await agentService.listByIds(
          scope.kind === "all" ? [] : scope.agentIds,
        ),
      );
    },
    async assertAgentAccess(
      agentId: string,
      userEmail: string,
      isAdmin: boolean,
    ): Promise<boolean> {
      if (isAdmin) return true;
      return scopeIncludesAgent(
        await callerScopeResolver(userEmail, false),
        agentId,
      );
    },
  };
}

// ─── App factory ──────────────────────────────────────────────────────────────

/** Marketplace a bare plugin spec resolves to (the bundled one). */
/** A shared-secret approval that no longer covers what the page showed. */
const APPROVAL_STALE =
  "what the shared secret approval covers changed since the page was loaded: review it and approve again";

const DEFAULT_PLUGIN_MARKETPLACE = "shipwright";

/**
 * ATP-2.4: parse the create form's `KEY=value` lines (blank lines and `#`
 * comments skipped). Null when a line is malformed.
 */
function parseEnvLines(raw: string | undefined): Record<string, string> | null {
  const env: Record<string, string> = {};
  for (const line of (raw ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (t === "" || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    const key = eq < 0 ? "" : t.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;
    env[key] = t.slice(eq + 1).trim();
  }
  return env;
}

/**
 * Validate a plugin install spec and return its canonical
 * "<plugin>@<marketplace>" form. Throws UnprocessableEntityError if malformed.
 */
function normalizePluginSpec(spec: string): string {
  if (!/^[^\s@]+(@[^\s@]+)?$/.test(spec)) {
    throw new UnprocessableEntityError(
      "plugin must be <plugin>@<marketplace> or a bare plugin name",
    );
  }
  return spec.includes("@") ? spec : `${spec}@${DEFAULT_PLUGIN_MARKETPLACE}`;
}

/** Account selected in the navbar: ?account= / ?accountId= > cookie > all. */
function selectedAdminAccountId(
  c: Context<AdminUIEnv>,
  accounts: readonly { id: string }[],
  cookieName: string | undefined,
): string | undefined {
  return resolveAdminAccountId({
    accounts,
    account: c.req.query("account"),
    accountId: c.req.query("accountId"),
    cookie: cookieName ? getCookie(c, cookieName) : undefined,
  });
}

export function createAdminUIApp(deps: AdminUIDeps): Hono<AdminUIEnv> {
  const {
    prisma,
    agentEnvService,
    agentCronJobService,
    agentToolService,
    agentTokenService,
    agentPluginService,
    agentMarketplaceService,
    agentMcpServerService,
    agentCredentialRouteService: agentCredentialRouteServiceDep,
    agentRuntimeCredentialService,
    mcpServerAuthorizer,
    mcpOAuthConnectService,
    mcpOAuthStore,
    agentMemberService,
    agentService,
    provisioner,
    selfServe,
    accountService,
    accountOnboarding,
    accountCreatedNotifier,
    ensureAccountMember,
    accountServices,
    githubEnterpriseApi,
    accountImagesApi,
    accountImageService,
    latestPlatformVersion,
    installRepoChoices,
    templateService,
    allowedServices,
    slackConfigToken,
    templateReconcile,
    toolsTokenService,
    agentsApi,
    specialtyRegistry = new SpecialtyTypes(),
    specialtyDefaults,
    callerScopeResolver = memberOnlyCallerScopeResolver(agentMemberService),
    serviceIntegrations,
    chatService,
    slack,
    decrypt,
    sessionSecret,
    googleClient,
    googleClientId,
    googleClientSecret,
    oktaClient,
    oktaClientId = "",
    oktaClientSecret = "",
    oktaIssuer = "",
    oidcKeyCache = new OidcKeyCache(),
    googleKeySource = defaultGoogleKeySource,
    oktaKeySource = oktaIssuer
      ? makeOktaKeySource(oktaIssuer, oidcKeyCache)
      : undefined,
    adminAllowedEmails,
    slackClient,
    githubAppClient,
    appBaseUrl,
    devAuthEnabled = false,
    timezone: deploymentTimezone,
    chatClient,
    pwaAssetsDir = PWA_ASSETS_DIR,
    appVersion = "0.0.0",
    pushService,
    vapidPublicKey = "",
    pushWebhookToken,
    endedSessions,
  } = deps;

  // admin-boot passes the full service; the exported dep type only requires `list`,
  // so the write methods are read as optional here to keep that type unchanged.
  const agentCredentialRouteService = agentCredentialRouteServiceDep as
    | (Pick<AgentCredentialRouteService, "list"> &
        Partial<
          Pick<
            AgentCredentialRouteService,
            | "create"
            | "update"
            | "delete"
            | "secretRouteAvailability"
            | "googleServiceAccountsEnabled"
            | "isGoogleServiceAccountAllowed"
          >
        >)
    | undefined;
  const agentSecretStore = deps.agentSecretStore;
  // Read as optional so the exported dep type stays unchanged.
  const mcpSecretAvailability = agentMcpServerService as
    | Partial<Pick<AgentMcpServerService, "secretServerAvailability">>
    | undefined;

  // Push is enabled only when the service was constructed (VAPID fully set) AND
  // a public key is available for the browser. A single derived flag so the
  // toggle-render gate and the route-503 gate can't drift.
  const pushEnabled = Boolean(pushService && vapidPublicKey);

  // Fixed display timezone for requests the per-request resolver does not
  // cover (and the deployment default it falls back to).
  const timezone = deploymentTimezone ?? DEFAULT_TIMEZONE;

  const app = new Hono<AdminUIEnv>();

  const secureCookie = appBaseUrl.startsWith("https://");

  const requireAuth = createUIAuthMiddleware(sessionSecret, {
    adminAllowedEmails,
    secureCookie,
    devAuthEnabled,
  });

  const accountNavEnabled = accountServices !== undefined;
  const preferencesEnabled = Boolean(deps.userPrefs && accountServices);
  const resolveRequestTimezone = createTimezoneResolver({
    ...(deps.userPrefs ? { userPrefs: deps.userPrefs } : {}),
    ...(accountServices ? { members: accountServices.members } : {}),
    deployment: timezone,
  });

  const settingsNav = buildSettingsNav({
    githubEnterprise: Boolean(githubEnterpriseApi),
    images: Boolean(accountImagesApi && accountServices),
    templates: Boolean(templateService),
    secrets: Boolean(deps.secretStore && accountServices),
    allowedServices: Boolean(allowedServices && accountServices),
    auditEvents: Boolean(deps.auditEvents),
    slackConfigToken: Boolean(slackConfigToken),
    accounts: accountNavEnabled,
    preferences: preferencesEnabled,
    extraItems: deps.settingsNavItems ?? [],
    help: deps.pageHelp?.("settings"),
  });

  // Expose the viewer-resolved nav to every /admin/* handler registered after
  // this point, including extension adminUiRoutes (mounted after this app).
  // Viewer role for the nav: admin, else the AccountMember.role, else null.
  const resolveNavRole = async (
    email: string,
    isAdmin: boolean,
  ): Promise<ViewerRole | null> => {
    if (isAdmin) return "admin";
    if (!accountServices) return null;
    const me = await accountServices.members
      .getByEmail(email)
      .catch(() => null);
    return me?.role === "owner" || me?.role === "member" ? me.role : null;
  };

  app.use("/admin/*", async (c, next) => {
    let nav = settingsNav;
    const token = getCookie(c, SESSION_COOKIE);
    const user = token ? await getSessionUser(token, sessionSecret) : null;
    if (user) {
      const role = await resolveNavRole(user.email, user.isAdmin === true);
      nav = filterSettingsNavForRole(settingsNav, role);
      if (accountServices) {
        const account = await accountServices.accounts
          .getByMemberEmail(user.email)
          .catch(() => null);
        if (!account) nav = withoutAccountItem(nav);
      }
    }
    c.set(SETTINGS_NAV_CONTEXT_KEY, nav);
    await next();
  });

  // Per-request display timezone: the user's saved setting, then the tz
  // cookie, then the deployment default. Only when preferences are wired;
  // otherwise handlers fall back to the fixed timezone.
  if (preferencesEnabled) {
    app.use("/admin/*", async (c, next) => {
      const token = getCookie(c, SESSION_COOKIE);
      const user = token ? await getSessionUser(token, sessionSecret) : null;
      c.set(
        "timezone",
        await resolveRequestTimezone({
          email: user?.email,
          cookie: getCookie(c, TIMEZONE_COOKIE),
        }),
      );
      await next();
    });
  }
  const tzOf = (c: Context<AdminUIEnv>): string => c.var.timezone ?? timezone;

  if (deps.headerLogoUrl) {
    const logoUrl = deps.headerLogoUrl;
    app.use("/admin/*", (_c, next) => runWithHeaderLogo(logoUrl, () => next()));
  }

  // GHE-1.4: per-request toolbar audience; TOOLBAR_NAV_ITEMS decides visibility.
  if (
    githubEnterpriseApi ||
    accountImagesApi ||
    templateService ||
    slackConfigToken ||
    deps.auditEvents ||
    accountNavEnabled ||
    preferencesEnabled ||
    deps.toolbarSlot
  ) {
    app.use("/admin/*", async (c, next) => {
      const token = getCookie(c, SESSION_COOKIE);
      const user = token ? await getSessionUser(token, sessionSecret) : null;
      const isAdmin = user?.isAdmin === true;
      let hasAccount = false; // member with an account keeps Settings (SGL-2.2)
      if (user && !isAdmin && accountServices) {
        try {
          hasAccount =
            (await accountServices.accounts.getByMemberEmail(user.email)) !==
            null;
        } catch {
          // nav is cosmetic — never fail the page over the lookup
        }
      }
      // Account members (SGL-2.2) get the `admin` audience: the manifest lists
      // Settings admin-only, and members with an account keep it.
      let slotHtml: string | undefined;
      if (user && deps.toolbarSlot) {
        try {
          slotHtml = await deps.toolbarSlot({ email: user.email, isAdmin });
        } catch (err) {
          // cosmetic — never fail the page over the slot
          console.error("[admin-ui] toolbarSlot failed:", err);
        }
      }
      return runWithToolbarAudience(
        isAdmin || hasAccount ? "admin" : "member",
        () => next(),
        slotHtml,
      );
    });
  }

  // Extracted Slack app-manifest-creation/OAuth/app-token orchestration
  // (UAP-1.1) — shared by the legacy /admin/provision/* wizard's Slack
  // branch and the new per-agent /admin/agents/:id/connect-slack routes so
  // both reach the same outcome via the same code path.
  const slackProvisioningService = new SlackProvisioningService({
    slackClient,
    agentService,
    agentEnvService,
    agentCronJobService,
    sessionSecret,
    appBaseUrl,
    secretEnvVars: new Set(allSecretEnvVars()),
    ...(deps.slackConfigTokens
      ? { slackConfigTokens: deps.slackConfigTokens }
      : {}),
    ...(agentRuntimeCredentialService
      ? { runtimeCredentials: agentRuntimeCredentialService }
      : {}),
    ...(deps.agentSlackAppService
      ? { slackApps: deps.agentSlackAppService }
      : {}),
  });

  // Names in the runtime credential record (no values), for connect signals.
  // Best effort: an unreadable record reads as empty.
  const runtimeCredentialNames = async (agentId: string): Promise<string[]> => {
    if (!agentRuntimeCredentialService) return [];
    try {
      return await agentRuntimeCredentialService.names(agentId);
    } catch {
      return [];
    }
  };

  // Extracted GitHub App manifest-flow/PAT provisioning orchestration
  // (UAP-1.2) — shared by the legacy /admin/provision/* wizard's GitHub
  // branches (+ github-app/complete + github-app/installed) and the new
  // per-agent /admin/agents/:id/connect-github routes so both reach the same
  // outcome via the same code path.
  const githubProvisioningService = new GithubProvisioningService({
    githubAppClient,
    agentService,
    agentEnvService,
    agentRuntimeCredentialService,
    // Both decide whether a connected PAT still needs an env copy.
    agentCredentialRouteService,
    ...(accountImageService
      ? {
          readImageBaseVersion: async ({ accountId, imageId }) =>
            (await accountImageService.list(accountId)).find(
              (image) => image.id === imageId,
            )?.platformBaseVersion ?? null,
        }
      : {}),
    agentGitHubAppService: deps.agentGitHubAppService,
    agentMarketplaceService,
    fetchFn: deps.githubFetchFn,
    agentCronJobService,
    sessionSecret,
    appBaseUrl,
    secretEnvVars: new Set(allSecretEnvVars()),
    // Called lazily: nothing on the reconcile service runs while routes are built.
    ...(templateReconcile?.resolveProvisioningSettings
      ? {
          resolveProvisioningSettings: async (scope: {
            accountId: string | null;
            specialty: string;
          }) =>
            (await templateReconcile.resolveProvisioningSettings?.(scope)) ??
            {},
        }
      : {}),
  });

  /**
   * The agent's primary GitHub App from the table, for pages that branch on
   * "has an App". Null when the agent has none or the read fails (best effort).
   */
  const primaryGithubApp = async (agentId: string) => {
    try {
      return (await deps.agentGitHubAppService.getPrimary(agentId)) ?? null;
    } catch (err) {
      console.error("[admin-ui] could not read the agent's GitHub App:", err);
      return null;
    }
  };

  const html = createHtmlResponder(appBaseUrl);

  // ─── Credential route mutations ───────────────────────────────────────────
  // Custom routes only, literal credentials only. The secret is read from the
  // form, handed to the service and never logged, echoed or put in a redirect:
  // errors carry only service messages, which name fields and never values.
  // Generated platform routes have no stored row, so update/delete answer 404.

  const routesBack = (agentId: string, error?: string) =>
    agentSectionPath(
      agentId,
      "connections",
      error ? { routeError: error } : undefined,
    );

  async function credentialRouteRoute(
    c: Context<AdminUIEnv>,
    run: (
      agentId: string,
      service: NonNullable<typeof agentCredentialRouteService>,
      form: FormData,
    ) => Promise<void>,
  ): Promise<Response> {
    const agentId = c.req.param("id") ?? "";
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const service = agentCredentialRouteService;
    if (!service?.create || !service.update || !service.delete) {
      return new Response("Not found", { status: 404 });
    }
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.redirect(routesBack(agentId), 302);
    }
    try {
      await run(agentId, service, form);
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return new Response(err.message, { status: 403 });
      }
      if (
        err instanceof UnprocessableEntityError ||
        err instanceof ConflictError ||
        err instanceof NotFoundError ||
        // No encryption key: a secret cannot be saved.
        (err instanceof ApiError && err.statusCode === 503)
      ) {
        return c.redirect(routesBack(agentId, err.message), 302);
      }
      throw err;
    }
    return c.redirect(routesBack(agentId), 302);
  }

  /** The npm fields a route form posted; blank means the public registry. */
  const npmRouteInput = (f: ReturnType<typeof readCredentialRouteForm>) => ({
    scopes: f.scopes ?? [],
    publicUpstream: f.publicUpstream ?? null,
  });

  // The Credential routes card's data: routes with availability (never a
  // value).
  async function credentialRoutesView(
    service: NonNullable<typeof agentCredentialRouteService>,
    agentId: string,
    envResult: { env: Record<string, unknown> },
    hasGithubApp: boolean,
    runtimeNames: readonly string[] = [],
  ): Promise<{
    credentialRoutes: ReturnType<typeof toCredentialRouteItem>[];
  }> {
    const input = {
      envKeys: new Set(Object.keys(envResult.env)),
      runtimeCredentialNames: new Set(runtimeNames),
      hasGithubApp,
      availableSecretRouteIds:
        (await service.secretRouteAvailability?.(agentId)) ?? new Set(),
      googleServiceAccountAllowed: (email: string) =>
        service.isGoogleServiceAccountAllowed?.(email) === true,
    };
    const routes = (await service.list(agentId)).map((v) =>
      toCredentialRouteItem(v, input),
    );
    return { credentialRoutes: routes };
  }

  // ─── Login / OAuth / Logout ───────────────────────────────────────────────

  /**
   * Best-effort: an allowlisted platform admin signs in with an AccountMember
   * record (role member; admin powers come from the allowlist), so push
   * subscriptions and other member-keyed rows attach to them. Never blocks
   * sign-in: no/ambiguous account or any error is logged and ignored (the
   * ensure operation runs in one transaction, so a failure writes nothing).
   */
  async function ensureAdminMemberRecord(email: string): Promise<void> {
    if (!ensureAccountMember) return;
    try {
      const ensured = await ensureAccountMember({
        email: email.toLowerCase(),
        agentAccountId: null,
        creator: { platformAdmin: true, ownerOfAccountId: null },
      });
      if (!ensured.ok) {
        console.warn(
          `[admin] sign-in: no account member created for admin (${ensured.code})`,
        );
      }
    } catch (err) {
      console.error(
        "[admin] sign-in: ensuring admin account member failed",
        err,
      );
    }
  }

  /**
   * Shared post-authentication step for every OAuth provider (Google, Okta):
   * checks the verified-email + admin-allowlist/AgentMember-fallback rules,
   * mints the session JWT, sets the session cookie, and redirects to
   * `returnTo` (or the default landing page). Each provider's callback route
   * normalizes its own userinfo shape into this common `{sub, email,
   * email_verified}` input before calling in — callers never see a
   * provider-specific type here.
   *
   * Returns a Response in every case (a redirect or a 403), matching each
   * inline early-return the Google callback used before this was extracted.
   */
  async function completeLogin(
    // biome-ignore lint/suspicious/noExplicitAny: matches each OAuth callback route's own path-string literal type; the path itself is irrelevant here.
    c: Context<AdminUIEnv, any>,
    userInfo: { sub: string; email?: string; email_verified?: boolean },
    returnTo: string | undefined,
    opts: { accountSignIn?: boolean } = {},
  ): Promise<Response> {
    if (!userInfo.email) {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    if (!userInfo.email_verified) {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    // Check admin allowlist first, then fall back to member access
    const isAdmin = isAdminSession(
      { adminAllowedEmails },
      { userId: "", email: userInfo.email },
    );

    if (isAdmin) {
      await ensureAdminMemberRecord(userInfo.email);
    } else {
      const memberships = await agentMemberService.listByEmail(
        userInfo.email.toLowerCase(),
      );
      if (memberships.length === 0) {
        // SSP-3.1: a verified Google email with no AgentMember rows signs in
        // through its account: an existing membership, else a pending invite,
        // else (signup on only) a new account. Okta keeps the existing 403.
        const onboarding = opts.accountSignIn ? accountOnboarding : undefined;
        const resolveAccount =
          selfServe?.enabled === true
            ? onboarding?.provisionForEmail.bind(onboarding)
            : onboarding?.joinForEmail?.bind(onboarding);
        if (!resolveAccount) {
          return new Response("Forbidden", { status: 403 });
        }
        const email = userInfo.email.toLowerCase();
        let result: Awaited<ReturnType<typeof resolveAccount>>;
        try {
          result = await resolveAccount(email);
        } catch (err) {
          console.error("[admin] account sign-in resolution failed", err);
          return c.redirect("/admin/login?error=server_error", 302);
        }
        if (!result) return new Response("Forbidden", { status: 403 });
        if (result.kind !== "existing") {
          console.log(
            JSON.stringify({
              event: `account_${result.kind}`,
              accountId: result.accountId,
              emailDomain: email.slice(email.lastIndexOf("@") + 1),
            }),
          );
        }
        // Only a brand-new account notifies; invite-joins do not.
        if (result.kind === "created") {
          fireAccountCreatedNotification(accountCreatedNotifier, {
            accountId: result.accountId,
            emailDomain: email.slice(email.lastIndexOf("@") + 1),
          });
        }
      }
    }

    // Create session
    const token = await createSessionToken(
      sessionSecret,
      userInfo.sub,
      userInfo.email,
      isAdmin,
      newSessionId(),
    );
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: appBaseUrl.startsWith("https://"),
      sameSite: "Lax",
      maxAge: SESSION_TTL_SECONDS,
      path: "/",
    });
    // Redirect to returnTo if it's a valid same-origin relative path, otherwise default.
    const destination = validateReturnTo(returnTo) ?? "/admin/agents";
    return c.redirect(destination, 302);
  }

  /**
   * Shared OAuth-start step for every provider (Google, Okta): mints a CSRF
   * value, a PKCE code verifier + S256 challenge and a separate OIDC nonce,
   * validates `returnTo` as a same-origin relative path (dropping
   * malformed/absolute values), and stores the CSRF value, verifier, OIDC
   * nonce and returnTo in the oauth_state cookie.
   */
  function beginOAuthFlow(
    // biome-ignore lint/suspicious/noExplicitAny: matches each OAuth start route's own path-string literal type; the path itself is irrelevant here.
    c: Context<AdminUIEnv, any>,
  ): {
    nonce: string;
    returnTo: string | undefined;
    codeChallenge: string;
    oidcNonce: string;
  } {
    const nonce = crypto.randomUUID();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = deriveCodeChallenge(codeVerifier);
    const oidcNonce = generateOidcNonce();

    const rawReturnTo = c.req.query("returnTo");
    const returnTo = validateReturnTo(rawReturnTo);

    const payload: OAuthStatePayload = {
      nonce,
      codeVerifier,
      oidcNonce,
      returnTo,
    };
    setCookie(c, OAUTH_STATE_COOKIE, JSON.stringify(payload), {
      httpOnly: true,
      secure: secureCookie,
      sameSite: "Lax",
      maxAge: OAUTH_STATE_TTL_SECONDS,
      path: "/admin/auth",
    });

    return { nonce, returnTo, codeChallenge, oidcNonce };
  }

  /**
   * Shared OAuth-callback CSRF check for every provider: reads + clears the
   * oauth_state cookie, and confirms its CSRF value matches the `state` query
   * param. Returns the carried `returnTo`, PKCE verifier and OIDC nonce on
   * success, or `null` if the cookie is missing/malformed/lacks the verifier
   * or nonce (login started before PKCE) or the CSRF value doesn't match.
   */
  function validateOAuthState(
    // biome-ignore lint/suspicious/noExplicitAny: matches each OAuth callback route's own path-string literal type; the path itself is irrelevant here.
    c: Context<AdminUIEnv, any>,
    state: string | undefined,
  ): {
    returnTo: string | undefined;
    codeVerifier: string;
    oidcNonce: string;
  } | null {
    const storedStateCookie = getCookie(c, OAUTH_STATE_COOKIE);
    deleteCookie(c, OAUTH_STATE_COOKIE, {
      path: "/admin/auth",
      secure: secureCookie,
    });

    const stored = parseOAuthStateCookie(storedStateCookie);
    if (!stored || !state || stored.nonce !== state) {
      return null;
    }
    return {
      returnTo: stored.returnTo,
      codeVerifier: stored.codeVerifier,
      oidcNonce: stored.oidcNonce,
    };
  }

  /**
   * Validates the ID token returned by a login code exchange. Returns the
   * verified `sub`, or null (after logging a token-free reason) when the token
   * is missing or fails validation. Never logs the token or any claim value.
   */
  async function verifyLoginIdToken(
    provider: "google" | "okta",
    idToken: string | undefined,
    params: {
      clientId: string;
      issuers: readonly string[];
      keySource: OidcKeySource | undefined;
      expectedNonce: string;
    },
  ): Promise<string | null> {
    if (!idToken || !params.keySource) {
      console.warn(`[admin-ui] OIDC login rejected (${provider}): no ID token`);
      return null;
    }
    try {
      const claims = await validateIdToken({
        token: idToken,
        issuers: params.issuers,
        clientId: params.clientId,
        expectedNonce: params.expectedNonce,
        keySource: params.keySource,
        keyCache: oidcKeyCache,
      });
      return claims.sub;
    } catch (err) {
      const reason =
        err instanceof OidcIdTokenError ? err.message : "validation error";
      console.warn(`[admin-ui] OIDC login rejected (${provider}): ${reason}`);
      return null;
    }
  }

  // ─── PWA shell (manifest, service worker, icons, offline page) ───────────
  //
  // Deliberately unauthenticated (no requireAuth) — this is required, not a
  // shortcut. Browsers fetch the manifest and service worker with
  // credentials:omit, so gating either behind the session cookie would 302
  // to /admin/login and silently break install. Neither route leaks
  // secrets: the manifest is static config, and the SW's own caching
  // predicate (admin/src/pwa.ts) refuses every authenticated document/JSON
  // route by construction.

  app.get("/admin/manifest.webmanifest", (c) => {
    // PWA-1.1: renderPwaHeadTags rewrites the manifest link's href with
    // ?start=<current pathname> on every page, so "Add to Home Screen"
    // installs a shortcut back into whichever page the user was on.
    // sanitizeStartUrl always returns a safe value (defaulting to
    // /admin/chat), so this is safe to call unconditionally even when the
    // query param is absent, malformed, or malicious.
    const startUrl = sanitizeStartUrl(c.req.query("start"));
    return c.json(buildManifest(startUrl), 200, {
      "Content-Type": "application/manifest+json",
    });
  });

  app.get("/admin/sw.js", (_c) => {
    const body = buildServiceWorkerBody(appVersion, getPrecacheList());
    return new Response(body, {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        // A cached service worker is unupdatable — browsers must always
        // revalidate this file so a version bump's new cache name (and any
        // precache-list change) actually takes effect.
        "Cache-Control": "no-cache",
      },
    });
  });

  app.get("/admin/offline.html", (_c) => {
    return new Response(buildOfflinePageHtml(), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  });

  const PWA_ICON_FILENAMES = new Set(PWA_ICONS.map((icon) => icon.filename));

  app.get("/admin/icons/:filename", async (c) => {
    const filename = c.req.param("filename");
    if (!PWA_ICON_FILENAMES.has(filename)) {
      return c.json({ error: "Not found" }, 404);
    }
    try {
      const body = await Bun.file(
        join(pwaAssetsDir, "icons", filename),
      ).arrayBuffer();
      return new Response(body, {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400",
        },
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: "Not found" }, 404);
      }
      console.error("[admin-ui]", `PWA icon read error [${filename}]:`, err);
      return c.json({ error: "Internal server error" }, 500);
    }
  });

  // Cheap signed-in probe for client JS (a 401 {error:"signed_out"} from
  // requireAuth means the session is gone).
  app.get("/admin/session.json", requireAuth, (c) =>
    c.json({ signedIn: true }),
  );

  app.get("/admin/login", (c) => {
    const error = c.req.query("error") ?? undefined;
    const returnTo = c.req.query("returnTo") ?? undefined;
    const googleEnabled = Boolean(googleClientId && googleClientSecret);
    const oktaEnabled = Boolean(oktaClientId && oktaIssuer && oktaClient);
    return html(
      renderLoginPage({ error, returnTo, googleEnabled, oktaEnabled }),
    );
  });

  app.get("/admin/auth/google", (c) => {
    if (!googleClientId) {
      return c.redirect("/admin/login?error=server_error", 302);
    }

    const { nonce, codeChallenge, oidcNonce } = beginOAuthFlow(c);

    const params = new URLSearchParams({
      client_id: googleClientId,
      redirect_uri: `${appBaseUrl}/admin/auth/callback`,
      response_type: "code",
      scope: "openid profile email",
      state: nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      nonce: oidcNonce,
      prompt: "select_account",
    });

    return c.redirect(`${GOOGLE_AUTH_URL}?${params.toString()}`, 302);
  });

  app.get("/admin/auth/callback", async (c) => {
    const { code, state, error: googleError } = c.req.query();

    // Google returned an error (e.g. access_denied)
    if (googleError) {
      const slug =
        googleError === "access_denied" ? "access_denied" : "auth_failed";
      return c.redirect(`/admin/login?error=${slug}`, 302);
    }

    // CSRF: validate state nonce. The oauth_state cookie is JSON: {nonce, codeVerifier, oidcNonce, returnTo?}.
    const validated = validateOAuthState(c, state);
    if (!validated) {
      return c.redirect("/admin/login?error=invalid_state", 302);
    }
    const { returnTo, codeVerifier, oidcNonce } = validated;

    if (!googleClientId || !googleClientSecret) {
      return c.redirect("/admin/login?error=server_error", 302);
    }

    if (!code) {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    // Exchange authorization code for tokens
    let accessToken: string;
    let idToken: string | undefined;
    try {
      const tokens = await googleClient.exchangeCode({
        code,
        clientId: googleClientId,
        clientSecret: googleClientSecret,
        redirectUri: `${appBaseUrl}/admin/auth/callback`,
        codeVerifier,
      });
      accessToken = tokens.accessToken;
      idToken = tokens.idToken;
    } catch {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    const idTokenSub = await verifyLoginIdToken("google", idToken, {
      clientId: googleClientId,
      issuers: GOOGLE_ISSUERS,
      keySource: googleKeySource,
      expectedNonce: oidcNonce,
    });
    if (!idTokenSub) {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    // Fetch user info from Google
    let userInfo: {
      sub: string;
      email?: string;
      email_verified?: boolean;
      name: string;
    };
    try {
      userInfo = await googleClient.getUserInfo(accessToken);
    } catch {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }
    if (userInfo.sub !== idTokenSub) {
      console.warn(
        "[admin-ui] OIDC login rejected (google): userinfo subject does not match ID token",
      );
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    return completeLogin(c, userInfo, returnTo, { accountSignIn: true });
  });

  app.get("/admin/auth/okta", (c) => {
    if (!oktaClientId || !oktaIssuer || !oktaClient) {
      return c.redirect("/admin/login?error=server_error", 302);
    }

    const { nonce, codeChallenge, oidcNonce } = beginOAuthFlow(c);

    const authUrl = oktaClient.getAuthorizationUrl({
      clientId: oktaClientId,
      redirectUri: `${appBaseUrl}/admin/auth/okta/callback`,
      state: nonce,
      scope: "openid profile email",
      codeChallenge,
      nonce: oidcNonce,
    });

    return c.redirect(authUrl, 302);
  });

  app.get("/admin/auth/okta/callback", async (c) => {
    const { code, state, error: oktaError } = c.req.query();

    // Okta returned an error (e.g. access_denied)
    if (oktaError) {
      const slug =
        oktaError === "access_denied" ? "access_denied" : "auth_failed";
      return c.redirect(`/admin/login?error=${slug}`, 302);
    }

    // CSRF: validate state nonce. The oauth_state cookie is JSON: {nonce, codeVerifier, oidcNonce, returnTo?}.
    const validated = validateOAuthState(c, state);
    if (!validated) {
      return c.redirect("/admin/login?error=invalid_state", 302);
    }
    const { returnTo, codeVerifier, oidcNonce } = validated;

    if (!oktaClientId || !oktaClientSecret || !oktaIssuer || !oktaClient) {
      return c.redirect("/admin/login?error=server_error", 302);
    }

    if (!code) {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    // Exchange authorization code for tokens
    let accessToken: string;
    let idToken: string | undefined;
    try {
      const tokens = await oktaClient.exchangeCode({
        code,
        clientId: oktaClientId,
        clientSecret: oktaClientSecret,
        redirectUri: `${appBaseUrl}/admin/auth/okta/callback`,
        codeVerifier,
      });
      accessToken = tokens.accessToken;
      idToken = tokens.idToken;
    } catch {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    const idTokenSub = await verifyLoginIdToken("okta", idToken, {
      clientId: oktaClientId,
      issuers: [oktaIssuer],
      keySource: oktaKeySource,
      expectedNonce: oidcNonce,
    });
    if (!idTokenSub) {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    // Fetch user info from Okta
    let userInfo: {
      sub: string;
      email?: string;
      email_verified?: boolean;
      name: string;
      picture?: string;
    };
    try {
      userInfo = await oktaClient.getUserInfo(accessToken);
    } catch {
      return c.redirect("/admin/login?error=auth_failed", 302);
    }
    if (userInfo.sub !== idTokenSub) {
      console.warn(
        "[admin-ui] OIDC login rejected (okta): userinfo subject does not match ID token",
      );
      return c.redirect("/admin/login?error=auth_failed", 302);
    }

    return completeLogin(c, userInfo, returnTo);
  });

  app.post("/admin/logout", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const user = token ? await getSessionUser(token, sessionSecret) : null;
    if (endedSessions && user) {
      try {
        await endedSessions.end(
          user.sid,
          new Date(Date.now() + ENDED_SESSION_RETENTION_MS),
        );
      } catch (err) {
        // Keep the cookie so the person can try signing out again.
        console.error(`[admin-ui] sign-out failed: ${errorMessage(err)}`);
        return c.json({ error: "sign_out_unavailable" }, 503);
      }
    }
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.redirect("/admin/login", 302);
  });

  // ─── Dev auto-login (non-prod only) ──────────────────────────────────────

  app.get("/admin/dev-login", async (c) => {
    // Hard-blocked: devAuthEnabled must be true AND we must not be in production.
    // The devAuthEnabled flag is pre-computed from isDevAuthAllowed() at startup;
    // this route simply trusts the injected value.
    if (!devAuthEnabled) {
      return new Response("Not Found", { status: 404 });
    }
    const token = await createSessionToken(
      sessionSecret,
      "dev",
      "dev@localhost",
      true,
      newSessionId(),
    );
    await ensureAdminMemberRecord("dev@localhost");
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: appBaseUrl.startsWith("https://"),
      sameSite: "Lax",
      maxAge: SESSION_TTL_SECONDS,
      path: "/",
    });
    return c.redirect("/admin/agents", 302);
  });

  // ─── Agents list ──────────────────────────────────────────────────────────

  // Access-scoping for the agents list (and extension views via the same
  // createAgentAccessChecks helper).
  const { resolveAccessibleAgents, assertAgentAccess } =
    createAgentAccessChecks({ agentService, callerScopeResolver });

  app.get("/admin/agents", requireAuth, async (c) => {
    const agents = await resolveAccessibleAgents(
      c.var.userEmail,
      c.var.isAdmin,
    );
    const successMsg =
      c.req.query("success") === "deleted" ? "Agent deleted." : undefined;
    // Surfaced by POST /admin/agents/:id/delete after a successful
    // deleteAgentFully() call — operator-facing reminders that would
    // otherwise be silently dropped on the redirect to this list.
    const manualStepsRaw = c.req.query("manualSteps");
    let manualSteps: ManualStep[] | undefined;
    if (manualStepsRaw) {
      try {
        const parsed = JSON.parse(manualStepsRaw);
        if (Array.isArray(parsed)) manualSteps = parsed;
      } catch {
        // malformed/tampered query param — render without the panel
      }
    }
    // Create CTA (task 2.6): platform admins always; owners only while the
    // account's agent count is below maxAgents (same rule as the create
    // route's checkAccountQuota); members never. An owner at the limit sees
    // the limit notice instead of a button.
    let canCreate = c.var.isAdmin;
    let atLimit = false;
    if (!c.var.isAdmin) {
      const scope = await callerScopeResolver(c.var.userEmail, false);
      canCreate = canCreateAgent(scope);
      if (canCreate && accountServices && scope.kind === "scoped") {
        const account = scope.accountId
          ? await accountServices.accounts.getWithCounts(scope.accountId)
          : null;
        if (account && account.agentCount >= account.maxAgents) {
          atLimit = true;
          canCreate = false;
        }
      }
    }
    // SSP-5.2: admins get an Account column.
    let accountNames: Map<string, string> | undefined;
    let visibleAgents = agents;
    if (c.var.isAdmin && accountServices) {
      const accountList = await accountServices.accounts.listWithCounts();
      accountNames = new Map(accountList.map((a) => [a.id, a.name]));
      const selected = selectedAdminAccountId(
        c,
        accountList,
        deps.accountCookieName,
      );
      if (selected) {
        visibleAgents = agents.filter((a) => a.accountId === selected);
      }
    }
    return html(
      renderAgentsPage(visibleAgents, c.var.userEmail, c.var.isAdmin, tzOf(c), {
        accountNames,
        queueActivityLinks: deps.queueActivityLinks,
        successMsg,
        manualSteps,
        canCreateAgent: canCreate,
        zeroQuotaNotice: atLimit ? renderZeroQuotaNotice() : undefined,
      }),
    );
  });

  // ─── Agent detail ─────────────────────────────────────────────────────────

  /**
   * Agent configuration (settings, members, credentials, tools, crons, tokens)
   * is open to platform admins, the owner of the agent's own account, and
   * members of that agent (scopeCanConfigureAgent). Destructive administration
   * (delete) stays with admins and owners: see assertCanAdministerAgent.
   */
  async function assertCanManageAgent(
    agentId: string,
    userEmail: string,
    isAdmin: boolean,
  ): Promise<boolean> {
    if (isAdmin) return true;
    const [scope, agent] = await Promise.all([
      callerScopeResolver(userEmail, false),
      agentService.getDetail(agentId),
    ]);
    return scopeCanConfigureAgent(scope, agentId, agent?.accountId);
  }

  /** Delete-level administration: platform admins and the account owner only. */
  async function assertCanAdministerAgent(
    agentId: string,
    userEmail: string,
    isAdmin: boolean,
  ): Promise<boolean> {
    if (isAdmin) return true;
    const [scope, agent] = await Promise.all([
      callerScopeResolver(userEmail, false),
      agentService.getDetail(agentId),
    ]);
    return scopeCanAdministerAgent(scope, agent?.accountId);
  }

  /**
   * Whether the caller may use and attach the agent's account secrets:
   * platform admins and the account owner. Members may not.
   */
  async function accountSecretAccess(
    c: Context<AdminUIEnv>,
    agentId: string,
  ): Promise<{ accountId: string | null; allowed: boolean }> {
    const accountId =
      (await agentService.getDetail(agentId))?.accountId ?? null;
    const allowed =
      c.var.isAdmin === true ||
      scopeCanConfigureAccount(
        await callerScopeResolver(c.var.userEmail, false),
        accountId ?? undefined,
      );
    return { accountId, allowed };
  }

  // What the Connections tab and the needs-setup list know about the agent's
  // secrets: names and flags only.
  async function agentSecretsView(
    store: AgentSecretsUiStore,
    agentId: string,
    accountId: string | null,
    mayUseAccountSecrets: boolean,
  ): Promise<AgentSecretsView> {
    const [effective, all, approved] = await Promise.all([
      store.listEffectiveSecrets(agentId),
      mayUseAccountSecrets && accountId
        ? store.listAccountSecrets(accountId)
        : Promise.resolve([]),
      mcpSecretAvailability?.secretServerAvailability?.(agentId),
    ]);
    const attached = new Set(
      effective.filter((s) => s.via === "agent").map((s) => s.secretId),
    );
    return {
      effective,
      mayUseAccountSecrets,
      accountId,
      accountSecrets: all
        .filter((s) => !attached.has(s.id))
        .map((s) => ({ id: s.id, name: s.name })),
      allAccountSecrets: all.map((s) => ({ id: s.id, name: s.name })),
      ...(approved ? { approvedMcpServerIds: approved } : {}),
    };
  }

  // Each template `setting` classified for an agent (apply, leave, adopt,
  // unchanged) from the template, agent and last-applied values. Empty for a
  // detached agent or when the resolver is not wired.
  async function templateSettingDrift(agent: {
    templateApplied?: unknown;
    accountId?: string | null;
    specialty: string;
    templateDetached?: boolean;
    restrictSlackToMembers: boolean;
    reviewOnRequest?: boolean;
    autoPostReviews?: boolean;
    allowSelfReview?: boolean;
    cleanupMergedWorktrees?: boolean;
    minConfidence?: number;
    maxFindings?: number;
    cleanupAfterDays?: number;
    reviewRetentionDays?: number;
    imageId?: string | null;
    reviewAuthorAllowlist?: string[];
    patchAuthorAllowlist?: string[];
  }): Promise<TemplateSettingClassification[]> {
    if (agent.templateDetached === true) return [];
    const resolve = templateReconcile?.resolveSettings;
    if (!resolve) return [];
    try {
      const wanted = await resolve.call(templateReconcile, {
        accountId: agent.accountId ?? null,
        specialty: agent.specialty,
      });
      return classifyTemplateSettings(agent, wanted, agent.templateApplied);
    } catch {
      return [];
    }
  }

  // Winning template layer per (kind, key) for the agent page's source labels.
  // Resolved once per request; read-only, and an unresolvable template leaves
  // the lookup empty so rows fall back to their stored source.
  async function templateLayerLookup(agent: {
    accountId?: string | null;
    specialty: string;
  }): Promise<TemplateLayerLookup> {
    try {
      const merged = await templateReconcile?.resolveMerged?.({
        accountId: agent.accountId ?? null,
        specialty: agent.specialty,
      });
      if (!merged) return () => undefined;
      return (kind, key) =>
        (merged as Record<string, Map<string, { layer: TemplateLayer }>>)[
          kind
        ]?.get(key)?.layer;
    } catch {
      return () => undefined;
    }
  }

  const ERROR_MESSAGES: Record<string, string> = {
    missing_fields: "Required fields are missing.",
    create_failed: "Failed to create — please try again.",
    invalid_schedule: "Invalid cron schedule expression.",
    invalid_target:
      "Invalid delivery target — set channel or user (or enable silent mode).",
    invalid_repo_format:
      "Repo must be in org/repo format (e.g. my-org/my-repo).",
    invalid_author_allowlist_format:
      "Author allowlist entries must be valid GitHub logins.",
    invalid_type: "Select a valid specialty.",
    provisioning_disabled:
      "In-cluster provisioning is not enabled on this admin service — create a self-hosted agent instead.",
    provision_failed:
      "Failed to provision the agent's cluster resources — the agent was not created.",
    quota_exceeded:
      "This account has reached its agent limit. Delete an agent to free a slot.",
    account_inactive: "This account is not active.",
    account_required: ACCOUNT_REQUIRED_MESSAGE,
    ...deps.agentDetailErrorMessages,
  };

  // ─── New agent form (MUST be before /:id to avoid "new" being captured as param)

  // Account the caller may create agents in (SSP-4.2): null for platform
  // admins (unassigned agents, today's behavior) and for non-admins without an
  // account (flag off / no membership) — the latter are denied by the callers.
  async function resolveCreateAccountId(
    userEmail: string,
    isAdmin: boolean,
  ): Promise<string | null> {
    if (isAdmin) return null;
    return createAccountIdFromScope(
      await callerScopeResolver(userEmail, false),
    );
  }

  // ATP-2.4: the template items a new agent in this scope would inherit,
  // flattened for display. Best effort: a failing lookup shows none.
  async function templateDefaultItems(
    isAdmin: boolean,
    accountId: string | null,
  ): Promise<NewAgentTemplateItem[]> {
    if (!templateService) return [];
    try {
      const templates = await templateService.list(
        isAdmin || accountId === null
          ? { kind: "admin" }
          : { kind: "account", accountId },
      );
      return templates.flatMap((t) => {
        const scope = `account, ${t.specialty}`;
        return t.items.map((i): NewAgentTemplateItem => {
          const secret = i.payload.secret === true;
          return {
            kind: i.kind,
            key: i.key,
            ...(i.kind === "env" && typeof i.payload.value === "string"
              ? { value: secret ? "***" : i.payload.value }
              : {}),
            scope,
          };
        });
      });
    } catch {
      return [];
    }
  }

  /**
   * Account secrets the create form may offer: the owner's own account, or
   * for an admin every account, labelled when there are several. Names only.
   */
  async function newAgentAccountSecrets(
    accountId: string | null,
    isAdmin: boolean | undefined,
  ): Promise<{ id: string; name: string }[]> {
    const store = deps.secretStore;
    if (!deps.modelSignInService || !store) return [];
    let accounts = accountId ? [{ id: accountId, name: "" }] : [];
    if (isAdmin && accountServices) {
      accounts = await accountServices.accounts.listWithCounts();
    }
    const lists = await Promise.all(
      accounts.map(async (a) =>
        (await store.listAccountSecrets(a.id)).map((s) => ({
          id: s.id,
          name: accounts.length > 1 ? `${s.name} (${a.name})` : s.name,
        })),
      ),
    );
    return lists.flat();
  }

  app.get("/admin/agents/new", requireAuth, async (c) => {
    const accountId = await resolveCreateAccountId(
      c.var.userEmail,
      c.var.isAdmin,
    );
    if (!c.var.isAdmin && accountId === null) {
      return new Response("Forbidden", { status: 403 });
    }
    let selfServeOpts: { remaining: number; max: number } | undefined;
    // Platform admins pick the account when more than one exists.
    let accountChoices: { id: string; name: string }[] | undefined;
    if (c.var.isAdmin && accountServices) {
      const all = await accountServices.accounts.listWithCounts();
      if (all.length > 1) {
        accountChoices = all.map((a) => ({ id: a.id, name: a.name }));
      }
    }
    if (accountId !== null && accountService) {
      const [account, count] = await Promise.all([
        accountService.getById(accountId),
        accountService.countAgents(accountId),
      ]);
      selfServeOpts = {
        remaining: Math.max(0, (account?.maxAgents ?? 0) - count),
        max: account?.maxAgents ?? 0,
      };
    }
    const rawError = c.req.query("error") ?? undefined;
    const error = rawError ? (ERROR_MESSAGES[rawError] ?? rawError) : undefined;
    const types = specialtyRegistry.listTypes();
    const accountSecrets = await newAgentAccountSecrets(
      accountId,
      c.var.isAdmin,
    );
    return html(
      renderNewLocalAgentPage(c.var.userEmail, types, {
        error,
        canProvision: provisioner.canProvision,
        anthropicFederationEnabled: deps.anthropicFederationEnabled,
        slackConfigTokenStored: await hasStoredSlackConfigToken(
          deps.slackConfigTokens,
          accountId,
        ),
        ...(selfServeOpts ? { selfServe: selfServeOpts } : {}),
        ...(accountChoices ? { accountChoices } : {}),
        accountSecrets,
        pageHelp: deps.pageHelp?.("new-agent"),
        ...(templateService
          ? {
              template: {
                items: await templateDefaultItems(c.var.isAdmin, accountId),
                allowEnv: c.var.isAdmin === true,
              },
            }
          : {}),
      }),
    );
  });

  // ─── Create agent (self-hosted or provisioned in-cluster) ────────────────

  app.post("/admin/agents", requireAuth, async (c) => {
    const accountId = await resolveCreateAccountId(
      c.var.userEmail,
      c.var.isAdmin,
    );
    if (!c.var.isAdmin && accountId === null) {
      return new Response("Forbidden", { status: 403 });
    }
    let name: string | undefined;
    let specialty: string | undefined;
    let chosenAccountId: string | undefined;
    let reposRaw: string | undefined;
    let authorAllowlistRaw: string | undefined;
    let patchAuthorAllowlistRaw: string | undefined;
    let memberEmailsRaw: string | undefined;
    let restrictSlackToMembersRaw: string | undefined;
    let runtime: string | undefined;
    let claudeCodeOauthToken: string | undefined;
    let anthropicApiKey: string | undefined;
    let agentRuntime: string | undefined;
    let codexApiKey: string | undefined;
    let codexModel: string | undefined;
    let connectSlackRaw: string | undefined;
    let xoxpToken: string | undefined;
    let ghAuthMode: string | undefined;
    let ghPat: string | undefined;
    let githubOrg: string | undefined;
    let ghAppMode: string | undefined;
    let ghAppId: string | undefined;
    let ghAppInstallationId: string | undefined;
    let ghAppPrivateKey: string | undefined;
    let ghAppPublic = false;
    let templateDetachedRaw: string | undefined;
    let envRaw: string | undefined;
    let signIn: ModelSignInInput | null = null;
    try {
      const formData = await c.req.formData();
      signIn = modelSignInFromForm(formData);
      templateDetachedRaw = formData.get("templateDetached")?.toString();
      envRaw = formData.get("env")?.toString();
      name = formData.get("name")?.toString()?.trim();
      specialty = formData.get("type")?.toString()?.trim();
      chosenAccountId =
        formData.get("accountId")?.toString()?.trim() || undefined;
      reposRaw = formData.get("repos")?.toString()?.trim();
      authorAllowlistRaw = formData.get("authorAllowlist")?.toString()?.trim();
      patchAuthorAllowlistRaw = formData
        .get("patchAuthorAllowlist")
        ?.toString()
        ?.trim();
      memberEmailsRaw = formData.get("memberEmails")?.toString()?.trim();
      restrictSlackToMembersRaw = formData
        .get("restrictSlackToMembers")
        ?.toString();
      runtime = formData.get("runtime")?.toString()?.trim();
      claudeCodeOauthToken = formData
        .get("claudeCodeOauthToken")
        ?.toString()
        ?.trim();
      anthropicApiKey = formData.get("anthropicApiKey")?.toString()?.trim();
      agentRuntime =
        formData.get("agentRuntime")?.toString()?.trim() || undefined;
      codexApiKey =
        formData.get("codexApiKey")?.toString()?.trim() || undefined;
      codexModel = formData.get("codexModel")?.toString()?.trim() || undefined;
      connectSlackRaw = formData.get("connectSlack")?.toString();
      xoxpToken = formData.get("xoxpToken")?.toString();
      ghAuthMode = formData.get("ghAuthMode")?.toString()?.trim();
      ghPat = formData.get("ghPat")?.toString();
      githubOrg = formData.get("githubOrg")?.toString()?.trim();
      ghAppMode = formData.get("ghAppMode")?.toString()?.trim();
      ghAppId = formData.get("ghAppId")?.toString();
      ghAppInstallationId = formData.get("ghAppInstallationId")?.toString();
      ghAppPublic = formData.get("ghAppPublic")?.toString() === "true";
      // UAP-5.3: the "Use existing GitHub App" option submits the private
      // key as a file upload rather than pasted text — read its contents
      // server-side, mirroring the per-agent connect-github route.
      const ghAppPrivateKeyFile = formData.get("ghAppPrivateKeyFile");
      ghAppPrivateKey =
        ghAppPrivateKeyFile instanceof File
          ? await ghAppPrivateKeyFile.text()
          : undefined;
    } catch {
      return c.redirect("/admin/agents/new", 302);
    }
    // ATP-2.4: explicit env entries (platform admins only) override template
    // defaults per key; the opt-out checkbox starts the agent detached.
    const explicitEnv = c.var.isAdmin ? parseEnvLines(envRaw) : {};
    if (explicitEnv === null) {
      return c.redirect(
        `/admin/agents/new?error=${encodeURIComponent("Env overrides must be KEY=value lines.")}`,
        302,
      );
    }
    const connectSlack = connectSlackRaw === "true";
    // Account owners always create the default agent type in their own
    // account — any submitted type/accountId is ignored. Platform admins
    // choose the type, and the account when several exist.
    const targetAccountId = c.var.isAdmin
      ? chosenAccountId
      : (accountId ?? undefined);
    if (accountId !== null) specialty = getOwnerAgentSpecialty();
    // Absent/unrecognized runtime means self-hosted — the historical behavior
    // of this form. createAgent() below re-derives this same value itself
    // (it owns the runtime/provisioning validation); it's recomputed here
    // too only to gate the UAP-2.1 Slack/GitHub connect block further down,
    // which runs after createAgent() returns and has no other way to learn
    // whether this agent is in-cluster.
    const inCluster = runtime === "in-cluster";

    // APA-1.1: the entire create-agent sequence (validate name/specialty,
    // create the Agent row, seed AgentTool/AgentPlugin from the type
    // manifest, attach repos/allowlists/members, patch Claude credentials,
    // provision Kubernetes when requested, best-effort reconcile system
    // crons) lives in createAgent() (agents.ts) as the single implementation
    // of agent creation. Every failure mode redirects to the same
    // `/admin/agents/new?error=<code>` shape the inline handler used to
    // build itself, so `result.errorCode` maps directly into the query
    // param.
    const result = await createAgent(
      {
        // Bind each method createAgent() needs (CreateAgentDeps.agentService
        // = create | delete | updateFields | runTransaction) explicitly
        // rather than spreading `agentService`: in production this is a real
        // `new AgentService(prisma)` whose methods live on
        // AgentService.prototype, and object spread copies only own
        // enumerable properties — a spread would silently drop
        // create/delete/updateFields and throw at the first call.
        agentService: {
          create: agentService.create.bind(agentService),
          delete: agentService.delete.bind(agentService),
          updateFields: agentService.updateFields.bind(agentService),
          // Test doubles for routes unrelated to agent creation don't
          // implement runTransaction (see AdminUIDeps.agentService above) —
          // fall back to a non-transactional passthrough so createAgent()
          // always has a concrete implementation to call. Production always
          // supplies the real AgentService method.
          runTransaction:
            agentService.runTransaction?.bind(agentService) ??
            (<T>(fn: (tx: PrismaTransactionClient) => Promise<T>) =>
              fn(undefined as unknown as PrismaTransactionClient)),
        },
        agentToolService,
        agentPluginService,
        agentMemberService,
        agentEnvService,
        agentRuntimeCredentialService,
        agentCronJobService,
        provisioner,
        specialtyRegistry,
        specialtyDefaults,
        anthropicFederationEnabled: deps.anthropicFederationEnabled,
        ...(deps.modelSignInService
          ? { modelSignInService: deps.modelSignInService }
          : {}),
        ...(templateReconcile ? { templateReconcile } : {}),
        ...(toolsTokenService ? { toolsTokenService } : {}),
      },
      {
        name,
        specialty,
        runtime,
        reposRaw,
        authorAllowlistRaw,
        patchAuthorAllowlistRaw,
        memberEmailsRaw,
        restrictSlackToMembersRaw,
        claudeCodeOauthToken,
        anthropicApiKey,
        ...(signIn
          ? {
              modelSignIn: signIn.method,
              modelSignInValue: signIn.value,
              modelSignInBaseUrl: signIn.baseUrl,
              modelSignInSecretId: signIn.secretId,
              // Only admins and account owners get past the check above.
              mayUseAccountSecrets: true,
            }
          : {}),
        ...(agentRuntime !== undefined ? { agentRuntime } : {}),
        ...(codexApiKey ? { codexApiKey } : {}),
        ...(codexModel ? { codexModel } : {}),
        ...(targetAccountId !== undefined
          ? { accountId: targetAccountId }
          : {}),
        ...(templateDetachedRaw === "true" ? { templateDetached: true } : {}),
        ...(Object.keys(explicitEnv).length > 0 ? { env: explicitEnv } : {}),
        // PAI-1.2: owner is the authenticated session user, never form data.
        ownerEmail: c.var.userEmail,
        memberCreator: c.var.isAdmin
          ? { platformAdmin: true, ownerOfAccountId: null }
          : creatorFromScope(await callerScopeResolver(c.var.userEmail, false)),
      },
    );
    if (!result.ok) {
      return c.redirect(
        `/admin/agents/new?error=${encodeURIComponent(result.errorMessage ?? result.errorCode)}`,
        302,
      );
    }
    const { agent, restrictSlackToMembers } = result;
    auditTarget(c, { agentId: agent.id, targetId: agent.id });

    // ─── UAP-2.1: inline Slack/GitHub connect branches ─────────────────────
    // The agent row already exists at this point, so any failure below
    // redirects to the agent DETAIL page with an error — never rolls back
    // the agent (mirrors how the standalone connect-slack/connect-github
    // routes behave against an already-existing agent).
    //
    // Slack's OAuth flow is an external browser redirect, so at most one of
    // Slack/GitHub can produce the final HTTP response. When both are
    // requested, GitHub's storage/redirect-prep runs first (PAT storage is
    // synchronous; the App-manifest flow can't run before Slack's redirect
    // either, so with Slack its non-secret inputs are carried in the signed
    // provision-state cookie (SWI-17.2) and resumed after the callback). The
    // manual-App branch is synchronous and runs inline before Slack's redirect
    // like PAT, so the App is stored by the time the user lands back — then
    // Slack's redirect is returned last.
    //
    // UAP-5.1: this whole block only applies to in-cluster agents. Self-hosted
    // agents use local git config for GitHub auth, not admin-managed
    // provisioning, so Slack/GitHub connect must never run for them — even if
    // connectSlack/ghAuthMode were submitted via a raw POST bypassing the UI
    // (the New Agent form hides these sections for self-hosted, but that's
    // client-side only).
    if (inCluster) {
      let ghPatResult:
        | Awaited<ReturnType<typeof githubProvisioningService.startPatConnect>>
        | undefined;
      if (ghAuthMode === "pat") {
        ghPatResult = await githubProvisioningService.startPatConnect(
          agent.id,
          ghPat,
        );
        if (!ghPatResult.ok && !connectSlack) {
          return c.redirect(
            `/admin/agents/${agent.id}?error=${encodeURIComponent(ghPatResult.error)}`,
            302,
          );
        }
        if (!ghPatResult.ok) {
          console.error(
            "[admin-ui] GitHub PAT storage failed during combined Slack+GitHub connect:",
            ghPatResult.error,
          );
        }
      }

      // UAP-5.3 / SWI-17.2: "Use existing GitHub App" — validates and persists
      // the app id / installation id / private key directly, no GitHub
      // API call. Runs inline BEFORE Slack's redirect so it is never skipped
      // when Slack is selected. Without Slack a failure redirects as before;
      // with Slack it is carried as a non-blocking warning like the PAT failure.
      let ghManualError: string | undefined;
      if (ghAuthMode === "app" && ghAppMode === "manual") {
        const manualResult =
          await githubProvisioningService.startAppManualConnect(agent.id, {
            ghAppId,
            ghAppInstallationId,
            ghAppPrivateKey,
          });
        if (!manualResult.ok) {
          if (!connectSlack) {
            return c.redirect(
              `/admin/agents/${agent.id}?error=${encodeURIComponent(manualResult.error)}`,
              302,
            );
          }
          console.error(
            "[admin-ui] GitHub App manual storage failed during combined Slack+GitHub connect:",
            manualResult.error,
          );
          ghManualError = manualResult.error;
        }
      }

      if (connectSlack) {
        const redirectUri = `${appBaseUrl}/admin/agents/${agent.id}/connect-slack/callback`;
        // Carry a failed-PAT/manual-App storage warning (UAP-2.1) through
        // Slack's OAuth round trip via the signed provision-state cookie so it
        // resurfaces on the post-callback landing page.
        const ghConnectError =
          (ghPatResult && !ghPatResult.ok ? ghPatResult.error : undefined) ??
          ghManualError;
        // SWI-17.2: auto App can't run before Slack's redirect; carry its
        // non-secret inputs (never tokens) so the callback can resume it.
        const deferredGithub: DeferredGithubState | undefined =
          ghAuthMode === "app" && ghAppMode !== "manual"
            ? {
                githubOrg,
                ghAppPublic,
                resumeGithub: true,
              }
            : ghManualError
              ? { ghConnectSource: "app" }
              : undefined;
        const slackResult = await slackProvisioningService.startConnect(
          agent.id,
          xoxpToken,
          redirectUri,
          ghConnectError,
          deferredGithub,
        );
        if (!slackResult.ok) {
          return c.redirect(
            `/admin/agents/${agent.id}?error=${encodeURIComponent(slackResult.error)}`,
            302,
          );
        }
        setCookie(c, PROVISION_STATE_COOKIE, slackResult.provisionStateToken, {
          httpOnly: true,
          maxAge: PROVISION_STATE_TTL_SECONDS,
          sameSite: "Lax",
          path: "/",
          secure: appBaseUrl.startsWith("https://"),
        });
        return c.redirect(slackResult.oauthRedirectUrl, 302);
      }

      // Manual App was handled above; success falls through to the shared
      // redirectWithMembersWarning below.
      if (ghAuthMode === "app" && ghAppMode !== "manual") {
        const appResult = await githubProvisioningService.startAppAutoConnect(
          agent.id,
          githubOrg,
          {
            redirectUri: `${appBaseUrl}/admin/agents/${agent.id}/connect-github/callback`,
            setupUrl: `${appBaseUrl}/admin/agents/${agent.id}/connect-github/installed`,
          },
        );
        if (!appResult.ok) {
          return c.redirect(
            `/admin/agents/${agent.id}?error=${encodeURIComponent(appResult.error)}`,
            302,
          );
        }
        setCookie(
          c,
          GITHUB_PROVISION_STATE_COOKIE,
          appResult.provisionStateToken,
          {
            httpOnly: true,
            maxAge: GITHUB_PROVISION_STATE_TTL_SECONDS,
            sameSite: "Lax",
            path: "/",
            secure: appBaseUrl.startsWith("https://"),
          },
        );
        return c.html(
          renderGithubAppManifestRedirectPage(c.var.userEmail, {
            githubOrg: appResult.githubOrg,
            manifest: appResult.manifest,
          }),
        );
      }
    }

    return redirectWithMembersWarning(
      c,
      agentMemberService,
      agent.id,
      restrictSlackToMembers,
      "general",
    );
  });

  // GHE-2.5: forward the caller's session cookie so the API's own admin check
  // applies. Never throws.
  const callApi = async (
    c: Context<AdminUIEnv>,
    api: NonNullable<typeof agentsApi>,
    path: string,
    init: RequestInit = {},
  ): Promise<Response | null> => {
    const cookie = c.req.header("cookie");
    try {
      return await api(path, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          ...(cookie ? { cookie } : {}),
        },
      });
    } catch {
      return null;
    }
  };

  // The body of GET /agents/:id/conditions; undefined when it is not readable.
  const readConditions = async (
    res: Response,
  ): Promise<RenderAgentDetailPageOptionsConditions | undefined> => {
    try {
      const { snapshot } = (await res.json()) as {
        snapshot?: { reportedAt?: string; conditions?: unknown };
      };
      const reportedAt = new Date(snapshot?.reportedAt ?? "");
      if (!Array.isArray(snapshot?.conditions)) return undefined;
      if (Number.isNaN(reportedAt.getTime())) return undefined;
      return {
        reportedAt,
        conditions: snapshot.conditions.filter(
          (
            x,
          ): x is RenderAgentDetailPageOptionsConditions["conditions"][number] =>
            typeof x?.type === "string",
        ),
      };
    } catch {
      return undefined;
    }
  };

  // AENV-1.5: the agent image selector card; "" unless the caller can
  // configure the agent and the agents API seam is wired. Reads the agent's
  // own images route (no account routes). Best effort: an unreadable list
  // hides the card.
  async function agentImageCard(
    c: Context<AdminUIEnv>,
    agentId: string,
    accountId: string | null,
    imageId: string | null,
    canManage: boolean,
    templateApplied?: unknown,
    links?: readonly AgentSettingLink[],
  ): Promise<string> {
    if (!canManage || !agentsApi || !accountId) return "";
    const res = await callApi(
      c,
      agentsApi,
      `/agents/${encodeURIComponent(agentId)}/images`,
    );
    if (!res?.ok) return "";
    const data = (await res.json().catch(() => null)) as {
      images?: AgentImageOption[];
    } | null;
    return renderAgentImageCard({
      agentId,
      imageId,
      images: data?.images ?? [],
      source: agentImageSource(imageId, templateApplied),
      ...(links ? { links } : {}),
      ...(latestPlatformVersion
        ? { latestVersion: latestPlatformVersion }
        : {}),
    });
  }

  // Which enterprise GitHub Apps are usable for the agent's account, for a
  // platform admin with the agents API seam and the state probe wired. The
  // probe is fallback-aware per role: the account's own App wins, else the
  // deployment-wide one. For an admin it always resolves (never undefined for
  // "nothing configured"); undefined means no state to show (not an admin, or
  // a seam unwired). "both": today's behavior. "lookup_only": access preview
  // works, Sync and installation repos need an installer App. "lookup_missing":
  // the lookup App is missing (the installer alone cannot preview access or sync).
  const githubAppsState = async (
    c: Context<AdminUIEnv>,
    accountId: string | null | undefined,
  ): Promise<GithubAppsState | undefined> => {
    if (!c.var.isAdmin || !deps.githubAppsState || !agentsApi) return undefined;
    try {
      return await deps.githubAppsState(accountId ?? null);
    } catch {
      return "lookup_missing";
    }
  };

  // AENV-3.4: per-service readiness from the status read (GET /agents/:id).
  // Best effort: an unreadable status hides the list.
  async function readServiceReadiness(
    c: Context<AdminUIEnv>,
    agentId: string,
  ): Promise<ServiceReadiness[]> {
    if (!agentsApi) return [];
    const res = await callApi(
      c,
      agentsApi,
      `/agents/${encodeURIComponent(agentId)}`,
    );
    if (!res?.ok) return [];
    try {
      const body = (await res.json()) as { serviceReadiness?: unknown };
      return Array.isArray(body.serviceReadiness)
        ? (body.serviceReadiness as ServiceReadiness[])
        : [];
    } catch {
      return [];
    }
  }

  // AENV-2.4: save the agent's services block through PATCH /agents/:id so the
  // allowlist check and digest pinning are the API's. A rejection comes back
  // structured (code, image, add_to_allowlist action); nothing is saved.
  app.post("/admin/agents/:id/services", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !agentsApi ||
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let text = "";
    try {
      text = (await c.req.formData()).get("services")?.toString() ?? "";
    } catch {
      // treated as empty (clear)
    }
    const res = await callApi(
      c,
      agentsApi,
      `/agents/${encodeURIComponent(agentId)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ services: text.trim() === "" ? null : text }),
      },
    );
    if (res?.ok) {
      stageConfigAudit(c, { keys: ["services"] });
      return c.redirect(
        agentSectionPath(agentId, "environment", {
          success: "services_saved",
        }),
        302,
      );
    }
    let rejection: ParsedServicesRejection = {
      error: "Could not save the services.",
    };
    try {
      rejection = parseServicesRejection(await res?.json(), rejection.error);
    } catch {
      // keep the generic message
    }
    return c.redirect(
      agentSectionPath(agentId, "environment", {
        servicesError: rejection.error,
        servicesImage: rejection.image,
      }),
      302,
    );
  });

  // AENV-3.4: restart one service's pods through the API's reset route (same
  // access as editing the agent), then land back on the Environment & repos section.
  app.post(
    "/admin/agents/:id/services/:service/reset",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      const service = c.req.param("service");
      if (
        !agentsApi ||
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      const res = await callApi(
        c,
        agentsApi,
        `/agents/${encodeURIComponent(agentId)}/services/${encodeURIComponent(service)}/reset`,
        { method: "POST" },
      );
      if (res?.ok) {
        stageConfigAudit(c, { keys: ["serviceReset"], ids: [service] });
        return c.redirect(
          agentSectionPath(agentId, "environment", {
            success: "service_reset",
          }),
          302,
        );
      }
      return c.redirect(
        agentSectionPath(agentId, "environment", {
          servicesResetError: `Could not reset ${service}.`,
        }),
        302,
      );
    },
  );

  app.post("/admin/agents/:id/github-username", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (!c.var.isAdmin || !agentsApi) {
      return new Response("Forbidden", { status: 403 });
    }
    let raw = "";
    try {
      raw = (await c.req.formData()).get("githubUsername")?.toString() ?? "";
    } catch {
      // treated as empty (clear)
    }
    const username = raw.trim();
    const res = await callApi(
      c,
      agentsApi,
      `/agents/${encodeURIComponent(agentId)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          githubUsername: username === "" ? null : username,
        }),
      },
    );
    const base = agentSectionPath(agentId, "general");
    if (res?.ok) {
      return c.redirect(
        `${base}?success=${username === "" ? "github_username_cleared" : "github_username_saved"}`,
        302,
      );
    }
    let message = "Could not save the GitHub username.";
    try {
      const j = (await res?.json()) as { error?: unknown };
      if (typeof j.error === "string" && j.error) message = j.error;
    } catch {
      // keep the generic message
    }
    return c.redirect(
      agentSectionPath(agentId, "general", { error: message }),
      302,
    );
  });

  // GHC-1.2: Install on org block on the agent's GitHub card. Both routes
  // call the GHE-1.3 API with the agent implicit (the route's :id).
  const appQuery = (appId: string | undefined) =>
    appId?.trim() ? `&appId=${encodeURIComponent(appId.trim())}` : "";
  // The enterprise org routes resolve the installer App for ?accountId= (else
  // the deployment-wide one). Pass the agent's account so they use the same
  // App the per-account githubAppsState probe reported. "" without an account.
  const agentAccountQuery = async (
    agentId: string,
    sep: "?" | "&",
  ): Promise<string> => {
    const accountId = (await agentService.getDetail(agentId))?.accountId;
    return accountId ? `${sep}accountId=${encodeURIComponent(accountId)}` : "";
  };
  const gheError = async (res: Response | null, fallback: string) => {
    try {
      const j = (await res?.json()) as { error?: unknown };
      if (typeof j.error === "string" && j.error) return j.error;
    } catch {
      // keep the fallback
    }
    return fallback;
  };

  app.get("/admin/agents/:id/github-orgs", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (!c.var.isAdmin || !githubEnterpriseApi) {
      return new Response("Forbidden", { status: 403 });
    }
    const orgsAppId = c.req.query("appId")?.trim() || undefined;
    const res = await callApi(
      c,
      githubEnterpriseApi,
      `/github-enterprise/orgs?agentId=${encodeURIComponent(agentId)}${orgsAppId ? `&appId=${encodeURIComponent(orgsAppId)}` : ""}${await agentAccountQuery(agentId, "&")}`,
    );
    if (!res?.ok) {
      return html(
        renderGithubAccessError(
          await gheError(res, "Could not load the organizations."),
        ),
        { status: res && res.status >= 400 ? res.status : 502 },
      );
    }
    const orgsData = (await res.json()) as GheOrgs;
    let choices: Record<string, string[]> = {};
    if (installRepoChoices) {
      try {
        choices = await installRepoChoices(
          agentId,
          orgsData.orgs.filter((o) => !o.agentAppInstalled).map((o) => o.login),
        );
      } catch {
        // The pre-fill is advisory: fall back to no cached choices.
      }
    }
    return html(
      renderGithubOrgsFragment(agentId, orgsData, choices, orgsAppId),
    );
  });

  // admin-boot passes the full service; `listCredentials` is read as optional
  // here to keep the exported dep type unchanged. Absent reads as "could not
  // check".
  const githubAppCredentials =
    deps.agentGitHubAppService as AdminUIDeps["agentGitHubAppService"] &
      Partial<Pick<AgentGitHubAppService, "listCredentials">>;

  // The card's App check, re-run from the stored App. Platform admins only, like
  // the card. The fragment holds fix text and repo names, never anything from
  // the credentials or from a GitHub or storage error, and nothing is logged.
  const checkGithubAppGaps = createGithubAppChecker({
    agentService,
    agentMarketplaceService,
    fetchFn: deps.githubFetchFn,
  });
  app.get(
    "/admin/agents/:id/github-apps/:rowId/checks",
    requireAuth,
    async (c) => {
      if (!c.var.isAdmin) {
        return new Response("Forbidden", { status: 403 });
      }
      const agentId = c.req.param("id");
      const couldNotCheck = () =>
        html(renderGithubAppGaps([{ kind: "could_not_check" }]));
      if (!githubAppCredentials.listCredentials) return couldNotCheck();
      try {
        const apps = await githubAppCredentials.listCredentials(agentId);
        const stored = apps.find((a) => a.id === c.req.param("rowId"));
        if (!stored) return new Response("Not found", { status: 404 });
        const gaps = await checkGithubAppGaps(agentId, stored);
        return html(
          renderGithubAppGaps(gaps, { severalApps: apps.length > 1 }),
        );
      } catch {
        return couldNotCheck();
      }
    },
  );

  // multi-github-apps 1.10: add an existing App (paste, validated against
  // GitHub) or create a new one from a manifest; both append a table row.
  app.post("/admin/agents/:id/github-apps/add", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const form: Record<string, unknown> = await c.req
      .parseBody()
      .catch(() => ({}));
    const str = (k: string) =>
      typeof form[k] === "string" ? (form[k] as string) : undefined;
    const result = await githubProvisioningService.addExistingApp(agentId, {
      appId: str("appId"),
      slug: str("slug"),
      privateKey: str("privateKey"),
      installationId: str("installationId"),
    });
    if (!result.ok) {
      return c.redirect(
        agentSectionPath(agentId, "connections", { error: result.error }),
        302,
      );
    }
    return c.redirect(
      `${agentSectionPath(agentId, "connections")}?success=github_app_added`,
      302,
    );
  });

  app.post("/admin/agents/:id/github-apps/new", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const form: Record<string, unknown> = await c.req
      .parseBody()
      .catch(() => ({}));
    const str = (k: string) =>
      typeof form[k] === "string" ? (form[k] as string).trim() : undefined;
    const result = await githubProvisioningService.startAppAutoConnect(
      agentId,
      str("githubOrg"),
      {
        redirectUri: `${appBaseUrl}/admin/agents/${agentId}/connect-github/callback`,
        setupUrl: `${appBaseUrl}${agentSectionPath(agentId, "connections")}?success=github_app_added`,
      },
      {
        // Private unless the operator opts in.
        public: str("public") === "true",
        addApp: true,
        ...(str("appName") ? { appName: str("appName") as string } : {}),
      },
    );
    if (!result.ok) {
      return c.redirect(
        agentSectionPath(agentId, "connections", { error: result.error }),
        302,
      );
    }
    setCookie(c, GITHUB_PROVISION_STATE_COOKIE, result.provisionStateToken, {
      httpOnly: true,
      maxAge: GITHUB_PROVISION_STATE_TTL_SECONDS,
      sameSite: "Lax",
      path: "/",
      secure: appBaseUrl.startsWith("https://"),
    });
    return c.html(
      renderGithubAppManifestRedirectPage(c.var.userEmail, {
        githubOrg: result.githubOrg,
        manifest: result.manifest,
      }),
    );
  });

  // multi-github-apps 1.9: edit/remove one of the agent's GitHub Apps through
  // the app CRUD API, then back to the card.
  app.post(
    "/admin/agents/:id/github-apps/:rowId/update",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (!c.var.isAdmin || !agentsApi) {
        return new Response("Forbidden", { status: 403 });
      }
      const form: Record<string, unknown> = await c.req
        .parseBody()
        .catch(() => ({}));
      const body: { slug?: string | null; priority?: number } = {};
      if (typeof form.slug === "string") body.slug = form.slug.trim() || null;
      if (typeof form.priority === "string" && form.priority.trim() !== "") {
        const n = Number(form.priority);
        if (!Number.isInteger(n)) {
          return c.redirect(
            agentSectionPath(agentId, "connections", {
              error: "Priority must be a whole number.",
            }),
            302,
          );
        }
        body.priority = n;
      }
      const res = await callApi(
        c,
        agentsApi,
        `/agents/${encodeURIComponent(agentId)}/github-apps/${encodeURIComponent(c.req.param("rowId"))}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!res?.ok) {
        return c.redirect(
          agentSectionPath(agentId, "connections", {
            error: await gheError(res, "Could not update the GitHub App."),
          }),
          302,
        );
      }
      return c.redirect(
        `${agentSectionPath(agentId, "connections")}?success=github_app_updated`,
        302,
      );
    },
  );

  app.post(
    "/admin/agents/:id/github-apps/:rowId/remove",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (!c.var.isAdmin || !agentsApi) {
        return new Response("Forbidden", { status: 403 });
      }
      const res = await callApi(
        c,
        agentsApi,
        `/agents/${encodeURIComponent(agentId)}/github-apps/${encodeURIComponent(c.req.param("rowId"))}`,
        { method: "DELETE" },
      );
      if (!res?.ok) {
        return c.redirect(
          agentSectionPath(agentId, "connections", {
            error: await gheError(res, "Could not remove the GitHub App."),
          }),
          302,
        );
      }
      return c.redirect(
        `${agentSectionPath(agentId, "connections")}?success=github_app_removed`,
        302,
      );
    },
  );

  // GLC-2.4: fire-and-forget Refresh. Proxies the 202 API route and redirects
  // at once; a reload of the page shows progress.
  app.post("/admin/agents/:id/github-cache/refresh", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (!c.var.isAdmin || !githubEnterpriseApi) {
      return new Response("Forbidden", { status: 403 });
    }
    const res = await callApi(
      c,
      githubEnterpriseApi,
      "/github-enterprise/refresh",
      {
        method: "POST",
      },
    );
    if (!res?.ok) {
      return c.redirect(
        agentSectionPath(agentId, "connections", {
          error: await gheError(res, "Could not request a refresh."),
        }),
        302,
      );
    }
    return c.redirect(
      `${agentSectionPath(agentId, "connections")}?success=github_refresh_requested`,
      302,
    );
  });

  app.post(
    "/admin/agents/:id/github-orgs/:org/install",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (!c.var.isAdmin || !githubEnterpriseApi) {
        return new Response("Forbidden", { status: 403 });
      }
      const form: Record<string, unknown> = await c.req
        .parseBody({ all: true })
        .catch(() => ({}));
      const installAppId =
        typeof form.appId === "string" && form.appId.trim()
          ? form.appId.trim()
          : undefined;
      const selected = form.repositorySelection === "selected";
      const repositories = [form.repositories ?? []]
        .flat()
        .filter((r): r is string => typeof r === "string")
        .map((r) => r.trim())
        .filter(Boolean);
      if (
        selected &&
        (repositories.length === 0 ||
          repositories.length > MAX_INSTALL_REPOSITORIES)
      ) {
        return c.redirect(
          agentSectionPath(agentId, "connections", {
            error: `Select between 1 and ${MAX_INSTALL_REPOSITORIES} repositories, or install on all.`,
          }),
          302,
        );
      }
      const res = await callApi(
        c,
        githubEnterpriseApi,
        `/github-enterprise/orgs/${encodeURIComponent(c.req.param("org"))}/install${await agentAccountQuery(agentId, "?")}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            selected
              ? {
                  agentId,
                  ...(installAppId ? { appId: installAppId } : {}),
                  repositorySelection: "selected",
                  repositories,
                }
              : { agentId, ...(installAppId ? { appId: installAppId } : {}) },
          ),
        },
      );
      if (!res?.ok) {
        return c.redirect(
          agentSectionPath(agentId, "connections", {
            error: await gheError(res, "Could not install the agent app."),
          }),
          302,
        );
      }
      let created = true;
      try {
        created =
          ((await res.json()) as { created?: boolean }).created !== false;
      } catch {
        // treat as created
      }
      return c.redirect(
        `${agentSectionPath(agentId, "connections")}?success=${created ? "github_app_installed" : "github_app_already_installed"}`,
        302,
      );
    },
  );

  // GIS-1.6: Uninstall confirm (the GIS-1.5 preview) and the uninstall itself.
  app.get(
    "/admin/agents/:id/github-orgs/:org/uninstall-confirm",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (!c.var.isAdmin || !githubEnterpriseApi) {
        return new Response("Forbidden", { status: 403 });
      }
      const res = await callApi(
        c,
        githubEnterpriseApi,
        `/github-enterprise/orgs/${encodeURIComponent(c.req.param("org"))}/install?agentId=${encodeURIComponent(agentId)}${appQuery(c.req.query("appId"))}${await agentAccountQuery(agentId, "&")}&preview=true`,
        { method: "DELETE" },
      );
      if (!res?.ok) {
        return html(
          renderGithubAccessError(
            await gheError(res, "Could not preview the uninstall."),
          ),
          { status: res && res.status >= 400 ? res.status : 502 },
        );
      }
      return html(
        renderGithubUninstallConfirm(
          agentId,
          (await res.json()) as GithubUninstallPreviewView,
          c.req.query("appId")?.trim() || undefined,
        ),
      );
    },
  );

  app.post(
    "/admin/agents/:id/github-orgs/:org/uninstall",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (!c.var.isAdmin || !githubEnterpriseApi) {
        return new Response("Forbidden", { status: 403 });
      }
      let confirm = "";
      try {
        const form = await c.req.parseBody();
        if (form.confirmRemovals === "true") confirm = "&confirmRemovals=true";
        if (typeof form.appId === "string") confirm += appQuery(form.appId);
      } catch {
        // no body: no confirmRemovals
      }
      const res = await callApi(
        c,
        githubEnterpriseApi,
        `/github-enterprise/orgs/${encodeURIComponent(c.req.param("org"))}/install?agentId=${encodeURIComponent(agentId)}${confirm}${await agentAccountQuery(agentId, "&")}`,
        { method: "DELETE" },
      );
      if (!res?.ok) {
        return c.redirect(
          agentSectionPath(agentId, "connections", {
            error: await gheError(res, "Could not uninstall the agent app."),
          }),
          302,
        );
      }
      return c.redirect(
        `${agentSectionPath(agentId, "connections")}?success=github_app_uninstalled`,
        302,
      );
    },
  );

  // IRM-1.4: thin proxies over the installation repos list (IRM-1.2) and
  // the repo-removal preview (IRM-1.7).
  // They return HTML fragments for the Installation repos card and the agent's
  // repos list; the agents API enforces platform-admin too.
  const apiErrorFragment = async (res: Response | null, fallback: string) => {
    let message = fallback;
    try {
      const j = (await res?.json()) as { error?: unknown };
      if (typeof j.error === "string" && j.error) message = j.error;
    } catch {
      // keep the fallback
    }
    const status = res && res.status >= 400 ? res.status : 502;
    return html(renderInstallationReposError(status, message), { status });
  };
  const readBody = async (c: Context<AdminUIEnv>) => {
    try {
      const parsed = await c.req.json();
      if (parsed && typeof parsed === "object") {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // empty body
    }
    return {} as Record<string, unknown>;
  };
  const apiId = (c: Context<AdminUIEnv>) =>
    encodeURIComponent(c.req.param("id") ?? "");

  app.get("/admin/agents/:id/github-installation", requireAuth, async (c) => {
    if (!c.var.isAdmin || !agentsApi) {
      return new Response("Forbidden", { status: 403 });
    }
    const res = await callApi(
      c,
      agentsApi,
      `/agents/${apiId(c)}/github-installation/repos`,
    );
    if (!res?.ok) {
      return apiErrorFragment(res, "Could not load the installation repos.");
    }
    const view = (await res.json()) as InstallationReposView;
    // No installation matched the numeric app id. If the agent still has an
    // installation by slug (the Installations card), the id is probably wrong.
    let appIdMismatch = false;
    if (view.orgs.every((o) => o.repos.length === 0)) {
      const snap = await callApi(
        c,
        agentsApi,
        `/agents/${apiId(c)}/github-installations`,
      );
      if (snap?.ok) {
        try {
          const j = (await snap.json()) as {
            snapshot?: { installations?: unknown[] };
          };
          appIdMismatch = (j.snapshot?.installations?.length ?? 0) > 0;
        } catch {
          // unknown: not reported as a mismatch
        }
      }
    }
    return html(
      renderInstallationReposBody(view, {
        appIdMismatch,
        timezone: tzOf(c),
      }),
    );
  });

  // IRM-3.2: the single Sync confirm (over the IRM-3.1 preview) and its apply.
  app.get("/admin/agents/:id/github-sync/confirm", requireAuth, async (c) => {
    if (!c.var.isAdmin || !agentsApi) {
      return new Response("Forbidden", { status: 403 });
    }
    const res = await callApi(
      c,
      agentsApi,
      `/agents/${apiId(c)}/github-sync/preview`,
    );
    if (!res?.ok) return apiErrorFragment(res, "Could not preview the sync.");
    return html(
      renderSyncConfirm(
        c.req.param("id") ?? "",
        (await res.json()) as GithubSyncPreviewView,
        tzOf(c),
      ),
    );
  });

  app.post(
    "/admin/agents/:id/github-sync/apply-confirmed",
    requireAuth,
    async (c) => {
      if (!c.var.isAdmin || !agentsApi) {
        return new Response("Forbidden", { status: 403 });
      }
      const body = await readBody(c);
      const list = (v: unknown): string[] | null =>
        v === undefined
          ? []
          : Array.isArray(v) &&
              v.every((r) => typeof r === "string" && isOrgRepo(r))
            ? (v as string[])
            : null;
      const appAdds = list(body.appAdds);
      const appRemoves = list(body.appRemoves);
      const agentRemoves = list(body.agentRemoves);
      if (!appAdds || !appRemoves || !agentRemoves) {
        return html(renderInstallationReposError(400, "Invalid repo list."), {
          status: 400,
        });
      }
      // The open work seen now, to report what the removals blocked.
      let seen: OpenWorkView[] = [];
      const pre = await callApi(
        c,
        agentsApi,
        `/agents/${apiId(c)}/github-sync/preview`,
      );
      if (pre?.ok) {
        try {
          seen = ((await pre.json()) as GithubSyncPreviewView).openWork ?? [];
        } catch {
          // no preview: nothing is claimed as blocked
        }
      }
      const res = await callApi(
        c,
        agentsApi,
        `/agents/${apiId(c)}/github-sync/apply`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            appAdds,
            appRemoves,
            agentRemoves,
            ...(body.confirmRemovals === true ? { confirmRemovals: true } : {}),
          }),
        },
      );
      if (!res?.ok) return apiErrorFragment(res, "Could not apply the sync.");
      const result = (await res.json()) as GithubSyncApplyView;
      const warnings = result.warnings ?? [];
      return html(
        renderSyncResult(
          result,
          result.status === "applied"
            ? actuallyBlockedWork(
                seen,
                [...(result.appRemoves ?? []), ...(result.agentRemoves ?? [])],
                warnings,
              )
            : [],
          tzOf(c),
        ),
      );
    },
  );

  const splitRepo = (repo: string): [string, string] | null =>
    isOrgRepo(repo) ? (repo.split("/") as [string, string]) : null;
  const repoApiPath = (c: Context<AdminUIEnv>, repo: [string, string]) =>
    `/agents/${apiId(c)}/repos/${encodeURIComponent(repo[0])}/${encodeURIComponent(repo[1])}`;

  app.get("/admin/agents/:id/repos/removal-confirm", requireAuth, async (c) => {
    if (!c.var.isAdmin || !agentsApi) {
      return new Response("Forbidden", { status: 403 });
    }
    const repo = splitRepo(c.req.query("repo") ?? "");
    if (!repo) {
      return html(renderInstallationReposError(400, "Invalid repo."), {
        status: 400,
      });
    }
    const res = await callApi(
      c,
      agentsApi,
      `${repoApiPath(c, repo)}/removal-preview`,
    );
    if (!res?.ok) {
      return apiErrorFragment(res, "Could not preview the removal.");
    }
    return html(
      renderRepoRemovalConfirm(
        c.req.param("id") ?? "",
        (await res.json()) as RepoRemovalPreviewView,
      ),
    );
  });

  app.post(
    "/admin/agents/:id/repos/remove-confirmed",
    requireAuth,
    async (c) => {
      if (!c.var.isAdmin || !agentsApi) {
        return new Response("Forbidden", { status: 403 });
      }
      const name = String((await readBody(c)).repo ?? "");
      const repo = splitRepo(name);
      if (!repo) {
        return html(renderInstallationReposError(400, "Invalid repo."), {
          status: 400,
        });
      }
      let seen: OpenWorkView[] = [];
      const pre = await callApi(
        c,
        agentsApi,
        `${repoApiPath(c, repo)}/removal-preview`,
      );
      if (pre?.ok) {
        try {
          seen = ((await pre.json()) as RepoRemovalPreviewView).openWork ?? [];
        } catch {
          // no preview: nothing is claimed as blocked
        }
      }
      const res = await callApi(c, agentsApi, repoApiPath(c, repo), {
        method: "DELETE",
      });
      if (!res?.ok) return apiErrorFragment(res, "Could not remove the repo.");
      auditDetail(c, { ids: [name] });
      let warning = "";
      try {
        warning = ((await res.json()) as { warning?: string }).warning ?? "";
      } catch {
        // no warning
      }
      const warnings = warning ? warning.split("; ") : [];
      return html(
        renderRepoRemovalResult(
          name,
          actuallyBlockedWork(seen, [name], warnings),
          warnings,
        ),
      );
    },
  );

  const renderAgentSection = async (
    c: Context<AdminUIEnv>,
    section: AgentSection,
    view: AgentSectionView = {},
  ) => {
    const agentId = c.req.param("id") ?? "";
    const agent = await agentService.getDetail(agentId);
    if (!agent) {
      return new Response("Agent not found", { status: 404 });
    }
    const agentDetail: AgentDetail = {
      id: agent.id,
      name: agent.name,
      slackId: agent.slackId ?? null,
      selfHosted: agent.selfHosted,
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      repos: agent.repos,
      authorAllowlist: agent.reviewAuthorAllowlist,
      patchAuthorAllowlist: agent.patchAuthorAllowlist,
      restrictSlackToMembers: agent.restrictSlackToMembers,
      specialty: agent.specialty,
      missingRequiredEnv: agent.missingRequiredEnv,
      modelSignIn: agent.modelSignIn ?? null,
      modelSignInSecret: agent.modelSignInSecret ?? null,
      modelSignInApprovedUrl: agent.modelSignInApprovedUrl ?? null,
      autoPostReviews: agent.autoPostReviews ?? true,
      allowSelfReview: agent.allowSelfReview ?? false,
      minConfidence: agent.minConfidence ?? 75,
      maxFindings: agent.maxFindings ?? 5,
      cleanupMergedWorktrees: agent.cleanupMergedWorktrees ?? true,
      cleanupAfterDays: agent.cleanupAfterDays ?? 14,
      reviewOnRequest: agent.reviewOnRequest ?? true,
      reviewRetentionDays: agent.reviewRetentionDays ?? 30,
      templateApplied: agent.templateApplied,
      ownerEmail: agent.ownerEmail ?? null,
      githubUsername: agent.githubUsername ?? null,
      anthropicIdentityName: agent.anthropicIdentityName ?? null,
      anthropicServiceAccountId: agent.anthropicServiceAccountId ?? null,
      anthropicFederationRuleId: agent.anthropicFederationRuleId ?? null,
      bakedMarketplaces: agent.bakedMarketplaces ?? [],
      imageId: agent.imageId ?? null,
      servicesCount: Object.keys(toServicesMap(agent.services) ?? {}).length,
    };

    if (!(await assertAgentAccess(agentId, c.var.userEmail, c.var.isAdmin))) {
      return new Response("Forbidden", { status: 403 });
    }
    const canManage = await assertCanManageAgent(
      agentId,
      c.var.userEmail,
      c.var.isAdmin,
    );
    const canAdminister = await assertCanAdministerAgent(
      agentId,
      c.var.userEmail,
      c.var.isAdmin,
    );
    const rawError = c.req.query("error") ?? undefined;
    const error = rawError ? (ERROR_MESSAGES[rawError] ?? rawError) : undefined;
    const newToken = view.newToken ?? c.req.query("newToken") ?? undefined;
    const successParam = c.req.query("success");
    const successMsg =
      successParam === "services_saved"
        ? "Services saved."
        : successParam === "service_reset"
          ? "Service restarted."
          : successParam === "manifest_synced"
            ? "Manifest synced successfully."
            : successParam === "reinstalled"
              ? "Slack app reinstalled successfully."
              : successParam === "slack_app_saved"
                ? "Slack app details saved."
                : successParam === "github_username_saved"
                  ? "GitHub username saved."
                  : successParam === "github_username_cleared"
                    ? "GitHub username cleared."
                    : successParam === "github_refresh_requested"
                      ? "Refresh requested. Reload the page to see progress."
                      : successParam === "github_app_installed"
                        ? "Agent app installed."
                        : successParam === "github_app_already_installed"
                          ? "The agent app was already installed on that organization."
                          : successParam === "github_app_uninstalled"
                            ? "Agent app uninstalled."
                            : successParam === "github_app_updated"
                              ? "GitHub App updated."
                              : successParam === "github_app_removed"
                                ? "GitHub App removed."
                                : successParam === "github_app_added"
                                  ? "GitHub App added."
                                  : successParam === "mcp_connected"
                                    ? "MCP server connected."
                                    : successParam === "mcp_disconnected"
                                      ? "MCP server disconnected."
                                      : successParam === "agent_image_saved"
                                        ? "Agent image saved."
                                        : successParam === "template_synced"
                                          ? "Synced with template."
                                          : undefined;
    const warningParam = c.req.query("warning");
    const warning =
      warningParam === "restrict_slack_no_members"
        ? "This agent has no members — enabling restrictSlackToMembers will block all Slack senders."
        : // Free-form warning text (e.g. UAP-2.1's combined-flow GitHub PAT
          // failure carried through the Slack OAuth round trip). Passed through
          // verbatim rather than mapped to a fixed key.
          (warningParam ?? undefined);

    const [envResult, crons, tools, tokens, plugins, members, marketplaces] =
      await Promise.all([
        agentEnvService
          .getByAgentId(agentId)
          .then((e) => e ?? { env: {}, secretKeys: [] }),
        agentCronJobService.listWithRunSummary(agentId),
        agentToolService.list(agentId),
        agentTokenService.listForAgent(agentId),
        agentPluginService.list(agentId),
        agentMemberService.listByAgentId(agentId),
        agentMarketplaceService?.list(agentId) ?? Promise.resolve([]),
      ]);

    // Extension card slots (AEP-2.1/AEP-3.2), grouped by placement; a failing
    // slot is omitted.
    const cards = await renderAgentDetailCardSlots(
      deps.agentDetailCards ?? [],
      {
        agentId,
        userEmail: c.var.userEmail,
        isAdmin: c.var.isAdmin,
        accountId: agent.accountId ?? null,
        timezone: tzOf(c),
      },
      view.cardPlacements,
    );

    // CFGUX-13.2: owners and platform admins get links to the pages that
    // govern the settings shown here; members and others get none.
    const canConfigureAccount =
      canManage &&
      (c.var.isAdmin ||
        scopeCanConfigureAccount(
          await callerScopeResolver(c.var.userEmail, false),
          agent.accountId,
        ));
    const settingLinks = agentSettingLinks(
      canConfigureAccount,
      { accountId: agent.accountId ?? null, specialty: agent.specialty },
      {
        slackConfigToken: Boolean(slackConfigToken),
        githubEnterprise: Boolean(githubEnterpriseApi),
        allowedServices: Boolean(allowedServices && accountServices),
        images: Boolean(accountImagesApi && accountServices),
        templates: Boolean(templateService),
      },
    );

    // AENV-1.5: image selector for callers who can configure the agent.
    const imageCard = await agentImageCard(
      c,
      agentId,
      agent.accountId ?? null,
      agent.imageId ?? null,
      canManage,
      agent.templateApplied,
      settingLinks.image,
    );
    if (imageCard) cards.environment = [...cards.environment, imageCard];

    // IRM-1.4: the repos the agent App's installation covers, for the repos
    // list's coverage warning. Best effort: unknown means no warning.
    const appsState = await githubAppsState(c, agent.accountId);
    const enterpriseConfigured = appsState === "both";
    const githubApp = await primaryGithubApp(agentId);
    let installationRepos: string[] | undefined;
    let installationSync: InstallationSyncView | undefined;
    if (enterpriseConfigured && agentsApi && githubApp !== null) {
      const res = await callApi(
        c,
        agentsApi,
        `/agents/${encodeURIComponent(agentId)}/github-installation/repos`,
      );
      if (res?.ok) {
        try {
          const view = (await res.json()) as InstallationReposView;
          installationRepos = view.orgs.flatMap((o) =>
            o.repos.map((r) => r.fullName),
          );
          installationSync = {
            complete: view.complete,
            syncedAt: view.syncedAt,
            reposSeen: view.reposSeen,
            totalCount: view.totalCount,
            lastError: view.lastError,
            rateLimitResetAt: view.rateLimitResetAt,
            attempts: view.attempts,
            nextAttemptAt: view.nextAttemptAt,
            leaseHolder: view.leaseHolder,
            lastTickAt: view.lastTickAt,
          };
        } catch {
          // unknown: no coverage warning
        }
      }
    }

    // multi-github-apps 1.9: the per-app sections. Best effort: an unreadable
    // list falls back to today's single-app block.
    let githubApps: GithubAppCardApp[] | undefined;
    let githubInstallations: GithubAppCardInstallation[] | undefined;
    if (appsState && agentsApi) {
      const base = `/agents/${encodeURIComponent(agentId)}`;
      const [appsRes, instRes] = await Promise.all([
        callApi(c, agentsApi, `${base}/github-apps`),
        callApi(c, agentsApi, `${base}/github-installations`),
      ]);
      try {
        const list = appsRes?.ok
          ? ((await appsRes.json()) as { apps?: unknown }).apps
          : undefined;
        if (Array.isArray(list)) githubApps = list as GithubAppCardApp[];
      } catch {
        // keep the single-app block
      }
      try {
        const snap = instRes?.ok
          ? (
              (await instRes.json()) as {
                snapshot?: { installations?: unknown };
              }
            ).snapshot
          : undefined;
        if (Array.isArray(snap?.installations)) {
          githubInstallations =
            snap.installations as GithubAppCardInstallation[];
        }
      } catch {
        // no installation rows
      }
    }

    // The Configured card's condition rows. Best effort: never reported (404)
    // or an unreadable answer leaves the card as it is without them.
    let conditions: RenderAgentDetailPageOptionsConditions | undefined;
    if (section === "general" && agentsApi) {
      const res = await callApi(
        c,
        agentsApi,
        `/agents/${encodeURIComponent(agentId)}/conditions`,
      );
      if (res?.ok) conditions = await readConditions(res);
    }

    return html(
      renderAgentDetailPage(
        agentDetail,
        envResult,
        crons,
        tools,
        tokens,
        plugins,
        members,
        c.var.userEmail,
        c.var.isAdmin,
        {
          anthropicFederationEnabled: deps.anthropicFederationEnabled,
          modelSignInForm: Boolean(deps.modelSignInService),
          githubApp,
          settingLinks,
          ...(agentSecretStore
            ? {
                agentSecrets: await agentSecretsView(
                  agentSecretStore,
                  agentId,
                  agent.accountId ?? null,
                  canConfigureAccount,
                ),
              }
            : {}),
          ...(githubApps ? { githubApps } : {}),
          ...(githubInstallations ? { githubInstallations } : {}),
          ...(conditions ? { conditions } : {}),
          section,
          canManage,
          canAdminister,
          error,
          newToken,
          advancedOpen: c.req.query("tokens") === "open",
          successMsg,
          warning,
          timezone: tzOf(c),
          extensionCardsHtml: cards.header,
          sectionCardsHtml: {
            environment: cards.environment,
            integrations: cards.integrations,
            access: cards.access,
            policy: cards.policy,
          },
          queueActivityLinks: deps.queueActivityLinks,
          cronHelp: buildCronHelpLookup(
            specialtyDefaults?.(agentDetail.specialty),
          ),
          pageHelp: deps.pageHelp?.("agent-detail"),
          marketplaces,
          credentialRoutesCard: {
            agentId,
            canManage:
              canManage &&
              !!agentCredentialRouteService?.create &&
              !!agentCredentialRouteService.update &&
              !!agentCredentialRouteService.delete,
            googleServiceAccounts:
              agentCredentialRouteService?.googleServiceAccountsEnabled ===
              true,
            ...(c.req.query("routeError")
              ? { error: c.req.query("routeError") as string }
              : {}),
          },
          ...(agentCredentialRouteService
            ? await credentialRoutesView(
                agentCredentialRouteService,
                agentId,
                envResult,
                githubApp !== null,
                await runtimeCredentialNames(agentId),
              )
            : {}),
          ...(agentMcpServerService
            ? {
                mcpServers: await Promise.all(
                  (await agentMcpServerService.list(agentId)).map(
                    async (view) => ({
                      ...serializeAgentMcpServer(view),
                      authType: view.authType ?? "header",
                      oauthStatus:
                        (await mcpOAuthStore?.getConnection(view.id))?.status ??
                        null,
                    }),
                  ),
                ),
                ...(mcpOAuthConnectService
                  ? {
                      mcpCard: {
                        oauth: {
                          callbackUrl: (serverId: string) =>
                            mcpOAuthConnectService.redirectUri(
                              agentId,
                              serverId,
                            ),
                        },
                        probe: parseProbeStep((k) => c.req.query(k)),
                      } satisfies McpCardOptions,
                    }
                  : {}),
              }
            : {}),
          ...(canManage && agentsApi
            ? {
                servicesCard: {
                  text: servicesToComposeText(toServicesMap(agent.services)),
                  source: agentServicesSource(
                    agent.services ?? null,
                    agent.templateApplied,
                  ),
                  accountId: agent.accountId ?? null,
                  canConfigureAccount,
                  ...(settingLinks.services
                    ? { links: settingLinks.services }
                    : {}),
                  readiness:
                    Object.keys(toServicesMap(agent.services) ?? {}).length > 0
                      ? await readServiceReadiness(c, agentId)
                      : [],
                  ...(c.req.query("servicesResetError")
                    ? { resetError: c.req.query("servicesResetError") }
                    : {}),
                  ...(c.req.query("servicesError")
                    ? { error: c.req.query("servicesError") }
                    : {}),
                  ...(c.req.query("servicesImage")
                    ? { rejectedImage: c.req.query("servicesImage") }
                    : {}),
                },
              }
            : {}),
          ...(appsState ? { githubAppsState: appsState } : {}),
          runtimeCredentialNames: await runtimeCredentialNames(agentId),
          ...(deps.agentSlackAppService
            ? { slackApp: await deps.agentSlackAppService.view(agentId) }
            : {}),
          slackConfigTokenStored: await hasStoredSlackConfigToken(
            deps.slackConfigTokens,
            agent.accountId ?? null,
          ),
          slackConfigTokenWorkspaceMismatch:
            (await resolveSlackConfigTokenRequirement(
              deps.slackConfigTokens,
              agent.accountId ?? null,
              agent.slackTeamId,
            )) === "required",
          ...(installationRepos ? { installationRepos } : {}),
          ...(installationSync ? { installationSync } : {}),
          ...(agentsApi
            ? {
                template: {
                  detached: agent.templateDetached === true,
                  layerOf: await templateLayerLookup(agent),
                },
                templateSettingDrift: await templateSettingDrift(agent),
              }
            : {}),
        },
      ),
    );
  };
  const agentDetailHandler = async (c: Context<AdminUIEnv>) => {
    const section = c.req.param("section") ?? "general";
    if (!isAgentSection(section)) {
      return new Response("Not found", { status: 404 });
    }
    return renderAgentSection(c, section);
  };
  app.get("/admin/agents/:id", requireAuth, agentDetailHandler);
  // Retired section paths keep working: 302 to the section that now holds
  // their cards, query string (banners, anchors' params) preserved.
  for (const [retired, target] of Object.entries(
    RETIRED_AGENT_SECTION_REDIRECTS,
  )) {
    app.get(`/admin/agents/:id/${retired}`, requireAuth, (c) => {
      const qs = new URL(c.req.url).search;
      return c.redirect(
        `${agentSectionPath(c.req.param("id") ?? "", target)}${qs}`,
        302,
      );
    });
  }
  // Constrained to the known sections so other /admin/agents/:id/<x> GET routes
  // (extension-mounted pages) still match; an unknown section falls through to
  // the default 404.
  app.get(
    `/admin/agents/:id/:section{${AGENT_SECTIONS.join("|")}}`,
    requireAuth,
    agentDetailHandler,
  );

  // Setup checklist: outstanding Slack/GitHub steps from real env state.
  app.get("/admin/agents/:id/setup", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    const agent = await agentService.getDetail(agentId);
    if (!agent) {
      return new Response("Agent not found", { status: 404 });
    }
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const envResult = await snapshotEnv(agentEnvService, agentId);
    const steps = deriveAgentSetupSteps(
      agentId,
      envResult?.env ?? {},
      await primaryGithubApp(agentId),
      await runtimeCredentialNames(agentId),
    );
    // SWI-17.3: read-and-clear the Slack hand-off cookie. Anything invalid,
    // expired or for another agent degrades to the plain checklist.
    const rawResume = getCookie(c, SETUP_RESUME_COOKIE);
    if (rawResume !== undefined) deleteCookie(c, SETUP_RESUME_COOKIE);
    const verified = await verifySetupResume(rawResume, sessionSecret);
    const resume = verified?.agentId === agentId ? verified : null;
    let warning = resume?.warning;
    const githubConnected = steps.find((s) => s.id === "github")?.connected;
    if (resume?.resumeGithub && !githubConnected) {
      const appResult = await githubProvisioningService.startAppAutoConnect(
        agentId,
        resume.githubOrg,
        {
          redirectUri: `${appBaseUrl}/admin/agents/${agentId}/connect-github/callback`,
          setupUrl: `${appBaseUrl}/admin/agents/${agentId}/connect-github/installed`,
        },
        { public: resume.ghAppPublic === true },
      );
      if (appResult.ok) {
        setCookie(
          c,
          GITHUB_PROVISION_STATE_COOKIE,
          appResult.provisionStateToken,
          {
            httpOnly: true,
            maxAge: GITHUB_PROVISION_STATE_TTL_SECONDS,
            sameSite: "Lax",
            path: "/",
            secure: appBaseUrl.startsWith("https://"),
          },
        );
        return c.html(
          renderGithubAppManifestRedirectPage(c.var.userEmail, {
            githubOrg: appResult.githubOrg,
            manifest: appResult.manifest,
            warning,
          }),
        );
      }
      warning = `GitHub was not connected — ${appResult.error}`;
    }
    return html(
      renderAgentSetupPage(
        c.var.userEmail,
        { id: agent.id, name: agent.name },
        steps,
        warning,
      ),
    );
  });

  // ─── Env var mutations ────────────────────────────────────────────────────

  app.post("/admin/agents/:id/envs", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let key: string | undefined;
    let value: string | undefined;
    let secretStr: string | undefined;
    try {
      const formData = await c.req.formData();
      key = formData.get("key")?.toString();
      value = formData.get("value")?.toString();
      secretStr = formData.get("secret")?.toString();
    } catch {
      return c.redirect(agentSectionPath(agentId, "environment"), 302);
    }
    if (key && value !== undefined) {
      const isSecret = secretStr === "true";
      const before = await snapshotEnv(agentEnvService, agentId);
      try {
        // Refuses names managed elsewhere (managed-env-names.ts).
        const { env, secretKeys } = await assertManagedEnvWrite({
          agentId,
          env: { [key]: value },
          secretKeys: new Set(isSecret ? [key] : []),
          store: agentEnvService,
          listRoutes: agentCredentialRouteService
            ? () => agentCredentialRouteService.list(agentId)
            : undefined,
          isFederated: async () =>
            deps.anthropicFederationEnabled === true &&
            (await agentService.getDetail(agentId))?.selfHosted === false,
        });
        await agentEnvService.patch(agentId, env, secretKeys);
        auditDetail(c, describeEnvWrite(before, { keys: [key], secretKeys }));
      } catch (err) {
        // WIF-2.1: surface the typed rejection (key names only, never the
        // value) on the agent page instead of a 500.
        if (
          err instanceof AnthropicCredentialsBlockedError ||
          err instanceof ManagedEnvNameError ||
          err instanceof RouteEnvNameError
        ) {
          return c.redirect(
            agentSectionPath(agentId, "environment", { error: err.message }),
            302,
          );
        }
        throw err;
      }
    }
    return c.redirect(agentSectionPath(agentId, "environment"), 302);
  });

  app.post("/admin/agents/:id/envs/delete", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let key: string | undefined;
    try {
      const formData = await c.req.formData();
      key = formData.get("key")?.toString();
    } catch {
      return c.redirect(agentSectionPath(agentId, "environment"), 302);
    }
    if (key) {
      const before = await snapshotEnv(agentEnvService, agentId);
      await agentEnvService.deleteKey(agentId, key);
      auditDetail(c, describeEnvDelete(before, key));
    }
    return c.redirect(agentSectionPath(agentId, "environment"), 302);
  });

  // ─── Agent template (ATP-2.4) ─────────────────────────────────────────────
  // Thin forwards to the ATP-2.2 endpoints through the agents API seam, with
  // the caller's session cookie, so its own auth and 409 rules apply.

  // A per-item reset lands on the section whose row it was clicked from.
  const TEMPLATE_KIND_SECTIONS: Record<string, AgentSection> = {
    env: "environment",
    tool: "tools",
    plugin: "tools",
    cron: "automation",
  };
  const TEMPLATE_KINDS = Object.keys(TEMPLATE_KIND_SECTIONS);

  async function templateAction(
    c: Context<AdminUIEnv>,
    action: "detach" | "reattach" | "reset",
    body?: Record<string, string>,
    section: AgentSection = "general",
  ): Promise<Response> {
    const agentId = c.req.param("id") ?? "";
    if (!agentsApi) return new Response("Not found", { status: 404 });
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const res = await callApi(
      c,
      agentsApi,
      `/agents/${encodeURIComponent(agentId)}/template/${action}`,
      {
        method: "POST",
        ...(body
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      },
    );
    if (res?.ok) {
      if (body?.kind !== undefined && body.key !== undefined) {
        auditDetail(c, { keys: [body.kind], ids: [body.key] });
      }
      return c.redirect(agentSectionPath(agentId, section), 302);
    }
    let message = "Could not update the agent template.";
    try {
      const j = (await res?.json()) as { error?: unknown };
      if (typeof j.error === "string" && j.error) message = j.error;
    } catch {
      // keep the generic message
    }
    return c.redirect(
      agentSectionPath(agentId, section, { error: message }),
      302,
    );
  }

  app.post("/admin/agents/:id/template/detach", requireAuth, (c) =>
    templateAction(c, "detach"),
  );

  app.post("/admin/agents/:id/template/reattach", requireAuth, (c) =>
    templateAction(c, "reattach"),
  );

  // Config-ux 6.2: Sync with template. GET renders the no-write preview and a
  // confirm form; POST runs the one-off sync (a detached agent included, and
  // it stays detached). Not part of the OpenAPI document.
  app.get("/admin/agents/:id/template/sync", requireAuth, async (c) => {
    const agentId = c.req.param("id") ?? "";
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const preview = templateReconcile?.preview;
    if (!preview) return new Response("Not found", { status: 404 });
    const agent = await agentService.getDetail(agentId);
    if (!agent) return new Response("Agent not found", { status: 404 });
    let result: Awaited<ReturnType<typeof preview>>;
    try {
      result = await preview.call(templateReconcile, agentId);
    } catch (err) {
      console.error(
        "[admin-ui]",
        `template sync preview failed for agent ${agentId}:`,
        err,
      );
      return c.redirect(
        agentSectionPath(agentId, "general", {
          error: "Could not preview the template sync.",
        }),
        302,
      );
    }
    return html(
      renderTemplateSyncPage(c.var.userEmail, {
        agent: { id: agent.id, name: agent.name },
        preview: result,
        detached: agent.templateDetached === true,
      }),
    );
  });

  app.post("/admin/agents/:id/template/sync", requireAuth, async (c) => {
    const agentId = c.req.param("id") ?? "";
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const sync = templateReconcile?.sync;
    if (!sync) return new Response("Not found", { status: 404 });
    let syncWarning: string | undefined;
    try {
      const result = await sync.call(templateReconcile, agentId);
      // CFGUX-8.5: the template image is saved even when applying it to the
      // workload failed; surface that as a warning next to the banner.
      if (typeof result.warning === "string" && result.warning !== "") {
        syncWarning = result.warning;
      }
      if (result.incomplete) {
        const names = (result.secrets ?? [])
          .filter((s) => s.status === "missing")
          .map((s) => s.name);
        const missing = `Missing secrets: ${[...new Set(names)].join(", ")}. The template items that need them do not work or were skipped.`;
        syncWarning = syncWarning ? `${syncWarning}; ${missing}` : missing;
      }
      const written = result.settings.filter(
        (s) => s.action === "apply" || s.action === "adopt",
      );
      const addedRepos = result.repos?.add ?? [];
      // CFGUX-10.5: rotated shared credentials, by key only.
      const rotated = (result.rotated ?? []).map((r) => r.key);
      if (written.length > 0 || addedRepos.length > 0 || rotated.length > 0) {
        auditDetail(c, {
          keys: written.map((s) => s.key),
          ...(addedRepos.length > 0 ? { repos: addedRepos } : {}),
          ...(rotated.length > 0 ? { rotated } : {}),
        });
      }
    } catch (err) {
      console.error(
        "[admin-ui]",
        `template sync failed for agent ${agentId}:`,
        err,
      );
      return c.redirect(
        agentSectionPath(agentId, "general", {
          error: "Could not sync with the template.",
        }),
        302,
      );
    }
    return c.redirect(
      agentSectionPath(agentId, "general", {
        success: "template_synced",
        ...(syncWarning ? { warning: syncWarning } : {}),
      }),
      302,
    );
  });

  // Reset to template asks for confirmation first; the POST below is the
  // existing reset, also used by the per-row buttons.
  app.get("/admin/agents/:id/template/reset", requireAuth, async (c) => {
    const agentId = c.req.param("id") ?? "";
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const agent = await agentService.getDetail(agentId);
    if (!agent) return new Response("Agent not found", { status: 404 });
    return html(
      renderTemplateResetConfirmPage(c.var.userEmail, {
        id: agent.id,
        name: agent.name,
      }),
    );
  });

  app.post("/admin/agents/:id/template/reset", requireAuth, async (c) => {
    let kind = "";
    let key = "";
    try {
      const form = await c.req.formData();
      kind = form.get("kind")?.toString() ?? "";
      key = form.get("key")?.toString() ?? "";
    } catch {
      // no body: reset everything
    }
    if (kind !== "" && (!TEMPLATE_KINDS.includes(kind) || key === "")) {
      return c.redirect(
        agentSectionPath(c.req.param("id"), "general", {
          error: "Unknown template item to reset.",
        }),
        302,
      );
    }
    return templateAction(
      c,
      "reset",
      kind === "" ? {} : { kind, key },
      TEMPLATE_KIND_SECTIONS[kind] ?? "general",
    );
  });

  // ─── Repo mutations ───────────────────────────────────────────────────────

  app.post("/admin/agents/:id/repos/add", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let repo: string | undefined;
    try {
      const formData = await c.req.formData();
      repo = formData.get("repo")?.toString()?.trim();
    } catch {
      return c.redirect(agentSectionPath(agentId, "environment"), 302);
    }
    if (!repo || !isOrgRepo(repo)) {
      return c.redirect(
        agentSectionPath(agentId, "environment", {
          error: "invalid_repo_format",
        }),
        302,
      );
    }
    const agent = await agentService.getDetail(agentId);
    if (!agent) {
      return new Response("Agent not found", { status: 404 });
    }
    const existing = agent.repos ?? [];
    const deduped = existing.includes(repo) ? existing : [...existing, repo];
    const collision = describeRepoNameCollision(deduped);
    if (collision) {
      return c.redirect(
        agentSectionPath(agentId, "environment", { error: collision }),
        302,
      );
    }
    const updatedAgent = await agentService.updateFields(agentId, {
      repos: deduped,
    });
    auditSettingsChange(c, agent, updatedAgent, { ids: [repo] });
    return c.redirect(agentSectionPath(agentId, "environment"), 302);
  });

  app.post("/admin/agents/:id/repos/delete", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let repo: string | undefined;
    try {
      const formData = await c.req.formData();
      repo = formData.get("repo")?.toString()?.trim();
    } catch {
      return c.redirect(agentSectionPath(agentId, "environment"), 302);
    }
    if (repo) {
      const agent = await agentService.getDetail(agentId);
      if (!agent) {
        return new Response("Agent not found", { status: 404 });
      }
      const updated = (agent.repos ?? []).filter((r) => r !== repo);
      const updatedAgent = await agentService.updateFields(agentId, {
        repos: updated,
      });
      auditSettingsChange(c, agent, updatedAgent, { ids: [repo] });
    }
    return c.redirect(agentSectionPath(agentId, "environment"), 302);
  });

  // ─── Author allowlist (review) mutations ───────────────────────────────────

  app.post(
    "/admin/agents/:id/review-author-allowlist/add",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      let login: string | undefined;
      try {
        const formData = await c.req.formData();
        login = formData.get("login")?.toString()?.trim();
      } catch {
        return c.redirect(agentSectionPath(agentId, "policy"), 302);
      }
      if (!login || !isGithubLogin(login)) {
        return c.redirect(
          agentSectionPath(agentId, "policy", {
            error: "invalid_author_allowlist_format",
          }),
          302,
        );
      }
      const agent = await agentService.getDetail(agentId);
      if (!agent) {
        return new Response("Agent not found", { status: 404 });
      }
      const existing = agent.reviewAuthorAllowlist ?? [];
      const deduped = existing.includes(login)
        ? existing
        : [...existing, login];
      const updatedAgent = await agentService.updateFields(agentId, {
        reviewAuthorAllowlist: deduped,
      });
      auditSettingsChange(c, agent, updatedAgent);
      return c.redirect(agentSectionPath(agentId, "policy"), 302);
    },
  );

  app.post(
    "/admin/agents/:id/review-author-allowlist/delete",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      let login: string | undefined;
      try {
        const formData = await c.req.formData();
        login = formData.get("login")?.toString()?.trim();
      } catch {
        return c.redirect(agentSectionPath(agentId, "policy"), 302);
      }
      if (login) {
        const agent = await agentService.getDetail(agentId);
        if (!agent) {
          return new Response("Agent not found", { status: 404 });
        }
        const updated = (agent.reviewAuthorAllowlist ?? []).filter(
          (l) => l !== login,
        );
        const updatedAgent = await agentService.updateFields(agentId, {
          reviewAuthorAllowlist: updated,
        });
        auditSettingsChange(c, agent, updatedAgent);
      }
      return c.redirect(agentSectionPath(agentId, "policy"), 302);
    },
  );

  // ─── Author allowlist (patch) mutations ────────────────────────────────────

  app.post(
    "/admin/agents/:id/patch-author-allowlist/add",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      let login: string | undefined;
      try {
        const formData = await c.req.formData();
        login = formData.get("login")?.toString()?.trim();
      } catch {
        return c.redirect(agentSectionPath(agentId, "policy"), 302);
      }
      if (!login || !isGithubLogin(login)) {
        return c.redirect(
          agentSectionPath(agentId, "policy", {
            error: "invalid_author_allowlist_format",
          }),
          302,
        );
      }
      const agent = await agentService.getDetail(agentId);
      if (!agent) {
        return new Response("Agent not found", { status: 404 });
      }
      const existing = agent.patchAuthorAllowlist ?? [];
      const deduped = existing.includes(login)
        ? existing
        : [...existing, login];
      const updatedAgent = await agentService.updateFields(agentId, {
        patchAuthorAllowlist: deduped,
      });
      auditSettingsChange(c, agent, updatedAgent);
      return c.redirect(agentSectionPath(agentId, "policy"), 302);
    },
  );

  app.post(
    "/admin/agents/:id/patch-author-allowlist/delete",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      let login: string | undefined;
      try {
        const formData = await c.req.formData();
        login = formData.get("login")?.toString()?.trim();
      } catch {
        return c.redirect(agentSectionPath(agentId, "policy"), 302);
      }
      if (login) {
        const agent = await agentService.getDetail(agentId);
        if (!agent) {
          return new Response("Agent not found", { status: 404 });
        }
        const updated = (agent.patchAuthorAllowlist ?? []).filter(
          (l) => l !== login,
        );
        const updatedAgent = await agentService.updateFields(agentId, {
          patchAuthorAllowlist: updated,
        });
        auditSettingsChange(c, agent, updatedAgent);
      }
      return c.redirect(agentSectionPath(agentId, "policy"), 302);
    },
  );

  // ─── Slack access + Agent Policy settings ──────────────────────────────────
  //
  // Shared by two forms on the agent detail page: "Slack access"
  // (restrictSlackToMembers) and "Agent Policy" (APM-1.3's six DB-backed
  // policy fields). Each field is read independently and only included in
  // the updateFields() call when present in THIS submission's form data —
  // this lets the two forms share one route without a save from one form
  // silently clobbering the other's fields back to false/defaults. Every
  // checkbox in both forms renders a hidden "false" fallback alongside it
  // (see admin-ui-pages.ts) so an unchecked box still submits a real value
  // rather than being omitted entirely (the standard HTML checkbox gotcha) —
  // that hidden fallback is what makes "this form's box is unchecked"
  // distinguishable from "a different form was submitted, this field is
  // simply absent".

  app.post("/admin/agents/:id/settings", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return c.redirect(agentSectionPath(agentId, "policy"), 302);
    }

    const readBool = (name: string): boolean | undefined => {
      const raw = formData.get(name)?.toString();
      return raw === undefined ? undefined : raw === "true";
    };
    // Defensive: reject non-finite/negative values rather than writing NaN
    // (or a nonsensical negative count) to Postgres — falls back to
    // undefined (leave the field unchanged) instead of throwing or silently
    // persisting garbage. An emptied <input type="number"> submits "" (not
    // undefined), and Number("") is 0 — so blank/whitespace-only input is
    // treated as absent too, otherwise clearing a field would silently zero it.
    const readInt = (name: string): number | undefined => {
      const raw = formData.get(name)?.toString();
      if (raw === undefined || raw.trim() === "") return undefined;
      const parsed = Number(raw);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
    };

    const restrictSlackToMembers = readBool("restrictSlackToMembers");
    const autoPostReviews = readBool("autoPostReviews");
    const allowSelfReview = readBool("allowSelfReview");
    const cleanupMergedWorktrees = readBool("cleanupMergedWorktrees");
    const reviewOnRequest = readBool("reviewOnRequest");
    // Unlike readInt, an invalid value is passed through (NaN included) so the
    // service rejects it with a validation error instead of silently skipping.
    const reviewRetentionRaw = formData.get("reviewRetentionDays")?.toString();
    const reviewRetentionDays =
      reviewRetentionRaw === undefined || reviewRetentionRaw.trim() === ""
        ? undefined
        : Number(reviewRetentionRaw);
    const minConfidence = readInt("minConfidence");
    const maxFindings = readInt("maxFindings");
    const cleanupAfterDays = readInt("cleanupAfterDays");

    // Signed commits live in the AgentEnv table, not on the Agent row. Absent
    // (box hidden for agents without a GitHub App, or another form posted) leaves
    // the row untouched.
    const signedCommits = readBool("signedCommits");
    if (signedCommits === true) {
      await agentEnvService.patch(agentId, { SHIPWRIGHT_SIGNED_COMMITS: "1" });
    } else if (signedCommits === false) {
      await agentEnvService.deleteKey(agentId, "SHIPWRIGHT_SIGNED_COMMITS");
    }

    const beforeSettings = await readBeforeSettings(() =>
      agentService.getDetail(agentId),
    );
    let agent: Awaited<ReturnType<typeof agentService.updateFields>>;
    try {
      agent = await agentService.updateFields(agentId, {
        ...(restrictSlackToMembers !== undefined && { restrictSlackToMembers }),
        ...(autoPostReviews !== undefined && { autoPostReviews }),
        ...(allowSelfReview !== undefined && { allowSelfReview }),
        ...(cleanupMergedWorktrees !== undefined && { cleanupMergedWorktrees }),
        ...(minConfidence !== undefined && { minConfidence }),
        ...(maxFindings !== undefined && { maxFindings }),
        ...(cleanupAfterDays !== undefined && { cleanupAfterDays }),
        ...(reviewOnRequest !== undefined && { reviewOnRequest }),
        ...(reviewRetentionDays !== undefined && { reviewRetentionDays }),
      });
    } catch (err) {
      if (err instanceof UnprocessableEntityError) {
        return c.redirect(
          agentSectionPath(agentId, settingsRedirectSection(formData), {
            error: err.message,
          }),
          302,
        );
      }
      throw err;
    }
    auditSettingsChange(
      c,
      beforeSettings,
      agent,
      signedCommits !== undefined
        ? { envKeys: ["SHIPWRIGHT_SIGNED_COMMITS"] }
        : undefined,
    );
    return redirectWithMembersWarning(
      c,
      agentMemberService,
      agent.id,
      agent.restrictSlackToMembers,
      settingsRedirectSection(formData),
    );
  });

  // AENV-1.5: assign (or clear) the agent's account image through the agents
  // API, which checks the image belongs to the agent's account.
  app.post("/admin/agents/:id/image", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !agentsApi ||
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const form = await c.req.formData().catch(() => new FormData());
    const raw = (form.get("imageId")?.toString() ?? "").trim();
    const res = await callApi(
      c,
      agentsApi,
      `/agents/${encodeURIComponent(agentId)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ imageId: raw === "" ? null : raw }),
      },
    );
    if (!res?.ok) {
      return c.redirect(
        agentSectionPath(agentId, "environment", {
          error: await gheError(res, "Could not update the agent image."),
        }),
        302,
      );
    }
    // AENV-9.1: the image is saved even when applying it to the workload
    // failed; surface that as a warning next to the success banner.
    const saved = (await res.json().catch(() => null)) as {
      warning?: unknown;
    } | null;
    const imageWarning =
      typeof saved?.warning === "string" && saved.warning !== ""
        ? saved.warning
        : undefined;
    return c.redirect(
      agentSectionPath(agentId, "environment", {
        success: "agent_image_saved",
        ...(imageWarning ? { warning: imageWarning } : {}),
      }),
      302,
    );
  });

  // ─── Cron job mutations ───────────────────────────────────────────────────

  app.post("/admin/agents/:id/crons", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let schedule: string | undefined;
    let prompt: string | undefined;
    let channel: string | null = null;
    let user: string | null = null;
    let silent = false;
    let enabled = true;
    let name: string | null = null;
    try {
      const formData = await c.req.formData();
      schedule = formData.get("schedule")?.toString();
      prompt = formData.get("prompt")?.toString();
      channel = formData.get("channel")?.toString() || null;
      user = formData.get("user")?.toString() || null;
      silent =
        formData.get("silent") === "on" || formData.get("silent") === "true";
      const enabledVal = formData.get("enabled");
      // Checkbox: present as "on" when checked, absent (null) when unchecked.
      // Programmatic callers may send "true"/"false" explicitly.
      enabled = enabledVal === "on" || enabledVal === "true";
      name = formData.get("name")?.toString() || null;
    } catch {
      return c.redirect(agentSectionPath(agentId, "automation"), 302);
    }
    if (!schedule || !prompt) {
      return c.redirect(
        agentSectionPath(agentId, "automation", { error: "missing_fields" }),
        302,
      );
    }
    try {
      const created = await agentCronJobService.create(agentId, {
        schedule,
        prompt,
        channel,
        user,
        silent,
        enabled,
        name,
      });
      stageConfigAudit(
        c,
        {
          keys: ["schedule", "prompt", "channel", "user", "silent", "enabled"],
          label: created?.name ?? name,
          changed: { schedule, enabled },
        },
        { targetId: created?.id },
      );
    } catch (err) {
      if (err instanceof UnprocessableEntityError) {
        const msg = err.message.toLowerCase();
        if (msg.includes("invalid cron")) {
          return c.redirect(
            agentSectionPath(agentId, "automation", {
              error: "invalid_schedule",
            }),
            302,
          );
        }
        if (
          msg.includes("channel") ||
          msg.includes("user") ||
          msg.includes("target")
        ) {
          return c.redirect(
            agentSectionPath(agentId, "automation", {
              error: "invalid_target",
            }),
            302,
          );
        }
      }
      return c.redirect(
        agentSectionPath(agentId, "automation", { error: "create_failed" }),
        302,
      );
    }
    return c.redirect(agentSectionPath(agentId, "automation"), 302);
  });

  app.post("/admin/agents/:id/crons/:cronId/toggle", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    const cronId = c.req.param("cronId");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let enabled = true;
    try {
      const formData = await c.req.formData();
      enabled = formData.get("enabled") !== "false";
    } catch {
      // use default
    }
    try {
      const before = await safeRead(() =>
        agentCronJobService.get(agentId, cronId),
      );
      await agentCronJobService.setEnabled(agentId, cronId, enabled);
      stageConfigAudit(c, {
        label: before?.name,
        changes: changesFor(["enabled"], before, { enabled }),
      });
    } catch {
      // ignore errors — redirect back regardless
    }
    return c.redirect(agentSectionPath(agentId, "automation"), 302);
  });

  app.post("/admin/agents/:id/crons/:cronId/update", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    const cronId = c.req.param("cronId");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let schedule = "";
    let prompt = "";
    let channel: string | null = null;
    let preCheck: string | null = null;
    try {
      const formData = await c.req.formData();
      schedule = ((formData.get("schedule") as string | null) ?? "").trim();
      prompt = ((formData.get("prompt") as string | null) ?? "").trim();
      const ch = ((formData.get("channel") as string | null) ?? "").trim();
      channel = ch === "" ? null : ch;
      const pc = ((formData.get("preCheck") as string | null) ?? "").trim();
      preCheck = pc === "" ? null : pc; // empty clears the preCheck
    } catch {
      // fall through to validation
    }
    if (!schedule || !prompt) {
      return c.redirect(
        agentSectionPath(agentId, "automation", {
          error: "schedule and prompt are required",
        }),
        302,
      );
    }
    try {
      // Fetch the existing cron so we (a) block edits to system crons — their
      // contents are owned by reconcileSystemCrons and would be reverted — and
      // (b) forward `user`/`silent`. Without them the service resolves user→null,
      // silent→false and validateDeliveryTarget throws for any DM-routed cron.
      const existing = await agentCronJobService.get(agentId, cronId);
      if (existing.system) {
        return c.redirect(
          agentSectionPath(agentId, "automation", {
            error: "system crons cannot be edited",
          }),
          302,
        );
      }
      await agentCronJobService.update(agentId, cronId, {
        schedule,
        prompt,
        channel,
        preCheck,
        user: existing.user,
        silent: existing.silent,
      });
      stageConfigAudit(c, {
        keys: ["schedule", "prompt", "channel", "preCheck"],
        label: existing.name,
        changes: changesFor(["schedule"], existing, { schedule }),
      });
    } catch (err) {
      // Surface validation errors (e.g. invalid cron expression) back to the page.
      return c.redirect(
        agentSectionPath(agentId, "automation", {
          error: err instanceof Error ? err.message : "cron update failed",
        }),
        302,
      );
    }
    return c.redirect(agentSectionPath(agentId, "automation"), 302);
  });

  app.post("/admin/agents/:id/crons/:cronId/delete", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    const cronId = c.req.param("cronId");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    try {
      const cron = await agentCronJobService.get(agentId, cronId);
      if (cron.system) {
        throw new ForbiddenError("system crons cannot be deleted");
      }
      await agentCronJobService.delete(agentId, cronId);
      stageConfigAudit(c, { label: cron.name });
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return c.redirect(
          agentSectionPath(agentId, "automation", { error: err.message }),
          302,
        );
      }
      // other errors (NotFoundError, etc.) — redirect back silently
    }
    return c.redirect(agentSectionPath(agentId, "automation"), 302);
  });

  // ─── Tool mutations ───────────────────────────────────────────────────────

  app.post("/admin/agents/:id/tools", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let pattern: string | undefined;
    try {
      const formData = await c.req.formData();
      pattern = formData.get("pattern")?.toString();
    } catch {
      return c.redirect(agentSectionPath(agentId, "tools"), 302);
    }
    if (!pattern) {
      return c.redirect(
        agentSectionPath(agentId, "tools", { error: "missing_fields" }),
        302,
      );
    }
    try {
      const tool = await agentToolService.add(agentId, pattern);
      stageConfigAudit(
        c,
        { label: tool?.pattern ?? pattern },
        { targetId: tool?.id },
      );
    } catch {
      // ignore errors — redirect back regardless
    }
    return c.redirect(agentSectionPath(agentId, "tools"), 302);
  });

  app.post("/admin/agents/:id/tools/:toolId/toggle", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    const toolId = c.req.param("toolId");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let enabled = true;
    try {
      const formData = await c.req.formData();
      enabled = formData.get("enabled") !== "false";
    } catch {
      // use default
    }
    try {
      const before = (
        await safeRead(() => agentToolService.list(agentId))
      )?.find((t) => t.id === toolId);
      await agentToolService.toggle(agentId, toolId, enabled);
      stageConfigAudit(c, {
        label: before?.pattern,
        changes: changesFor(["enabled"], before, { enabled }),
      });
    } catch {
      // ignore errors — redirect back regardless
    }
    return c.redirect(agentSectionPath(agentId, "tools"), 302);
  });

  app.post("/admin/agents/:id/tools/:toolId/delete", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    const toolId = c.req.param("toolId");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    try {
      const before = (
        await safeRead(() => agentToolService.list(agentId))
      )?.find((t) => t.id === toolId);
      await agentToolService.remove(agentId, toolId);
      stageConfigAudit(c, { label: before?.pattern });
    } catch {
      // ignore errors — redirect back regardless
    }
    return c.redirect(agentSectionPath(agentId, "tools"), 302);
  });

  // ─── Marketplace mutations (PMK-1.5) ──────────────────────────────────────
  // Same access rule as the tool routes (and the /agents/:id/marketplaces API):
  // an admin or a member of the agent. The baked list has no route here.

  app.post("/admin/agents/:id/marketplaces", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let name: string | undefined;
    let source: string | undefined;
    let ref: string | undefined;
    try {
      const formData = await c.req.formData();
      name = formData.get("name")?.toString().trim();
      source = formData.get("source")?.toString().trim();
      ref = formData.get("ref")?.toString().trim() || undefined;
    } catch {
      return c.redirect(agentSectionPath(agentId, "tools"), 302);
    }
    if (!name || !source) {
      return c.redirect(
        agentSectionPath(agentId, "tools", { error: "missing_fields" }),
        302,
      );
    }
    try {
      const row = await agentMarketplaceService?.upsert(agentId, {
        name,
        source,
        ref,
      });
      // Names only: a source URL can embed credentials.
      stageConfigAudit(
        c,
        { ids: [name], keys: presentKeys({ name, source, ref }) },
        { targetId: row?.id },
      );
    } catch (err) {
      if (err instanceof UnprocessableEntityError) {
        return c.redirect(
          agentSectionPath(agentId, "tools", { error: err.message }),
          302,
        );
      }
      // other errors — redirect back silently, like the tool routes
      return c.redirect(agentSectionPath(agentId, "tools"), 302);
    }
    // Non-blocking: the marketplace is saved; this only recommends pinning.
    if (isUnpinnedMarketplaceRef(ref)) {
      return c.redirect(
        agentSectionPath(agentId, "tools", {
          warning:
            "Marketplace saved without a pinned ref. An empty ref or a branch follows the branch tip, so changes reach this agent without review. Pin a tag or commit sha instead.",
        }),
        302,
      );
    }
    return c.redirect(agentSectionPath(agentId, "tools"), 302);
  });

  app.post("/admin/agents/:id/marketplaces/delete", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let marketplaceId: string | undefined;
    try {
      const formData = await c.req.formData();
      marketplaceId = formData.get("marketplaceId")?.toString();
    } catch {
      return c.redirect(agentSectionPath(agentId, "tools"), 302);
    }
    if (marketplaceId) {
      try {
        const before = (
          await safeRead(
            async () => await agentMarketplaceService?.list(agentId),
          )
        )?.find((m) => m.id === marketplaceId);
        await agentMarketplaceService?.remove(agentId, marketplaceId);
        stageConfigAudit(
          c,
          { ids: [before?.name] },
          { targetId: marketplaceId },
        );
      } catch {
        // already gone, ignore
      }
    }
    return c.redirect(agentSectionPath(agentId, "tools"), 302);
  });

  // ─── MCP server mutations (mcp-proxy 1.2) ─────────────────────────────────
  // Same access rule as the marketplace routes. Credential values are never
  // logged, echoed or put in a redirect: errors carry only service messages,
  // which name fields and never values.

  const mcpBack = (
    agentId: string,
    query?: Record<string, string | undefined>,
  ) => agentSectionPath(agentId, "connections", query);

  async function mcpServerRoute(
    c: Context<AdminUIEnv>,
    run: (
      agentId: string,
      service: NonNullable<typeof agentMcpServerService>,
      form: FormData,
    ) => Promise<void>,
  ): Promise<Response> {
    const agentId = c.req.param("id") ?? "";
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!agentMcpServerService)
      return new Response("Not found", { status: 404 });
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.redirect(mcpBack(agentId), 302);
    }
    try {
      await run(agentId, agentMcpServerService, form);
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return new Response(err.message, { status: 403 });
      }
      if (
        err instanceof UnprocessableEntityError ||
        err instanceof ConflictError ||
        err instanceof NotFoundError ||
        (err instanceof ApiError && err.statusCode === 503)
      ) {
        return c.redirect(mcpBack(agentId, { error: err.message }), 302);
      }
      throw err;
    }
    return c.redirect(mcpBack(agentId), 302);
  }

  const secretScope = async (c: Context<AdminUIEnv>, agentId: string) => ({
    mayUseAccountSecrets: (await accountSecretAccess(c, agentId)).allowed,
  });

  // The token fields of the HTTP form (or a pasted probe token): the secret to
  // reference and the header that sends it. Null when there is none.
  function mcpTokenSecret(
    form: FormData,
  ): { choice: SecretChoice; header: string; scheme: string } | null {
    const text = (k: string) => form.get(k)?.toString() ?? "";
    const probed = text("headerToken").trim();
    if (probed !== "") {
      const header = text("headerName").trim();
      const name = text("secretName").trim();
      if (!header || !name) return null;
      const bare =
        header.toLowerCase() === "authorization" && !/\s/.test(probed);
      return {
        choice: { mode: "new", name, value: probed },
        header,
        scheme: bare ? "Bearer" : "",
      };
    }
    const mode = text("secretMode");
    if (mode !== "new" && mode !== "existing") return null;
    const value = text("secretValue");
    const name = text(mode === "new" ? "secretName" : "existingSecret").trim();
    if (mode === "new" ? value === "" : name === "") return null;
    return {
      choice: { mode, name, value },
      header: text("secretHeader").trim() || "Authorization",
      scheme: text("secretScheme").trim(),
    };
  }

  app.post("/admin/agents/:id/mcp-servers", requireAuth, (c) =>
    mcpServerRoute(c, async (agentId, service, form) => {
      const transport = form.get("transport")?.toString();
      if (transport === "builtin") {
        // Built-in Slack: non-secret settings only, no credentials.
        const b = readBuiltinSlackForm(form);
        const created = await service.create(
          agentId,
          {
            name: SLACK_BUILTIN_NAME,
            transport: "builtin",
            builtin: "slack",
            toolAllowlist: b.toolAllowlist,
            identityLabel: b.identityLabel,
            settings: b.settings,
          },
          c.var.userEmail,
        );
        stageConfigAudit(
          c,
          {
            label: SLACK_BUILTIN_NAME,
            ids: ["builtin"],
            keys: ["toolAllowlist", "identityLabel", "settings"],
          },
          { targetId: created?.id },
        );
        return;
      }
      if (transport !== "stdio" && transport !== "http") {
        throw new UnprocessableEntityError(
          "transport must be stdio, http or builtin",
        );
      }
      const fields = readMcpServerForm(form, transport);
      // With the secret store, a token is saved as a secret the server
      // references; otherwise it is stored on the server row.
      const token =
        transport === "http" && agentSecretStore ? mcpTokenSecret(form) : null;
      // A pasted header token (probe "header" branch) is one credential;
      // otherwise the free-form NAME=value lines.
      const headerToken = token
        ? ""
        : (form.get("headerToken")?.toString() ?? "");
      const creds =
        headerToken !== ""
          ? buildHeaderCredentials(
              form.get("headerName")?.toString() ?? "",
              headerToken,
            )
          : parseCredentialLines(form.get("credentials")?.toString() ?? "");
      if (!creds.ok) throw new UnprocessableEntityError(creds.error);
      const input: CreateAgentMcpServerInput = {
        name: fields.name ?? "",
        transport,
        command: fields.command ?? null,
        args: fields.args ?? [],
        url: fields.url ?? null,
        toolAllowlist: fields.toolAllowlist,
        credentials: creds.credentials,
        identityLabel: fields.identityLabel,
        ...(token
          ? {
              secretHeaders: {
                [token.header]: {
                  secret: token.choice.name,
                  ...(token.scheme ? { scheme: token.scheme } : {}),
                },
              },
            }
          : {}),
      };
      const scope = await secretScope(c, agentId);
      const create = () =>
        service.create(agentId, input, c.var.userEmail, scope);
      let created: Awaited<ReturnType<typeof create>>;
      if (token && agentSecretStore) {
        // Refused input must not leave a secret behind.
        validateMcpServerInput(input);
        created = await withSecret({
          store: agentSecretStore,
          agentId,
          choice: token.choice,
          ...scope,
          run: create,
        });
      } else {
        created = await create();
      }
      // Field names only: never a URL, command argument, credential or header.
      stageConfigAudit(
        c,
        {
          label: created?.name ?? fields.name,
          ids: [transport],
          keys: [
            ...presentKeys({
              name: fields.name,
              command: fields.command,
              args: fields.args,
              url: fields.url,
              toolAllowlist: fields.toolAllowlist,
              identityLabel: fields.identityLabel,
            }),
            ...(Object.keys(creds.credentials).length > 0
              ? ["credentials"]
              : []),
            ...(token ? ["secretHeaders"] : []),
          ],
        },
        { targetId: created?.id },
      );
    }),
  );

  app.post("/admin/agents/:id/mcp-servers/:serverId/update", requireAuth, (c) =>
    mcpServerRoute(c, async (agentId, service, form) => {
      const serverId = c.req.param("serverId") ?? "";
      const existing = (await service.list(agentId)).find(
        (s) => s.id === serverId,
      );
      if (!existing) throw new NotFoundError("MCP server not found");
      if (existing.transport === "builtin") {
        const b = readBuiltinSlackForm(form);
        await service.update(
          agentId,
          serverId,
          {
            toolAllowlist: b.toolAllowlist,
            identityLabel: b.identityLabel,
            settings: b.settings,
          },
          c.var.userEmail,
        );
        stageConfigAudit(c, {
          label: existing.name,
          keys: ["toolAllowlist", "identityLabel", "settings"],
        });
        return;
      }
      const fields = readMcpServerForm(form, existing.transport);
      const rawCreds = form.get("credentials")?.toString() ?? "";
      // Blank = keep the stored set; any text replaces the whole set.
      let credentials: Record<string, string> | undefined;
      if (rawCreds.trim() !== "") {
        const creds = parseCredentialLines(rawCreds);
        if (!creds.ok) throw new UnprocessableEntityError(creds.error);
        credentials = creds.credentials;
      }
      const approval = form.get("approveSecret")?.toString();
      if (
        approval !== undefined &&
        approval !== mcpApprovalToken(existing.secretHeaders ?? {})
      ) {
        throw new ConflictError(APPROVAL_STALE);
      }
      await service.update(
        agentId,
        serverId,
        {
          ...fields,
          ...(credentials ? { credentials } : {}),
          // Setting the references again is an owner's approval of them.
          ...(approval !== undefined && existing.secretHeaders
            ? { secretHeaders: existing.secretHeaders }
            : {}),
        },
        c.var.userEmail,
        await secretScope(c, agentId),
      );
      stageConfigAudit(c, {
        label: existing.name,
        keys: [...presentKeys(fields), ...(credentials ? ["credentials"] : [])],
      });
    }),
  );

  app.post("/admin/agents/:id/mcp-servers/:serverId/toggle", requireAuth, (c) =>
    mcpServerRoute(c, async (agentId, service, form) => {
      const serverId = c.req.param("serverId") ?? "";
      const enabled = form.get("enabled")?.toString() === "true";
      const before = (await safeRead(() => service.list(agentId)))?.find(
        (s) => s.id === serverId,
      );
      await service.update(agentId, serverId, { enabled });
      stageConfigAudit(c, {
        label: before?.name,
        changes: changesFor(["enabled"], before, { enabled }),
      });
    }),
  );

  app.post("/admin/agents/:id/mcp-servers/:serverId/delete", requireAuth, (c) =>
    mcpServerRoute(c, async (agentId, service) => {
      const serverId = c.req.param("serverId") ?? "";
      const before = (await safeRead(() => service.list(agentId)))?.find(
        (s) => s.id === serverId,
      );
      await service.delete(agentId, serverId);
      stageConfigAudit(c, { label: before?.name });
    }),
  );

  app.post("/admin/agents/:id/credential-routes", requireAuth, (c) =>
    credentialRouteRoute(c, async (agentId, service, form) => {
      const f = readCredentialRouteForm(form);
      const scope = await secretScope(c, agentId);
      const kind = f.kind as CredentialRouteKind;
      // Only an http route names variables.
      const envVars =
        kind === "http"
          ? {
              ...(f.urlEnvVar ? { urlEnvVar: f.urlEnvVar } : {}),
              ...(f.tokenEnvVar ? { tokenEnvVar: f.tokenEnvVar } : {}),
            }
          : {};
      const npm = kind === "npm";
      const base = {
        name: f.name,
        kind,
        upstream: f.upstream,
        // The form has no method or path fields for npm routes.
        policy: npm ? defaultNpmPolicy() : f.policy,
        ...envVars,
        ...(npm ? npmRouteInput(f) : {}),
      };
      // "platform" (and a form with no mode) names a platform credential.
      const secretName =
        agentSecretStore &&
        (f.secretMode === "new" || f.secretMode === "existing")
          ? (f.secretName ?? "")
          : null;
      // Likewise for a Google service account.
      const googleSource =
        secretName === null &&
        f.googleServiceAccount !== undefined &&
        (f.secretMode === "google" ||
          (f.secretMode === undefined && f.platformCredential === undefined))
          ? `${GOOGLE_SERVICE_ACCOUNT_SOURCE_PREFIX}${f.googleServiceAccount}`
          : null;
      if (f.secretMode === "google" && googleSource === null) {
        throw new UnprocessableEntityError(
          "enter the Google service account the route uses",
        );
      }
      if (
        secretName === null &&
        googleSource === null &&
        f.platformCredential === undefined
      ) {
        throw new UnprocessableEntityError(
          f.secretMode === "platform" || !agentSecretStore
            ? "choose a platform credential"
            : "choose a new secret, an existing secret or a platform credential",
        );
      }
      const create = () =>
        service.create?.(
          agentId,
          {
            ...base,
            credentialSource:
              secretName !== null
                ? `secret:${secretName}`
                : (googleSource ?? `platform:${f.platformCredential}`),
          },
          scope,
        ) ?? Promise.resolve(undefined);
      let created: Awaited<ReturnType<typeof create>>;
      if (secretName !== null && agentSecretStore) {
        // Refused input must not leave a secret behind.
        validateCredentialRouteInput({
          ...base,
          credentialSource: `secret:${secretName}`,
        });
        if (kind === "http" && !base.urlEnvVar) {
          throw new UnprocessableEntityError(
            "urlEnvVar is required: the agent reaches the service through it",
          );
        }
        created = await withSecret({
          store: agentSecretStore,
          agentId,
          choice: {
            mode: f.secretMode as "new" | "existing",
            name: secretName,
            value: f.credentialValue ?? "",
          },
          ...scope,
          run: create,
        });
      } else {
        created = await create();
      }
      stageConfigAudit(
        c,
        {
          label: f.name,
          keys: presentKeys(f),
          ...(secretName ? { ids: [secretName] } : {}),
        },
        { targetId: created?.id },
      );
    }),
  );

  app.post(
    "/admin/agents/:id/credential-routes/:routeId/update",
    requireAuth,
    (c) =>
      credentialRouteRoute(c, async (agentId, service, form) => {
        const routeId = c.req.param("routeId") ?? "";
        const existing = (await service.list(agentId)).find(
          (r) => r.id === routeId,
        );
        if (
          !existing ||
          existing.id.startsWith(PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX)
        ) {
          throw new NotFoundError("credential route not found");
        }
        const f = readCredentialRouteForm(form);
        const wasNpm = existing.kind === "npm";
        if (
          f.approveSecret !== undefined &&
          f.approveSecret !==
            routeApprovalToken(
              existing.credentialSource,
              existing.policy.rules,
              wasNpm ? existing.policy : undefined,
            )
        ) {
          throw new ConflictError(APPROVAL_STALE);
        }
        const npm = f.kind === "npm";
        // Keep the stored additive rules: the form edits methods and paths
        // only, and neither of them on an npm route.
        const formPolicy = existing.policy.rules
          ? { ...f.policy, rules: existing.policy.rules }
          : f.policy;
        const policy = !npm
          ? formPolicy
          : wasNpm
            ? existing.policy
            : defaultNpmPolicy();
        // Only the npm form moves a route to another secret.
        const secretName =
          npm &&
          agentSecretStore &&
          (f.secretMode === "new" || f.secretMode === "existing")
            ? (f.secretName ?? "")
            : null;
        const ignored = ignoredCredentialInput(
          form,
          existing.credentialSource,
          secretName !== null,
        );
        if (ignored) throw new UnprocessableEntityError(ignored);
        const input = {
          name: f.name,
          kind: f.kind as CredentialRouteKind,
          upstream: f.upstream,
          policy,
          ...(npm ? npmRouteInput(f) : {}),
          // Absent from the form keeps them; a non-http route has none.
          ...(f.kind !== "http"
            ? { urlEnvVar: null, tokenEnvVar: null }
            : {
                ...(f.urlEnvVar !== undefined
                  ? { urlEnvVar: f.urlEnvVar }
                  : {}),
                ...(f.tokenEnvVar !== undefined
                  ? { tokenEnvVar: f.tokenEnvVar }
                  : {}),
              }),
          // Setting the source again is an owner's approval of it.
          ...(secretName !== null
            ? { credentialSource: `secret:${secretName}` }
            : f.approveSecret !== undefined
              ? { credentialSource: existing.credentialSource }
              : {}),
        };
        const scope = await secretScope(c, agentId);
        const update = async () => {
          await service.update?.(agentId, routeId, input, scope);
        };
        if (secretName !== null && agentSecretStore) {
          // Refused input must not leave a secret behind.
          validateCredentialRouteInput(input);
          await withSecret({
            store: agentSecretStore,
            agentId,
            choice: {
              mode: f.secretMode as "new" | "existing",
              name: secretName,
              value: f.credentialValue ?? "",
            },
            ...scope,
            run: update,
          });
        } else {
          await update();
        }
        stageConfigAudit(c, {
          label: existing.name,
          keys: presentKeys(f),
          ...(secretName ? { ids: [secretName] } : {}),
        });
      }),
  );

  app.post(
    "/admin/agents/:id/credential-routes/:routeId/delete",
    requireAuth,
    (c) =>
      credentialRouteRoute(c, async (agentId, service) => {
        const routeId = c.req.param("routeId") ?? "";
        const before = (await safeRead(() => service.list(agentId)))?.find(
          (r) => r.id === routeId,
        );
        if (before?.id.startsWith(PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX)) {
          throw new NotFoundError("credential route not found");
        }
        await service.delete?.(agentId, routeId);
        stageConfigAudit(c, { label: before?.name });
      }),
  );

  // ─── MCP OAuth connect (mcp-oauth 1.3) ────────────────────────────────────
  // Probe a URL, then branch: oauth -> Connect, header -> masked token form
  // (the create route above), none -> plain save. Client secrets, codes and
  // tokens are never logged, rendered or put in a redirect.

  async function mcpOAuthRoute(
    c: Context<AdminUIEnv>,
    needsForm: boolean,
    run: (
      agentId: string,
      oauth: NonNullable<typeof mcpOAuthConnectService>,
      servers: NonNullable<typeof agentMcpServerService>,
      form: FormData,
    ) => Promise<Response>,
  ): Promise<Response> {
    const agentId = c.req.param("id") ?? "";
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!agentMcpServerService || !mcpOAuthConnectService) {
      return new Response("Not found", { status: 404 });
    }
    let form = new FormData();
    if (needsForm) {
      try {
        form = await c.req.formData();
      } catch {
        return c.redirect(mcpBack(agentId), 302);
      }
    }
    try {
      return await run(
        agentId,
        mcpOAuthConnectService,
        agentMcpServerService,
        form,
      );
    } catch (err) {
      // Service errors carry safe messages (field names, never values).
      if (err instanceof ApiError) {
        return c.redirect(mcpBack(agentId, { error: err.message }), 302);
      }
      throw err;
    }
  }

  app.post("/admin/agents/:id/mcp-servers/probe", requireAuth, (c) =>
    mcpOAuthRoute(c, true, async (agentId, oauth, servers, form) => {
      const name = form.get("name")?.toString().trim() ?? "";
      const url = form.get("url")?.toString().trim() ?? "";
      if (!name || !url) {
        throw new UnprocessableEntityError("name and url are required");
      }
      const result = await oauth.probe(url);
      // The probed URL is never recorded: it can carry credentials.
      stageConfigAudit(c, { label: name, keys: ["name", "url"] });
      const step: Record<string, string> = {
        mcpProbe: result.authType,
        mcpName: name,
        mcpUrl: url,
      };
      if (result.authType === "oauth") {
        // The callback URL embeds the server id, so the server is created now
        // (no credentials) and Advanced can show the exact URL to register.
        const created = await servers.create(
          agentId,
          {
            name,
            transport: "http",
            command: null,
            args: [],
            url,
            toolAllowlist: [],
            credentials: {},
          },
          c.var.userEmail,
        );
        step.mcpServer = created.id;
        stageConfigAudit(c, {}, { targetId: created.id });
        if (result.issuer) step.mcpIssuer = result.issuer;
        if (result.supportsAutoRegistration) step.mcpAuto = "1";
      }
      return c.redirect(mcpBack(agentId, step), 302);
    }),
  );

  app.post(
    "/admin/agents/:id/mcp-servers/:serverId/oauth/start",
    requireAuth,
    (c) =>
      mcpOAuthRoute(c, true, async (agentId, oauth, servers, form) => {
        const serverId = c.req.param("serverId") ?? "";
        const identityLabel = form.get("identityLabel")?.toString().trim();
        if (identityLabel) {
          await servers.update(agentId, serverId, { identityLabel });
        }
        const clientId = form.get("clientId")?.toString().trim() || null;
        const clientSecret = form.get("clientSecret")?.toString() || null;
        stageConfigAudit(c, {
          keys: presentKeys({
            identityLabel: identityLabel || undefined,
            clientId: clientId ?? undefined,
            clientSecret: clientId && clientSecret ? clientSecret : undefined,
          }),
        });
        const out = await oauth.start(agentId, serverId, {
          clientId,
          clientSecret: clientId ? clientSecret : null,
          createdBy: c.var.userEmail,
        });
        return c.redirect(out.authorizationUrl, 302);
      }),
  );

  // Shared redirect URI of CIMD sign-ins (mcp-oauth-cimd.ts). It only forwards
  // to the per-server callback named in `state`, which does every check, so it
  // decides nothing itself. The target is always a same-origin path.
  app.get(CIMD_CALLBACK_PATH, requireAuth, (c) => {
    const url = new URL(c.req.url);
    const target = parseCimdState(url.searchParams.get("state") ?? "");
    if (!target) return c.redirect("/admin/agents", 302);
    return c.redirect(
      `/admin/agents/${encodeURIComponent(target.agentId)}/mcp-servers/${encodeURIComponent(target.serverId)}/oauth/callback${url.search}`,
      302,
    );
  });

  // The provider redirects the browser here. It completes the sign-in as the
  // signed-in user and returns to the Connections section with a flash.
  app.get(
    "/admin/agents/:id/mcp-servers/:serverId/oauth/callback",
    requireAuth,
    (c) =>
      mcpOAuthRoute(c, false, async (agentId, oauth) => {
        const serverId = c.req.param("serverId") ?? "";
        await oauth.callback(
          agentId,
          serverId,
          new URL(c.req.url).searchParams,
          { email: c.var.userEmail, isAdmin: c.var.isAdmin },
        );
        if (c.var.userEmail) {
          await mcpServerAuthorizer?.markAuthorized(
            agentId,
            serverId,
            c.var.userEmail,
          );
        }
        return c.redirect(mcpBack(agentId, { success: "mcp_connected" }), 302);
      }),
  );

  app.post(
    "/admin/agents/:id/mcp-servers/:serverId/oauth/disconnect",
    requireAuth,
    (c) =>
      mcpOAuthRoute(c, false, async (agentId, oauth) => {
        await oauth.disconnect(agentId, c.req.param("serverId") ?? "");
        return c.redirect(
          mcpBack(agentId, { success: "mcp_disconnected" }),
          302,
        );
      }),
  );

  // ─── Plugin mutations (PUI-1.2) ───────────────────────────────────────────
  // Same access rule as the marketplace routes. The spec is the canonical
  // Claude install spec: "<plugin>@<marketplace>", or a bare "<plugin>" which
  // defaults to the built-in shipwright marketplace.

  app.post("/admin/agents/:id/plugins", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let raw: string | undefined;
    try {
      const formData = await c.req.formData();
      raw = formData.get("spec")?.toString().trim();
    } catch {
      return c.redirect(agentSectionPath(agentId, "tools"), 302);
    }
    const redirectError = (message: string) =>
      c.redirect(agentSectionPath(agentId, "tools", { error: message }), 302);
    if (!raw) return redirectError("missing_fields");
    try {
      const spec = normalizePluginSpec(raw);
      const plugin = await agentPluginService.add(agentId, spec);
      stageConfigAudit(
        c,
        { ids: [plugin?.name ?? spec] },
        { targetId: plugin?.id },
      );
    } catch (err) {
      if (err instanceof UnprocessableEntityError) {
        return redirectError(err.message);
      }
      // other errors — redirect back silently, like the tool routes
    }
    return c.redirect(agentSectionPath(agentId, "tools"), 302);
  });

  app.post("/admin/agents/:id/plugins/delete", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let pluginId: string | undefined;
    try {
      const formData = await c.req.formData();
      pluginId = formData.get("pluginId")?.toString();
    } catch {
      return c.redirect(agentSectionPath(agentId, "tools"), 302);
    }
    if (pluginId) {
      try {
        const before = (
          await safeRead(() => agentPluginService.list(agentId))
        )?.find((p) => p.id === pluginId);
        await agentPluginService.remove?.(agentId, pluginId);
        stageConfigAudit(c, { ids: [before?.name] }, { targetId: pluginId });
      } catch {
        // already gone, ignore
      }
    }
    return c.redirect(agentSectionPath(agentId, "tools"), 302);
  });

  // ─── Token mutations ──────────────────────────────────────────────────────

  app.post("/admin/agents/:id/tokens", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let label: string | undefined;
    try {
      const formData = await c.req.formData();
      label = formData.get("label")?.toString() || undefined;
    } catch {
      return c.redirect(agentSectionPath(agentId, "general"), 302);
    }
    const agent = await agentService.getDetail(agentId);
    if (!agent) {
      return new Response("Agent not found", { status: 404 });
    }
    try {
      const { token: created, rawToken } = await agentTokenService.create(
        agentId,
        label,
        await resolveAgentMintKind({
          isAdmin: c.var.isAdmin,
          callerEmail: c.var.userEmail,
          selfHosted: agent.selfHosted,
          agentAccountId: agent.accountId,
          callerScopeResolver,
        }),
      );
      auditDetail(c, {
        tokenId: created.id,
        kind: agentTokenKindOf(created.kind),
        ...(created.label ? { label: created.label } : {}),
      });
      // Render the page directly (200) rather than redirecting with the token in the URL.
      // A redirect would expose the raw token in server access logs and browser history.
      // Overview shows header cards only, so no other extension card is rendered.
      return await renderAgentSection(c, "general", {
        newToken: rawToken,
        cardPlacements: ["header"],
      });
    } catch {
      return c.redirect(
        agentSectionPath(agentId, "general", { error: "create_failed" }),
        302,
      );
    }
  });

  app.post(
    "/admin/agents/:id/tokens/:tokenId/revoke",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      const tokenId = c.req.param("tokenId");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        const existing = (await agentTokenService.listForAgent(agentId)).find(
          (t) => t.id === tokenId,
        );
        await agentTokenService.revoke(tokenId, agentId);
        auditDetail(c, {
          tokenId,
          ...(existing
            ? {
                kind: agentTokenKindOf(existing.kind),
                ...(existing.label ? { label: existing.label } : {}),
              }
            : {}),
        });
      } catch {
        // ignore errors — redirect back regardless
      }
      return c.redirect(
        agentSectionPath(agentId, "general", { tokens: "open" }),
        302,
      );
    },
  );

  // ─── Provisioning state constants ────────────────────────────────────────
  // PROVISION_STATE_COOKIE / PROVISION_STATE_TTL_SECONDS now live in
  // slack-provisioning-service.ts (UAP-1.1); GITHUB_PROVISION_STATE_COOKIE /
  // GITHUB_PROVISION_STATE_TTL_SECONDS / GITHUB_ORG_PATTERN now live in
  // github-provisioning-service.ts (UAP-1.2) — re-imported above so every
  // route in this file keeps using the same names.

  // ─── Manifest sync ────────────────────────────────────────────────────────

  app.post("/admin/agents/:id/sync-manifest", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const agent = await agentService.getDetail(agentId);
    if (!agent) return new Response("Agent not found", { status: 404 });

    let xoxpToken: string | undefined;
    try {
      const formData = await c.req.formData();
      xoxpToken = formData.get("xoxpToken")?.toString();
    } catch {
      return c.redirect(
        agentSectionPath(agentId, "general", { error: "missing_fields" }),
        302,
      );
    }

    // A pasted token wins and must be well-formed; with none pasted, a stored
    // Slack config token (account row, else default) is minted instead.
    xoxpToken = xoxpToken?.trim() || undefined;
    // SWI-18.3: a stored token belongs to one workspace; when this app lives in
    // another, the stored token cannot sync it, so a pasted token is required.
    if (
      !xoxpToken &&
      (await resolveSlackConfigTokenRequirement(
        deps.slackConfigTokens,
        agent.accountId ?? null,
        agent.slackTeamId,
      )) === "required"
    ) {
      return c.redirect(
        agentSectionPath(agentId, "general", {
          error:
            "This Slack app is in a different Slack workspace than the stored Slack config token. Paste a Slack app configuration token (xoxe.xoxp-) for the app's workspace.",
        }),
        302,
      );
    }
    if (
      xoxpToken
        ? !xoxpToken.startsWith("xoxe.xoxp-")
        : !(await hasStoredSlackConfigToken(
            deps.slackConfigTokens,
            agent.accountId ?? null,
          ))
    ) {
      return c.redirect(
        agentSectionPath(agentId, "general", {
          error: "Slack app configuration token must start with xoxe.xoxp-",
        }),
        302,
      );
    }

    let slackApp: SlackAppDetails;
    try {
      slackApp = (await deps.agentSlackAppService?.read(agentId)) ?? {};
    } catch {
      return c.redirect(
        agentSectionPath(agentId, "general", {
          error:
            "The stored Slack app details cannot be read. Enter them again.",
        }),
        302,
      );
    }
    const { appId, clientId, clientSecret, signingSecret } = slackApp;
    if (!appId) {
      return c.redirect(
        agentSectionPath(agentId, "general", {
          error:
            "No Slack app ID is stored for this agent. Enter it under Slack app details.",
        }),
        302,
      );
    }

    try {
      const redirectUri = `${appBaseUrl}/admin/agents/${agentId}/connect-slack/callback`;
      const manifest = buildAgentManifest(agent.name, redirectUri);
      await withSlackConfigToken(
        deps.slackConfigTokens,
        { pasted: xoxpToken, accountId: agent.accountId ?? null },
        (token) => slackClient.updateAppManifest(token, appId, manifest),
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Unknown error syncing manifest.";
      return c.redirect(
        agentSectionPath(agentId, "general", { error: msg }),
        302,
      );
    }

    // If the agent has OAuth credentials stored, trigger a reinstall via Slack OAuth
    if (clientId && clientSecret && signingSecret) {
      // Sign a provision-state cookie so the connect-slack callback can exchange the code
      const now = Math.floor(Date.now() / 1000);
      const provisionToken = await sign(
        {
          agentId,
          clientId,
          clientSecret,
          signingSecret,
          appId,
          iat: now,
          exp: now + PROVISION_STATE_TTL_SECONDS,
        },
        sessionSecret,
        "HS256",
      );
      setCookie(c, PROVISION_STATE_COOKIE, provisionToken, {
        httpOnly: true,
        maxAge: PROVISION_STATE_TTL_SECONDS,
        sameSite: "Lax",
        path: "/",
        secure: appBaseUrl.startsWith("https://"),
      });

      // Build the Slack OAuth v2 authorize URL — use the canonical scope list
      // exported from slack-provisioning-client.ts so this stays in sync with
      // what buildAgentManifest declares.
      const scopes = AGENT_BOT_SCOPES.join(",");
      const redirectUri = `${appBaseUrl}/admin/agents/${agentId}/connect-slack/callback`;
      const oauthParams = new URLSearchParams({
        client_id: clientId,
        scope: scopes,
        redirect_uri: redirectUri,
      });
      return c.redirect(
        `https://slack.com/oauth/v2/authorize?${oauthParams.toString()}`,
        302,
      );
    }

    return c.redirect(
      agentSectionPath(agentId, "general", { success: "manifest_synced" }),
      302,
    );
  });

  // Enters the Slack app's details for an agent that has none (provisioned
  // before they were saved). Blank fields keep what is stored; the secrets are
  // never shown again.
  app.post("/admin/agents/:id/slack-app", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!(await agentService.getDetail(agentId))) {
      return new Response("Agent not found", { status: 404 });
    }
    const back = (query: Record<string, string>) =>
      c.redirect(agentSectionPath(agentId, "general", query), 302);
    if (!deps.agentSlackAppService) {
      return back({ error: "Slack app details are not configured." });
    }

    const details: SlackAppDetails = {};
    try {
      const formData = await c.req.formData();
      for (const field of [
        "appId",
        "clientId",
        "clientSecret",
        "signingSecret",
      ] as const) {
        const value = formData.get(field)?.toString().trim();
        if (value) details[field] = value;
      }
    } catch {
      return back({ error: "missing_fields" });
    }
    if (Object.keys(details).length === 0) {
      return back({ error: "missing_fields" });
    }
    if (details.appId && !SLACK_APP_ID_RE.test(details.appId)) {
      return back({ error: "A Slack app ID looks like A0123ABCD." });
    }
    await deps.agentSlackAppService.save(agentId, details);
    return back({ success: "slack_app_saved" });
  });

  // ─── connect-slack (UAP-1.1) ───────────────────────────────────────────────
  // Per-agent equivalents of the legacy /admin/provision/* Slack wizard,
  // scoped to an already-existing agent id. All three delegate to the same
  // SlackProvisioningService the wizard now calls — pure routing/rendering
  // here, no business logic.

  app.post("/admin/agents/:id/connect-slack", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }

    let xoxpToken: string | undefined;
    try {
      const formData = await c.req.formData();
      xoxpToken = formData.get("xoxpToken")?.toString();
    } catch {
      return c.redirect(
        agentSectionPath(agentId, "connections", { error: "missing_fields" }),
        302,
      );
    }

    const result = await slackProvisioningService.startConnect(
      agentId,
      xoxpToken,
      `${appBaseUrl}/admin/agents/${agentId}/connect-slack/callback`,
    );

    if (!result.ok) {
      return c.redirect(
        agentSectionPath(agentId, "connections", { error: result.error }),
        302,
      );
    }

    setCookie(c, PROVISION_STATE_COOKIE, result.provisionStateToken, {
      httpOnly: true,
      maxAge: PROVISION_STATE_TTL_SECONDS,
      sameSite: "Lax",
      path: "/",
      secure: appBaseUrl.startsWith("https://"),
    });

    return c.redirect(result.oauthRedirectUrl, 302);
  });

  app.get(
    "/admin/agents/:id/connect-slack/callback",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      const userEmail = c.var.userEmail;

      const rawStateCookie = getCookie(c, PROVISION_STATE_COOKIE);
      const code = c.req.query("code");
      const result = await slackProvisioningService.completeConnect(
        rawStateCookie,
        code,
        `${appBaseUrl}/admin/agents/${agentId}/connect-slack/callback`,
      );

      if (result.outcome === "invalid_state") {
        deleteCookie(c, PROVISION_STATE_COOKIE);
        return html(
          renderProvisionCompletePage(userEmail, {
            success: false,
            error: result.error,
          }),
        );
      }

      if (result.outcome === "missing_code") {
        // Cookie must remain intact so the user can restart the provision flow.
        return html(
          renderProvisionCompletePage(userEmail, {
            success: false,
            error: result.error,
          }),
        );
      }

      // Every other outcome consumed the cookie's OAuth code — clear it now.
      deleteCookie(c, PROVISION_STATE_COOKIE);

      if (result.outcome === "exchange_failed") {
        return html(
          renderProvisionCompletePage(userEmail, {
            success: false,
            error: result.error,
          }),
        );
      }

      // A non-fatal GitHub PAT storage failure from the combined create+connect
      // flow (UAP-2.1) rode through Slack's OAuth round trip in the signed
      // cookie — surface it now so the operator isn't misled into believing
      // GH_TOKEN was stored.
      const ghConnectWarning = result.ghConnectError
        ? result.ghConnectSource === "app"
          ? `GitHub was not connected — storing the GitHub App credentials failed: ${result.ghConnectError}`
          : `GitHub was not connected — storing the PAT failed: ${result.ghConnectError}`
        : undefined;

      // SWI-17.3: a carried GitHub step hands off to the setup page via a
      // short-lived signed cookie (the Slack cookie is consumed above).
      if (result.resumeGithub) {
        setCookie(
          c,
          SETUP_RESUME_COOKIE,
          await signSetupResume(
            {
              agentId: result.agentId,
              githubOrg: result.githubOrg,
              ghAppPublic: result.ghAppPublic,
              resumeGithub: true,
              warning: ghConnectWarning,
            },
            sessionSecret,
          ),
          {
            httpOnly: true,
            maxAge: SETUP_RESUME_TTL_SECONDS,
            sameSite: "Lax",
            path: "/",
            secure: appBaseUrl.startsWith("https://"),
          },
        );
        if (result.outcome === "reinstalled") {
          return c.redirect(`/admin/agents/${result.agentId}/setup`, 302);
        }
      }

      if (result.outcome === "reinstalled") {
        const query = ghConnectWarning
          ? `?success=reinstalled&warning=${encodeURIComponent(ghConnectWarning)}`
          : "?success=reinstalled";
        return c.redirect(
          `${agentSectionPath(result.agentId, "connections")}${query}`,
          302,
        );
      }

      // result.outcome === "needs_app_token". c.html() so a Set-Cookie from
      // the SWI-17.3 hand-off above is included.
      return c.html(
        renderProvisionXappTokenPage(userEmail, {
          agentId: result.agentId,
          warning: ghConnectWarning,
        }),
      );
    },
  );

  app.post(
    "/admin/agents/:id/connect-slack/app-token",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      const userEmail = c.var.userEmail;

      let xappToken: string | undefined;
      try {
        const formData = await c.req.formData();
        xappToken = formData.get("xappToken")?.toString();
      } catch {
        return html(
          renderProvisionXappTokenPage(userEmail, {
            agentId,
            error: "Invalid form submission.",
          }),
        );
      }

      const result = await slackProvisioningService.saveAppToken(
        agentId,
        xappToken,
      );

      if (!result.ok) {
        return html(
          renderProvisionXappTokenPage(userEmail, {
            agentId: result.agentId,
            error: result.error,
          }),
        );
      }

      // SWI-17.3: a carried GitHub step (valid setup_resume cookie for this
      // agent) continues on the setup page, which reads and clears the cookie.
      const resume = await verifySetupResume(
        getCookie(c, SETUP_RESUME_COOKIE),
        sessionSecret,
      );
      if (resume?.resumeGithub && resume.agentId === result.agentId) {
        return c.redirect(`/admin/agents/${result.agentId}/setup`, 302);
      }

      return html(
        renderProvisionCompletePage(userEmail, {
          success: true,
          agentId: result.agentId,
        }),
      );
    },
  );

  // ─── connect-github (UAP-1.2) ───────────────────────────────────────────────
  // Per-agent equivalents of the legacy /admin/provision/* GitHub App/PAT
  // wizard branches, scoped to an already-existing agent id. All three
  // delegate to the same GithubProvisioningService the wizard now calls —
  // pure routing/rendering here, no business logic. Supports all three modes
  // selected via `ghAuthMode`/`ghAppMode` form fields, mirroring the legacy
  // wizard's form shape: pat, app+manual, app+auto.

  app.post("/admin/agents/:id/connect-github", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    const userEmail = c.var.userEmail;

    let ghAuthMode: string | undefined;
    let ghPat: string | undefined;
    let ghAppMode: string | undefined;
    let ghAppId: string | undefined;
    let ghAppInstallationId: string | undefined;
    let ghAppPrivateKey: string | undefined;
    let githubOrg: string | undefined;
    let ghAppPublic = false;
    try {
      const formData = await c.req.formData();
      ghAuthMode = formData.get("ghAuthMode")?.toString() ?? "pat";
      ghPat = formData.get("ghPat")?.toString();
      ghAppMode = formData.get("ghAppMode")?.toString() ?? "manual";
      ghAppId = formData.get("ghAppId")?.toString();
      ghAppInstallationId = formData.get("ghAppInstallationId")?.toString();
      // The detail page's "Use existing GitHub App" action (UAP-5.4) submits
      // the private key as a file upload rather than pasted text — read its
      // contents server-side. Falls back to a plain ghAppPrivateKey text
      // field for back-compat with any other caller still posting it that
      // way (e.g. API clients).
      const ghAppPrivateKeyFile = formData.get("ghAppPrivateKeyFile");
      ghAppPrivateKey =
        ghAppPrivateKeyFile instanceof File
          ? await ghAppPrivateKeyFile.text()
          : formData.get("ghAppPrivateKey")?.toString();
      githubOrg = formData.get("githubOrg")?.toString()?.trim();
      ghAppPublic = formData.get("ghAppPublic")?.toString() === "true";
    } catch {
      return html(
        renderProvisionCompletePage(userEmail, {
          success: false,
          agentId,
          error: "Invalid form submission.",
        }),
      );
    }

    if (ghAuthMode === "pat") {
      const result = await githubProvisioningService.startPatConnect(
        agentId,
        ghPat,
      );
      if (!result.ok) {
        return html(
          renderProvisionCompletePage(userEmail, {
            success: false,
            agentId: result.agentId,
            error: result.error,
          }),
        );
      }
      return html(
        renderProvisionCompletePage(userEmail, {
          success: true,
          agentId: result.agentId,
        }),
      );
    }

    if (ghAppMode === "auto") {
      const result = await githubProvisioningService.startAppAutoConnect(
        agentId,
        githubOrg,
        {
          redirectUri: `${appBaseUrl}/admin/agents/${agentId}/connect-github/callback`,
          setupUrl: `${appBaseUrl}/admin/agents/${agentId}/connect-github/installed`,
        },
        { public: ghAppPublic },
      );
      if (!result.ok) {
        return html(
          renderProvisionCompletePage(userEmail, {
            success: false,
            agentId,
            error: result.error,
          }),
        );
      }
      setCookie(c, GITHUB_PROVISION_STATE_COOKIE, result.provisionStateToken, {
        httpOnly: true,
        maxAge: GITHUB_PROVISION_STATE_TTL_SECONDS,
        sameSite: "Lax",
        path: "/",
        secure: appBaseUrl.startsWith("https://"),
      });
      // Use c.html() so the Set-Cookie header from setCookie() is included
      return c.html(
        renderGithubAppManifestRedirectPage(userEmail, {
          githubOrg: result.githubOrg,
          manifest: result.manifest,
        }),
      );
    }

    // ghAppMode === "manual" (default)
    const result = await githubProvisioningService.startAppManualConnect(
      agentId,
      { ghAppId, ghAppInstallationId, ghAppPrivateKey },
    );
    if (!result.ok) {
      return html(
        renderProvisionCompletePage(userEmail, {
          success: false,
          agentId: result.agentId,
          error: result.error,
        }),
      );
    }
    return html(
      renderProvisionCompletePage(userEmail, {
        success: true,
        agentId: result.agentId,
      }),
    );
  });

  app.get(
    "/admin/agents/:id/connect-github/callback",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      const userEmail = c.var.userEmail;

      const rawStateCookie = getCookie(c, GITHUB_PROVISION_STATE_COOKIE);
      const code = c.req.query("code");
      const result = await githubProvisioningService.completeConnect(
        rawStateCookie,
        code,
        agentId,
      );

      if (result.outcome === "invalid_state") {
        deleteCookie(c, GITHUB_PROVISION_STATE_COOKIE);
        return html(
          renderGithubAppInstalledPage(userEmail, {
            success: false,
            error: result.error,
          }),
        );
      }

      if (result.outcome === "agent_mismatch") {
        deleteCookie(c, GITHUB_PROVISION_STATE_COOKIE);
        return new Response("Forbidden", { status: 403 });
      }

      if (result.outcome === "missing_code") {
        // Cookie must remain intact so the user can restart the provision flow.
        return html(
          renderGithubAppInstalledPage(userEmail, {
            success: false,
            error: result.error,
          }),
        );
      }

      // Every other outcome consumed the cookie's manifest code — clear it now.
      deleteCookie(c, GITHUB_PROVISION_STATE_COOKIE);

      if (result.outcome === "exchange_failed") {
        return html(
          renderGithubAppInstalledPage(userEmail, {
            success: false,
            error: result.error,
          }),
        );
      }

      // result.outcome === "success"
      // Admin + both enterprise apps configured: install on the cookie's org
      // via the enterprise API instead of the manual install page.
      let autoInstallWarning: string | undefined;
      const autoInstallAccountId =
        !result.addApp && githubEnterpriseApi
          ? (await agentService.getDetail(agentId))?.accountId
          : undefined;
      if (
        !result.addApp &&
        githubEnterpriseApi &&
        (await githubAppsState(c, autoInstallAccountId)) === "both" &&
        result.githubOrg
      ) {
        const res = await callApi(
          c,
          githubEnterpriseApi,
          `/github-enterprise/orgs/${encodeURIComponent(result.githubOrg)}/install${autoInstallAccountId ? `?accountId=${encodeURIComponent(autoInstallAccountId)}` : ""}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ agentId }),
          },
        );
        if (res?.ok) {
          let created = true;
          try {
            created =
              ((await res.json()) as { created?: boolean }).created !== false;
          } catch {
            // treat as created
          }
          return html(
            renderGithubAppInstalledPage(userEmail, {
              success: true,
              orgAlreadyInstalled: !created,
              agentId,
            }),
          );
        }
        autoInstallWarning =
          "Automatic installation failed — install the GitHub App manually below.";
      }
      return html(
        renderGithubAppInstallPage(userEmail, {
          installUrl: result.installUrl,
          autoInstallWarning,
        }),
      );
    },
  );

  app.get(
    "/admin/agents/:id/connect-github/installed",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      const userEmail = c.var.userEmail;

      const rawStateCookie = getCookie(c, GITHUB_PROVISION_STATE_COOKIE);
      const installationId = c.req.query("installation_id");
      const result = await githubProvisioningService.completeInstalled(
        rawStateCookie,
        installationId,
        agentId,
      );

      if (result.outcome === "invalid_state") {
        deleteCookie(c, GITHUB_PROVISION_STATE_COOKIE);
        return html(
          renderGithubAppInstalledPage(userEmail, {
            success: false,
            error: result.error,
          }),
        );
      }

      if (result.outcome === "agent_mismatch") {
        deleteCookie(c, GITHUB_PROVISION_STATE_COOKIE);
        return new Response("Forbidden", { status: 403 });
      }

      if (result.outcome === "invalid_installation_id") {
        deleteCookie(c, GITHUB_PROVISION_STATE_COOKIE);
        return html(
          renderGithubAppInstalledPage(userEmail, {
            success: false,
            error: result.error,
          }),
        );
      }

      // result.outcome === "success"
      deleteCookie(c, GITHUB_PROVISION_STATE_COOKIE);
      return html(
        renderGithubAppInstalledPage(userEmail, {
          success: true,
          alreadyStored: result.alreadyStored,
          agentId,
        }),
      );
    },
  );

  app.get(
    "/admin/agents/:id/connect-github/add-org",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      const result = await githubProvisioningService.getAddOrgUrl(agentId);
      if (!result.ok) {
        return c.redirect(
          agentSectionPath(agentId, "connections", { error: result.error }),
          302,
        );
      }
      return c.redirect(result.url, 302);
    },
  );

  // ─── Provisioning flow ────────────────────────────────────────────────────

  app.get("/admin/provision", (c) => c.redirect("/admin/agents/new", 302));

  // ─── Member management (platform admin, or the owner of the agent's account) ───

  app.post("/admin/agents/:id/members", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let email: string | undefined;
    try {
      const formData = await c.req.formData();
      email = formData.get("email")?.toString()?.toLowerCase();
    } catch {
      return c.redirect(agentSectionPath(agentId, "general"), 302);
    }
    if (email) {
      if (ensureAccountMember) {
        const agent = await agentService.getDetail(agentId);
        const creator = c.var.isAdmin
          ? { platformAdmin: true, ownerOfAccountId: null }
          : creatorFromScope(await callerScopeResolver(c.var.userEmail, false));
        const ensured = await ensureAccountMember({
          email,
          agentAccountId: agent?.accountId ?? null,
          creator,
        });
        if (!ensured.ok) {
          return c.redirect(
            agentSectionPath(agentId, "general", { error: ensured.message }),
            302,
          );
        }
      }
      try {
        await agentMemberService.add(agentId, email);
        auditMemberChange(c, { member: email });
      } catch (err) {
        if (err instanceof NoAccountMemberError) {
          return c.redirect(
            agentSectionPath(agentId, "general", {
              error: `${email} is not an account member, so it cannot be added to this agent.`,
            }),
            302,
          );
        }
        // unique constraint violation — already a member, ignore
      }
    }
    return c.redirect(agentSectionPath(agentId, "general"), 302);
  });

  app.post("/admin/agents/:id/members/delete", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    let memberId: string | undefined;
    try {
      const formData = await c.req.formData();
      memberId = formData.get("memberId")?.toString();
    } catch {
      return c.redirect(agentSectionPath(agentId, "general"), 302);
    }
    if (memberId) {
      try {
        await agentMemberService.remove(agentId, memberId);
        auditMemberChange(c, { member: memberId });
      } catch {
        // already gone, ignore
      }
    }
    return c.redirect(agentSectionPath(agentId, "general"), 302);
  });

  // ─── Enterprise GitHub apps settings (GHE-1.4) ───────────────────────────

  // SGL-2.2: /admin/settings lands on the first nav item the viewer can see.
  if (
    githubEnterpriseApi ||
    accountImagesApi ||
    templateService ||
    allowedServices ||
    slackConfigToken ||
    accountNavEnabled ||
    preferencesEnabled
  ) {
    app.get("/admin/settings", requireAuth, async (c) => {
      // Admins without an account would 404 on the Account item; skip it.
      const role = await resolveNavRole(
        c.var.userEmail,
        c.var.isAdmin === true,
      );
      let nav = settingsNav;
      if (accountServices) {
        const account = await accountServices.accounts
          .getByMemberEmail(c.var.userEmail)
          .catch(() => null);
        if (!account) nav = withoutAccountItem(settingsNav);
      }
      const first = firstVisibleSettingsItem(
        filterSettingsNavForRole(nav, role),
        role,
      );
      if (!first) {
        return new Response("No settings are available for your account.", {
          status: 404,
        });
      }
      return c.redirect(first.path, 302);
    });
  }

  if (accountImagesApi && accountServices) {
    registerAdminImagesRoutes(app, {
      requireAuth,
      api: accountImagesApi,
      accounts: accountServices.accounts,
      callerScopeResolver,
      accountCookieName: deps.accountCookieName,
      settingsNav,
      ...(latestPlatformVersion
        ? { latestVersion: latestPlatformVersion }
        : {}),
      html,
    });
  }

  if (githubEnterpriseApi) {
    registerAdminGithubEnterpriseRoutes(app, {
      requireAuth,
      settingsNav,
      api: githubEnterpriseApi,
      ...(accountServices ? { accounts: accountServices.accounts } : {}),
      accountCookieName: deps.accountCookieName,
      callerScopeResolver,
      html,
    });
  }

  // ─── Template editor (ATP-2.3) ───────────────────────────────────────────

  if (templateService) {
    registerAdminTemplatesRoutes(app, {
      requireAuth,
      templateService,
      settingsNav,
      callerScopeResolver,
      ...(accountServices
        ? {
            accounts: accountServices.accounts,
            members: accountServices.members,
          }
        : {}),
      accountCookieName: deps.accountCookieName,
      specialtyRegistry,
      specialtyDefaults,
      ...(accountImageService ? { accountImages: accountImageService } : {}),
      ...(deps.secretStore ? { secretStore: deps.secretStore } : {}),
      googleServiceAccounts:
        agentCredentialRouteService?.googleServiceAccountsEnabled === true,
      html,
    });
  }

  // ─── Account secrets ─────────────────────────────────────────────────────

  registerModelSignInRoute(app, {
    requireAuth,
    service: deps.modelSignInService,
    canManageAgent: (c, agentId) =>
      assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin),
    accountSecretAccess,
  });

  registerAgentSecretRoutes(app, {
    requireAuth,
    store: agentSecretStore,
    canManageAgent: (c, agentId) =>
      assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin),
    accountSecretAccess,
  });

  registerConnectionTokenRoutes(app, {
    requireAuth,
    record: agentRuntimeCredentialService,
    env: agentEnvService,
    slack: slackProvisioningService,
    github: githubProvisioningService,
    canManageAgent: (c, agentId) =>
      assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin),
  });

  if (deps.secretStore && accountServices) {
    registerAdminSecretsRoutes(app, {
      requireAuth,
      secretStore: deps.secretStore,
      callerScopeResolver,
      accounts: accountServices.accounts,
      accountCookieName: deps.accountCookieName,
      specialtyRegistry,
      settingsNav,
      timezone,
      html,
    });
  }

  // ─── Allowed services (AENV-2.4) ─────────────────────────────────────────

  if (allowedServices && accountServices) {
    registerAdminAllowedServicesRoutes(app, {
      requireAuth,
      ...allowedServices,
      accounts: accountServices.accounts,
      members: accountServices.members,
      accountCookieName: deps.accountCookieName,
      settingsNav,
      html,
    });
  }

  // ─── Slack config token settings (SCT-3.1) ───────────────────────────────

  if (slackConfigToken) {
    registerAdminSlackConfigTokenRoutes(app, {
      requireAuth,
      ...slackConfigToken,
      settingsNav,
      callerScopeResolver,
      ...(accountServices
        ? {
            accounts: accountServices.accounts,
            members: accountServices.members,
          }
        : {}),
      html,
    });
  }

  // ─── Preferences (per-user display timezone) ─────────────────────────────

  if (deps.userPrefs && accountServices) {
    registerAdminPreferencesRoutes(app, {
      requireAuth,
      userPrefs: deps.userPrefs,
      members: accountServices.members,
      settingsNav,
      effectiveTimezone: (c) => c.var.timezone ?? timezone,
      html,
    });
  }

  // ─── Account page (SSP-3.2) ───────────────────────────────────────────────

  if (accountServices) {
    registerAccountRoutes(app, {
      requireAuth,
      settingsNav,
      ...accountServices,
      html,
    });
    registerAdminAccountsRoutes(app, {
      requireAuth,
      settingsNav,
      ...accountServices,
      agents: agentService,
      provisioner,
      selectedAccountId: (c, accounts) =>
        selectedAdminAccountId(c, accounts, deps.accountCookieName),
      html,
    });
  }

  // ─── Audit events (platform admins and account owners) ───────────────────

  if (deps.auditEvents) {
    registerAdminAuditEventsRoutes(app, {
      requireAuth,
      reader: deps.auditEvents,
      callerScopeResolver,
      ...(accountServices
        ? {
            defaultAccountId: async (c: Context<AdminUIEnv>) =>
              selectedAdminAccountId(
                c,
                await accountServices.accounts.listWithCounts(),
                deps.accountCookieName,
              ),
          }
        : {}),
      settingsNav,
      html,
    });
  }

  // ─── Chat routes ─────────────────────────────────────────────────────────

  // Chat access rules live in chat-access.ts (admins included in the
  // thread-belongs-to-agent check; send block covers send, start and rename).
  const chatAccess = createChatAccess({
    callerScopeResolver,
    ...(chatClient
      ? {
          getThreadAgentId: async (threadId: string) =>
            (await chatClient.getThread(threadId)).agentId,
        }
      : {}),
    ...(accountService
      ? {
          getAgentAccountId: async (agentId: string) =>
            (await agentService.getDetail(agentId))?.accountId ?? null,
          getAccountStatus: async (accountId: string) =>
            (await accountService.getById(accountId))?.status ?? null,
        }
      : {}),
  });

  function canAccessChat(
    userEmail: string,
    isAdmin: boolean,
    agentId: string,
    threadId?: string,
  ): Promise<boolean> {
    return chatAccess.maySee({ email: userEmail, isAdmin, agentId, threadId });
  }

  function chatSendBlockedMessage(
    agentId: string,
    isAdmin: boolean,
  ): Promise<string | null> {
    return chatAccess.maySend({ isAdmin, agentId });
  }

  app.get("/admin/chat", requireAuth, async (c) => {
    const requestedAgentId = c.req.query("agentId") || undefined;
    const q = c.req.query("q") || undefined;
    // The navbar account selection narrows the agent picker only. Every
    // thread, message and upload route still goes through canAccessChat.
    let selectedAccountId: string | undefined;
    let agents: AgentOption[];
    if (c.var.isAdmin) {
      agents = await agentService.listOptions();
      if (accountServices) {
        selectedAccountId = selectedAdminAccountId(
          c,
          await accountServices.accounts.listWithCounts(),
          deps.accountCookieName,
        );
        if (selectedAccountId) {
          agents = agents.filter((a) => a.accountId === selectedAccountId);
        }
      }
    } else {
      agents = (await resolveAccessibleAgents(c.var.userEmail, false)).map(
        (a) => ({
          id: a.id,
          name: a.name,
        }),
      );
    }
    const inList = agents.some((a) => a.id === requestedAgentId);
    if (requestedAgentId && !c.var.isAdmin && !inList) {
      return new Response("Forbidden", { status: 403 });
    }
    // An admin's stale agent from outside the selected account is ignored.
    const selectedAgentId =
      selectedAccountId && !inList ? undefined : requestedAgentId;

    if (!chatClient) {
      return html(
        renderChatPage(agents, selectedAgentId, null, c.var.userEmail, q),
      );
    }

    const cursor = c.req.query("cursor") || undefined;
    // Archived filter: `?archived=1` lists the agent's archived threads only.
    const archived = c.req.query("archived") === "1";
    let threads: ChatThread[] = [];
    let nextCursor: string | null = null;
    if (selectedAgentId) {
      try {
        // Activity order (lastActivityAt for the list), server-side search
        // over all of the agent's threads and cursor paging beyond a page.
        const result = await chatClient.listThreads(selectedAgentId, {
          order: "activity",
          limit: CHAT_THREAD_PAGE_SIZE,
          ...(q ? { q } : {}),
          ...(cursor ? { cursor } : {}),
          ...(archived ? { archived: "only" as const } : {}),
        });
        threads = result.threads;
        nextCursor = result.nextCursor ?? null;
      } catch {
        threads = [];
      }
    }

    return html(
      renderChatPage(
        agents,
        selectedAgentId,
        threads,
        c.var.userEmail,
        q,
        undefined,
        { cursor, nextCursor },
        { archived },
      ),
    );
  });

  app.get("/admin/chat/:agentId/threads/:threadId", requireAuth, async (c) => {
    if (
      !(await canAccessChat(
        c.var.userEmail,
        c.var.isAdmin,
        c.req.param("agentId") ?? "",
        c.req.param("threadId"),
      ))
    ) {
      return new Response("Forbidden", { status: 403 });
    }

    const agentId = c.req.param("agentId");
    const threadId = c.req.param("threadId");

    // Test-only override for the live-progress stall-warning threshold so e2e
    // doesn't need a real 2-minute wait. Clamped to a sane range; production
    // never passes it, so the 120s default stands.
    const rawStall = c.req.query("stallWarnAfterMs");
    const stallWarnAfterMs =
      rawStall !== undefined &&
      Number.isFinite(Number(rawStall)) &&
      Number(rawStall) > 0
        ? Number(rawStall)
        : undefined;

    if (!chatClient) {
      return html(
        renderChatThreadPage(agentId, null, null, null, c.var.userEmail),
      );
    }

    // Sidebar list: same server-side search and paging as /admin/chat.
    const threadsQuery = c.req.query("q") || undefined;
    const threadsCursor = c.req.query("cursor") || undefined;

    try {
      const [thread, messagePage, threadListResult, statsResult] =
        await Promise.all([
          chatClient.getThread(threadId),
          // Newest page first; older pages load on demand via messages.json.
          listMessagePage(chatClient, threadId),
          chatClient
            .listThreads(agentId, {
              order: "activity",
              limit: CHAT_THREAD_PAGE_SIZE,
              ...(threadsQuery ? { q: threadsQuery } : {}),
              ...(threadsCursor ? { cursor: threadsCursor } : {}),
            })
            .catch(() => null),
          chatClient.getThreadStats(threadId).catch(() => null),
        ]);
      const threadList = threadListResult ? threadListResult.threads : null;
      return html(
        renderChatThreadPage(
          agentId,
          thread,
          messagePage.messages,
          threadList,
          c.var.userEmail,
          statsResult,
          {
            stallWarnAfterMs,
            pushEnabled,
            vapidPublicKey,
            olderMessagesCursor: messagePage.olderCursor,
            threadsQuery,
            threadsPaging: {
              cursor: threadsCursor,
              nextCursor: threadListResult?.nextCursor ?? null,
            },
          },
        ),
      );
    } catch {
      return html(
        renderChatThreadPage(agentId, null, null, null, c.var.userEmail),
      );
    }
  });

  app.post("/admin/chat/:agentId/threads", requireAuth, async (c) => {
    if (
      !(await canAccessChat(
        c.var.userEmail,
        c.var.isAdmin,
        c.req.param("agentId") ?? "",
        c.req.param("threadId"),
      ))
    ) {
      return new Response("Forbidden", { status: 403 });
    }

    const startBlocked = await chatSendBlockedMessage(
      c.req.param("agentId") ?? "",
      c.var.isAdmin,
    );
    if (startBlocked) return new Response(startBlocked, { status: 403 });

    const agentId = c.req.param("agentId");

    if (!chatClient) {
      return c.redirect(
        `/admin/chat?agentId=${encodeURIComponent(agentId)}`,
        302,
      );
    }

    let title: string | undefined;
    try {
      const formData = await c.req.formData();
      title = formData.get("title")?.toString()?.trim() || undefined;
    } catch {
      return c.redirect(
        `/admin/chat?agentId=${encodeURIComponent(agentId)}`,
        302,
      );
    }

    try {
      const thread = await chatClient.createThread(agentId, {
        title,
        createdByEmail: c.var.userEmail,
        origin: "console",
      });
      return c.redirect(
        `/admin/chat/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(thread.id)}`,
        302,
      );
    } catch {
      return c.redirect(
        `/admin/chat?agentId=${encodeURIComponent(agentId)}`,
        302,
      );
    }
  });

  // Upload route — registered BEFORE the form POST /messages route so the more
  // specific `/messages/upload` segment matches first. Returns JSON so the inline
  // send flow can surface validation errors without a full-page redirect.
  app.post(
    "/admin/chat/:agentId/threads/:threadId/messages/upload",
    requireAuth,
    async (c) => {
      if (
        !(await canAccessChat(
          c.var.userEmail,
          c.var.isAdmin,
          c.req.param("agentId") ?? "",
          c.req.param("threadId"),
        ))
      ) {
        return new Response("Forbidden", { status: 403 });
      }

      const sendBlocked = await chatSendBlockedMessage(
        c.req.param("agentId") ?? "",
        c.var.isAdmin,
      );
      if (sendBlocked) {
        return c.json(
          { error: "account_suspended", message: sendBlocked },
          403,
        );
      }

      const agentId = c.req.param("agentId");
      const threadId = c.req.param("threadId");

      if (!chatClient) {
        return c.json({ error: "chat service not configured" }, 503);
      }

      let body: string | undefined;
      let file: File | null = null;
      try {
        const formData = await c.req.formData();
        body = formData.get("body")?.toString()?.trim();
        const rawFile = formData.get("file");
        file = rawFile instanceof File && rawFile.size > 0 ? rawFile : null;
      } catch {
        return c.json({ error: "invalid form data" }, 400);
      }

      let attachment:
        | { filename: string; size: number; bytes: Uint8Array }
        | undefined;
      if (file) {
        const validation = validateAttachment(file.name, file.size, file.type);
        if (!validation.ok) {
          return c.json({ error: validation.error }, validation.status);
        }
        attachment = {
          filename: file.name,
          size: file.size,
          bytes: new Uint8Array(await file.arrayBuffer()),
        };
      }

      // A message needs at least a body or a file.
      if (!body && !attachment) {
        return c.json({ error: "message body or file is required" }, 400);
      }

      try {
        const message = await chatClient.createMessage(
          threadId,
          "user",
          body ?? "",
          attachment,
          consoleAuthorship(c.var.userEmail),
        );
        // Record that this user is watching the thread so the agent's reply
        // can be targeted back to them via push (CFB-4.2). This is the route
        // the live chat UI's send box actually posts to (see
        // admin-ui-pages.ts's uploadUrl) — the form POST /messages and
        // /messages.json routes above are alternate entry points with their
        // own identical call; all three must stay in sync. Best-effort —
        // never block the response.
        if (pushEnabled) {
          await pushService?.recordWatch(c.var.userEmail, agentId, threadId);
        }
        return c.json({ message }, 201);
      } catch (err) {
        if (err instanceof MessageTooLongError) {
          return c.json({ error: err.message }, 413);
        }
        return c.json({ error: "failed to create message" }, 500);
      }
    },
  );

  // Attachment proxy (VM-3.1) — streams a message's attachment bytes back to
  // the browser so audio attachments can play inline via `<audio src>`. The
  // browser never holds the chat service's admin bearer token, so it can't
  // call the chat service's GET /:id/attachment directly; this route fetches
  // on its behalf and re-serves with a real audio/* Content-Type (the chat
  // service itself always streams application/octet-stream, which most
  // browsers won't play inline in an <audio> element).
  app.get(
    "/admin/chat/:agentId/threads/:threadId/messages/:messageId/attachment",
    requireAuth,
    async (c) => {
      // Both ids go into a chat-service request (the access check included).
      const plainId = /^[A-Za-z0-9_-]+$/;
      if (
        !plainId.test(c.req.param("threadId") ?? "") ||
        !plainId.test(c.req.param("messageId") ?? "")
      ) {
        return c.json({ error: "invalid id" }, 400);
      }

      if (
        !(await canAccessChat(
          c.var.userEmail,
          c.var.isAdmin,
          c.req.param("agentId") ?? "",
          c.req.param("threadId"),
        ))
      ) {
        return new Response("Forbidden", { status: 403 });
      }

      if (!chatClient) {
        return c.json({ error: "chat service not configured" }, 503);
      }

      const threadId = c.req.param("threadId");
      const messageId = c.req.param("messageId");

      try {
        const attachment = await chatClient.getAttachment(threadId, messageId);
        if (!attachment) {
          return c.json({ error: "attachment not found" }, 404);
        }
        const contentType =
          audioContentTypeForFilename(attachment.filename) ??
          "application/octet-stream";
        // .slice() normalizes to Uint8Array<ArrayBuffer> — Hono's Data type
        // requires that exact generic, not the wider Uint8Array<ArrayBufferLike>
        // that new Uint8Array(await res.arrayBuffer()) produces.
        const total = attachment.bytes.byteLength;
        const baseHeaders = {
          "Content-Type": contentType,
          "Content-Disposition": `inline; filename="${attachment.filename.replace(/"/g, "")}"`,
          "Accept-Ranges": "bytes",
        };
        // iOS Safari only plays media from servers that honour byte ranges.
        const range = parseByteRange(c.req.header("Range"), total);
        if (range.kind === "unsatisfiable") {
          return c.body(null, 416, {
            ...baseHeaders,
            "Content-Range": `bytes */${total}`,
          });
        }
        if (range.kind === "range") {
          return c.body(
            attachment.bytes.slice(range.start, range.end + 1),
            206,
            {
              ...baseHeaders,
              "Content-Range": `bytes ${range.start}-${range.end}/${total}`,
              "Content-Length": String(range.end - range.start + 1),
            },
          );
        }
        return c.body(attachment.bytes.slice(), 200, {
          ...baseHeaders,
          "Content-Length": String(total),
        });
      } catch {
        return c.json({ error: "failed to fetch attachment" }, 500);
      }
    },
  );

  app.post(
    "/admin/chat/:agentId/threads/:threadId/messages",
    requireAuth,
    async (c) => {
      if (
        !(await canAccessChat(
          c.var.userEmail,
          c.var.isAdmin,
          c.req.param("agentId") ?? "",
          c.req.param("threadId"),
        ))
      ) {
        return new Response("Forbidden", { status: 403 });
      }

      const sendBlocked = await chatSendBlockedMessage(
        c.req.param("agentId") ?? "",
        c.var.isAdmin,
      );
      if (sendBlocked) {
        return new Response(sendBlocked, { status: 403 });
      }

      const agentId = c.req.param("agentId");
      const threadId = c.req.param("threadId");

      const backUrl = `/admin/chat/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`;

      if (!chatClient) {
        return c.redirect(backUrl, 302);
      }

      const ALLOWED_ROLES = ["user", "assistant"] as const;
      type MessageRole = (typeof ALLOWED_ROLES)[number];

      let body: string | undefined;
      let role: MessageRole = "user";
      let file: File | null = null;
      try {
        const formData = await c.req.formData();
        body = formData.get("body")?.toString()?.trim();
        const rawRole = formData.get("role")?.toString() || "user";
        role = (ALLOWED_ROLES as readonly string[]).includes(rawRole)
          ? (rawRole as MessageRole)
          : "user";
        const rawFile = formData.get("file");
        file = rawFile instanceof File && rawFile.size > 0 ? rawFile : null;
      } catch {
        return c.redirect(backUrl, 302);
      }

      let attachment:
        | { filename: string; size: number; bytes: Uint8Array }
        | undefined;
      if (file) {
        const validation = validateAttachment(file.name, file.size, file.type);
        if (!validation.ok) {
          // Invalid attachment — bounce back without queuing anything.
          return c.redirect(backUrl, 302);
        }
        attachment = {
          filename: file.name,
          size: file.size,
          bytes: new Uint8Array(await file.arrayBuffer()),
        };
      }

      if (!body && !attachment) {
        return c.redirect(backUrl, 302);
      }

      try {
        await chatClient.createMessage(
          threadId,
          role,
          body ?? "",
          attachment,
          // Only a person's message carries their authorship.
          role === "user" ? consoleAuthorship(c.var.userEmail) : undefined,
        );
      } catch (err) {
        if (err instanceof MessageTooLongError) {
          return c.json({ error: err.message }, 413);
        }
        // swallow — redirect back regardless
      }

      // Record that this user is watching the thread so the agent's reply can
      // be targeted back to them via push (CFB-4.2). Only on user messages, and
      // only when push is configured. Best-effort — never block the redirect.
      if (pushEnabled && role === "user") {
        await pushService?.recordWatch(c.var.userEmail, agentId, threadId);
      }

      return c.redirect(backUrl, 302);
    },
  );

  app.post(
    "/admin/chat/:agentId/threads/:threadId/rename",
    requireAuth,
    async (c) => {
      if (
        !(await canAccessChat(
          c.var.userEmail,
          c.var.isAdmin,
          c.req.param("agentId") ?? "",
          c.req.param("threadId"),
        ))
      ) {
        return new Response("Forbidden", { status: 403 });
      }

      const renameBlocked = await chatSendBlockedMessage(
        c.req.param("agentId") ?? "",
        c.var.isAdmin,
      );
      if (renameBlocked) return new Response(renameBlocked, { status: 403 });

      const agentId = c.req.param("agentId");
      const threadId = c.req.param("threadId");
      const backUrl = `/admin/chat/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`;

      if (!chatClient) {
        return c.redirect(backUrl, 302);
      }

      let title: string | undefined;
      try {
        const formData = await c.req.formData();
        title = formData.get("title")?.toString()?.trim() || undefined;
      } catch {
        return c.redirect(backUrl, 302);
      }

      // Guard: skip the API call when title is blank to avoid a silent no-op PATCH
      if (!title) {
        return c.redirect(backUrl, 302);
      }

      try {
        await chatClient.updateThread(threadId, { title });
      } catch {
        // swallow — redirect back regardless
      }

      return c.redirect(backUrl, 302);
    },
  );

  // Archive / unarchive (Feature 11). Same access rule as rename: the person
  // must see the thread and the agent must accept sends. A refused archive
  // (the thread has a queued or working message) redirects back unchanged.
  for (const [action, archived] of [
    ["archive", true],
    ["unarchive", false],
  ] as const) {
    app.post(
      `/admin/chat/:agentId/threads/:threadId/${action}`,
      requireAuth,
      async (c) => {
        const agentId = c.req.param("agentId") ?? "";
        const threadId = c.req.param("threadId") ?? "";
        if (
          !(await canAccessChat(
            c.var.userEmail,
            c.var.isAdmin,
            agentId,
            threadId,
          ))
        ) {
          return new Response("Forbidden", { status: 403 });
        }
        const blocked = await chatSendBlockedMessage(agentId, c.var.isAdmin);
        if (blocked) return new Response(blocked, { status: 403 });

        const backUrl = `/admin/chat/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`;
        if (chatClient) {
          try {
            await chatClient.updateThread(threadId, { archived });
          } catch {
            // swallow — redirect back regardless
          }
        }
        return c.redirect(backUrl, 302);
      },
    );
  }

  app.post(
    "/admin/chat/:agentId/threads/:threadId/delete",
    requireAuth,
    async (c) => {
      if (
        !(await canAccessChat(
          c.var.userEmail,
          c.var.isAdmin,
          c.req.param("agentId") ?? "",
          c.req.param("threadId"),
        ))
      ) {
        return new Response("Forbidden", { status: 403 });
      }

      const agentId = c.req.param("agentId");
      const threadId = c.req.param("threadId");

      if (!chatClient) {
        return c.redirect(
          `/admin/chat?agentId=${encodeURIComponent(agentId)}`,
          302,
        );
      }

      try {
        await chatClient.deleteThread(threadId);
      } catch {
        // swallow — redirect back regardless
      }

      return c.redirect(
        `/admin/chat?agentId=${encodeURIComponent(agentId)}`,
        302,
      );
    },
  );

  // ─── Chat JSON API routes ─────────────────────────────────────────────────

  app.get(
    "/admin/chat/:agentId/threads/:threadId/messages.json",
    requireAuth,
    async (c) => {
      if (
        !(await canAccessChat(
          c.var.userEmail,
          c.var.isAdmin,
          c.req.param("agentId") ?? "",
          c.req.param("threadId"),
        ))
      ) {
        return new Response("Forbidden", { status: 403 });
      }

      const agentId = c.req.param("agentId");
      const threadId = c.req.param("threadId");
      // ?since=<messageId> → incremental poll: only messages after that id.
      const since = c.req.query("since") || undefined;
      // ?before=<cursor> → "load older": the page before the oldest loaded.
      const before = c.req.query("before") || undefined;

      if (!chatClient) {
        return c.json({ messages: [] });
      }

      try {
        // The newest page (or the page before `before`), oldest first. The
        // poll reads this window, so a thread over one page still sees new
        // messages and every unanswered message's status.
        const page = await listMessagePage(chatClient, threadId, { before });
        // Track retryBody (CFB-2.4) over the whole page — not the
        // ?since-filtered slice — so a retry button on a polled-in error
        // reply still resolves to its originating user message even when
        // that user message was delivered in an earlier poll response.
        const retryBodyByMessageId = chatRetryBodies(page.messages);
        // ?since filtering is applied here at the admin (server) layer over
        // the chronological page; an id outside the page re-syncs the page.
        const ordered = since
          ? filterSince(page.messages, since)
          : page.messages;
        // Emit an explicit field set rather than spreading the upstream
        // message: the chat service once leaked its raw `attachmentBytes`
        // column here, which JSON-expanded a few MB of audio into ~36 MB per
        // poll and OOM-killed this service. The browser's poll loop reads
        // id/role/createdAt/repliedAt/progressPhase/progressSeq/bubbleHtml.
        // bubbleHtml is the server-rendered bubble so polled bubbles are
        // byte-identical to a full reload's.
        const messages = ordered.map((m) =>
          toPolledMessage(m, {
            bubbleHtml: renderChatMessageBubble(
              m,
              retryBodyByMessageId.get(m.id) ?? null,
              agentId,
            ),
          }),
        );
        return c.json({ messages, nextCursor: page.olderCursor });
      } catch {
        return c.json({ messages: [] });
      }
    },
  );

  app.post(
    "/admin/chat/:agentId/threads/:threadId/messages.json",
    requireAuth,
    async (c) => {
      if (
        !(await canAccessChat(
          c.var.userEmail,
          c.var.isAdmin,
          c.req.param("agentId") ?? "",
          c.req.param("threadId"),
        ))
      ) {
        return new Response("Forbidden", { status: 403 });
      }

      const sendBlocked = await chatSendBlockedMessage(
        c.req.param("agentId") ?? "",
        c.var.isAdmin,
      );
      if (sendBlocked) {
        return c.json(
          { error: "account_suspended", message: sendBlocked },
          403,
        );
      }

      const threadId = c.req.param("threadId");

      if (!chatClient) {
        return c.json({ message: null });
      }

      let body: string | undefined;
      try {
        const jsonBody = await c.req.json<{ body?: string }>();
        body = jsonBody.body?.trim();
      } catch {
        return c.json({ message: null }, 400);
      }

      if (!body) {
        return c.json({ message: null }, 400);
      }

      try {
        const message = await chatClient.createMessage(
          threadId,
          "user",
          body,
          undefined,
          consoleAuthorship(c.var.userEmail),
        );
        if (pushEnabled) {
          await pushService?.recordWatch(
            c.var.userEmail,
            c.req.param("agentId"),
            threadId,
          );
        }
        return c.json({ message });
      } catch (err) {
        if (err instanceof MessageTooLongError) {
          return c.json({ message: null, error: err.message }, 413);
        }
        return c.json({ message: null }, 500);
      }
    },
  );

  // ─── Web Push routes (CFB-4.2) ────────────────────────────────────────────
  // All 503 when push is not fully configured server-side, so the client-side
  // toggle (which is itself absent in that case) degrades cleanly.

  app.post("/admin/chat/:agentId/push/subscribe", requireAuth, async (c) => {
    if (
      !(await canAccessChat(
        c.var.userEmail,
        c.var.isAdmin,
        c.req.param("agentId") ?? "",
        c.req.param("threadId"),
      ))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!pushEnabled) return c.json({ error: "push_disabled" }, 503);

    let payload: { endpoint?: string; p256dh?: string; auth?: string };
    try {
      payload = await c.req.json();
    } catch {
      return c.json({ error: "bad_request" }, 400);
    }
    const { endpoint, p256dh, auth } = payload;
    if (!endpoint || !p256dh || !auth) {
      return c.json({ error: "bad_request" }, 400);
    }
    const result = await pushService?.subscribe(
      c.var.userEmail,
      endpoint,
      p256dh,
      auth,
    );
    if (!result?.ok) {
      if (result?.reason === "no_member") {
        return c.json({ error: "no_member" }, 409);
      }
      if (result?.reason === "store_failed") {
        return c.json({ error: "store_failed" }, 500);
      }
      return c.json({ error: "push_disabled" }, 503);
    }
    return c.json({ ok: true });
  });

  app.post("/admin/chat/:agentId/push/unsubscribe", requireAuth, async (c) => {
    if (
      !(await canAccessChat(
        c.var.userEmail,
        c.var.isAdmin,
        c.req.param("agentId") ?? "",
        c.req.param("threadId"),
      ))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!pushEnabled) return c.json({ error: "push_disabled" }, 503);

    let endpoint: string | undefined;
    try {
      endpoint = (await c.req.json<{ endpoint?: string }>()).endpoint;
    } catch {
      return c.json({ error: "bad_request" }, 400);
    }
    if (!endpoint) return c.json({ error: "bad_request" }, 400);
    // Scoped to the caller (userEmail) inside PushService.unsubscribe so a
    // stale endpoint can't be used to prune another user's subscription.
    const result = await pushService?.unsubscribe(c.var.userEmail, endpoint);
    if (!result?.ok) {
      return c.json({ error: "push_disabled" }, 503);
    }
    return c.json({ ok: true });
  });

  // Inbound webhook the chat service calls when an agent posts a reply, so the
  // watching user(s) get notified. Authenticated by a shared bearer token
  // (SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN) — NOT a user session — since the
  // caller is a service, not a browser.
  app.post("/admin/push/notify", async (c) => {
    if (!pushEnabled || !pushService || !pushWebhookToken) {
      return c.json({ error: "push_disabled" }, 503);
    }
    const auth = c.req.header("authorization") ?? "";
    const presented = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!presented || !secretsEqual(presented, pushWebhookToken)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    let body: {
      threadId?: string;
      agentId?: string;
      title?: string | null;
      preview?: string | null;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "bad_request" }, 400);
    }
    if (!body.threadId || !body.agentId) {
      return c.json({ error: "bad_request" }, 400);
    }
    const result = await pushService.notifyThreadReply({
      threadId: body.threadId,
      agentId: body.agentId,
      title: body.title ?? null,
      preview: body.preview ?? null,
    });
    return c.json({ ok: true, ...result });
  });

  // ─── Agent delete (danger zone) ───────────────────────────────────────────

  app.post("/admin/agents/:id/delete", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    if (
      !(await assertCanAdministerAgent(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    try {
      // Full teardown: K8s workload, task-store + chat-service tokens/threads,
      // optional Slack app deletion, then the Agent row itself (deleted last,
      // only if every automatable step succeeded). Same orchestration DELETE
      // /agents/:id uses (agents-api.ts) — this was previously a separate
      // inline provisioner.deprovision() + direct-prisma-delete path that had
      // drifted from it. deleteAgentFully() still takes prisma directly (its
      // own dependency shape, not routed through AgentService).
      const result = await deleteAgentFully(agentId, {
        prisma,
        provisioner,
        serviceIntegrations,
        chatService,
        slack,
        decrypt,
        ...(deps.slackConfigTokens
          ? { slackConfigTokens: deps.slackConfigTokens }
          : {}),
      });
      if (!result.agentDeleted) {
        // Cleanup is incomplete — keep the operator on the agent's own page
        // (NOT the agents list) so the agent doesn't appear deleted while
        // steps still need a retry.
        const failedSteps = result.failed.map((f) => f.step).join(", ");
        return c.redirect(
          agentSectionPath(agentId, "general", {
            error: `Cleanup incomplete — retry. Failed steps: ${failedSteps}`,
          }),
          302,
        );
      }
      const manualStepsParam =
        result.manualStepsRequired.length > 0
          ? `&manualSteps=${encodeURIComponent(
              JSON.stringify(result.manualStepsRequired),
            )}`
          : "";
      return c.redirect(
        `/admin/agents?success=deleted${manualStepsParam}`,
        302,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "delete_failed";
      return c.redirect(
        agentSectionPath(agentId, "general", { error: msg }),
        302,
      );
    }
  });

  return app;
}
