/**
 * admin/src/agent-template-coverage.ts
 * CFGUX-8.2: the coverage manifest. Every `Agent` column and child relation in
 * the Prisma schema is classified here as `template` (backed by a registry
 * field or a template item kind), `planned` (a phase 8 item) or `excluded`
 * (with a reason). `agent-template-coverage.unit.test.ts` fails when the
 * schema and this list drift apart, so a new agent column or child table
 * cannot ship without a decision about templates.
 *
 * Rule of thumb behind every exclusion: a template holds configuration an
 * owner would want identical across agents. It never holds an agent's
 * identity, a credential or secret issued to one agent, platform-admin-only
 * settings, runtime state, or actions.
 */

import type { AgentSection } from "./admin-ui-pages.ts";
import type { AgentTemplateItemKind } from "./agent-template-items.ts";

export type TemplateCoverageStatus = "template" | "planned" | "excluded";

/** The agent tab an entry appears on, or `none` when it appears on no tab. */
export type TemplateCoverageTab = AgentSection | "none";

export interface TemplateCoverageEntry {
  /** The `Agent` column or relation field name in the Prisma schema. */
  name: string;
  kind: "column" | "relation";
  status: TemplateCoverageStatus;
  tab: TemplateCoverageTab;
  /** Required for `excluded`: why a template must not carry it. */
  reason?: string;
  /** For `template`: the registry field key (agent-template-fields.ts). */
  registryField?: string;
  /** For `template`: the template item kind (agent-template-items.ts). */
  itemKind?: AgentTemplateItemKind;
}

