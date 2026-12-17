// Curated public surface: boot. Add exports here only on purpose; see entrypoints.surface.unit.test.ts.

export { startAdmin } from "../admin-boot.ts";
export type {
  ParsedAnthropicFederation,
  PerAgentAnthropicFederation,
} from "../admin-boot-config.ts";
export {
  buildProvisioner,
  checkDbReady,
  DEFAULT_PORT,
  isAnthropicFederationEnabled,
  parseAnthropicFederation,
  resolvePublicRepo,
  resolveTrialExpiryWarningDays,
  runMigrations,
} from "../admin-boot-config.ts";
export type {
  AdminBackgroundPass,
  AdminExtension,
  AdminExtensionContext,
  AdminOpenApiContribution,
  AgentDetailCardSlot,
  SettingsNavContribution,
  ToolbarSlotResolver,
} from "../admin-extension.ts";
export {
  applyOpenApiContributions,
  collectOpenApiContributions,
  collectServiceIntegrations,
  mountRouteContributions,
  resolveAdminExtensions,
  withExtensionAgentTypes,
} from "../admin-extension.ts";
export { parseAgentAskConfig } from "../agent-ask-config.ts";
export type {
  AgentProvisioner,
  KubernetesAgentProvisionerConfig,
} from "../agent-provisioner.ts";
export { NoopAgentProvisioner } from "../agent-provisioner.ts";
export type {
  AgentConfigResponse,
  AgentPlugin,
  PhaseMethodologyApplyResult,
  PhaseMethodologyTemplateEntry,
} from "../api.ts";
export { createAgentRuntimeApp } from "../api.ts";
export { parseChatCredentialConfig } from "../chat-credential-config.ts";
export { parseCronRunNowConfig } from "../cron-run-now-config.ts";
export { createGithubEnterpriseApp } from "../github-enterprise-api.ts";
export type { GoogleAuthClient } from "../google-auth-client.ts";
export {
  DOC_ENABLED_ENV,
  isPlatformDocEnabled,
} from "../platform-doc-route.ts";
export type { PlatformApiDeps } from "../platform-routes.ts";
export { mountPlatformApis } from "../platform-routes.ts";
export { parsePodServiceAccountConfig } from "../pod-service-account-config.ts";
export type { OpenWorkItem, OpenWorkPort } from "../reconcile-open-work.ts";
export { parseRepoAccessConfig } from "../repo-access-config.ts";
export type { ServiceIntegration } from "../service-integration.ts";
export type {
  SpecialtyDefaultCron,
  SpecialtyDefaults,
} from "../specialty-defaults.ts";