export const AGENT_TEMPLATE_COVERAGE: readonly TemplateCoverageEntry[] = [
  {
    name: "id",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Agent identity, generated at creation",
  },
  {
    name: "name",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Agent identity, unique per agent",
  },
  {
    name: "specialty",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason:
      "It is the template's own scope (a template is chosen per account and type); changing it is platform-admin only",
  },
  {
    name: "selfHosted",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason:
      "Provisioning choice made at creation; self-hosted agents can mint runtime tokens, so it is platform-admin only",
  },
  {
    name: "accountId",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason:
      "Owning account; a template belongs to an account, an agent does not choose it",
  },
  {
    name: "account",
    kind: "relation",
    status: "excluded",
    tab: "general",
    reason:
      "Owning account; a template belongs to an account, an agent does not choose it",
  },
  {
    name: "slackId",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Agent identity",
  },
  {
    name: "slackTeamId",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Agent identity",
  },
  {
    name: "templateDetached",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "The relationship to the template, not a setting",
  },
  {
    name: "templateApplied",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Sync bookkeeping: the template values last applied, not a setting",
  },
  {
    name: "trialExpiresAt",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Per-agent lifecycle and billing state managed by the platform",
  },
  {
    name: "trialExpiryWarnedAt",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Per-agent lifecycle and billing state managed by the platform",
  },
  {
    name: "createdAt",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Derived or read-only state",
  },
  {
    name: "updatedAt",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Derived or read-only state",
  },
  {
    name: "cronJobs",
    kind: "relation",
    status: "template",
    tab: "automation",
    itemKind: "cron",
  },
  {
    name: "envVars",
    kind: "relation",
    status: "template",
    tab: "environment",
    itemKind: "env",
  },
  {
    name: "anthropicApiKey",
    kind: "column",
    status: "excluded",
    tab: "environment",
    reason:
      "Per-agent credential; Anthropic credential keys are denied in templates",
  },
  {
    name: "slackApp",
    kind: "relation",
    status: "excluded",
    tab: "environment",
    reason: "The agent's own Slack app: one app per agent",
  },
  {
    name: "runtimeCredentials",
    kind: "relation",
    status: "excluded",
    tab: "environment",
    reason: "Per-agent secrets only the agent's runtime reads",
  },
  {
    name: "secrets",
    kind: "relation",
    status: "excluded",
    tab: "environment",
    reason:
      "The agent's own write-only secrets; a template never holds or copies a secret value",
  },
  {
    name: "secretAttachments",
    kind: "relation",
    status: "excluded",
    tab: "environment",
    reason:
      "Account secrets attached to this agent directly; a template attaches through its own attachment rows, not by copying",
  },
  {
    name: "credentialRoutes",
    kind: "relation",
    status: "template",
    tab: "connections",
    itemKind: "credentialRoute",
  },
  {
    name: "modelSignIn",
    kind: "column",
    status: "template",
    tab: "connections",
    registryField: "modelSignIn",
  },
  {
    name: "modelSignInSecret",
    kind: "column",
    status: "excluded",
    tab: "connections",
    reason:
      "The account secret chosen on this agent; a template carries the method only",
  },
  {
    name: "modelSignInApprovedUrl",
    kind: "column",
    status: "excluded",
    tab: "connections",
    reason:
      "The gateway address approved for the account secret chosen on this agent",
  },
  {
    name: "services",
    kind: "column",
    status: "template",
    tab: "environment",
    registryField: "services",
  },
  {
    name: "repos",
    kind: "column",
    status: "template",
    tab: "environment",
    itemKind: "repo",
  },
  {
    name: "imageId",
    kind: "column",
    status: "template",
    tab: "environment",
    registryField: "imageId",
  },
  {
    name: "image",
    kind: "relation",
    status: "template",
    tab: "environment",
    registryField: "imageId",
  },
  {
    name: "bakedMarketplaces",
    kind: "column",
    status: "excluded",
    tab: "environment",
    reason: "Derived from the image and reported by the runtime at boot",
  },
  {
    name: "tools",
    kind: "relation",
    status: "template",
    tab: "tools",
    itemKind: "tool",
  },
  {
    name: "plugins",
    kind: "relation",
    status: "template",
    tab: "tools",
    itemKind: "plugin",
  },
  {
    name: "marketplaces",
    kind: "relation",
    status: "template",
    tab: "tools",
    itemKind: "marketplace",
  },
  {
    name: "mcpServers",
    kind: "relation",
    status: "template",
    tab: "connections",
    itemKind: "mcpServer",
  },
  {
    name: "ownerEmail",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Agent identity (who owns it)",
  },
  {
    name: "anthropicIdentityName",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Provisioned identity",
  },
  {
    name: "anthropicServiceAccountId",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Provisioned identity",
  },
  {
    name: "anthropicFederationRuleId",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Provisioned identity",
  },
  {
    name: "k8sServiceAccountName",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Platform runtime identity, platform-admin only",
  },
  {
    name: "podServiceAccountName",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Platform runtime identity, platform-admin only",
  },
  {
    name: "githubUsername",
    kind: "column",
    status: "excluded",
    tab: "general",
    reason: "Agent identity, platform-admin only",
  },
  {
    name: "githubApps",
    kind: "relation",
    status: "excluded",
    tab: "connections",
    reason:
      "Agent identity and credentials; the template carries only the permission request for new apps (provisioning settings githubAppWorkflows and githubAppActions)",
  },
  {
    name: "slackBotToken",
    kind: "column",
    status: "excluded",
    tab: "connections",
    reason: "Agent identity and secret",
  },
  {
    name: "restrictSlackToMembers",
    kind: "column",
    status: "template",
    tab: "connections",
    registryField: "restrictSlackToMembers",
  },
  {
    name: "members",
    kind: "relation",
    status: "template",
    tab: "general",
    itemKind: "member",
  },
  {
    name: "reviewAuthorAllowlist",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "reviewAuthorAllowlist",
  },
  {
    name: "patchAuthorAllowlist",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "patchAuthorAllowlist",
  },
  {
    name: "tokens",
    kind: "relation",
    status: "excluded",
    tab: "general",
    reason: "Task store tokens: per-agent credentials minted for that agent",
  },
  {
    name: "autoPostReviews",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "autoPostReviews",
  },
  {
    name: "allowSelfReview",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "allowSelfReview",
  },
  {
    name: "cleanupMergedWorktrees",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "cleanupMergedWorktrees",
  },
  {
    name: "minConfidence",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "minConfidence",
  },
  {
    name: "maxFindings",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "maxFindings",
  },
  {
    name: "cleanupAfterDays",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "cleanupAfterDays",
  },
  {
    name: "reviewRetentionDays",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "reviewRetentionDays",
  },
  {
    name: "reviewOnRequest",
    kind: "column",
    status: "template",
    tab: "policy",
    registryField: "reviewOnRequest",
  },
  {
    name: "phaseMethodologies",
    kind: "relation",
    status: "template",
    tab: "policy",
    itemKind: "phaseMethodology",
  },
  {
    name: "chatTokenUsage",
    kind: "relation",
    status: "excluded",
    tab: "none",
    reason: "Runtime state reported by the agent",
  },
  {
    name: "workQueueSnapshot",
    kind: "relation",
    status: "excluded",
    tab: "none",
    reason: "Runtime state reported by the agent",
  },
  {
    name: "conditionsSnapshot",
    kind: "relation",
    status: "excluded",
    tab: "none",
    reason: "Runtime state reported by the agent",
  },
  {
    name: "githubInstallationsSnapshot",
    kind: "relation",
    status: "excluded",
    tab: "none",
    reason: "Runtime state reported by the agent",
  },
];
