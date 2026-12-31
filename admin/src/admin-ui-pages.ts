/**
 * agent/src/admin-ui-pages.ts
 * Pure HTML rendering functions for admin UI pages.
 * No Hono dependencies — pure string → string functions.
 *
 * Follows the same inline HTML template string pattern as
 * metrics/src/dashboard/dashboard-page.ts.
 *
 * Platform pages only: the coding agent's task/PR/session/queue pages live in
 * coding/ (AEP-3.2) and are mounted by the coding AdminExtension.
 */

import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import { PROGRESS_LABELS } from "@app-vitals/agent-lib/progress-phases";
import { getOwnerAgentSpecialty } from "./account-agent-create.ts";
import {
  buildConfiguredRows,
  type ConfiguredConditionInput,
  renderConfiguredCard,
} from "./admin-ui-agent-configured.ts";
import type { AgentSettingLinks } from "./admin-ui-agent-setting-links.ts";
import {
  type AgentServicesCardOptions,
  renderAgentServicesCard,
} from "./admin-ui-allowed-services-pages.ts";
import {
  type AgentSecretsView,
  CHAT_CONNECTION_TOKENS,
  type ConnectionToken,
  renderAccess,
  renderConnectionToken,
  renderNeedsSetupCard,
  renderStandaloneSecretsCard,
  SOURCE_CONTROL_CONNECTION_TOKEN,
  VOICE_CONNECTION_TOKENS,
} from "./admin-ui-connections-pages.ts";
import {
  type CredentialRouteItem,
  type CredentialRoutesCardOptions,
  renderCredentialRoutesCard,
} from "./admin-ui-credential-routes.ts";
import {
  connectionEnvVars,
  renderConnectionEnvCard,
  renderEnvRowNote,
  unreadableEnvNames,
} from "./admin-ui-env-notes.ts";
import {
  type GithubAppCardApp,
  type GithubAppCardInstallation,
  renderGithubAppsCard,
} from "./admin-ui-github-apps-card.ts";
import { renderGithubUsernameRow } from "./admin-ui-github-identity-pages.ts";
import { renderHelpTip, renderInlineHelp } from "./admin-ui-help-catalogue.ts";
import { renderInfoTip } from "./admin-ui-info-tip.ts";
import {
  type InstallationSyncView,
  installationSnapshotComplete,
  renderGithubSyncCard,
  renderInstallationSyncStatus,
  renderUncoveredBadge,
  uncoveredRepos,
} from "./admin-ui-installation-repos-pages.ts";
import { renderAdminPage } from "./admin-ui-layout.ts";
import {
  type McpCardOptions,
  type McpServerItem,
  renderMcpServersCard,
} from "./admin-ui-mcp-servers.ts";
import {
  type ModelSignInSecretOption,
  renderModelSignInCard,
  renderModelSignInFields,
} from "./admin-ui-model-sign-in.ts";
import { renderSettingLinks } from "./admin-ui-setting-link-render.ts";
import { renderSettingsLayout } from "./admin-ui-settings-layout.ts";
import {
  BREAKPOINT_MOBILE_MAX,
  escapeHtml,
  renderAdminToolbar,
} from "./admin-ui-styles.ts";
import type { ManualStep } from "./agent-deletion-checklist.ts";
import type { GitHubAppPrimary } from "./agent-github-apps.ts";
import {
  hasSlackTokens,
  SLACK_RUNTIME_CREDENTIAL_NAMES,
} from "./agent-runtime-credentials.ts";
import {
  AGENT_RUNTIMES,
  codexToolRuleWarning,
  RUNTIME_DEFINITIONS,
  RUNTIME_ENV_KEY,
  type RuntimeFieldView,
  runtimeFields,
  runtimeFieldViews,
} from "./agent-runtime-fields.ts";
import type { SlackAppDetailsView } from "./agent-slack-app.ts";
import {
  SOURCE_LABEL_BUILT_IN,
  SOURCE_LABEL_CUSTOM,
  SOURCE_LABEL_TEMPLATE,
  sourceDataValue,
  sourceLabel,
  type TemplateLayerLookup,
} from "./agent-source-label.ts";
import {
  getTemplateField,
  type TemplateFieldClassification as TemplateSettingClassification,
  templateFieldDefault,
  templateValuesEqual,
} from "./agent-template-fields.ts";
import type { TemplateSettingKey } from "./agent-template-items.ts";
import { memberSource } from "./agent-template-members.ts";
import type {
  TemplateLeftAloneKind,
  TemplateReconcileCounts,
  TemplateReconcilePreview,
} from "./agent-template-reconcile.ts";
import { repoSource } from "./agent-template-repos.ts";
import { ANTHROPIC_CREDENTIAL_KEYS } from "./anthropic-credential-guard.ts";
import { isAudioFilename } from "./attachment-validation.ts";
import { parseChatMarkers } from "./chat-markers.ts";
import {
  buildNeedsSetup,
  githubAccess,
  mcpAccess,
  routeAccess,
  slackAccess,
  standaloneSecrets,
  unsuppliedEnv,
} from "./connection-rows.ts";
import type { CronHelpLookup } from "./cron-help.ts";
import {
  GITHUB_CAPABILITY_IDS,
  type GithubCapabilityId,
  resolveGithubCapabilities,
} from "./github-apps-capabilities.ts";
import type { GithubAppsState } from "./github-apps-state.ts";
import type {
  ChatMessage,
  ChatThread,
  MessageTokens,
  ThreadStats,
} from "./http-chat-client.ts";
import { managedEnvNamesMessage } from "./managed-env-names.ts";
import {
  deliveredModelSignIn,
  isModelSignInEnv,
  MODEL_SIGN_IN_METHODS,
  undeliveredByModelSignIn,
} from "./model-sign-in.ts";
import { isFederatedSignIn } from "./model-sign-in-service.ts";
import { type PageHelp, renderPageHelpTip } from "./page-help.ts";
import { renderPushToggle } from "./push-toggle.ts";
import { SECRET_SOURCE_PREFIX } from "./secret-references.ts";
import type { SpecialtyOption } from "./specialty-types.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Returns a human-friendly relative timestamp.
 * Examples: "just now", "5 minutes ago", "2 hours ago", "3 days ago", "1 week ago"
 *
 * @param date - the timestamp to describe
 * @param now  - the reference "current" time (defaults to wall clock; override in tests for determinism)
 */
export function relativeTime(date: Date, now: Date = new Date()): string {
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);
  const diffWeek = Math.floor(diffDay / 7);

  if (diffSec < 60) return "just now";
  if (diffMin < 60) return `${diffMin} minute${diffMin === 1 ? "" : "s"} ago`;
  if (diffHour < 24) return `${diffHour} hour${diffHour === 1 ? "" : "s"} ago`;
  if (diffDay < 7) return `${diffDay} day${diffDay === 1 ? "" : "s"} ago`;
  return `${diffWeek} week${diffWeek === 1 ? "" : "s"} ago`;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AgentListItem {
  id: string;
  name: string;
  slackId: string | null;
  createdAt: Date;
  selfHosted?: boolean;
  accountId?: string | null;
}

export interface AgentDetail {
  id: string;
  name: string;
  slackId: string | null;
  selfHosted: boolean;
  createdAt: Date;
  updatedAt: Date;
  repos: string[];
  authorAllowlist: string[];
  patchAuthorAllowlist: string[];
  /**
   * When true, only AgentMember emails may message this agent over Slack.
   * Rendered as a checkbox on both the create and edit forms.
   */
  restrictSlackToMembers: boolean;
  /** The agent's type name (e.g. "specialist"), resolved at creation time. */
  specialty: string;
  /**
   * Required env keys declared by the agent's type with no
   * corresponding AgentEnv row yet — key names only, never values. Always
   * present; purely informational (ATS-4.2), see renderAgentDetailPage's Env
   * Vars card.
   */
  missingRequiredEnv: string[];
  /**
   * APM-1.3: the six real agent-policy fields (APM-1.1 DB columns), surfaced
   * in the "Agent Policy" card. Callers resolve
   * Prisma-column defaults (`?? true`/`?? false`/`?? 75`/`?? 5`/`?? 14`)
   * before building this literal — see admin-ui.ts's two `agentDetail:
   * AgentDetail = {...}` build sites.
   */
  autoPostReviews: boolean;
  allowSelfReview: boolean;
  minConfidence: number;
  maxFindings: number;
  cleanupMergedWorktrees: boolean;
  cleanupAfterDays: number;
  /** Optional so literal builds that predate the fields stay valid; absent renders the column defaults (true, 30). */
  reviewOnRequest?: boolean;
  reviewRetentionDays?: number;
  /**
   * PAI-2.5: owner and Anthropic identity, shown in the "Owner & Anthropic
   * identity" card. Optional so literal builds that predate the fields stay
   * valid; null or absent renders an em dash placeholder.
   */
  ownerEmail?: string | null;
  anthropicIdentityName?: string | null;
  anthropicServiceAccountId?: string | null;
  anthropicFederationRuleId?: string | null;
  /** GHE-2.5: bound GitHub login, shown (admins, apps configured) in the identity card. */
  githubUsername?: string | null;
  /**
   * PMK-1.5: marketplace names baked into the agent's image, as reported by
   * the runtime at boot. Rendered read-only. Absent or empty shows the empty
   * state.
   */
  bakedMarketplaces?: string[];
  /** ATP-2.4: the agent no longer follows its template. */
  templateDetached?: boolean;
  /** The agent's own image; absent or null means the platform default (Configured card). */
  imageId?: string | null;
  /** Number of services set on the agent (Configured card). */
  servicesCount?: number;
  /** CFGUX-8.3: template values last applied per setting key; drives the Template/Custom label on the Policy card. */
  templateApplied?: unknown;
  modelSignIn?: string | null;
  modelSignInSecret?: string | null;
  modelSignInApprovedUrl?: string | null;
}

export interface CronJobItem {
  id: string;
  schedule: string;
  prompt: string;
  channel: string | null;
  user: string | null;
  enabled: boolean;
  name: string | null;
  system: boolean;
  parentCronId: string | null;
  preCheck?: string | null;
  /** ATP-2.4: `template` (inherited) or `custom`. */
  source?: string;
  lastRun?: {
    startedAt: Date;
    completedAt: Date | null;
    skipped: boolean;
    outcome: string | null;
  } | null;
  runCountToday?: number;
  createdAt: Date;
}

// Inline CSS for cron-run outcome badges, keyed by outcome string.
// Shared by the cron rows on the agent detail page and the cron runs page.
const CRON_OUTCOME_STYLE: Record<string, string> = {
  posted: "background:#22c55e;color:white",
  dm: "background:#3b82f6;color:white",
  silent: "background:#9ca3af;color:white",
  skipped: "background:#f59e0b;color:white",
  error: "background:#ef4444;color:white",
};
const CRON_OUTCOME_STYLE_DEFAULT = "background:#9ca3af;color:white";

/** Resolve the badge style for a cron outcome, falling back to a neutral gray. */
export function cronOutcomeStyle(outcome: string | null | undefined): string {
  return CRON_OUTCOME_STYLE[outcome ?? ""] ?? CRON_OUTCOME_STYLE_DEFAULT;
}

export interface CronRunOutcomeLabelOptions {
  skipped: boolean;
  outcome: string | null;
}

/** Label for a cron run's outcome badge — "skipped" takes priority over outcome. */
export function cronRunOutcomeLabel(run: CronRunOutcomeLabelOptions): string {
  return run.skipped ? "skipped" : (run.outcome ?? "unknown");
}

export interface ToolItem {
  id: string;
  pattern: string;
  enabled: boolean;
  /** ATP-2.4: `template` (inherited) or `custom`. */
  source?: string;
  createdAt: Date;
}

export interface TokenItem {
  id: string;
  label: string | null;
  /**
   * Stored token kind ("runtime" | "tools"; a TEXT column). Optional so older
   * callers that omit it still compile; shown as runtime.
   */
  kind?: string;
  createdAt: Date;
  revokedAt: Date | null;
}

export interface PluginItem {
  id: string;
  name: string;
  version: string | null;
  enabled: boolean;
  /** ATP-2.4: `template` (inherited) or `custom`. */
  source?: string;
  createdAt: Date;
}

export interface MarketplaceItem {
  id: string;
  name: string;
  source: string;
  ref: string | null;
  /** TMK-3.1: `template` or `custom` (AgentMarketplace.rowSource). */
  rowSource?: string;
  /** TMK-3.1: false = tombstone of a deleted template row. */
  enabled?: boolean;
  createdAt: Date;
}

export interface MemberItem {
  id: string;
  email: string;
  createdAt: Date;
}

// ─── Inline markdown renderer ─────────────────────────────────────────────────

/**
 * Render a markdown string to safe HTML.
 * HTML is escaped FIRST to prevent XSS, then markdown patterns are applied
 * to generate a known-safe set of HTML tags.
 */
export function renderMarkdown(text: string): string {
  // Step 1: escape all HTML entities so raw user input can't inject tags
  let out = escapeHtml(text);

  // Step 2: extract code blocks into placeholder tokens before line processing
  // so that interior lines of a fenced block are never handed to the line loop.
  const codeBlocks: string[] = [];
  // Use Unicode Private Use Area sentinels — never appear in HTML-escaped markdown,
  // and are not control characters (biome noControlCharactersInRegex safe).
  const PLACEHOLDER_PREFIX = "CODE_BLOCK_";
  const PLACEHOLDER_SUFFIX = "";
  const placeholder = (n: number) =>
    `${PLACEHOLDER_PREFIX}${n}${PLACEHOLDER_SUFFIX}`;
  const PLACEHOLDER_RE = /^CODE_BLOCK_(\d+)$/;

  // Multi-line fenced blocks: ```\n...\n```
  out = out.replace(/```[\r\n]([\s\S]*?)[\r\n]```/g, (_m, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${code}</code></pre>`);
    return placeholder(idx);
  });
  // Same-line fenced blocks: ```code```
  out = out.replace(/```([^`\n]+)```/g, (_m, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${code}</code></pre>`);
    return placeholder(idx);
  });

  // Step 3: process line-by-line for block-level elements
  const lines = out.split("\n");
  const result: string[] = [];
  let inUl = false;
  let inOl = false;

  const closeList = () => {
    if (inUl) {
      result.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      result.push("</ol>");
      inOl = false;
    }
  };

  for (const line of lines) {
    // Placeholder lines are pre-rendered code blocks — emit as-is
    const placeholderMatch = PLACEHOLDER_RE.exec(line);
    if (placeholderMatch) {
      closeList();
      result.push(codeBlocks[Number.parseInt(placeholderMatch[1], 10)]);
      continue;
    }

    // Headings
    const h3 = line.match(/^### (.+)$/);
    const h2 = line.match(/^## (.+)$/);
    const h1 = line.match(/^# (.+)$/);

    if (h3) {
      closeList();
      result.push(`<h3>${applyInline(h3[1])}</h3>`);
    } else if (h2) {
      closeList();
      result.push(`<h2>${applyInline(h2[1])}</h2>`);
    } else if (h1) {
      closeList();
      result.push(`<h1>${applyInline(h1[1])}</h1>`);
    } else if (/^[-*] /.test(line)) {
      // Unordered list item
      if (inOl) {
        closeList();
      }
      if (!inUl) {
        result.push("<ul>");
        inUl = true;
      }
      result.push(`<li>${applyInline(line.replace(/^[-*] /, ""))}</li>`);
    } else if (/^\d+\. /.test(line)) {
      // Ordered list item
      if (inUl) {
        closeList();
      }
      if (!inOl) {
        result.push("<ol>");
        inOl = true;
      }
      result.push(`<li>${applyInline(line.replace(/^\d+\. /, ""))}</li>`);
    } else if (line.trim() === "") {
      closeList();
      result.push("");
    } else {
      closeList();
      result.push(applyInline(line));
    }
  }
  closeList();

  return result.join("\n");
}

/** Apply inline markdown transforms (bold, inline code) to an already-escaped string. */
function applyInline(s: string): string {
  // Inline code: `code` — must come before bold to avoid double-processing
  const withCode = s.replace(
    /`([^`]+)`/g,
    (_m, code) => `<code>${code}</code>`,
  );
  // Bold: **text**
  return withCode.replace(
    /\*\*([^*]+)\*\*/g,
    (_m, text) => `<strong>${text}</strong>`,
  );
}

// ─── Login page ───────────────────────────────────────────────────────────────

export interface RenderLoginPageOptions {
  error?: string;
  returnTo?: string;
  googleEnabled?: boolean;
  oktaEnabled?: boolean;
}

export function renderLoginPage(opts?: RenderLoginPageOptions): string {
  const googleEnabled = opts?.googleEnabled ?? true;
  const errorHtml = opts?.error
    ? `<div class="alert alert-error">${escapeHtml(opts.error)}</div>`
    : "";

  const googleHref = opts?.returnTo
    ? `/admin/auth/google?returnTo=${encodeURIComponent(opts.returnTo)}`
    : "/admin/auth/google";

  const oktaHref = opts?.returnTo
    ? `/admin/auth/okta?returnTo=${encodeURIComponent(opts.returnTo)}`
    : "/admin/auth/okta";

  const googleButtonHtml = googleEnabled
    ? `<a href="${googleHref}" class="btn btn-primary" style="width:100%;justify-content:center;text-decoration:none">Sign in with Google</a>`
    : "";

  const oktaButtonHtml = opts?.oktaEnabled
    ? `<a href="${oktaHref}" class="btn btn-primary" style="width:100%;justify-content:center;text-decoration:none">Sign in with Okta</a>`
    : "";

  const noProviderHtml =
    !googleEnabled && !opts?.oktaEnabled
      ? `<div class="alert alert-error">No sign-in provider is configured. Set GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET or OKTA_*.</div>`
      : "";

  return renderAdminPage({
    title: "Admin Login — Shipwright",
    body: `<div class="login-wrapper">
    <div class="login-card">
      <h1 class="login-title">Shipwright Admin</h1>
      <p class="login-subtitle">Sign in to manage your agents.</p>
      ${errorHtml}
      ${noProviderHtml}
      ${googleButtonHtml}
      ${oktaButtonHtml}
    </div>
  </div>`,
  });
}

// ─── Admin account filter ─────────────────────────────────────────────────────
// Deprecated: the admin UI now follows the navbar account selection and no
// longer renders this in-page filter. Kept, with the `accountFilter` options
// below, because the exported surface is additive-only (see CLAUDE.md).

export interface RenderAccountFilterOptions {
  action: string;
  accounts: { id: string; name: string }[];
  accountId?: string;
  hidden?: Record<string, string | undefined>;
}

/**
 * @deprecated The admin UI uses the navbar account selection instead.
 * Account selector shown to platform admins on the Agents and Chat pages.
 * A GET form: "All accounts" (empty value) is the default. `hidden` carries
 * other query params (e.g. the selected chat agent) across the switch.
 */
export function renderAccountFilter(opts: RenderAccountFilterOptions): string {
  const options = [
    `<option value=""${opts.accountId ? "" : " selected"}>All accounts</option>`,
    ...opts.accounts.map(
      (a) =>
        `<option value="${escapeHtml(a.id)}"${a.id === opts.accountId ? " selected" : ""}>${escapeHtml(a.name)}</option>`,
    ),
  ].join("");
  const hidden = Object.entries(opts.hidden ?? {})
    .filter(([, v]) => v)
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v as string)}">`,
    )
    .join("");
  return `<form method="GET" action="${escapeHtml(opts.action)}" class="account-filter" style="display:flex;gap:8px;align-items:center;margin:0 0 16px">
      ${hidden}<label>Account <select name="accountId" class="form-input" onchange="this.form.submit()">${options}</select></label>
      <noscript><button type="submit" class="btn btn-secondary" style="font-size:12px;padding:4px 10px">Filter</button></noscript>
    </form>`;
}

// ─── Agents list page ─────────────────────────────────────────────────────────

export interface RenderAgentsPageOptionsAccountFilter {
  accounts: { id: string; name: string }[];
  accountId?: string;
}

export interface RenderAgentsPageOptions {
  successMsg?: string;
  manualSteps?: ManualStep[];
  /** Pre-rendered agent-limit notice (replaces the CTA; no button). */
  zeroQuotaNotice?: string;
  /**
   * Whether the viewer may create agents (button + empty-state link).
   * Defaults to isAdmin; the route passes false for members and for owners at
   * their account's limit.
   */
  canCreateAgent?: boolean;
  /**
   * accountId -> name. Admin-only (SSP-5.2): when set AND isAdmin, an
   * Account column is rendered. Ignored for non-admins.
   */
  accountNames?: Map<string, string>;
  /**
   * Render the Queue & Activity button (AEP-3.6). Only the coding extension
   * mounts /admin/agents/:id/queue-activity; absent/false omits the link.
   */
  queueActivityLinks?: boolean;
  /**
   * @deprecated The admin UI uses the navbar account selection instead.
   * Admin-only account filter (Account selector above the table).
   */
  accountFilter?: RenderAgentsPageOptionsAccountFilter;
}

export function renderAgentsPage(
  agents: AgentListItem[],
  userName: string,
  isAdmin: boolean,
  timezone: string,
  opts?: RenderAgentsPageOptions,
): string {
  const accountFilterHtml =
    isAdmin && opts?.accountFilter
      ? renderAccountFilter({
          action: "/admin/agents",
          ...opts.accountFilter,
        })
      : "";
  const showAccount = isAdmin && opts?.accountNames !== undefined;
  const accountCell = (a: AgentListItem): string => {
    if (!showAccount) return "";
    const name = a.accountId ? opts?.accountNames?.get(a.accountId) : undefined;
    return `<td>${a.accountId && name ? `<a href="/admin/accounts/${escapeHtml(a.accountId)}">${escapeHtml(name)}</a>` : '<span style="color:var(--vos-text-faint)">—</span>'}</td>`;
  };
  const successHtml = opts?.successMsg
    ? `<div class="alert alert-success">${escapeHtml(opts.successMsg)}</div>`
    : "";

  const manualStepsHtml =
    opts?.manualSteps && opts.manualSteps.length > 0
      ? `<div class="alert alert-warning" id="manual-steps-panel" style="position:relative;padding-right:32px">
      <button type="button" onclick="document.getElementById('manual-steps-panel').style.display='none'"
              style="position:absolute;top:8px;right:10px;background:none;border:none;cursor:pointer;font-size:14px;color:inherit" aria-label="Dismiss">×</button>
      <strong>Manual cleanup required:</strong>
      <ul style="margin:8px 0 0 20px">
        ${opts.manualSteps.map((s) => `<li>${escapeHtml(s.message)}</li>`).join("\n        ")}
      </ul>
    </div>`
      : "";

  const canCreate = opts?.canCreateAgent ?? isAdmin;
  const rows =
    agents.length === 0
      ? `<tr><td colspan="${showAccount ? 5 : 4}" class="empty-state">${canCreate ? 'No agents yet. <a href="/admin/agents/new">Create one →</a>' : "No agents."}</td></tr>`
      : agents
          .map(
            (a) => `<tr>
    <td><a href="/admin/agents/${escapeHtml(a.id)}" class="agent-link">${escapeHtml(a.name)}</a></td>
    <td class="mono">${a.slackId ? escapeHtml(a.slackId) : '<span style="color:var(--vos-text-faint)">—</span>'}</td>
    ${accountCell(a)}
    <td>${escapeHtml(new Date(a.createdAt).toLocaleDateString("en-US", { timeZone: timezone }))}</td>
    <td>
      <a href="/admin/agents/${escapeHtml(a.id)}" class="btn btn-secondary" style="font-size:12px;padding:4px 10px">Manage</a>${
        opts?.queueActivityLinks
          ? `
      <a href="/admin/agents/${escapeHtml(a.id)}/queue-activity" class="btn btn-secondary" style="font-size:12px;padding:4px 10px;margin-left:4px">Queue &amp; Activity</a>`
          : ""
      }
    </td>
  </tr>`,
          )
          .join("\n");

  // Single CTA to create an agent — the /admin/agents/new page handles agent
  // creation and provides inline options to connect Slack/GitHub if desired.
  const createAgentButtons = opts?.zeroQuotaNotice
    ? opts.zeroQuotaNotice
    : canCreate
      ? `<a href="/admin/agents/new" class="btn btn-primary">+ New agent</a>`
      : "";

  return renderAdminPage({
    title: "Agents — Shipwright Admin",
    body: `${renderAdminToolbar(userName, "/admin/agents")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Agents</h1>
      ${createAgentButtons}
    </div>
    ${successHtml}
    ${manualStepsHtml}
    ${accountFilterHtml}
    <div class="card">
      <table class="data-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Slack ID</th>
            ${showAccount ? "<th>Account</th>" : ""}
            <th>Created</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>
  </div>`,
  });
}

// ─── New agent page ───────────────────────────────────────────────────────────

// The three Slack/GitHub sections (restrict-slack-group, slack-section,
// github-section) are meaningless for self-hosted agents — self-hosted uses
// local git config for GitHub auth, not admin-managed provisioning — so they
// are shown only when "Provisioned in-cluster" is selected. `display` is
// either "" (visible) or "none" (hidden).
function runtimeSectionsOnchange(display: "" | "none"): string {
  // The Connections section holds only the other three, so it goes with them.
  const ids = [
    "connections-section",
    "restrict-slack-group",
    "slack-section",
    "github-section",
  ];
  return ids
    .map((id) => `document.getElementById('${id}').style.display='${display}'`)
    .join(";");
}

/** ATP-2.4: one template-provided default on the provisioning form. */
export interface NewAgentTemplateItem {
  kind: string;
  key: string;
  /** Display value (env only; secrets already masked). */
  value?: string;
  /** Human label of the template scope. */
  scope: string;
}

/** The stored Slack app details, and the form that enters missing ones. */
function slackAppDetailsForm(
  agentId: string,
  app: SlackAppDetailsView,
): string {
  const stored = (has: boolean) => (has ? "stored" : "not stored");
  const input = (name: string, type: string, placeholder: string) =>
    `<input name="${name}" type="${type}" class="form-input mono" placeholder="${placeholder}" autocomplete="off" style="font-size:12px" />`;
  return `<details${app.appId ? "" : " open"} style="margin-top:10px">
              <summary style="cursor:pointer;font-size:12px">Slack app details</summary>
              <p data-slack-app-details style="font-size:12px;color:var(--vos-text-muted);margin:8px 0">App ID: <span class="mono">${app.appId ? escapeHtml(app.appId) : "not stored"}</span><br>Client ID: <span class="mono">${app.clientId ? escapeHtml(app.clientId) : "not stored"}</span><br>Client secret: ${stored(app.hasClientSecret)}. Signing secret: ${stored(app.hasSigningSecret)}.<br>Copy them from the app's Basic Information page on api.slack.com. Sync and deletion need the App ID; automatic reinstall needs all four. Blank fields are left as they are.</p>
              <form method="POST" action="/admin/agents/${escapeHtml(agentId)}/slack-app" style="display:flex;flex-direction:column;gap:8px">
                ${input("appId", "text", "App ID (A0123ABCD)")}
                ${input("clientId", "text", "Client ID")}
                ${input("clientSecret", "password", "Client secret")}
                ${input("signingSecret", "password", "Signing secret")}
                <button type="submit" class="btn btn-secondary" style="font-size:12px;align-self:flex-start">Save details</button>
              </form>
            </details>`;
}

/**
 * Shared Slack config-token copy (SWI-18.1). When a stored token resolves, the
 * pasted token is an optional override that can target a different Slack
 * workspace; otherwise it is required. One source so every surface (create
 * form, Sync Manifest, Connect later) cannot drift.
 */
function slackTokenCopy(
  stored: boolean,
  workspaceMismatch = false,
): {
  label: string;
  placeholder: string;
  help: string;
} {
  if (stored && workspaceMismatch) {
    return {
      label: "Slack App Configuration Token (required)",
      placeholder: "xoxe.xoxp-...",
      help: 'This app is in a different Slack workspace than the stored Slack config token, so the stored token cannot be used. Paste a Slack app configuration token (<span class="mono">xoxe.xoxp-</span>) for the app\'s workspace.',
    };
  }
  return stored
    ? {
        label: "Slack App Configuration Token (override, optional)",
        placeholder: "xoxe.xoxp-... (optional override)",
        help: 'Leave blank to use the stored Slack config token; paste a token (<span class="mono">xoxe.xoxp-</span>) only to create the app in a different Slack workspace.',
      }
    : {
        label: "Slack App Configuration Token",
        placeholder: "xoxe.xoxp-...",
        help: 'Requires a Slack app configuration token (<span class="mono">xoxe.xoxp-</span>).',
      };
}

export interface RenderNewLocalAgentPageOptionsTemplate {
  items: NewAgentTemplateItem[];
  allowEnv: boolean;
}

export interface RenderNewLocalAgentPageOptionsSelfServe {
  remaining: number;
  max: number;
}

export interface RenderNewLocalAgentPageOptions {
  error?: string;
  canProvision?: boolean;
  /** WIF-2.1: hide the Claude credential fields (federation supplies auth). */
  anthropicFederationEnabled?: boolean;
  /** Account secrets the caller may sign the new agent in with. */
  accountSecrets?: ModelSignInSecretOption[];
  /** SCT-4.1: a stored Slack config token resolves; the xoxpToken field is optional. */
  slackConfigTokenStored?: boolean;
  /**
   * Set for self-serve account users (SSP-4.2): shows the account's
   * remaining agent quota and the prerequisites, and pins the type to
   * the self-serve specialty (the server forces it regardless).
   */
  selfServe?: RenderNewLocalAgentPageOptionsSelfServe;
  /** Platform admins: accounts to pick from when more than one exists. */
  accountChoices?: { id: string; name: string }[];
  /**
   * ATP-2.4: present when agent templates are available. Lists the
   * template-provided defaults and adds the opt-out checkbox; `allowEnv`
   * (platform admins) adds the explicit env override box.
   */
  template?: RenderNewLocalAgentPageOptionsTemplate;
  /** Page-level help (page-help.ts) shown beside the title; absent shows none. */
  pageHelp?: PageHelp;
}

export function renderNewLocalAgentPage(
  userName: string,
  types: SpecialtyOption[],
  opts?: RenderNewLocalAgentPageOptions,
): string {
  const error = opts?.error;
  const selfServe = opts?.selfServe;
  // One sign-in setting. With Anthropic federation enabled the server rejects
  // Claude credentials for in-cluster agents, so those methods are not offered.
  const signInFields = renderModelSignInFields({
    methods: MODEL_SIGN_IN_METHODS.filter((m) =>
      opts?.anthropicFederationEnabled
        ? m.credentialEnv === null || m.runtime !== "claude"
        : m.id !== "workload_identity",
    ),
    selected: "",
    accountSecrets: opts?.accountSecrets ?? [],
    emptyLabel:
      "Default (handled by the host for self-hosted agents; else set it later)",
  });
  // Agent runtime selector: each runtime's credential fields come from the
  // per-runtime table and are shown only while that runtime is selected.
  const runtimeToggle =
    "document.querySelectorAll('[data-runtime-fields]').forEach(function(e){e.style.display=e.getAttribute('data-runtime-fields')===(document.querySelector('input[name=agentRuntime]:checked')||{}).value?'block':'none'});var r=this.value,s=document.getElementById('modelSignIn');Array.prototype.forEach.call(s.options,function(o){var w=o.getAttribute('data-runtime');o.hidden=o.disabled=!!w&&w!==r});if(s.selectedOptions[0].disabled){s.value='';s.dispatchEvent(new Event('change'))}";
  const runtimeOptions = RUNTIME_DEFINITIONS.map(
    (r) =>
      `<label style="margin-right:16px"><input type="radio" name="agentRuntime" value="${escapeHtml(r.id)}"${r.id === "claude" ? " checked" : ""} onchange="${runtimeToggle}" /> ${escapeHtml(r.label)}</label>`,
  ).join("");
  const codexFieldsHtml = runtimeFields("codex")
    .filter((f) => !f.secret)
    .map(
      (f) => `<div class="form-group">
          <label class="form-label" for="codexModel">${escapeHtml(f.label)} (optional)</label>
          <input id="codexModel" name="codexModel" type="text" class="form-input" placeholder="${escapeHtml(f.placeholder ?? "")}" />
          <p style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">Stored as the agent's <span class="mono">${escapeHtml(f.key)}</span>.</p>
        </div>`,
    )
    .join("\n");
  const agentRuntimeFields = `        <div class="form-group">
          <label class="form-label" for="agentRuntime">Agent runtime</label>
          <div id="agentRuntime">${runtimeOptions}</div>
        </div>
        <div data-runtime-fields="codex" style="display:none">
${codexFieldsHtml}
        </div>
        ${signInFields}`;
  // Whether the admin service can actually create cluster resources. When it
  // can't (NoopAgentProvisioner — SHIPWRIGHT_K8S_PROVISIONING unset), offering
  // "in-cluster" would silently produce an agent row with no pod, so the option
  // is rendered disabled and self-hosted is preselected.
  const canProvision = opts?.canProvision ?? false;
  // Slack/GitHub sections are only relevant to in-cluster (admin-provisioned)
  // agents — self-hosted agents use local git config for GitHub auth. Their
  // initial visibility must match whichever runtime radio is preselected
  // above (canProvision===true → in-cluster preselected → visible).
  const runtimeSectionsDisplay: "" | "none" = canProvision ? "" : "none";
  const errorHtml = error
    ? `<div class="alert alert-error">${escapeHtml(error)}</div>`
    : "";
  const typeOptions = types
    .map(
      (t) =>
        `<option value="${escapeHtml(t.name)}"${t.isDefault ? " selected" : ""}>${escapeHtml(t.displayName)}</option>`,
    )
    .join("\n");
  const selfServeHtml = selfServe
    ? `<div class="card" style="margin-bottom:16px">
      <p style="font-size:14px;font-weight:600;margin-bottom:8px">
        Agent quota: ${selfServe.remaining} of ${selfServe.max} remaining
      </p>
      ${
        selfServe.remaining <= 0
          ? `<p style="font-size:13px;color:var(--vos-danger-text);margin-bottom:8px">
        This account has reached its agent limit. Delete an agent to free a slot.
      </p>`
          : ""
      }
      <p style="font-size:13px;color:var(--vos-text-muted);margin-bottom:4px">Have these ready before you start:</p>
      <ul style="font-size:13px;color:var(--vos-text-muted);margin-left:20px">
        ${opts?.slackConfigTokenStored ? "" : "<li>A Slack App Configuration Token</li>"}
        <li>A GitHub org with an App, or a personal access token (PAT)</li>
        <li>A credential for the runtime you pick: a Claude API key or OAuth token, or a Codex API key</li>
      </ul>
    </div>`
    : "";
  const tplOpts = opts?.template;
  const templateFieldsetHtml = tplOpts
    ? `<fieldset id="template-section" style="border:1px solid var(--vos-border);border-radius:8px;padding:16px">
          <legend style="font-size:13px;font-weight:600;padding:0 8px">Agent template</legend>
          ${
            tplOpts.items.length === 0
              ? `<p style="font-size:13px;color:var(--vos-text-muted);margin-bottom:12px">No template items apply to new agents.</p>`
              : `<p style="font-size:13px;color:var(--vos-text-muted);margin-bottom:8px">New agents start with these template defaults${tplOpts.allowEnv ? "; env overrides below win over them" : ""}:</p>
          <table class="data-table" style="margin-bottom:12px">
            <thead><tr><th>Kind</th><th>Key</th><th>Default</th><th>Applies to</th></tr></thead>
            <tbody>${tplOpts.items
              .map(
                (i) =>
                  `<tr><td>${escapeHtml(i.kind)}</td><td class="mono">${escapeHtml(i.key)}</td><td class="mono">${i.value === undefined ? "—" : escapeHtml(i.value)}</td><td>${escapeHtml(i.scope)}</td></tr>`,
              )
              .join("")}</tbody>
          </table>`
          }
          <div class="form-group" style="margin-bottom:0">
            <label style="font-size:13px">
              <input type="checkbox" name="templateDetached" value="true" />
              Start without the template (opt out)
            </label>
            <p style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">
              The agent gets only its built-in defaults and ignores later template changes until you reattach it.
            </p>
          </div>
        </fieldset>`
    : "";
  const envOverridesHtml = tplOpts?.allowEnv
    ? `<div class="form-group">
            <label class="form-label" for="env">Env overrides (optional)</label>
            <textarea id="env" name="env" class="form-input mono" rows="3" placeholder="KEY=value (one per line)"></textarea>
            <p style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">
              Values entered here win over the template defaults and stay fixed when the template changes.
            </p>
          </div>`
    : "";
  const accountFieldHtml = opts?.accountChoices
    ? `<div class="form-group">
          <label class="form-label" for="accountId">Account <span style="color:#ef4444">*</span></label>
          <select id="accountId" name="accountId" class="form-input" required>
            <option value="">Choose an account</option>
            ${opts.accountChoices.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join("\n")}
          </select>
        </div>`
    : "";
  const typeFieldHtml = selfServe
    ? `<input type="hidden" name="type" value="${escapeHtml(getOwnerAgentSpecialty())}" />`
    : `<div class="form-group">
          <label class="form-label" for="type">Specialty <span style="color:#ef4444">*</span>${renderHelpTip("specialty", "Specialty")}</label>
          <select id="type" name="type" class="form-input" required>
            ${typeOptions}
          </select>
        </div>`;
  return renderAdminPage({
    title: "New Agent — Shipwright Admin",
    body: `${renderAdminToolbar(userName, "/admin/agents")}
  <div class="vos-page">
    <div class="page-header">
      <div>
        <a href="/admin/agents" style="font-size:13px;color:var(--vos-text-muted);text-decoration:none">← Agents</a>
        <h1 class="page-title" style="margin-top:4px">New Agent${renderPageHelpTip(opts?.pageHelp, "new-agent", "New Agent")}</h1>
      </div>
    </div>
    ${errorHtml}
    ${selfServeHtml}
    <div class="card">
      <p style="font-size:14px;color:var(--vos-text-muted);margin-bottom:20px">
        Create an agent and choose where it runs. Slack and GitHub connections
        below are optional — you can always talk to the agent from the
        <a href="/admin/chat">Chat</a> tab first and connect them later from
        the agent detail page.
      </p>
      <form method="POST" action="/admin/agents" enctype="multipart/form-data" style="display:flex;flex-direction:column;gap:16px">
        <section data-form-section="overview" aria-labelledby="section-overview">
          <h2 id="section-overview" class="form-section-title">Overview</h2>
        ${templateFieldsetHtml}
        ${accountFieldHtml}
        ${typeFieldHtml}
        <div class="form-group">
          <label class="form-label" for="name">Agent name <span style="color:#ef4444">*</span></label>
          <input
            id="name"
            name="name"
            type="text"
            class="form-input"
            placeholder="my-agent"
            required
            autofocus
          />
        </div>
        <fieldset style="border:1px solid var(--vos-border);border-radius:8px;padding:16px">
          <legend style="font-size:13px;font-weight:600;padding:0 8px">Runtime${renderHelpTip("runtime", "Runtime")}</legend>
          <div class="form-group" style="margin-bottom:0">
            <label style="display:block;font-size:13px;font-weight:500;margin-bottom:8px">
              <input type="radio" name="runtime" value="in-cluster" ${canProvision ? "checked" : "disabled"}
                onchange="${runtimeSectionsOnchange("")}"
              />
              Provisioned in-cluster
              <span style="font-weight:400;color:var(--vos-text-muted)">
                — the admin service creates the Deployment, Secret, and PVC for you.
              </span>
            </label>
            <label style="display:block;font-size:13px;font-weight:500">
              <input type="radio" name="runtime" value="self-hosted" ${canProvision ? "" : "checked"}
                onchange="${runtimeSectionsOnchange("none")}"
              />
              Self-hosted
              <span style="font-weight:400;color:var(--vos-text-muted)">
                — you run the container yourself (<span class="mono">task stack</span>, local Docker).
              </span>
            </label>
            ${
              canProvision
                ? ""
                : `<p style="font-size:12px;color:var(--vos-text-muted);margin-top:8px">
              In-cluster provisioning is unavailable — <span class="mono">SHIPWRIGHT_K8S_PROVISIONING</span> is not enabled on this admin service.
            </p>`
            }
          </div>
        </fieldset>
        </section>
        <section data-form-section="connections" id="connections-section" aria-labelledby="section-connections" style="display:${runtimeSectionsDisplay}">
          <h2 id="section-connections" class="form-section-title">Connections</h2>
        <fieldset id="slack-section" style="display:${runtimeSectionsDisplay};border:1px solid var(--vos-border);border-radius:8px;padding:16px">
          <legend style="font-size:13px;font-weight:600;padding:0 8px">Slack (optional)</legend>
          <div class="form-group" style="display:flex;align-items:center;gap:6px;margin-bottom:0">
            <input
              id="connectSlack"
              name="connectSlack"
              type="checkbox"
              value="true"
              onchange="document.getElementById('slack-fields').style.display=this.checked?'block':'none'"
            />
            <label class="form-label" for="connectSlack" style="margin-bottom:0">Connect Slack</label>
          </div>
          <div id="slack-fields" style="display:none;margin-top:12px">
            <div class="form-group">
              <label class="form-label" for="xoxpToken">${slackTokenCopy(opts?.slackConfigTokenStored === true).label}</label>
              <input
                id="xoxpToken"
                name="xoxpToken"
                type="password"
                class="form-input"
                placeholder="${slackTokenCopy(opts?.slackConfigTokenStored === true).placeholder}"
              />
              <p style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">
                ${opts?.slackConfigTokenStored ? `${slackTokenCopy(true).help} ` : ""}A pasted token is used once to create the Slack app manifest. It is not stored. After
                creating the agent you'll be redirected to authorize the Slack app.
              </p>
            </div>
          </div>
        </fieldset>
        <fieldset id="github-section" style="display:${runtimeSectionsDisplay};border:1px solid var(--vos-border);border-radius:8px;padding:16px">
          <legend style="font-size:13px;font-weight:600;padding:0 8px">GitHub Authentication (optional)${renderHelpTip("github-pat-vs-app", "personal access token versus GitHub App")}</legend>
          <!--
            ghAppMode disambiguates the two ghAuthMode="app" radios below
            (Create GitHub App = auto, Use existing GitHub App = manual).
            Each app-mode radio's onchange sets this hidden field alongside
            showing/hiding its own fields block; it defaults to "auto" so a
            plain ghAuthMode=app submission (the historical default) is
            unaffected. See UAP-5.3.
          -->
          <input type="hidden" id="ghAppMode" name="ghAppMode" value="auto" />
          <div class="form-group" style="margin-bottom:12px">
            <label style="display:block;font-size:13px;font-weight:500;margin-bottom:8px">
              <input type="radio" name="ghAuthMode" value="skip" checked
                onchange="document.getElementById('gh-pat-fields').style.display='none';document.getElementById('gh-app-fields').style.display='none';document.getElementById('gh-app-manual-fields').style.display='none'"
              /> Skip
              <span style="font-weight:400;color:var(--vos-text-muted)">
                — connect GitHub later from the agent detail page.
              </span>
            </label>
            <label style="display:block;font-size:13px;font-weight:500;margin-bottom:8px">
              <input type="radio" name="ghAuthMode" value="pat"
                onchange="document.getElementById('gh-pat-fields').style.display='block';document.getElementById('gh-app-fields').style.display='none';document.getElementById('gh-app-manual-fields').style.display='none'"
              /> Personal Access Token
            </label>
            <label style="display:block;font-size:13px;font-weight:500;margin-bottom:8px">
              <input type="radio" name="ghAuthMode" value="app"
                onchange="document.getElementById('ghAppMode').value='auto';document.getElementById('gh-pat-fields').style.display='none';document.getElementById('gh-app-fields').style.display='block';document.getElementById('gh-app-manual-fields').style.display='none'"
              /> Create GitHub App
            </label>
            <label style="display:block;font-size:13px;font-weight:500">
              <input type="radio" name="ghAuthMode" value="app"
                onchange="document.getElementById('ghAppMode').value='manual';document.getElementById('gh-pat-fields').style.display='none';document.getElementById('gh-app-fields').style.display='none';document.getElementById('gh-app-manual-fields').style.display='block'"
              /> Use existing GitHub App
              <span style="font-weight:400;color:var(--vos-text-muted)">
                — connect a GitHub App you've already created.
              </span>
            </label>
          </div>
          <div id="gh-pat-fields" style="display:none">
            <div class="form-group">
              <label class="form-label" for="ghPat">Personal Access Token</label>
              <input id="ghPat" name="ghPat" type="password" class="form-input" placeholder="ghp_..." />
            </div>
          </div>
          <div id="gh-app-fields" style="display:none">
            <div class="form-group">
              <label class="form-label" for="githubOrg">GitHub org</label>
              <input id="githubOrg" name="githubOrg" type="text" class="form-input" placeholder="my-org" />
              <p style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">
                You'll be redirected to GitHub to create the App under this organization from a manifest.
              </p>
            </div>
          </div>
          <div id="gh-app-manual-fields" style="display:none">
            <div class="form-group">
              <label class="form-label" for="ghAppId">GitHub App ID${renderHelpTip("github-app-id", "GitHub App ID")}</label>
              <input id="ghAppId" name="ghAppId" type="text" class="form-input" placeholder="App ID" />
            </div>
            <div class="form-group">
              <label class="form-label" for="ghAppInstallationId">Installation ID${renderHelpTip("github-installation-id", "Installation ID")}</label>
              <input id="ghAppInstallationId" name="ghAppInstallationId" type="text" class="form-input" placeholder="Installation ID" />
            </div>
            <div class="form-group">
              <label class="form-label" for="ghAppPrivateKeyFile">Private Key (.pem)</label>
              <input id="ghAppPrivateKeyFile" name="ghAppPrivateKeyFile" type="file" accept=".pem" class="form-input" />
              <p style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">
                Upload the private key <span class="mono">.pem</span> file you downloaded when creating the GitHub App.
              </p>
            </div>
          </div>
        </fieldset>
        <div id="restrict-slack-group" style="display:${runtimeSectionsDisplay}">
          <div class="form-group" style="display:flex;align-items:center;gap:6px">
            <input
              id="restrictSlackToMembers"
              name="restrictSlackToMembers"
              type="checkbox"
              value="true"
              onchange="document.getElementById('member-emails-fields').style.display=this.checked?'block':'none'"
            />
            <label class="form-label" for="restrictSlackToMembers" style="margin-bottom:0">${TEMPLATE_SETTING_LABELS.restrictSlackToMembers}</label>${renderHelpTip("restrict-slack-to-members", TEMPLATE_SETTING_LABELS.restrictSlackToMembers)}
          </div>
          ${renderInlineHelp("restrict-slack-to-members", "font-size:12px;color:var(--vos-text-muted);margin:4px 0 12px")}
          <div id="member-emails-fields" style="display:none;margin-top:12px">
            <div class="form-group">
              <label class="form-label" for="memberEmails">Member emails (optional, one per line)</label>
              <textarea
                id="memberEmails"
                name="memberEmails"
                class="form-input"
                rows="4"
                placeholder="alice@example.com&#10;bob@example.com"
              ></textarea>
              <p style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">Email address, one per line</p>
            </div>
          </div>
        </div>
        </section>
        <section data-form-section="environment" aria-labelledby="section-environment">
          <h2 id="section-environment" class="form-section-title">Environment &amp; repos</h2>
        <div class="form-group">
          <label class="form-label" for="repos">Repos (optional, one per line)</label>
          <textarea
            id="repos"
            name="repos"
            class="form-input"
            rows="4"
            placeholder="my-org/repo-one&#10;my-org/repo-two"
          ></textarea>
          <p style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">Format: <span class="mono">org/repo</span></p>
        </div>
        ${agentRuntimeFields}
        ${envOverridesHtml}
        </section>
        <section data-form-section="policy" aria-labelledby="section-policy">
          <h2 id="section-policy" class="form-section-title">Policy</h2>
        <div class="form-group">
          <label class="form-label" for="authorAllowlist">Author allowlist (review) (optional, one GitHub login per line)</label>${renderHelpTip("review-author-allowlist", "review author allowlist")}
          <textarea
            id="authorAllowlist"
            name="authorAllowlist"
            class="form-input"
            rows="4"
            placeholder="octocat&#10;another-user"
          ></textarea>
          ${renderInlineHelp("review-author-allowlist", "font-size:12px;color:var(--vos-text-muted);margin-top:4px")}
        </div>
        <div class="form-group">
          <label class="form-label" for="patchAuthorAllowlist">Patch author allowlist (optional, one GitHub login per line)</label>${renderHelpTip("patch-author-allowlist", "patch author allowlist")}
          <textarea
            id="patchAuthorAllowlist"
            name="patchAuthorAllowlist"
            class="form-input"
            rows="4"
            placeholder="octocat&#10;another-user"
          ></textarea>
          ${renderInlineHelp("patch-author-allowlist", "font-size:12px;color:var(--vos-text-muted);margin-top:4px")}
        </div>
        </section>
        <div>
          <button type="submit" class="btn btn-primary">Create agent →</button>
          <a href="/admin/agents" class="btn btn-secondary" style="margin-left:8px">Cancel</a>
        </div>
      </form>
    </div>
  </div>`,
  });
}

// ─── Agent detail page ────────────────────────────────────────────────────────

/**
 * A single "connect later" action on the agent detail page (Connect Slack /
 * Set up GitHub App / Add GitHub PAT / Use existing GitHub App) — a
 * `<details>/<summary>` popover mirroring the "Sync Manifest" pattern.
 * `envKeys` are the keys that must all be in `envVars` for this integration to
 * count as configured, hiding the action; `appBacked`
 * actions hide instead once the agent has a GitHub App (AgentGitHubApp row).
 *
 * `inputs` is an array so an action can collect more than one field (e.g.
 * the manual GitHub App connect needs App ID + Installation ID + a Private
 * Key file upload) — every existing action still supplies exactly one entry.
 */
interface ConnectActionConfig {
  envKeys?: readonly string[];
  appBacked?: true;
  label: string;
  description: string;
  action: string;
  hiddenFields?: Record<string, string>;
  inputs: Array<{
    name: string;
    type: "text" | "password" | "file" | "checkbox";
    placeholder?: string;
    mono?: boolean;
    /** Render without the `required` attribute. */
    optional?: boolean;
    /** Checkbox only: visible label text; `value` is submitted when checked. */
    label?: string;
    value?: string;
  }>;
}

function renderConnectAction(
  envVars: Record<string, string>,
  cfg: ConnectActionConfig,
  hasGithubApp: boolean,
): string {
  const configured = cfg.appBacked
    ? hasGithubApp
    : cfg.envKeys?.every((key) => key in envVars);
  if (configured) return "";
  const hiddenInputs = Object.entries(cfg.hiddenFields ?? {})
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`,
    )
    .join("\n              ");
  const hasFileInput = cfg.inputs.some((input) => input.type === "file");
  const visibleInputs = cfg.inputs
    .map((input) =>
      input.type === "checkbox"
        ? `<label style="font-size:12px;display:flex;gap:6px;align-items:center">
                <input name="${escapeHtml(input.name)}" type="checkbox" value="${escapeHtml(input.value ?? "true")}" />
                ${escapeHtml(input.label ?? input.name)}
              </label>`
        : `<input
                name="${escapeHtml(input.name)}"
                type="${input.type}"
                class="form-input${input.mono ? " mono" : ""}"
                ${input.placeholder ? `placeholder="${escapeHtml(input.placeholder)}"` : ""}
                ${input.optional ? "" : "required"}
                style="font-size:12px"
              />`,
    )
    .join("\n              ");
  return `<details style="position:relative">
          <summary class="btn btn-secondary" style="cursor:pointer;font-size:12px;list-style:none">${escapeHtml(cfg.label)}</summary>
          <div style="position:absolute;left:0;margin-top:6px;background:var(--vos-surface);border:1px solid var(--vos-border);border-radius:6px;padding:12px;box-shadow:0 4px 12px rgba(0,0,0,0.08);z-index:10;min-width:320px">
            <p style="font-size:12px;color:var(--vos-text-muted);margin:0 0 10px">${cfg.description}</p>
            <form method="POST" action="${cfg.action}"${hasFileInput ? ' enctype="multipart/form-data"' : ""} style="display:flex;flex-direction:column;gap:8px">
              ${hiddenInputs}
              ${visibleInputs}
              <button type="submit" class="btn btn-primary" style="font-size:12px;align-self:flex-start">${escapeHtml(cfg.label)}</button>
            </form>
          </div>
        </details>`;
}

export interface AgentSetupStep {
  id: "slack" | "github";
  label: string;
  connected: boolean;
  /** Where the connect action lives (the agent's connections section). */
  href: string;
}

/**
 * The env keys a connect signal checks: the env bundle minus the record-only
 * credential names (a leftover bundle copy the runtime ignores), plus the
 * runtime credential record's names (masked). So the Slack tokens and GH_TOKEN
 * count only when the record holds them.
 */
function withRuntimeCredentialNames<T>(
  envVars: Record<string, T>,
  names: readonly string[] | undefined,
): Record<string, T | string> {
  const out: Record<string, T | string> = { ...envVars };
  for (const name of RECORD_ONLY_CREDENTIAL_NAMES) delete out[name];
  for (const name of names ?? []) if (!(name in out)) out[name] = "***";
  return out;
}

/**
 * Setup steps derived from the agent's env keys and GitHub App, the same
 * signals the agent page connect cards hide on: both Slack tokens in the
 * runtime credential record for Slack, a GitHub App row or GH_TOKEN in the
 * record for GitHub (a bundle copy of a token does not count). Pure and stateless.
 */
export function deriveAgentSetupSteps(
  agentId: string,
  envVars: Record<string, unknown>,
  githubApp?: GitHubAppPrimary | null,
  runtimeCredentialNames?: readonly string[],
): AgentSetupStep[] {
  envVars = withRuntimeCredentialNames(envVars, runtimeCredentialNames);
  const hasApp = githubApp != null;
  const href = agentSectionPath(agentId, "connections");
  return [
    {
      id: "slack",
      label: "Connect Slack",
      connected: hasSlackTokens(Object.keys(envVars)),
      href,
    },
    {
      id: "github",
      label: "Connect GitHub",
      connected: hasApp || "GH_TOKEN" in envVars,
      href,
    },
  ];
}

export interface RenderAgentSetupPageOptions {
  id: string;
  name: string;
}

/** GET /admin/agents/:id/setup — checklist of outstanding Slack/GitHub steps. */
export function renderAgentSetupPage(
  userName: string,
  agent: RenderAgentSetupPageOptions,
  steps: AgentSetupStep[],
  warning?: string,
): string {
  const warningHtml = warning
    ? `<div class="alert alert-warning">${escapeHtml(warning)}</div>`
    : "";
  const allDone = steps.every((s) => s.connected);
  const agentPath = agentSectionPath(agent.id);
  const rows = steps
    .map(
      (
        s,
      ) => `<li class="setup-step" data-step="${s.id}" data-connected="${s.connected}" style="display:flex;justify-content:space-between;align-items:center;padding:8px 0">
        <span>${s.connected ? "✅" : "⬜"} ${escapeHtml(s.id === "slack" ? "Slack" : "GitHub")}: ${s.connected ? "connected" : "not connected"}</span>
        ${s.connected ? "" : `<a class="btn btn-primary" href="${escapeHtml(s.href)}">${escapeHtml(s.label)}</a>`}
      </li>`,
    )
    .join("\n");
  const doneHtml = allDone
    ? `<div class="alert alert-success"><strong>All set.</strong> Slack and GitHub are connected. <a href="${escapeHtml(agentPath)}">Go to the agent page</a></div>`
    : "";
  return renderAdminPage({
    title: `Setup — ${agent.name} — Shipwright Admin`,
    body: `${renderAdminToolbar(userName, "/admin/agents")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Set up ${escapeHtml(agent.name)}</h1>
    </div>
    <div class="card">
      ${warningHtml}
      ${doneHtml}
      <ul style="list-style:none;padding:0;margin:0">
        ${rows}
      </ul>
    </div>
  </div>`,
  });
}

const TEMPLATE_SYNC_KIND_LABELS: Readonly<
  Record<TemplateLeftAloneKind, string>
> = {
  env: "Environment variables",
  tool: "Tools",
  plugin: "Plugins",
  cron: "Crons",
  marketplace: "Marketplaces",
};

export interface RenderTemplateSyncPageOptions {
  agent: RenderAgentSetupPageOptions;
  preview: TemplateReconcilePreview;
  detached: boolean;
}

/** GET /admin/agents/:id/template/sync: the no-write preview and confirm form. */
export function renderTemplateSyncPage(
  userName: string,
  opts: RenderTemplateSyncPageOptions,
): string {
  const { agent, preview } = opts;
  const agentPath = `/admin/agents/${escapeHtml(agent.id)}`;
  const back = agentSectionPath(agent.id, "general");
  const kinds = Object.keys(
    TEMPLATE_SYNC_KIND_LABELS,
  ) as TemplateLeftAloneKind[];
  const countsOf = (kind: TemplateLeftAloneKind): TemplateReconcileCounts =>
    preview.counts[kind] ?? { created: 0, updated: 0, adopted: 0, deleted: 0 };
  const row = (
    kind: string,
    label: string,
    c: TemplateReconcileCounts,
    left: number,
  ) => `<tr data-kind="${kind}" data-left-alone="${left}">
        <td>${label}</td>
        <td>${c.created}</td><td>${c.updated}</td><td>${c.adopted}</td><td>${c.deleted}</td>
        <td>${left}</td>
      </tr>`;
  const mcp = preview.counts.mcpServer;
  const routes = preview.counts.credentialRoute;
  const rows = [
    ...kinds.map((kind) =>
      row(
        kind,
        TEMPLATE_SYNC_KIND_LABELS[kind],
        countsOf(kind),
        preview.leftAlone[kind],
      ),
    ),
    // CFGUX-10.3: optional in the result shape, so shown only when reported.
    ...(mcp
      ? [row("mcpServer", "MCP servers", mcp, preview.leftAlone.mcpServer ?? 0)]
      : []),
    // CFGUX-10.5: same for custom credential routes.
    ...(routes
      ? [
          row(
            "credentialRoute",
            "Credential routes",
            routes,
            preview.leftAlone.credentialRoute ?? 0,
          ),
        ]
      : []),
  ].join("\n");
  // CFGUX-10.5: a rotated shared credential is named, never shown.
  const rotated = preview.rotated ?? [];
  const rotatedHtml =
    rotated.length === 0
      ? ""
      : `<h2 style="font-size:15px;margin-top:16px">Rotated credentials</h2>
      <ul id="template-sync-rotated" style="font-size:13px">${rotated
        .map(
          (r) =>
            `<li data-kind="${escapeHtml(r.kind)}" data-key="${escapeHtml(r.key)}"><span class="mono">${escapeHtml(r.key)}</span>: credential rotated (the template's value replaces the agent's)</li>`,
        )
        .join("")}</ul>`;
  const missing = (preview.secrets ?? []).filter((s) => s.status === "missing");
  const missingHtml =
    missing.length === 0
      ? ""
      : `<h2 style="font-size:15px;margin-top:16px">Missing secrets</h2>
      <p style="font-size:13px">${opts.detached ? "A detached agent does not receive its template's secrets. These items are skipped and existing rows stay as they are until the agent has the secret." : "These items do not work until the agent has the secret."}</p>
      <ul id="template-sync-missing-secrets" style="font-size:13px">${missing
        .map(
          (s) =>
            `<li data-kind="${escapeHtml(s.kind)}" data-key="${escapeHtml(s.key)}"><span class="mono">${escapeHtml(s.key)}</span>: needs <span class="mono">${escapeHtml(s.name)}</span></li>`,
        )
        .join("")}</ul>`;
  const sc = preview.systemCrons;
  const shown = preview.settings.filter((d) => d.action !== "unchanged");
  const settingsHtml =
    shown.length === 0
      ? `<p style="font-size:13px">No settings differ from the template.</p>`
      : `<ul style="font-size:13px">${shown
          .map((d) => {
            const label = escapeHtml(
              TEMPLATE_SETTING_LABELS[d.key as TemplateSettingKey],
            );
            const was = formatSettingValue(d.agentValue);
            const want = formatSettingValue(d.templateValue);
            if (d.action === "leave") {
              return `<li data-setting-action="leave"><strong>${label}</strong>: customized on the agent (${was}), left as is; template ${want}</li>`;
            }
            if (d.action === "adopt") {
              return `<li data-setting-action="adopt"><strong>${label}</strong>: already ${was}, recorded as applied</li>`;
            }
            return `<li data-setting-action="apply"><strong>${label}</strong>: agent ${was}, will become ${want}</li>`;
          })
          .join("")}</ul>`;
  const reposPlan = preview.repos;
  const repoItems = reposPlan
    ? [
        ...reposPlan.add.map(
          (r) =>
            `<li data-repo-action="add"><span class="mono">${escapeHtml(r)}</span>: will be added</li>`,
        ),
        ...reposPlan.removedOnAgent.map(
          (r) =>
            `<li data-repo-action="removed-on-agent"><span class="mono">${escapeHtml(r)}</span>: left alone (removed on the agent)</li>`,
        ),
        ...reposPlan.noLongerInTemplate.map(
          (r) =>
            `<li data-repo-action="no-longer-in-template"><span class="mono">${escapeHtml(r)}</span>: no longer in template; remove it manually</li>`,
        ),
      ]
    : [];
  const membersPlan = preview.members;
  const memberItems = membersPlan
    ? [
        ...membersPlan.add.map(
          (m) =>
            `<li data-member-action="add"><span class="mono">${escapeHtml(m)}</span>: will be added</li>`,
        ),
        ...membersPlan.cannotAdd.map(
          (m) =>
            `<li data-member-action="cannot-add"><span class="mono">${escapeHtml(m)}</span>: cannot be added (no account membership); not applied</li>`,
        ),
        ...membersPlan.removedOnAgent.map(
          (m) =>
            `<li data-member-action="removed-on-agent"><span class="mono">${escapeHtml(m)}</span>: left alone (removed on the agent)</li>`,
        ),
        ...membersPlan.noLongerInTemplate.map(
          (m) =>
            `<li data-member-action="no-longer-in-template"><span class="mono">${escapeHtml(m)}</span>: no longer in template; remove manually</li>`,
        ),
      ]
    : [];
  const membersHtml =
    memberItems.length === 0
      ? ""
      : `<h2 style="font-size:15px;margin-top:16px">Members</h2>
      <ul id="template-sync-members" style="font-size:13px">${memberItems.join("")}</ul>`;
  const reposHtml =
    repoItems.length === 0
      ? ""
      : `<h2 style="font-size:15px;margin-top:16px">Repos</h2>
      <ul id="template-sync-repos" style="font-size:13px">${repoItems.join("")}</ul>`;
  const conflictsHtml =
    preview.conflicts.length === 0
      ? ""
      : `<h2 style="font-size:15px;margin-top:16px">Conflicts</h2>
      <p style="font-size:13px">These template items are not applied.</p>
      <ul id="template-sync-conflicts" style="font-size:13px">${preview.conflicts
        .map(
          (x) =>
            `<li><span class="mono">${escapeHtml(x.kind)}</span> <span class="mono">${escapeHtml(x.key)}</span>: <span class="mono">${escapeHtml(x.reason)}</span>${x.reason === "npm_route_exists" ? ": the agent already has another npm route and can have only one. Delete or disable it to use the template's." : ""}</li>`,
        )
        .join("")}</ul>`;
  const nothing = preview.status === "unknown_specialty";
  const confirmHtml = nothing
    ? `<div class="alert alert-warning">This agent's type has no template, so there is nothing to sync.</div>
      <a class="btn btn-secondary" href="${escapeHtml(back)}">Back</a>`
    : `<form method="POST" action="${agentPath}/template/sync">
        <button type="submit" class="btn btn-primary">Confirm sync</button>
        <a class="btn btn-secondary" style="margin-left:8px" href="${escapeHtml(back)}">Cancel</a>
      </form>`;
  return renderAdminPage({
    title: `Sync with template — ${agent.name} — Shipwright Admin`,
    body: `${renderAdminToolbar(userName, "/admin/agents")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Sync ${escapeHtml(agent.name)} with its template</h1>
    </div>
    <div class="card" id="template-sync-preview">
      <p style="font-size:13px;margin-bottom:12px">Nothing has been changed yet. Custom rows and rows you deleted on purpose are left as they are${opts.detached ? "; the agent stays detached from its template" : ""}.</p>
      <div class="data-table-wrapper"><table class="data-table">
        <thead><tr><th>Kind</th><th>To add</th><th>To update</th><th>To adopt</th><th>To remove</th><th>Customized, left alone</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <p style="font-size:13px;margin-top:8px">System crons: ${sc.created} to add, ${sc.updated} to update, ${sc.deleted} to remove.</p>
      <h2 style="font-size:15px;margin-top:16px">Settings</h2>
      ${settingsHtml}
      ${rotatedHtml}
      ${missingHtml}
      ${reposHtml}
      ${membersHtml}
      ${conflictsHtml}
      <p style="font-size:13px;margin:16px 0">Phase methodology is applied after sync and is not shown here.</p>
      ${confirmHtml}
    </div>
  </div>`,
  });
}

/** GET /admin/agents/:id/template/reset: confirm before dropping every override. */
export function renderTemplateResetConfirmPage(
  userName: string,
  agent: RenderAgentSetupPageOptions,
): string {
  const agentPath = `/admin/agents/${escapeHtml(agent.id)}`;
  return renderAdminPage({
    title: `Reset to template — ${agent.name} — Shipwright Admin`,
    body: `${renderAdminToolbar(userName, "/admin/agents")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Reset ${escapeHtml(agent.name)} to its template</h1>
    </div>
    <div class="card">
      <p style="font-size:13px;margin-bottom:12px">This drops every override of a key the template defines, so those rows return to the template value. Rows for keys the template does not define are kept.</p>
      <form method="POST" action="${agentPath}/template/reset">
        <button type="submit" class="btn btn-danger">Reset to template</button>
        <a class="btn btn-secondary" style="margin-left:8px" href="${escapeHtml(agentSectionPath(agent.id, "general"))}">Cancel</a>
      </form>
    </div>
  </div>`,
  });
}

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const AGENT_SECTIONS = [
  "general",
  "automation",
  "connections",
  "environment",
  "tools",
  "policy",
] as const;
export type AgentSection = (typeof AGENT_SECTIONS)[number];

export function isAgentSection(value: string): value is AgentSection {
  return (AGENT_SECTIONS as readonly string[]).includes(value);
}

export const AGENT_SECTION_LABELS: Record<AgentSection, string> = {
  general: "Overview",
  automation: "Automation",
  connections: "Connections",
  environment: "Environment & repos",
  tools: "Tools & plugins",
  policy: "Policy",
};

/**
 * Retired section paths and the section each now redirects to (302, query
 * string kept). Their cards were regrouped into the six current sections.
 */
export const RETIRED_AGENT_SECTION_REDIRECTS: Readonly<
  Record<string, AgentSection>
> = {
  configuration: "environment",
  extensions: "tools",
  integrations: "tools",
  access: "connections",
};

/**
 * Retired section names still accepted by renderAgentDetailPage's `section`
 * option, so existing callers keep working.
 */
export type RetiredAgentSection = "integrations" | "access";

/**
 * Path of one agent detail section (SGL-1.2). General is the bare agent path,
 * so existing links and redirects to /admin/agents/:id keep landing there.
 * `query` params (e.g. error / success / warning) are URL-encoded and appended
 * so post-action redirects keep their banner on the section that owns the card.
 */
export function agentSectionPath(
  agentId: string,
  section: AgentSection = "general",
  query?: Record<string, string | undefined>,
): string {
  const base = `/admin/agents/${encodeURIComponent(agentId)}`;
  const path = section === "general" ? base : `${base}/${section}`;
  const qs = Object.entries(query ?? {})
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  return qs ? `${path}?${qs}` : path;
}

/**
 * Section each POST /admin/agents/:id/* handler redirects back to (SGL-1.3):
 * the section whose card renders the handler's form. Keys are the route path
 * after `/admin/agents/:id`. A unit test scans admin-ui.ts so a new handler
 * cannot be added without an entry here.
 */
export const AGENT_POST_SECTIONS: Readonly<Record<string, AgentSection>> = {
  "/github-username": "general",
  "/github-sync/apply-confirmed": "connections",
  "/github-cache/refresh": "connections",
  "/github-orgs/:org/install": "connections",
  "/github-orgs/:org/uninstall": "connections",
  "/github-apps/add": "connections",
  "/github-apps/new": "connections",
  "/github-apps/:rowId/update": "connections",
  "/github-apps/:rowId/remove": "connections",
  "/repos/remove-confirmed": "environment",
  "/envs": "environment",
  "/template/detach": "general",
  "/template/reattach": "general",
  "/template/reset": "general",
  "/template/sync": "general",
  "/envs/delete": "environment",
  "/services": "environment",
  "/services/:service/reset": "environment",
  "/repos/add": "environment",
  "/repos/delete": "environment",
  "/review-author-allowlist/add": "policy",
  "/review-author-allowlist/delete": "policy",
  "/patch-author-allowlist/add": "policy",
  "/patch-author-allowlist/delete": "policy",
  // Shared by the Slack card (connections) and the Agent Policy card
  // (policy); see settingsRedirectSection.
  "/settings": "policy",
  "/image": "environment",
  "/crons": "automation",
  "/crons/:cronId/toggle": "automation",
  "/crons/:cronId/update": "automation",
  "/crons/:cronId/delete": "automation",
  "/tools": "tools",
  "/tools/:toolId/toggle": "tools",
  "/tools/:toolId/delete": "tools",
  "/marketplaces": "tools",
  "/marketplaces/delete": "tools",
  "/credential-routes": "connections",
  "/credential-routes/:routeId/update": "connections",
  "/credential-routes/:routeId/delete": "connections",
  "/mcp-servers": "connections",
  "/mcp-servers/probe": "connections",
  "/mcp-servers/:serverId/oauth/start": "connections",
  "/mcp-servers/:serverId/oauth/disconnect": "connections",
  "/mcp-servers/:serverId/update": "connections",
  "/mcp-servers/:serverId/toggle": "connections",
  "/mcp-servers/:serverId/delete": "connections",
  "/plugins": "tools",
  "/plugins/delete": "tools",
  "/tokens": "general",
  "/tokens/:tokenId/revoke": "general",
  "/sync-manifest": "general",
  "/slack-app": "general",
  "/connect-slack": "connections",
  "/connect-slack/app-token": "connections",
  "/connect-github": "connections",
  "/members": "general",
  "/members/delete": "general",
  "/delete": "general",
};

/**
 * POST /settings serves two forms: Slack (connections section, carries
 * restrictSlackToMembers) and Agent Policy (policy section).
 */
export function settingsRedirectSection(formData: FormData): AgentSection {
  return formData.has("restrictSlackToMembers") ? "connections" : "policy";
}

/**
 * Column help shown above a table. Tips are kept out of `<th>` because
 * `.data-table-wrapper` scrolls (overflow-x:auto), which would clip the
 * absolutely positioned popover.
 */
function renderColumnHelp(
  cols: ReadonlyArray<{ label: string; id: string; tipLabel: string }>,
): string {
  const items = cols
    .map((c) => `${escapeHtml(c.label)}${renderHelpTip(c.id, c.tipLabel)}`)
    .join(" · ");
  return `<div class="table-col-help" style="font-size:12px;color:var(--vos-text-muted);margin:0 0 6px">Columns: ${items}</div>`;
}

/** Remove every state-changing control (POST forms, repo-removal buttons). */
function stripManagementControls(html: string): string {
  return html
    .replace(
      /<details>\s*<summary[^>]*>Sync Manifest<\/summary>[\s\S]*?<\/details>/gi,
      "",
    )
    .replace(/<form\b[^>]*\bmethod="POST"[\s\S]*?<\/form>/gi, "")
    .replace(/<button\b[^>]*repo-removal-preview-btn[\s\S]*?<\/button>/gi, "");
}

export interface RenderAgentDetailPageOptionsTemplate {
  detached: boolean;
  /** Winning template layer per (kind, key); absent labels by stored source. */
  layerOf?: TemplateLayerLookup;
}

/** The agent's last reported conditions, as the Overview shows them. */
export interface RenderAgentDetailPageOptionsConditions {
  reportedAt: Date;
  conditions: readonly ConfiguredConditionInput[];
}

export interface RenderAgentDetailPageOptions {
  /** Absent when the agent never reported or the report could not be read. */
  conditions?: RenderAgentDetailPageOptionsConditions;
  /** Anthropic federation is enabled: the Runtime card hides the Claude credential fields. */
  /** Show the model sign-in card (its route is wired). */
  modelSignInForm?: boolean;
  anthropicFederationEnabled?: boolean;
  /**
   * The agent's primary AgentGitHubApp row (multi-github-apps 1.5). When
   * present it, not the env keys, decides whether the agent has an App and
   * which slug it has; omitted/null falls back to the env keys.
   */
  githubApp?: GitHubAppPrimary | null;
  /** The agent's secrets (names only); absent hides their controls. */
  agentSecrets?: AgentSecretsView;
  /** Section to render (SGL-1.2). Defaults to "general". */
  section?: AgentSection | RetiredAgentSection;
  /**
   * Render Overview's "Advanced" disclosure (task store tokens of an
   * in-cluster agent) open. A new token opens it too.
   */
  advancedOpen?: boolean;
  /**
   * SSP-4.3: render the Members / Slack / GitHub / Danger Zone cards. Defaults
   * to isAdmin; the caller passes true for agent-access holders when
   * self-serve is enabled.
   */
  canManage?: boolean;
  /**
   * Render the Danger Zone (delete agent). Defaults to isAdmin; true only for
   * platform admins and the account owner, never for agent members.
   */
  canAdminister?: boolean;
  error?: string;
  newToken?: string;
  successMsg?: string;
  /**
   * Non-blocking warning surfaced when restrictSlackToMembers was just set
   * to true on an agent with zero AgentMember rows — the save already
   * succeeded, this is purely informational.
   */
  warning?: string;
  now?: Date;
  timezone?: string;
  /**
   * Pre-rendered extension card HTML for the "header" placement (AEP-2.1,
   * admin-extension.ts), rendered in order above the stat strip. Absent or
   * empty adds no card.
   */
  extensionCardsHtml?: readonly string[];
  /**
   * Pre-rendered extension card HTML per section placement (admin-extension.ts
   * AgentDetailCardPlacement), rendered in order at the end of that
   * placement's tab: `integrations` on Tools & plugins, `access` on
   * Connections, the others on the tab of the same name. Cards placed in the
   * deprecated "configuration" placement arrive in `environment`. Absent or
   * empty adds no card.
   */
  sectionCardsHtml?: Partial<
    Record<
      "environment" | "integrations" | "access" | "policy",
      readonly string[]
    >
  >;
  /**
   * @deprecated Use `sectionCardsHtml.environment`. Still rendered, after any
   * `sectionCardsHtml.environment` cards, at the end of the environment section.
   */
  configurationCardsHtml?: readonly string[];
  /**
   * Render each cron's Logs link (AEP-3.6). Only the coding extension mounts
   * /admin/agents/:id/queue-activity; absent/false omits the link.
   */
  queueActivityLinks?: boolean;
  /**
   * Per-cron help for the Cron Jobs card (cron-help.ts): a cron whose name
   * resolves gets an info tooltip beside its label. Absent, or no entry for
   * a name, renders that row without one.
   */
  cronHelp?: CronHelpLookup;
  /** Page-level help (page-help.ts) shown in the header; absent shows none. */
  pageHelp?: PageHelp;
  /** PMK-1.5: remote AgentMarketplace rows for the Marketplaces card. */
  marketplaces?: MarketplaceItem[];
  /** The agent's MCP servers (masked); absent hides the MCP Servers card. */
  mcpServers?: McpServerItem[];
  /** The agent's credential routes; absent hides the Credential routes card. */
  credentialRoutes?: CredentialRouteItem[];
  /** Controls and inline error of the Credential routes card. */
  credentialRoutesCard?: CredentialRoutesCardOptions;
  /** Services card (AENV-2.4); absent hides it. */
  servicesCard?: AgentServicesCardOptions;
  /**
   * CFGUX-13.2: links from the cards to the page that governs the setting,
   * built only for viewers who can configure the account; absent shows none.
   */
  settingLinks?: AgentSettingLinks;
  /** OAuth probe/connect options for the MCP Servers card. */
  mcpCard?: McpCardOptions;
  /**
   * GHE-2.5: the enterprise GitHub apps are configured. With isAdmin this
   * adds the GitHub username row; absent or
   * false renders the card without them.
   */
  githubEnterpriseConfigured?: boolean;
  /**
   * Which enterprise GitHub Apps are configured (GFU-2.2). Supersedes
   * githubEnterpriseConfigured (true = "both") when set; absent = neither
   * App configured, so no GitHub identity cards.
   */
  githubAppsState?: GithubAppsState;
  /**
   * SCT-4.1: a stored Slack config token resolves for this agent's account
   * (its own row, else the deployment default). The xoxpToken fields become
   * optional and say so.
   */
  slackConfigTokenStored?: boolean;
  /**
   * SWI-18.3: the stored token's workspace differs from this agent's app
   * workspace, so Sync Manifest requires a pasted token.
   */
  slackConfigTokenWorkspaceMismatch?: boolean;
  /**
   * Names stored in the agent's runtime-only credential record (no values).
   * A connect action whose env key is here counts as connected, the same as
   * an env bundle key.
   */
  runtimeCredentialNames?: readonly string[];
  /** The agent's Slack app ids and which secrets are stored. No secret. */
  slackApp?: SlackAppDetailsView;
  /**
   * IRM-1.4: every repo (owner/repo) on the agent App's installation, when it
   * could be listed. Absent means unknown: no coverage warning is shown.
   */
  installationRepos?: readonly string[];
  /**
   * GLC-2.2: sync detail of the cached installation view (synced-at, N of M,
   * last error, rate-limit reset). When `complete` is false the coverage
   * warning is suppressed.
   */
  installationSync?: InstallationSyncView;
  /** The agent's GitHub Apps and latest installation rows, for the per-app sections. */
  githubApps?: GithubAppCardApp[];
  githubInstallations?: GithubAppCardInstallation[];
  /**
   * ATP-2.4: present when agent templates are available. Turns on the
   * inherited/custom badges, the detach/reattach toggle and the per-item
   * reset controls.
   */
  template?: RenderAgentDetailPageOptionsTemplate;
  /**
   * Each template setting classified against the agent
   * (apply/leave/adopt/unchanged). An entry without `action` counts as
   * apply, so callers built before the three-way classification keep working.
   */
  templateSettingDrift?: TemplateSettingDrift[];
}

/** A template setting on the agent page; a missing `action` means apply. */
export interface TemplateSettingDrift {
  key: string;
  action?: TemplateSettingClassification["action"];
  agentValue: unknown;
  templateValue: unknown;
}

export type { TemplateSettingClassification };

/** A setting value for display: on/off for booleans, else its JSON text. */
function formatSettingValue(v: unknown): string {
  // CFGUX-8.6: a services map shows as its service names, not its JSON.
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const names = Object.keys(v);
    return names.length > 0 ? names.join(", ") : "none";
  }
  // CFGUX-10.1: an allowlist shows as its logins.
  if (Array.isArray(v)) return v.length > 0 ? v.join(", ") : "none";
  return typeof v === "boolean" ? (v ? "on" : "off") : JSON.stringify(v);
}

/** Label shown beside a template-settable agent field (agent and templates pages). */
export const TEMPLATE_SETTING_LABELS: Record<TemplateSettingKey, string> = {
  restrictSlackToMembers: "Restrict Slack to members",
  reviewOnRequest: "Review on request",
  autoPostReviews: "Auto-post reviews",
  allowSelfReview: "Allow self-review",
  cleanupMergedWorktrees: "Cleanup merged worktrees",
  minConfidence: "Min confidence (0-100)",
  maxFindings: "Max findings",
  cleanupAfterDays: "Cleanup after days",
  reviewRetentionDays: "Review retention days",
  modelSignIn: "Model sign-in",
  imageId: "Agent image",
  services: "Services",
  reviewAuthorAllowlist: "Review author allowlist",
  patchAuthorAllowlist: "Patch author allowlist",
};

export function renderAgentDetailPage(
  agent: AgentDetail,
  envResult:
    | {
        env: Record<string, string>;
        secretKeys: string[];
        /** ATP-2.4: row source per key. */
        sources?: Record<string, string>;
      }
    | Record<string, string>,
  crons: CronJobItem[],
  tools: ToolItem[],
  tokens: TokenItem[],
  plugins: PluginItem[],
  members: MemberItem[],
  userName: string,
  isAdmin: boolean,
  opts?: RenderAgentDetailPageOptions,
): string {
  // Reference time for relative timestamps — injected by tests for determinism,
  // defaults to wall clock in production.
  const now = opts?.now ?? new Date();
  const timezone = opts?.timezone ?? "America/Los_Angeles";

  // Normalise envResult — accept both the new {env, secretKeys} shape and the
  // legacy Record<string,string> shape for backward compatibility.
  const envVars =
    envResult &&
    "env" in envResult &&
    typeof (envResult as { env: unknown }).env === "object"
      ? (envResult as { env: Record<string, string>; secretKeys: string[] }).env
      : (envResult as Record<string, string>);
  // Whether the agent has a GitHub App (its primary AgentGitHubApp row).
  const hasGithubApp = opts?.githubApp != null;
  // The config endpoint strips these from a federated agent's env.
  const federationStripped = new Set(
    opts?.anthropicFederationEnabled && !agent.selfHosted
      ? ANTHROPIC_CREDENTIAL_KEYS
      : [],
  );
  const federated = isFederatedSignIn(agent, opts?.anthropicFederationEnabled);
  // Only a method the config bundle acts on withholds or replaces anything.
  const signInMethod = deliveredModelSignIn(agent.modelSignIn, {
    runtime: envVars.SHIPWRIGHT_AGENT_RUNTIME || "claude",
    federated,
  });
  // While an account secret is chosen, no secret stands in for it.
  const pickedEnv = agent.modelSignInSecret
    ? signInMethod?.credentialEnv
    : undefined;
  // Every "missing variable" notice on the page uses this list.
  const missingRequiredEnv = unsuppliedEnv(
    agent.missingRequiredEnv,
    opts?.agentSecrets?.effective ?? [],
    new Set([...federationStripped, ...(pickedEnv ? [pickedEnv] : [])]),
  );
  // Model credentials are set on the sign-in card, the rest as env vars.
  const missingSignIn = opts?.modelSignInForm
    ? missingRequiredEnv.filter((entry) =>
        entry.split(" or ").every(isModelSignInEnv),
      )
    : [];
  const missingOtherEnv = missingRequiredEnv.filter(
    (entry) => !missingSignIn.includes(entry),
  );
  const signInHref = `${agentSectionPath(agent.id, "connections")}#model-sign-in`;
  const missingEnvLinks = [
    ...(missingOtherEnv.length > 0
      ? [
          `<a href="#env-vars">set ${missingOtherEnv.length === 1 ? "it" : "them"} below</a>`,
        ]
      : []),
    ...(missingSignIn.length > 0
      ? [
          `<a href="${escapeHtml(signInHref)}">set the model credential under Model sign-in</a>`,
        ]
      : []),
  ].join("; ");
  const secretKeySet = new Set<string>(
    envResult && "secretKeys" in envResult
      ? (envResult as { secretKeys: string[] }).secretKeys
      : [],
  );

  // ATP-2.4: inherited/custom badge, per-item reset and agent-wide controls.
  const tpl = opts?.template;
  const agentPath = `/admin/agents/${escapeHtml(agent.id)}`;
  const sourceBadge = (
    kind: string,
    key: string | null | undefined,
    source: string | undefined,
    system = false,
  ): string => {
    if (!tpl) return "";
    const label = sourceLabel({
      source,
      system,
      layer: key ? tpl.layerOf?.(kind, key) : undefined,
    });
    if (!label) return "";
    const cls =
      label === SOURCE_LABEL_CUSTOM ? "badge-custom" : "badge-template";
    return ` <span class="badge ${cls}" data-source="${sourceDataValue(label)}">${label}</span>`;
  };
  const resetForm = (
    source: string | undefined,
    kind: string,
    key: string | null | undefined,
  ): string =>
    !tpl || tpl.detached || source !== "custom" || !key
      ? ""
      : `<form method="POST" action="${agentPath}/template/reset" style="display:inline;margin-left:4px">
          <input type="hidden" name="kind" value="${kind}" />
          <input type="hidden" name="key" value="${escapeHtml(key)}" />
          <button type="submit" class="btn btn-secondary" style="font-size:11px;padding:3px 8px" title="Drop this agent's override and restore the template value">Reset to template</button>
        </form>`;
  const envSources =
    envResult && "sources" in envResult
      ? ((envResult as { sources?: Record<string, string> }).sources ?? {})
      : {};
  const drift =
    tpl && !tpl.detached
      ? (opts?.templateSettingDrift ?? []).filter(
          (d) => (d.action ?? "apply") === "apply",
        )
      : [];
  const settingDriftHtml =
    drift.length === 0
      ? ""
      : `<p id="template-setting-drift" style="font-size:13px;margin-top:12px">The template sets different values for: ${drift
          .map(
            (d) =>
              `<strong>${escapeHtml(TEMPLATE_SETTING_LABELS[d.key as TemplateSettingKey])}</strong> (agent ${formatSettingValue(d.agentValue)}, template ${formatSettingValue(d.templateValue)})`,
          )
          .join("; ")}. Sync with template applies them.</p>`;
  const syncButton = `<a class="btn btn-primary" href="${agentPath}/template/sync">Sync with template</a>`;
  const templateCard = tpl
    ? `<div class="card" id="template">
      <div class="card-title">Agent template${renderHelpTip("template-following-detached", "template following and detached")}${renderHelpTip("template-row-source", "template row sources")}</div>
      ${renderSettingLinks("template", opts?.settingLinks?.template)}
      ${
        tpl.detached
          ? `<p style="font-size:13px;margin-bottom:12px"><span class="badge badge-gray">Detached from template</span>
        Template changes no longer reach this agent. Sync with template applies them once and keeps it detached; your custom rows are kept.</p>
      ${syncButton}
      <form method="POST" action="${agentPath}/template/reattach" style="display:inline;margin-left:8px">
        <button type="submit" class="btn btn-secondary">Follow template again</button>
      </form>`
          : `<p style="font-size:13px;margin-bottom:12px"><span class="badge badge-template">Following template</span>
        Rows marked <em>Template</em> or <em>Default</em> are managed from Settings &gt; Templates; editing one makes it <em>Agent</em>.</p>
      ${syncButton}
      <a class="btn btn-secondary" style="margin-left:8px" href="${agentPath}/template/reset" title="Drop every override of a key the template defines">Reset to template</a>
      <form method="POST" action="${agentPath}/template/detach" style="display:inline;margin-left:8px">
        <button type="submit" class="btn btn-secondary">Stop following template</button>
      </form>${settingDriftHtml}`
      }
    </div>`
    : "";

  // Names the agent is never given, whatever holds them.
  const withheldNames = new Set([
    ...unreadableEnvNames(envVars),
    ...federationStripped,
    ...(signInMethod ? undeliveredByModelSignIn(signInMethod.id) : []),
  ]);
  // The runtime drops a variable under a record-only name, and a picked account
  // secret replaces the variable of its name.
  const withheldVars = new Set([
    ...withheldNames,
    ...RECORD_ONLY_CREDENTIAL_NAMES,
    ...(pickedEnv ? [pickedEnv] : []),
  ]);
  const envRows =
    Object.keys(envVars).length === 0
      ? `<tr><td colspan="3" class="empty-state">No env vars set.</td></tr>`
      : Object.entries(envVars)
          .map(
            ([k]) => `<tr>
      <td class="mono">${escapeHtml(k)}${secretKeySet.has(k) ? ' <span title="Secret">🔒</span>' : ""}${sourceBadge("env", k, envSources[k])}${renderEnvRowNote(k, withheldVars)}</td>
      <td class="mono" style="color:var(--vos-text-muted)">••••••••</td>
      <td>
        <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/envs/delete" style="display:inline">
          <input type="hidden" name="key" value="${escapeHtml(k)}" />
          <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Delete</button>
        </form>${resetForm(envSources[k], "env", k)}
      </td>
    </tr>`,
          )
          .join("\n");

  // "Connect later" actions (UAP-2.3) — each hidden once its keys are
  // all set, mirroring the "Sync Manifest" visibility pattern.
  const slackStored = opts?.slackConfigTokenStored === true;
  const slackMismatch =
    slackStored && opts?.slackConfigTokenWorkspaceMismatch === true;
  const slackConnectActionConfigs: ConnectActionConfig[] = [
    {
      envKeys: SLACK_RUNTIME_CREDENTIAL_NAMES,
      label: "Connect Slack",
      description: `Connects this agent to a Slack app. ${slackTokenCopy(slackStored).help}`,
      action: `/admin/agents/${escapeHtml(agent.id)}/connect-slack`,
      inputs: [
        {
          name: "xoxpToken",
          type: "password",
          placeholder: slackTokenCopy(slackStored).placeholder,
          mono: true,
          optional: slackStored,
        },
      ],
    },
  ];
  const githubConnectActionConfigs: ConnectActionConfig[] = [
    {
      appBacked: true,
      label: "Set up GitHub App",
      description:
        "Creates a GitHub App for this agent from a manifest. You'll be redirected to GitHub to finish creating it under the chosen org.",
      action: `/admin/agents/${escapeHtml(agent.id)}/connect-github`,
      hiddenFields: { ghAuthMode: "app", ghAppMode: "auto" },
      inputs: [
        { name: "githubOrg", type: "text", placeholder: "my-org" },
        {
          name: "ghAppPublic",
          type: "checkbox",
          value: "true",
          label: "Installable on multiple orgs (public App)",
        },
      ],
    },
    {
      appBacked: true,
      label: "Use existing GitHub App",
      description:
        "Connects an existing GitHub App you've already created — paste its App ID and Installation ID, and upload its private key (PEM file).",
      action: `/admin/agents/${escapeHtml(agent.id)}/connect-github`,
      hiddenFields: { ghAuthMode: "app", ghAppMode: "manual" },
      inputs: [
        { name: "ghAppId", type: "text", placeholder: "App ID" },
        {
          name: "ghAppInstallationId",
          type: "text",
          placeholder: "Installation ID",
        },
        { name: "ghAppPrivateKeyFile", type: "file" },
      ],
    },
    {
      envKeys: ["GH_TOKEN"],
      label: "Add GitHub PAT",
      description:
        "Connects this agent to GitHub using a personal access token.",
      action: `/admin/agents/${escapeHtml(agent.id)}/connect-github`,
      hiddenFields: { ghAuthMode: "pat" },
      inputs: [
        {
          name: "ghPat",
          type: "password",
          placeholder: "ghp_...",
          mono: true,
        },
      ],
    },
  ];
  const connectActionsDiv = (items: string[]): string =>
    items.length === 0
      ? ""
      : `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px">
        ${items.join("\n        ")}
      </div>`;
  // A key stored in the runtime credential record counts as set.
  const connectEnv = withRuntimeCredentialNames(
    envVars,
    opts?.runtimeCredentialNames,
  );
  const slackConnectActionsHtml = connectActionsDiv(
    slackConnectActionConfigs
      .map((cfg) => renderConnectAction(connectEnv, cfg, hasGithubApp))
      .filter(Boolean),
  );
  const githubConnectActionsHtml = connectActionsDiv(
    [
      ...githubConnectActionConfigs.map((cfg) =>
        renderConnectAction(connectEnv, cfg, hasGithubApp),
      ),
      renderAddAnotherOrgAction(agent.id, opts?.githubApp ?? null),
    ].filter(Boolean),
  );

  // Top-level rows exclude any cron parented under another (e.g. shipwright-loop's
  // dev-task/review/patch/deploy phases) — those render nested beneath their
  // parent instead. `crons` (unfiltered) stays available below to look up each
  // top-level cron's children by parentCronId.
  const topLevelCrons = crons.filter((c) => !c.parentCronId);
  const systemCrons = topLevelCrons.filter((c) => c.system);
  const customCrons = topLevelCrons.filter((c) => !c.system);

  /** Renders the reusable Logs/Toggle[/Delete] action cell shared by top-level and nested cron rows. */
  function renderCronActions(c: CronJobItem): string {
    const toggleLabel = c.enabled ? "Disable" : "Enable";
    const toggleTarget = c.enabled ? "false" : "true";
    const logsLink = opts?.queueActivityLinks
      ? `
      <a href="/admin/agents/${escapeHtml(agent.id)}/queue-activity?cronId=${escapeHtml(c.id)}" class="btn btn-secondary" style="font-size:11px;padding:3px 8px;margin-right:4px;text-decoration:none">Logs</a>`
      : "";
    return `${logsLink}
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/crons/${escapeHtml(c.id)}/toggle" style="display:inline">
        <input type="hidden" name="enabled" value="${toggleTarget}" />
        <button type="submit" class="btn btn-secondary" style="font-size:11px;padding:3px 8px">${toggleLabel}</button>
      </form>
      ${
        !c.system
          ? `<form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/crons/${escapeHtml(c.id)}/delete" style="display:inline;margin-left:4px">
        <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Delete</button>
      </form>`
          : ""
      }`;
  }

  /**
   * The info tooltip for a cron that has help (opts.cronHelp), or "". Only
   * named system crons are looked up: a custom cron that happens to share a
   * system cron's name must not borrow its explanation.
   */
  function renderCronHelpTip(c: CronJobItem): string {
    if (!c.system || !c.name) return "";
    const help = opts?.cronHelp?.(c.name);
    if (!help) return "";
    return ` ${renderInfoTip({
      id: `cron-help-${c.id}`,
      label: c.name,
      summary: help.summary,
      docsHref: help.docsHref,
    })}`;
  }

  /**
   * Renders the nested "Phases of <parent>" block for a top-level cron's
   * children (e.g. shipwright-loop's dev-task/review/patch/deploy phases).
   * Returns "" when there are no children, so parents without phases (all
   * custom crons, and any system cron other than shipwright-loop) render
   * exactly as before — no empty block.
   */
  function renderNestedPhasesRow(
    parent: CronJobItem,
    children: CronJobItem[],
  ): string {
    if (children.length === 0) return "";
    const parentLabel = parent.name ?? parent.id;
    const childRows = children
      .map((child) => {
        const lastRunOutcomeLabel = child.lastRun
          ? cronRunOutcomeLabel(child.lastRun)
          : null;
        return `<tr>
          <td style="padding-left:20px">${escapeHtml(child.name ? `${child.name}: ${child.prompt}` : child.prompt)}${renderCronHelpTip(child)}${sourceBadge("cron", child.name, child.source, child.system)}</td>
          <td class="mono">${escapeHtml(child.schedule)}</td>
          <td><span class="badge ${child.enabled ? "badge-green" : "badge-gray"}">${child.enabled ? "enabled" : "disabled"}</span></td>
          <td style="font-size:11px">${
            child.lastRun?.startedAt
              ? `<span class="badge" style="${cronOutcomeStyle(lastRunOutcomeLabel)}">${escapeHtml(lastRunOutcomeLabel ?? "unknown")}</span>`
              : `<span style="color:var(--vos-border-strong)">never</span>`
          }</td>
          <td style="white-space:nowrap">${renderCronActions(child)}</td>
        </tr>`;
      })
      .join("\n");
    return `<tr>
      <td colspan="8" style="background:var(--vos-surface-muted);padding:12px 12px 12px 32px">
        <div style="font-size:11px;font-weight:600;color:var(--vos-text-muted);text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px">Phases of ${escapeHtml(parentLabel)}</div>
        <table class="data-table">
          <thead>
            <tr>
              <th>Phase</th>
              <th>Schedule</th>
              <th>Status</th>
              <th>Last run</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${childRows}
          </tbody>
        </table>
      </td>
    </tr>`;
  }

  function renderCronRow(c: CronJobItem): string {
    const actions = renderCronActions(c);
    // Full inline edit (schedule, prompt, channel, preCheck), collapsed behind a
    // <details> so the table stays readable. Posts to /update → cronService.update.
    // System crons get NO edit form — their contents are owned by
    // reconcileSystemCrons and the /update route rejects them (mirrors delete).
    const editForm = c.system
      ? ""
      : `
      <details style="margin-top:6px">
        <summary style="cursor:pointer;font-size:11px;color:var(--vos-text-muted)">Edit</summary>
        <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/crons/${escapeHtml(c.id)}/update" style="display:flex;flex-direction:column;gap:4px;margin-top:6px;min-width:240px">
          <input name="schedule" type="text" class="form-input mono" style="font-size:11px;padding:3px 6px" value="${escapeHtml(c.schedule)}" placeholder="0 * * * *" required title="Cron expression (5 fields)" />
          <textarea name="prompt" class="form-input" style="font-size:11px;padding:3px 6px;min-height:48px" placeholder="Prompt" required>${escapeHtml(c.prompt)}</textarea>
          <input name="channel" type="text" class="form-input" style="font-size:11px;padding:3px 6px" value="${escapeHtml(c.channel ?? "")}" placeholder="Channel ID (optional)" />
          <input name="preCheck" type="text" class="form-input mono" style="font-size:11px;padding:3px 6px" value="${escapeHtml(c.preCheck ?? "")}" placeholder="plugin:check.ts or ./path.ts (optional)" />
          <button type="submit" class="btn btn-primary" style="font-size:11px;padding:3px 8px;align-self:flex-start">Save</button>
        </form>
      </details>`;
    const lastRunOutcomeLabel = c.lastRun
      ? cronRunOutcomeLabel(c.lastRun)
      : null;
    const lastRunHtml = c.lastRun?.startedAt
      ? `
      <div style="font-size:11px;color:var(--vos-text-muted);margin-bottom:4px">${relativeTime(c.lastRun.startedAt, now)}</div>
      <div>
        <span class="badge" style="${cronOutcomeStyle(lastRunOutcomeLabel)}">${escapeHtml(lastRunOutcomeLabel ?? "unknown")}</span>
      </div>
      <div style="font-size:11px;color:var(--vos-text-muted);margin-top:4px">${c.runCountToday ?? 0} run${(c.runCountToday ?? 0) === 1 ? "" : "s"}</div>`
      : `<div style="color:var(--vos-border-strong)">never</div>`;

    const children = crons.filter((child) => child.parentCronId === c.id);
    const nestedPhasesRow = renderNestedPhasesRow(c, children);

    return `<tr>
      <td class="mono">${escapeHtml(c.schedule)}</td>
      <td style="max-width:280px;overflow-wrap:anywhere">${escapeHtml(c.name ? `${c.name}: ${c.prompt}` : c.prompt)}${renderCronHelpTip(c)}${sourceBadge("cron", c.name, c.source, c.system)}</td>
      <td class="mono" style="font-size:11px;color:var(--vos-text-muted);max-width:170px;overflow:hidden;text-overflow:ellipsis">${c.preCheck ? escapeHtml(c.preCheck) : "—"}</td>
      <td>${c.channel ? escapeHtml(c.channel) : c.user ? escapeHtml(c.user) : "—"}</td>
      <td><span class="badge ${c.enabled ? "badge-green" : "badge-gray"}">${c.enabled ? "enabled" : "disabled"}</span></td>
      <td style="font-size:11px">${lastRunHtml}</td>
      <td class="col-created">${escapeHtml(new Date(c.createdAt).toLocaleDateString("en-US", { timeZone: timezone }))}</td>
      <td style="white-space:nowrap">${actions}${resetForm(c.system ? undefined : c.source, "cron", c.name)}${editForm}</td>
    </tr>
    ${nestedPhasesRow}`;
  }

  const systemCronRows =
    systemCrons.length === 0
      ? `<tr><td colspan="8" class="empty-state">No system crons configured.</td></tr>`
      : systemCrons.map(renderCronRow).join("\n");

  const customCronRows =
    customCrons.length === 0
      ? `<tr><td colspan="8" class="empty-state">No custom crons yet.</td></tr>`
      : customCrons.map(renderCronRow).join("\n");

  const toolRows =
    tools.length === 0
      ? `<tr><td colspan="4" class="empty-state">No tools configured.</td></tr>`
      : tools
          .map(
            (t) => `<tr>
      <td class="mono">${escapeHtml(t.pattern)}${sourceBadge("tool", t.pattern, t.source)}</td>
      <td><span class="badge ${t.enabled ? "badge-green" : "badge-gray"}">${t.enabled ? "enabled" : "disabled"}</span></td>
      <td>${escapeHtml(new Date(t.createdAt).toLocaleDateString("en-US", { timeZone: timezone }))}</td>
      <td style="white-space:nowrap">
        <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/tools/${escapeHtml(t.id)}/toggle" style="display:inline">
          <input type="hidden" name="enabled" value="${t.enabled ? "false" : "true"}" />
          <button type="submit" class="btn btn-secondary" style="font-size:11px;padding:3px 8px">${t.enabled ? "Disable" : "Enable"}</button>
        </form>
        <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/tools/${escapeHtml(t.id)}/delete" style="display:inline;margin-left:4px">
          <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Delete</button>
        </form>${resetForm(t.source, "tool", t.pattern)}
      </td>
    </tr>`,
          )
          .join("\n");

  const tokenRows =
    tokens.length === 0
      ? `<tr><td colspan="5" class="empty-state">No tokens created.</td></tr>`
      : tokens
          .map(
            (t) => `<tr>
      <td>${t.label ? escapeHtml(t.label) : '<span style="color:var(--vos-text-faint)">—</span>'}</td>
      <td>${escapeHtml(t.kind ?? "runtime")}</td>
      <td>${escapeHtml(new Date(t.createdAt).toLocaleDateString("en-US", { timeZone: timezone }))}</td>
      <td>${t.revokedAt ? `<span class="badge badge-gray">Revoked ${escapeHtml(new Date(t.revokedAt).toLocaleDateString("en-US", { timeZone: timezone }))}</span>` : '<span class="badge badge-green">Active</span>'}</td>
      <td>${
        !t.revokedAt
          ? `<form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/tokens/${escapeHtml(t.id)}/revoke" style="display:inline">
          <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Revoke</button>
        </form>`
          : ""
      }</td>
    </tr>`,
          )
          .join("\n");

  const pluginRows =
    plugins.length === 0
      ? `<tr><td colspan="5" class="empty-state">No plugins installed.</td></tr>`
      : plugins
          .map(
            (p) => `<tr>
      <td class="mono">${escapeHtml(p.name)}${sourceBadge("plugin", p.name, p.source)}</td>
      <td class="mono">${p.version ? escapeHtml(p.version) : "latest"}</td>
      <td><span class="badge ${p.enabled ? "badge-green" : "badge-gray"}">${p.enabled ? "enabled" : "disabled"}</span></td>
      <td>${escapeHtml(new Date(p.createdAt).toLocaleDateString("en-US", { timeZone: timezone }))}</td>
      <td>
        <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/plugins/delete" style="display:inline">
          <input type="hidden" name="pluginId" value="${escapeHtml(p.id)}" />
          <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Remove</button>
        </form>${resetForm(p.source, "plugin", p.name)}
      </td>
    </tr>`,
          )
          .join("\n");

  const marketplaces = opts?.marketplaces ?? [];
  const bakedMarketplaces = agent.bakedMarketplaces ?? [];
  const marketplaceRows = marketplaces
    .map((m) => {
      const tombstone = m.enabled === false;
      return `<tr${tombstone ? ' data-disabled="true" style="opacity:.6"' : ""}>
      <td class="mono">${escapeHtml(m.name)}${sourceBadge("marketplace", m.name, m.rowSource)}</td>
      <td class="mono">${escapeHtml(m.source)}</td>
      <td class="mono">${m.ref ? escapeHtml(m.ref) : "default"}</td>
      <td>${
        tombstone
          ? `<span class="badge badge-gray">disabled</span>`
          : `<span class="badge badge-green">remote</span>`
      }</td>
      <td>${
        tombstone
          ? ""
          : `
        <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/marketplaces/delete" style="display:inline">
          <input type="hidden" name="marketplaceId" value="${escapeHtml(m.id)}" />
          <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Remove</button>
        </form>`
      }</td>
    </tr>`;
    })
    .join("\n");
  const bakedMarketplaceRows = bakedMarketplaces
    .map(
      (name) => `<tr data-baked-marketplace="${escapeHtml(name)}">
      <td class="mono">${escapeHtml(name)}${sourceBadge("marketplace", name, undefined, true)}</td>
      <td class="mono" style="color:var(--vos-text-muted)">—</td>
      <td class="mono" style="color:var(--vos-text-muted)">—</td>
      <td><span class="badge badge-gray">from image</span></td>
      <td></td>
    </tr>`,
    )
    .join("\n");
  const marketplaceTableRows =
    marketplaceRows + bakedMarketplaceRows ||
    `<tr><td colspan="5" class="empty-state">No marketplaces.</td></tr>`;

  // CFGUX-10.2: Template when the email is in the applied list, Agent otherwise.
  const memberSourceBadge = (email: string): string => {
    if (!tpl) return "";
    const source = memberSource(email, agent.templateApplied);
    const label =
      source === "template" ? SOURCE_LABEL_TEMPLATE : SOURCE_LABEL_CUSTOM;
    const cls = source === "template" ? "badge-template" : "badge-custom";
    return ` <span class="badge ${cls}" data-member-source="${source}" data-member="${escapeHtml(email)}">${label}</span>`;
  };
  const memberRows =
    members.length === 0
      ? `<tr><td colspan="3" class="empty-state">No members yet.</td></tr>`
      : members
          .map(
            (m) => `<tr>
      <td>${escapeHtml(m.email)}${memberSourceBadge(m.email)}</td>
      <td>${escapeHtml(new Date(m.createdAt).toLocaleDateString("en-US", { timeZone: timezone }))}</td>
      <td>
        <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/members/delete" style="display:inline">
          <input type="hidden" name="memberId" value="${escapeHtml(m.id)}" />
          <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Remove</button>
        </form>
      </td>
    </tr>`,
          )
          .join("\n");

  const membersBlock = `<div style="font-size:12px;font-weight:600;color:var(--vos-text-muted);text-transform:uppercase;letter-spacing:0.05em;margin:16px 0 8px">Members</div>
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/members" style="margin-bottom:16px">
        <div class="form-row">
          <div class="form-group" style="flex:1">
            <input name="email" type="email" class="form-input" placeholder="user@example.com" required />
          </div>
          <button type="submit" class="btn btn-primary">Add</button>
        </div>
      </form>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>Email</th>
              <th>Added</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${memberRows}
          </tbody>
        </table>
      </div>`;

  const errorHtml = opts?.error
    ? `<div class="alert alert-error">${escapeHtml(opts.error)}</div>`
    : "";

  const successHtml = opts?.successMsg
    ? `<div class="alert alert-success">${escapeHtml(opts.successMsg)}</div>`
    : "";

  const warningHtml = opts?.warning
    ? `<div class="alert alert-warning">${escapeHtml(opts.warning)}</div>`
    : "";

  const newTokenHtml = opts?.newToken
    ? `<div class="alert alert-success">
        <strong>Token created.</strong> Copy it now — it will not be shown again.<br />
        <code class="mono" style="display:block;margin-top:8px;font-size:13px;word-break:break-all">${escapeHtml(opts.newToken)}</code>
      </div>`
    : "";

  // A missing name managed elsewhere cannot be added in the form below.
  // An any-of group arrives as one "A or B" entry.
  const managedHint = managedEnvNamesMessage(
    missingRequiredEnv.flatMap((entry) => entry.split(" or ")),
  );
  const missingManagedHint = managedHint ? ` ${escapeHtml(managedHint)}` : "";

  const envVarsSection = !agent.selfHosted
    ? `<div class="card" id="env-vars">
      <div class="card-title">Env Vars</div>
      ${renderSettingLinks("envTemplate", opts?.settingLinks?.envTemplate)}
      ${
        missingRequiredEnv.length > 0
          ? `<div class="alert alert-warning">
        Missing required env var${missingRequiredEnv.length === 1 ? "" : "s"}:
        ${missingRequiredEnv.map((key) => `<span class="badge badge-warning">${escapeHtml(key)}</span>`).join(" ")}
        — ${missingEnvLinks}.${missingManagedHint}
      </div>`
          : ""
      }
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/envs" style="margin-bottom:16px">
        <div class="form-row" style="flex-wrap:wrap;gap:8px">
          <div class="form-group">
            <input name="key" type="text" class="form-input" placeholder="KEY" required />
          </div>
          <div class="form-group">
            <input name="value" type="password" class="form-input" placeholder="value" required />
          </div>
          <div class="form-group" style="display:flex;align-items:center;gap:6px;padding-bottom:2px">
            <input name="secret" type="checkbox" id="env-secret" value="true" checked />
            <label for="env-secret" class="form-label" style="margin-bottom:0">Mark as secret</label>
          </div>
          <button type="submit" class="btn btn-primary">Add</button>
        </div>
      </form>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>Key</th>
              <th>Value</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${envRows}
          </tbody>
        </table>
      </div>
    </div>`
    : "";

  // One place decides what shows: the capability table resolved against the
  // App state. An admin always gets a state (a missing probe result reads as
  // lookup_missing); non-admins get no GitHub controls.
  const appsState: GithubAppsState =
    opts?.githubAppsState ??
    (opts?.githubEnterpriseConfigured === true ? "both" : "lookup_missing");
  const githubCaps = new Map(
    resolveGithubCapabilities(appsState).map((c) => [c.id, c]),
  );
  /** The disabled reason for a capability, or undefined when it is available. */
  const capabilityReason = (id: GithubCapabilityId): string | undefined => {
    const cap = githubCaps.get(id);
    return cap?.status === "disabled" ? cap.reason : undefined;
  };
  const repoRemovalCheckReason = capabilityReason(
    GITHUB_CAPABILITY_IDS.repoRemovalCheck,
  );
  const usernameReason = capabilityReason(
    GITHUB_CAPABILITY_IDS.usernameAccessPreview,
  );
  const repoRemovalCheckEnabled =
    isAdmin && repoRemovalCheckReason === undefined;
  // IRM-1.7: removing a repo first shows the open work it would block.
  const repoRemovalScript = `<div id="repo-removal-confirm" style="margin-top:12px"></div>
      <script>
        (function() {
          var out = document.getElementById('repo-removal-confirm');
          if (!out) return;
          function show(r) { return r.text().then(function(t) { out.innerHTML = t; }); }
          function fail() { out.textContent = 'The request failed.'; }
          document.addEventListener('click', function(e) {
            var t = e.target;
            if (!t || !t.classList) return;
            if (t.classList.contains('repo-removal-preview-btn')) {
              out.textContent = 'Loading...';
              fetch(t.getAttribute('data-url'), { credentials: 'same-origin' }).then(show).catch(fail);
            } else if (t.id === 'repo-removal-confirm-btn') {
              t.disabled = true;
              fetch(t.getAttribute('data-url'), {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ repo: t.getAttribute('data-repo') })
              }).then(show).catch(fail);
            }
          });
        })();
      </script>`;
  const uncovered = new Set(
    opts?.installationRepos &&
      (!opts.installationSync ||
        installationSnapshotComplete(opts.installationSync))
      ? uncoveredRepos(agent.repos, opts.installationRepos)
      : [],
  );
  // CFGUX-8.4: Template when the repo is in the applied list, Agent otherwise.
  // Shown only where agent templates are available.
  const repoSourceBadge = (repo: string): string => {
    if (!tpl) return "";
    const source = repoSource(repo, agent.templateApplied);
    const label =
      source === "template" ? SOURCE_LABEL_TEMPLATE : SOURCE_LABEL_CUSTOM;
    const cls = source === "template" ? "badge-template" : "badge-custom";
    return ` <span class="badge ${cls}" data-repo-source="${source}" data-repo="${escapeHtml(repo)}">${label}</span>`;
  };
  const reposSection = `<div class="card" id="agent-repos">
      <div class="card-title">Repos${renderHelpTip("repo-uncovered", "repos not on the installation")}</div>
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/repos/add" style="margin-bottom:16px">
        <div class="form-row">
          <div class="form-group" style="flex:1">
            <input name="repo" type="text" class="form-input" placeholder="org/repo" required />
          </div>
          <button type="submit" class="btn btn-primary">Add</button>
        </div>
      </form>
      ${opts?.installationSync ? renderInstallationSyncStatus(opts.installationSync, timezone) : ""}
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>Repo</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${
              agent.repos.length === 0
                ? `<tr><td colspan="2" class="empty-state">No repos configured.</td></tr>`
                : agent.repos
                    .map(
                      (repo) => `<tr>
            <td class="mono">${escapeHtml(repo)}${repoSourceBadge(repo)}${uncovered.has(repo) ? renderUncoveredBadge() : ""}</td>
            <td>${
              repoRemovalCheckEnabled
                ? `<button type="button" class="btn btn-danger repo-removal-preview-btn" style="font-size:11px;padding:3px 8px" data-repo="${escapeHtml(repo)}" data-url="/admin/agents/${escapeHtml(agent.id)}/repos/removal-confirm?repo=${encodeURIComponent(repo)}">Remove</button>`
                : `<form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/repos/delete" style="display:inline">
                <input type="hidden" name="repo" value="${escapeHtml(repo)}" />
                <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Remove</button>
              </form>`
            }</td>
          </tr>`,
                    )
                    .join("\n")
            }
          </tbody>
        </table>
      </div>
      ${
        uncovered.size > 0
          ? `<div class="alert alert-warning" id="repos-uncovered-warning" style="margin-top:12px">The agent App's installation does not cover ${[...uncovered].map((r) => `<span class="mono">${escapeHtml(r)}</span>`).join(", ")}. Nothing is changed automatically; add them to the installation or remove them here.</div>`
          : ""
      }
      ${repoRemovalCheckEnabled ? repoRemovalScript : ""}
      ${isAdmin && repoRemovalCheckReason ? `<div class="alert alert-warning" data-reason="repo-removal-check-disabled" style="margin-top:12px">Repo-removal check disabled: ${escapeHtml(repoRemovalCheckReason)}</div>` : ""}
    </div>`;

  // CFGUX-8.3: Template when the field still equals the value the template last
  // applied to it; Default when no value was ever applied and the field holds
  // its default; Agent otherwise.
  // Shown only where agent templates are available.
  const policySourceBadge = (key: TemplateSettingKey): string => {
    if (!tpl) return "";
    const record =
      agent.templateApplied &&
      typeof agent.templateApplied === "object" &&
      !Array.isArray(agent.templateApplied)
        ? (agent.templateApplied as Record<string, unknown>)
        : {};
    const field = getTemplateField(key);
    const recorded = record[key];
    const current = field?.read({
      ...(agent as unknown as Record<string, unknown>),
      // The page view model names the review list `authorAllowlist`.
      reviewAuthorAllowlist: agent.authorAllowlist,
    });
    const label =
      recorded === undefined
        ? templateValuesEqual(current, templateFieldDefault(key))
          ? SOURCE_LABEL_BUILT_IN
          : SOURCE_LABEL_CUSTOM
        : templateValuesEqual(current, recorded)
          ? SOURCE_LABEL_TEMPLATE
          : SOURCE_LABEL_CUSTOM;
    const cls =
      label === SOURCE_LABEL_CUSTOM ? "badge-custom" : "badge-template";
    return ` <span class="badge ${cls}" data-policy-source="${sourceDataValue(label)}" data-policy-field="${key}">${label}</span>`;
  };

  const authorAllowlistReviewSection = `<div class="card">
      <div class="card-title">Author allowlist (review)${policySourceBadge("reviewAuthorAllowlist")}</div>
      ${renderInlineHelp("review-author-allowlist", "font-size:12px;color:var(--vos-text-muted);margin:0 0 12px")}
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/review-author-allowlist/add" style="margin-bottom:16px">
        <div class="form-row">
          <div class="form-group" style="flex:1">
            <input name="login" type="text" class="form-input" placeholder="octocat" required />
          </div>
          <button type="submit" class="btn btn-primary">Add</button>
        </div>
      </form>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>GitHub login</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${
              agent.authorAllowlist.length === 0
                ? `<tr><td colspan="2" class="empty-state">No author allowlist entries configured.</td></tr>`
                : agent.authorAllowlist
                    .map(
                      (login) => `<tr>
            <td class="mono">${escapeHtml(login)}</td>
            <td>
              <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/review-author-allowlist/delete" style="display:inline">
                <input type="hidden" name="login" value="${escapeHtml(login)}" />
                <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Remove</button>
              </form>
            </td>
          </tr>`,
                    )
                    .join("\n")
            }
          </tbody>
        </table>
      </div>
    </div>`;

  const authorAllowlistPatchSection = `<div class="card">
      <div class="card-title">Author allowlist (patch)${policySourceBadge("patchAuthorAllowlist")}</div>
      ${renderInlineHelp("patch-author-allowlist", "font-size:12px;color:var(--vos-text-muted);margin:0 0 12px")}
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/patch-author-allowlist/add" style="margin-bottom:16px">
        <div class="form-row">
          <div class="form-group" style="flex:1">
            <input name="login" type="text" class="form-input" placeholder="octocat" required />
          </div>
          <button type="submit" class="btn btn-primary">Add</button>
        </div>
      </form>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>GitHub login</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${
              (agent.patchAuthorAllowlist ?? []).length === 0
                ? `<tr><td colspan="2" class="empty-state">No patch author allowlist entries configured.</td></tr>`
                : (agent.patchAuthorAllowlist ?? [])
                    .map(
                      (login) => `<tr>
            <td class="mono">${escapeHtml(login)}</td>
            <td>
              <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/patch-author-allowlist/delete" style="display:inline">
                <input type="hidden" name="login" value="${escapeHtml(login)}" />
                <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Remove</button>
              </form>
            </td>
          </tr>`,
                    )
                    .join("\n")
            }
          </tbody>
        </table>
      </div>
    </div>`;

  const canManage = opts?.canManage ?? isAdmin;
  const canAdminister = opts?.canAdminister ?? isAdmin;

  const slackStatus = slackAccess({
    connected: hasSlackTokens(Object.keys(connectEnv)),
  });
  // Stored chat and voice tokens are set, replaced and removed on their cards.
  const storedTokens = new Set(opts?.runtimeCredentialNames);
  const storedTokenRows = (tokens: readonly ConnectionToken[]): string =>
    tokens
      .map((token) =>
        renderConnectionToken({
          agentId: agent.id,
          token,
          stored: storedTokens.has(token.name),
        }),
      )
      .join("\n      ");
  const slackSection = canManage
    ? `<div class="card">
      <div class="card-title">Slack</div>
      ${renderAccess(slackStatus, ' id="slack-connection" data-connection="slack"')}
      ${renderSettingLinks("slack", opts?.settingLinks?.slack)}
      ${slackConnectActionsHtml}
      ${storedTokenRows(CHAT_CONNECTION_TOKENS)}
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/settings">
        <div class="form-group" style="display:flex;align-items:center;gap:6px">
          <input
            id="restrictSlackToMembers"
            name="restrictSlackToMembers"
            type="checkbox"
            value="true"
            ${agent.restrictSlackToMembers ? "checked" : ""}
          />
          <!-- Hidden fallback: unchecked checkboxes are omitted from FormData
               entirely, so this "false" entry is what a submission of THIS
               form sends when unchecked. It also lets the shared /settings
               route (posted to by both this form and the Agent Policy form
               below) tell "this form was submitted with the box unchecked"
               apart from "a different form was submitted, this field is
               absent" — see admin-ui.ts's POST /admin/agents/:id/settings. -->
          <input type="hidden" name="restrictSlackToMembers" value="false" />
          <label class="form-label" for="restrictSlackToMembers" style="margin-bottom:0">${TEMPLATE_SETTING_LABELS.restrictSlackToMembers}</label>${policySourceBadge("restrictSlackToMembers")}${renderHelpTip("restrict-slack-to-members", TEMPLATE_SETTING_LABELS.restrictSlackToMembers)}
        </div>
        ${renderInlineHelp("restrict-slack-to-members", "font-size:12px;color:var(--vos-text-muted);margin:4px 0 12px")}
        <button type="submit" class="btn btn-primary">Save</button>
      </form>
    </div>`
    : "";

  const voiceSection = canManage
    ? `<div class="card" id="voice-connection">
      <div class="card-title">Voice</div>
      <p style="font-size:12px;color:var(--vos-text-muted);margin:0 0 8px">API keys for voice messages. A stored key is never shown.</p>
      ${storedTokenRows(VOICE_CONNECTION_TOKENS)}
    </div>`
    : "";

  const cronJobsSection = `<div class="card">
      <div class="card-title">Cron Jobs${renderHelpTip("cron-system-vs-custom", "system and custom crons")}</div>

      ${
        agent.selfHosted
          ? `<p style="font-size:13px;color:var(--vos-text-muted);margin:0 0 16px">Crons fire only while the local agent service is running. Make sure your service is active before enabling crons.</p>`
          : ""
      }

      <div style="margin-bottom:20px">
        <div style="font-size:12px;font-weight:600;color:var(--vos-text-muted);text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px">System</div>
        ${renderColumnHelp([
          { label: "Schedule", id: "cron-schedule", tipLabel: "cron schedule" },
          {
            label: "Pre-check",
            id: "cron-precheck",
            tipLabel: "cron pre-check",
          },
          { label: "Target", id: "cron-target", tipLabel: "cron target" },
        ])}
        <div class="data-table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>Schedule</th>
                <th>Prompt</th>
                <th>Pre-check</th>
                <th>Target</th>
                <th>Status</th>
                <th>Last run</th>
                <th class="col-created">Created</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${systemCronRows}
            </tbody>
          </table>
        </div>
      </div>

      <div>
        <div style="font-size:12px;font-weight:600;color:var(--vos-text-muted);text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px">Custom</div>
        <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/crons" style="margin-bottom:12px">
          <div class="form-row" style="flex-wrap:wrap;gap:8px">
            <div class="form-group">
              <input name="schedule" type="text" class="form-input" placeholder="0 * * * *" required title="Cron expression (5 fields)" />
            </div>
            <div class="form-group" style="flex:1;min-width:200px">
              <input name="prompt" type="text" class="form-input" placeholder="Prompt" required />
            </div>
            <div class="form-group">
              <input name="channel" type="text" class="form-input" placeholder="Channel ID" />
            </div>
            <div class="form-group" style="display:flex;align-items:center;gap:6px;padding-bottom:2px">
              <input name="enabled" type="checkbox" id="cron-enabled" value="true" checked />
              <label for="cron-enabled" class="form-label" style="margin-bottom:0">Enabled</label>
            </div>
            <button type="submit" class="btn btn-primary">Add Cron</button>
          </div>
        </form>
        <div class="data-table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>Schedule</th>
                <th>Prompt</th>
                <th>Pre-check</th>
                <th>Target</th>
                <th>Status</th>
                <th>Last run</th>
                <th class="col-created">Created</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${customCronRows}
            </tbody>
          </table>
        </div>
      </div>
    </div>`;

  const codexWarning = codexToolRuleWarning(envVars, tools);
  const runtimeValue = AGENT_RUNTIMES.includes(envVars[RUNTIME_ENV_KEY] ?? "")
    ? (envVars[RUNTIME_ENV_KEY] as string)
    : "claude";
  // The selector shows its runtime's group and tucks the others away.
  const runtimeGroupToggle =
    "var v=this.value;document.querySelectorAll('[data-runtime-group]').forEach(function(g){g.style.display=g.getAttribute('data-runtime-group')===v?'':'none'})";
  const runtimeFieldForm = (view: RuntimeFieldView): string => `
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/envs" style="margin-bottom:8px">
        <input type="hidden" name="key" value="${escapeHtml(view.field.key)}" />
        <input type="hidden" name="secret" value="${view.field.secret}" />
        <div class="form-row">
          <div class="form-group" style="flex:1">
            <label class="form-label" for="${view.field.inputId}">${escapeHtml(view.field.label)}</label>
            ${
              view.field.secret
                ? `<input id="${view.field.inputId}" name="value" type="password" class="form-input" autocomplete="off" placeholder="${escapeHtml(view.placeholder)}" required />`
                : `<input id="${view.field.inputId}" name="value" type="text" class="form-input" value="${escapeHtml(view.value)}" placeholder="${escapeHtml(view.placeholder)}" required />`
            }
          </div>
          <button type="submit" class="btn btn-primary">Save</button>
        </div>
      </form>`;
  const runtimeGroups = RUNTIME_DEFINITIONS.map((def) => {
    // Credentials are set by the model sign-in card on Connections.
    const views = runtimeFieldViews(def.id, envVars).filter(
      (v) => !v.field.secret,
    );
    return `<div id="runtime-fields-${def.id}" data-runtime-group="${def.id}" style="display:${def.id === runtimeValue ? "" : "none"}">${views.map(runtimeFieldForm).join("")}
      </div>`;
  }).join("\n      ");
  const runtimeSection = agent.selfHosted
    ? ""
    : `<div class="card" id="agent-runtime">
      <div class="card-title">Runtime</div>
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/envs" style="margin-bottom:8px">
        <input type="hidden" name="key" value="${RUNTIME_ENV_KEY}" />
        <input type="hidden" name="secret" value="false" />
        <div class="form-row">
          <div class="form-group">
            <label class="form-label" for="agent-runtime-select">Runtime</label>
            <select id="agent-runtime-select" name="value" class="form-input" onchange="${runtimeGroupToggle}">
              ${AGENT_RUNTIMES.map((r) => `<option value="${r}"${r === runtimeValue ? " selected" : ""}>${r}</option>`).join("")}
            </select>
          </div>
          <button type="submit" class="btn btn-primary">Save</button>
        </div>
      </form>
      ${runtimeGroups}
      <p style="font-size:12px;color:var(--vos-text-muted);margin:0">The model credential is set under <a href="${escapeHtml(signInHref)}">Model sign-in</a>.</p>
    </div>`;

  const toolsSection = `${runtimeSection}<div class="card">
      <div class="card-title">Tools</div>
      ${codexWarning ? `<div class="alert alert-warning" id="codex-tool-rule-warning">${escapeHtml(codexWarning)}</div>` : ""}
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/tools" style="margin-bottom:16px">
        <div class="form-row">
          <div class="form-group" style="flex:1">
            <input name="pattern" type="text" class="form-input" placeholder="Bash(git:*)" required />
          </div>
          <button type="submit" class="btn btn-primary">Add</button>
        </div>
      </form>
      ${renderColumnHelp([{ label: "Pattern", id: "tools-pattern", tipLabel: "tool pattern" }])}
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>Pattern</th>
              <th>Status</th>
              <th>Created</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${toolRows}
          </tbody>
        </table>
      </div>
    </div>`;

  const tokensCard = `<div class="card" id="task-store-tokens">
      <div class="card-title">Task Store Tokens${renderHelpTip("task-store-tokens", "task store tokens")}</div>
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/tokens" style="margin-bottom:16px">
        <div class="form-row">
          <div class="form-group" style="flex:1">
            <input name="label" type="text" class="form-input" placeholder="Label (optional)" />
          </div>
          <button type="submit" class="btn btn-primary">Create Token</button>
        </div>
      </form>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>Label</th>
              <th>Kind</th>
              <th>Created</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${tokenRows}
          </tbody>
        </table>
      </div>
    </div>`;
  // A self-hosted agent needs a token to run; an in-cluster one gets its own.
  const tokensSection = agent.selfHosted
    ? tokensCard
    : `<details id="advanced"${opts?.newToken || opts?.advancedOpen ? " open" : ""}>
      <summary style="cursor:pointer;font-weight:600;margin-bottom:12px">Advanced</summary>
      ${tokensCard}
    </details>`;

  const pluginMarketplaceNames = [
    ...new Set([
      ...marketplaces.filter((m) => m.enabled !== false).map((m) => m.name),
      ...bakedMarketplaces,
    ]),
  ];
  // Plugin rows are runtime-neutral: whichever runtime is active installs the
  // same rows. A non-default runtime gets a caveat that its installs may differ.
  const runtimeLabel =
    RUNTIME_DEFINITIONS.find((r) => r.id === runtimeValue)?.label ??
    runtimeValue;
  const pluginRuntimeCaveat =
    runtimeValue === "claude"
      ? ""
      : `<p data-plugin-runtime-caveat="${escapeHtml(runtimeValue)}" style="color:var(--vos-text-muted);font-size:12px;margin:0 0 8px">This agent runs on ${escapeHtml(runtimeLabel)}. These plugins are installed through the ${escapeHtml(runtimeLabel)} CLI and need a ${escapeHtml(runtimeLabel)} build in their marketplace; check /health for the installed versions.</p>
      `;
  const pluginsSection = `<div class="card">
      <div class="card-title">Plugins${renderHelpTip("plugins", "plugins")}</div>
      ${pluginRuntimeCaveat}
      <div class="data-table-wrapper">
        <table class="data-table" id="plugins-table">
          <thead>
            <tr>
              <th>Package</th>
              <th>Version</th>
              <th>Status</th>
              <th>Created</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${pluginRows}
          </tbody>
        </table>
      </div>
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/plugins" id="add-plugin-form" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <input name="spec" type="text" class="form-input mono" list="plugin-marketplaces" placeholder="plugin@marketplace (bare name = shipwright)" required />
        <datalist id="plugin-marketplaces">${pluginMarketplaceNames.map((n) => `<option value="${escapeHtml(n)}"></option>`).join("")}</datalist>
        <button type="submit" class="btn btn-primary">Add plugin</button>
      </form>
    </div>`;

  const marketplacesSection = `<div class="card">
      <div class="card-title">Marketplaces</div>
      ${renderColumnHelp([
        { label: "Ref", id: "marketplace-ref", tipLabel: "marketplace ref" },
        {
          label: "Origin",
          id: "marketplace-origin",
          tipLabel: "marketplace origin",
        },
      ])}
      <div class="data-table-wrapper">
        <table class="data-table" id="marketplaces-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Source</th>
              <th>Ref</th>
              <th>Origin</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${marketplaceTableRows}
          </tbody>
        </table>
      </div>
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/marketplaces" id="add-marketplace-form" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <input name="name" type="text" class="form-input mono" placeholder="name (e.g. shipwright)" required />
        <input name="source" type="text" class="form-input mono" placeholder="owner/repo or https git URL" required />
        <input name="ref" type="text" class="form-input mono" placeholder="ref (optional)" />
        <button type="submit" class="btn btn-primary">Add marketplace</button>
      </form>
      <p style="color:var(--vos-text-muted);font-size:12px;margin-top:8px">Rows marked "from image" are baked into the agent's image and can't be edited here.</p>
    </div>`;

  // PAI-2.5: read-only trace from this agent to its Anthropic identity. Values
  // are user data (owner email) or provider IDs, so every one is escaped.
  const identityPlaceholder =
    '<span style="color:var(--vos-text-faint)">—</span>';
  // The Anthropic identity rows are platform plumbing: platform admins only.
  const identityRow = (
    label: string,
    value: string | null | undefined,
    mono: boolean,
  ): string =>
    `<tr><td style="color:var(--vos-text-muted);width:200px">${label}</td><td${mono ? ' class="mono"' : ""}>${value ? escapeHtml(value) : identityPlaceholder}</td></tr>`;
  const adminIdentityRows = isAdmin
    ? [
        identityRow(
          "Anthropic identity name",
          agent.anthropicIdentityName,
          true,
        ),
        identityRow(
          "Service account ID",
          agent.anthropicServiceAccountId,
          true,
        ),
        identityRow(
          "Federation rule ID",
          agent.anthropicFederationRuleId,
          true,
        ),
      ].join("\n        ")
    : "";
  const identityBlock = `<table class="detail-table"><tbody>
        ${identityRow("Owner email", agent.ownerEmail, false)}
        ${adminIdentityRows}
        ${isAdmin ? renderGithubUsernameRow(agent.id, agent.githubUsername, usernameReason) : ""}
      </tbody></table>`;

  // One GitHub card, always rendered for admins: connect actions, Sync (disabled
  // with its reason when the App is missing), the Apps list and add forms, and
  // a link to the repo list on the Environment & repos tab.
  const reposLinkHtml = `<div style="margin-top:16px"><a id="github-repos-link" href="${escapeHtml(agentSectionPath(agent.id, "environment"))}#agent-repos">Manage this agent's repos on the Environment &amp; repos tab</a></div>`;
  // The PAT in the runtime credential record is replaced and removed here; a
  // first one is added by the Add GitHub PAT action.
  const recordPatHtml = storedTokens.has(SOURCE_CONTROL_CONNECTION_TOKEN.name)
    ? `<div id="github-pat-record" style="margin-bottom:16px">${renderConnectionToken(
        {
          agentId: agent.id,
          token: SOURCE_CONTROL_CONNECTION_TOKEN,
          stored: true,
          removeLabel: "Remove GitHub PAT",
        },
      )}</div>`
    : "";
  const githubCardBody = isAdmin
    ? `${recordPatHtml}${githubConnectActionsHtml}${renderGithubSyncCard(agent.id, { hasAppId: hasGithubApp, githubUsername: agent.githubUsername, ...(appsState === "both" ? {} : { appsState }) })}${renderGithubAppsCard(agent.id, opts?.githubApps ?? [], opts?.githubInstallations ?? [], appsState)}${reposLinkHtml}`
    : `${recordPatHtml}${githubConnectActionsHtml}`;
  const githubLinkHtml = renderSettingLinks(
    "githubEnterprise",
    opts?.settingLinks?.githubEnterprise,
  );
  const githubStatus = githubAccess({
    hasApp: hasGithubApp,
    hasPat: opts?.runtimeCredentialNames?.includes("GH_TOKEN") ?? false,
  });
  const githubSection = canManage
    ? `<div class="card">
      <div class="card-title">GitHub</div>
      ${renderAccess(githubStatus, ' id="github-connection" data-connection="github"')}
      ${githubLinkHtml}
      ${githubCardBody}
    </div>`
    : "";

  // Only agents with a GitHub App can make API-signed commits. Checked state
  // is the SHIPWRIGHT_SIGNED_COMMITS env row; when the box is hidden the field
  // is absent from the submission, so the settings route leaves it untouched.
  const signedCommitsHtml = hasGithubApp
    ? `<div class="form-group" style="display:flex;align-items:center;gap:6px">
          <input
            id="signedCommits"
            name="signedCommits"
            type="checkbox"
            value="true"
            ${envVars.SHIPWRIGHT_SIGNED_COMMITS === "1" ? "checked" : ""}
          />
          <input type="hidden" name="signedCommits" value="false" />
          <label class="form-label" for="signedCommits" style="margin-bottom:0">Signed commits</label>
        </div>
        ${renderInlineHelp("policy-signed-commits", "font-size:12px;color:var(--vos-text-muted);margin:4px 0 12px")}`
    : "";

  const agentPolicySection = `<div class="card">
      <div class="card-title">Agent Policy${renderHelpTip("agent-policy", "agent policy")}</div>
      <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/settings">
        <div class="form-group" style="display:flex;align-items:center;gap:6px">
          <input
            id="autoPostReviews"
            name="autoPostReviews"
            type="checkbox"
            value="true"
            ${agent.autoPostReviews ? "checked" : ""}
          />
          <!-- Hidden "false" fallback so an unchecked box still submits a
               value (see the Slack card's checkbox above for why). -->
          <input type="hidden" name="autoPostReviews" value="false" />
          <label class="form-label" for="autoPostReviews" style="margin-bottom:0">${TEMPLATE_SETTING_LABELS.autoPostReviews}</label>${policySourceBadge("autoPostReviews")}
        </div>
        ${renderInlineHelp("policy-auto-post-reviews", "font-size:12px;color:var(--vos-text-muted);margin:4px 0 12px")}
        <div class="form-group" style="display:flex;align-items:center;gap:6px">
          <input
            id="allowSelfReview"
            name="allowSelfReview"
            type="checkbox"
            value="true"
            ${agent.allowSelfReview ? "checked" : ""}
          />
          <input type="hidden" name="allowSelfReview" value="false" />
          <label class="form-label" for="allowSelfReview" style="margin-bottom:0">${TEMPLATE_SETTING_LABELS.allowSelfReview}</label>${policySourceBadge("allowSelfReview")}
        </div>
        ${renderInlineHelp("policy-allow-self-review", "font-size:12px;color:var(--vos-text-muted);margin:4px 0 12px")}
        <div class="form-group" style="display:flex;align-items:center;gap:6px">
          <input
            id="cleanupMergedWorktrees"
            name="cleanupMergedWorktrees"
            type="checkbox"
            value="true"
            ${agent.cleanupMergedWorktrees ? "checked" : ""}
          />
          <input type="hidden" name="cleanupMergedWorktrees" value="false" />
          <label class="form-label" for="cleanupMergedWorktrees" style="margin-bottom:0">${TEMPLATE_SETTING_LABELS.cleanupMergedWorktrees}</label>${policySourceBadge("cleanupMergedWorktrees")}
        </div>
        ${renderInlineHelp("policy-cleanup-merged-worktrees", "font-size:12px;color:var(--vos-text-muted);margin:4px 0 12px")}
        <div class="form-group" style="display:flex;align-items:center;gap:6px">
          <input
            id="reviewOnRequest"
            name="reviewOnRequest"
            type="checkbox"
            value="true"
            ${agent.reviewOnRequest !== false ? "checked" : ""}
          />
          <input type="hidden" name="reviewOnRequest" value="false" />
          <label class="form-label" for="reviewOnRequest" style="margin-bottom:0">${TEMPLATE_SETTING_LABELS.reviewOnRequest}</label>${policySourceBadge("reviewOnRequest")}
        </div>
        ${renderInlineHelp("policy-review-on-request", "font-size:12px;color:var(--vos-text-muted);margin:4px 0 12px")}
        <div class="form-group">
          <label class="form-label" for="minConfidence">${TEMPLATE_SETTING_LABELS.minConfidence}${policySourceBadge("minConfidence")}</label>
          <input id="minConfidence" name="minConfidence" type="number" min="0" max="100" step="1" value="${agent.minConfidence}" class="form-input" />
          ${renderInlineHelp("policy-min-confidence", "font-size:12px;color:var(--vos-text-muted);margin-top:4px")}
        </div>
        <div class="form-group">
          <label class="form-label" for="maxFindings">${TEMPLATE_SETTING_LABELS.maxFindings}${policySourceBadge("maxFindings")}</label>
          <input id="maxFindings" name="maxFindings" type="number" min="1" step="1" value="${agent.maxFindings}" class="form-input" />
          ${renderInlineHelp("policy-max-findings", "font-size:12px;color:var(--vos-text-muted);margin-top:4px")}
        </div>
        <div class="form-group">
          <label class="form-label" for="cleanupAfterDays">${TEMPLATE_SETTING_LABELS.cleanupAfterDays}${policySourceBadge("cleanupAfterDays")}</label>
          <input id="cleanupAfterDays" name="cleanupAfterDays" type="number" value="${agent.cleanupAfterDays}" class="form-input" />
          ${renderInlineHelp("policy-cleanup-after-days", "font-size:12px;color:var(--vos-text-muted);margin-top:4px")}
        </div>
        <div class="form-group">
          <label class="form-label" for="reviewRetentionDays">${TEMPLATE_SETTING_LABELS.reviewRetentionDays}${policySourceBadge("reviewRetentionDays")}</label>
          <input id="reviewRetentionDays" name="reviewRetentionDays" type="number" min="0" max="3650" step="1" value="${agent.reviewRetentionDays ?? 30}" class="form-input" />
          ${renderInlineHelp("policy-review-retention-days", "font-size:12px;color:var(--vos-text-muted);margin-top:4px")}
        </div>
        ${signedCommitsHtml}
        <button type="submit" class="btn btn-primary">Save</button>
      </form>
    </div>`;

  // Overview: owner and identities for everyone with access; the members list
  // only for viewers who manage the agent.
  const peopleSection = `<div class="card" id="people">
      <div class="card-title">People${renderHelpTip("owner-identities", "owner and identities")}</div>
      ${identityBlock}
      ${canManage ? membersBlock : ""}
    </div>`;

  const dangerZoneSection = canAdminister
    ? `<!-- Danger Zone -->
    <div class="settings-danger-zone">
      <div class="settings-section-title">Danger Zone</div>
      <p style="font-size:13px;color:var(--vos-text-muted);margin-bottom:16px">
        Deleting this agent permanently removes all its data (env vars, crons, tools, tokens, plugins, members)
        and terminates its pod. This action cannot be undone.
      </p>
      <form id="delete-agent-form" method="POST" action="/admin/agents/${escapeHtml(agent.id)}/delete"
            data-agent-name="${escapeHtml(agent.name)}">
        <button type="submit" class="btn btn-danger">Delete agent</button>
      </form>
      <script>
        document.getElementById('delete-agent-form').addEventListener('submit', function(e) {
          var name = this.dataset.agentName;
          if (!confirm('Delete agent ' + name + '? This cannot be undone.')) {
            e.preventDefault();
          }
        });
      </script>
    </div>`
    : "";

  // ─── Stat strip (AGA-1.2) ──────────────────────────────────────────────
  // 4-tile stat strip rendered on the General section. Each tile
  // derives its count from parameters already passed into this function.
  const cronsActiveCount = topLevelCrons.filter((c) => c.enabled).length;
  const missingEnvVarsCount = missingRequiredEnv.length;
  const membersCount = members.length;
  const reposCount = agent.repos.length;

  const statStripHtml = `<div class="stat-strip">
    <div class="stat-tile">
      <div class="stat-tile-label">crons active</div>
      <div class="stat-tile-value"><span>${cronsActiveCount}</span></div>
    </div>
    <div class="stat-tile${missingEnvVarsCount > 0 ? " stat-tile-warning" : ""}">
      <div class="stat-tile-label">missing env vars</div>
      <div class="stat-tile-value"><span>${missingEnvVarsCount}</span></div>
    </div>
    <div class="stat-tile">
      <div class="stat-tile-label">members</div>
      <div class="stat-tile-value"><span>${membersCount}</span></div>
    </div>
    <div class="stat-tile">
      <div class="stat-tile-label">repos</div>
      <div class="stat-tile-value"><span>${reposCount}</span></div>
    </div>
  </div>`;

  // CFGUX-13.1: the Configured card, built only from data this page already has.
  const configuredCardHtml = renderConfiguredCard(
    buildConfiguredRows({
      href: (s) => agentSectionPath(agent.id, s),
      ...(tpl
        ? {
            template: {
              detached: tpl.detached,
              differingFields: drift.map(
                (d) => TEMPLATE_SETTING_LABELS[d.key as TemplateSettingKey],
              ),
            },
          }
        : {}),
      setupSteps: deriveAgentSetupSteps(
        agent.id,
        envVars,
        opts?.githubApp,
        opts?.runtimeCredentialNames,
      ),
      reposCount,
      envCount: Object.keys(envVars).length,
      missingRequiredEnv,
      imageId: agent.imageId ?? null,
      servicesCount: agent.servicesCount ?? 0,
      cronsActive: cronsActiveCount,
      cronsTotal: topLevelCrons.length,
      toolsCount: tools.length,
      pluginsCount: plugins.length,
      mcpServers: opts?.mcpServers ?? [],
      mcpOAuthEnabled: !!opts?.mcpCard?.oauth,
      membersCount,
      reviewAllowlistSet: agent.authorAllowlist.length > 0,
      patchAllowlistSet: (agent.patchAuthorAllowlist ?? []).length > 0,
      ...(opts?.conditions
        ? {
            conditions: {
              ...opts.conditions,
              now,
              timezone,
              modelSignInAvailable: !!opts.modelSignInForm,
            },
          }
        : {}),
    }),
    escapeHtml,
  );

  const signInCard = opts?.modelSignInForm
    ? renderModelSignInCard({
        agentId: agent.id,
        method: agent.modelSignIn ?? null,
        secretName: agent.modelSignInSecret ?? null,
        approvedUrl: agent.modelSignInApprovedUrl ?? null,
        selfHosted: agent.selfHosted,
        federated,
        env: envVars,
        secrets: opts.agentSecrets?.effective ?? [],
        accountSecrets: opts.agentSecrets?.allAccountSecrets ?? [],
        mayUseAccountSecrets: opts.agentSecrets?.mayUseAccountSecrets ?? false,
        canManage,
      })
    : "";

  // Connections: one row per connection, then the secrets tied to none.
  const secretsView: AgentSecretsView | undefined = opts?.agentSecrets && {
    ...opts.agentSecrets,
    unreadableNames: withheldNames,
  };
  const envKeys = new Set(Object.keys(envVars));
  const effectiveByName = new Map(
    secretsView?.effective.map((s) => [s.name, s]),
  );
  const connectionsPath = agentSectionPath(agent.id, "connections");
  const customRoutes = (opts?.credentialRoutes ?? []).filter(
    (r) => !r.generated,
  );
  const needsSetupHtml = renderNeedsSetupCard(
    buildNeedsSetup({
      connections: [
        {
          label: "GitHub",
          href: `${connectionsPath}#github-connection`,
          access: githubStatus,
        },
        {
          label: "Slack",
          href: `${connectionsPath}#slack-connection`,
          access: slackStatus,
        },
        ...(opts?.mcpServers ?? []).map((s) => ({
          label: s.name,
          href: `${connectionsPath}#mcp-servers-card`,
          access: mcpAccess({
            ...s,
            credentialNames: Object.keys(s.credentials),
            oauthEnabled: !!opts?.mcpCard?.oauth,
            secrets: effectiveByName,
            ...(secretsView?.approvedMcpServerIds
              ? { approved: secretsView.approvedMcpServerIds.has(s.id) }
              : {}),
          }),
        })),
        ...customRoutes.map((r) => ({
          label: r.name,
          href: `${connectionsPath}#credential-routes-card`,
          access: routeAccess({ ...r, secrets: effectiveByName, envKeys }),
        })),
      ],
      missingEnv: missingOtherEnv,
      missingSignIn,
      signInHref,
      envHref: agentSectionPath(agent.id, "environment"),
    }),
  );
  const referencedSecrets = new Set([
    ...(agent.modelSignInSecret ? [agent.modelSignInSecret] : []),
    ...(opts?.credentialRoutes ?? []).flatMap((r) =>
      r.credentialSource.startsWith(SECRET_SOURCE_PREFIX)
        ? [r.credentialSource.slice(SECRET_SOURCE_PREFIX.length)]
        : [],
    ),
    ...(opts?.mcpServers ?? []).flatMap((s) =>
      Object.values(s.secretHeaders ?? {}).map((ref) => ref.secret),
    ),
  ]);
  const secretsSection = secretsView
    ? renderStandaloneSecretsCard({
        agentId: agent.id,
        secrets: standaloneSecrets({
          effective: secretsView.effective,
          referenced: referencedSecrets,
          envKeys,
          unreadableNames: secretsView.unreadableNames,
        }),
        view: secretsView,
        canManage,
      })
    : "";

  const requested = opts?.section ?? "general";
  const section: AgentSection = isAgentSection(requested)
    ? requested
    : (RETIRED_AGENT_SECTION_REDIRECTS[requested] ?? "general");

  const headerInfoHtml = `<div class="page-header">
      <div>
        <a href="/admin/agents" style="font-size:13px;color:var(--vos-text-muted);text-decoration:none">← Agents</a>
        <div style="margin-top:4px">
          <span style="font-size:13px;color:var(--vos-text-muted)">Type: <span class="mono">${escapeHtml(agent.specialty)}</span></span>
          <span data-agent-runtime style="font-size:13px;color:var(--vos-text-muted);margin-left:12px">Runtime: <span class="mono">${agent.selfHosted ? "self-hosted" : "in-cluster"}</span></span>
          ${agent.slackId ? `<span style="font-size:13px;color:var(--vos-text-muted)">Slack ID: <span class="mono">${escapeHtml(agent.slackId)}</span></span>` : ""}
          ${opts?.pageHelp ? `<span data-page-help="agent-detail" style="font-size:13px;color:var(--vos-text-muted);margin-left:12px">About this page ${renderPageHelpTip(opts.pageHelp, "agent-detail", "the agent page")}</span>` : ""}
        </div>
      </div>
      ${
        agent.slackId ||
        opts?.slackApp?.appId ||
        opts?.runtimeCredentialNames?.includes("SLACK_BOT_TOKEN")
          ? `<div>
        <details>
          <summary class="btn btn-secondary" style="cursor:pointer;font-size:12px;list-style:none">Sync Manifest</summary>
          <div style="position:absolute;right:24px;margin-top:6px;background:var(--vos-surface);border:1px solid var(--vos-border);border-radius:6px;padding:12px;box-shadow:0 4px 12px rgba(0,0,0,0.08);z-index:10;min-width:320px">
            <p style="font-size:12px;color:var(--vos-text-muted);margin:0 0 10px">Syncs the current manifest to the provisioned Slack app. ${slackTokenCopy(slackStored, slackMismatch).help}${renderHelpTip("sync-manifest", "Sync Manifest", "end")}</p>
            <form method="POST" action="/admin/agents/${escapeHtml(agent.id)}/sync-manifest" style="display:flex;flex-direction:column;gap:8px">
              <input
                name="xoxpToken"
                type="password"
                class="form-input mono"
                placeholder="${slackTokenCopy(slackStored, slackMismatch).placeholder}"
                ${slackStored && !slackMismatch ? "" : "required"}
                style="font-size:12px"
              />
              <button type="submit" class="btn btn-primary" style="font-size:12px;align-self:flex-start">Confirm Sync</button>
            </form>
            ${opts?.slackApp ? slackAppDetailsForm(agent.id, opts.slackApp) : ""}
          </div>
        </details>
      </div>`
          : ""
      }
    </div>`;

  const sectionCards = (
    key: "environment" | "integrations" | "access" | "policy",
  ): string => (opts?.sectionCardsHtml?.[key] ?? []).join("");

  const connectionEnvCard = opts?.credentialRoutes
    ? renderConnectionEnvCard(
        connectionEnvVars({
          routes: opts.credentialRoutes,
          // An exposed secret reaches the agent like a variable does.
          suppliedNames: new Set([
            ...envKeys,
            ...(secretsView?.effective ?? [])
              .filter(
                (s) =>
                  s.delivery === "exposed" &&
                  !RECORD_ONLY_CREDENTIAL_NAMES.includes(s.name),
              )
              .map((s) => s.name),
          ]),
          hasGithubApp,
          hasGithubPat:
            opts.runtimeCredentialNames?.includes("GH_TOKEN") ?? false,
        }),
        agentSectionPath(agent.id, "connections"),
      )
    : "";

  const rawSectionBodies: Record<AgentSection, string> = {
    general: `${headerInfoHtml}
    ${(opts?.extensionCardsHtml ?? []).join("\n    ")}

    ${needsSetupHtml}${configuredCardHtml}${templateCard}${statStripHtml}

    ${peopleSection}${tokensSection}

    ${dangerZoneSection}`,
    automation: cronJobsSection,
    connections: `${signInCard}${githubSection}${slackSection}${voiceSection}${
      opts?.mcpServers
        ? renderMcpServersCard(agent.id, opts.mcpServers, canManage, {
            ...opts.mcpCard,
            ...(secretsView ? { secrets: secretsView } : {}),
          })
        : ""
    }${
      opts?.credentialRoutes
        ? renderCredentialRoutesCard(
            opts.credentialRoutes,
            isAdmin,
            opts.credentialRoutesCard
              ? {
                  ...opts.credentialRoutesCard,
                  envKeys,
                  ...(secretsView ? { secrets: secretsView } : {}),
                }
              : undefined,
          )
        : ""
    }${secretsSection}${sectionCards("access")}`,
    environment: `${envVarsSection}${connectionEnvCard}${opts?.servicesCard ? renderAgentServicesCard(agent.id, opts.servicesCard) : ""}${reposSection}${sectionCards("environment")}${(opts?.configurationCardsHtml ?? []).join("")}`,
    tools: `${toolsSection}${pluginsSection}${marketplacesSection}${sectionCards("integrations")}`,
    policy: `${agentPolicySection}${authorAllowlistReviewSection}${authorAllowlistPatchSection}${sectionCards("policy")}`,
  };

  // Members use the agent but do not manage it: no POST form (add/remove/
  // save/revoke/delete) and no repo-removal button is rendered for them.
  const sectionBodies: Record<AgentSection, string> = canManage
    ? rawSectionBodies
    : (Object.fromEntries(
        Object.entries(rawSectionBodies).map(([k, v]) => [
          k,
          stripManagementControls(v),
        ]),
      ) as Record<AgentSection, string>);

  return renderAdminPage({
    title: `${agent.name} — Shipwright Admin`,
    body: renderSettingsLayout({
      userName,
      title: agent.name,
      nav: {
        sections: [
          {
            label: "Agent",
            items: AGENT_SECTIONS.map((k) => ({
              label: AGENT_SECTION_LABELS[k],
              path: agentSectionPath(agent.id, k),
            })),
          },
        ],
      },
      active: agentSectionPath(agent.id, section),
      toolbarPath: "/admin/agents",
      body: `${errorHtml}
    ${successHtml}
    ${warningHtml}
    ${newTokenHtml}
    ${sectionBodies[section]}`,
    }),
  });
}

// ─── Provision pages ──────────────────────────────────────────────────────────

export interface RenderGithubAppManifestRedirectPageOptions {
  githubOrg: string;
  manifest: unknown;
  warning?: string;
}

/**
 * Auto-submitting POST-redirect page for the GitHub "create a GitHub App
 * from a manifest" flow: https://docs.github.com/apps/creating-github-apps/setting-up-a-github-app/creating-a-github-app-from-a-manifest
 *
 * `githubOrg` must already be validated by the caller against the org-name
 * pattern before this function is called — it's interpolated directly into
 * the form's `action` URL.
 */
export function renderGithubAppManifestRedirectPage(
  userName: string,
  opts: RenderGithubAppManifestRedirectPageOptions,
): string {
  const actionUrl = `https://github.com/organizations/${encodeURIComponent(opts.githubOrg)}/settings/apps/new`;
  const manifestJson = JSON.stringify(opts.manifest);

  return renderAdminPage({
    title: "Provision Agent — Shipwright Admin",
    body: `${renderAdminToolbar(userName, "/admin/provision")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Provision Agent</h1>
    </div>
    <div class="provision-steps">
      <span class="provision-step active">1. Create Slack App</span>
      <span class="provision-step">2. Authorize</span>
      <span class="provision-step">3. Complete</span>
    </div>
    <div class="card">
      ${opts.warning ? `<div class="alert alert-warning">${escapeHtml(opts.warning)}</div>` : ""}
      <p style="font-size:14px;margin-bottom:16px;color:var(--vos-text-muted)">
        Redirecting to GitHub to create the GitHub App under <strong>${escapeHtml(opts.githubOrg)}</strong>…
      </p>
      <form id="github-app-manifest-form" method="POST" action="${escapeHtml(actionUrl)}">
        <input type="hidden" name="manifest" value="${
          // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- HTML attribute, not script; escapeHtml (lib/web/toolbar.ts) encodes <, >, & and both quotes
          escapeHtml(manifestJson)
        }" />
        <button type="submit" class="btn btn-primary">Continue to GitHub →</button>
      </form>
      <script>
        document.getElementById('github-app-manifest-form').submit();
      </script>
    </div>
  </div>`,
  });
}

export interface RenderGithubAppInstallPageOptions {
  installUrl: string;
  autoInstallWarning?: string;
}

/**
 * Shown after GET /admin/provision/github-app/complete succeeds — links the
 * operator to GitHub's installations/new page for the newly created app.
 */
export function renderGithubAppInstallPage(
  userName: string,
  opts: RenderGithubAppInstallPageOptions,
): string {
  const warning = opts.autoInstallWarning
    ? `<div class="alert alert-error">${escapeHtml(opts.autoInstallWarning)}</div>
      `
    : "";
  return renderAdminPage({
    title: "Provision Agent — Shipwright Admin",
    body: `${renderAdminToolbar(userName, "/admin/provision")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Provision Agent</h1>
    </div>
    <div class="provision-steps">
      <span class="provision-step">1. Create Slack App</span>
      <span class="provision-step active">2. Install GitHub App</span>
      <span class="provision-step">3. Complete</span>
    </div>
    <div class="card">
      ${warning}      <div class="alert alert-success">
        <strong>GitHub App created!</strong> Click the link below to install it.
      </div>
      <a href="${escapeHtml(opts.installUrl)}" class="btn btn-primary" rel="noopener noreferrer">
        Install GitHub App →
      </a>
    </div>
  </div>`,
  });
}

/**
 * "Add another org" action for the agent detail page. Hidden until the agent
 * has a GitHub App; links to the add-org redirect when the App's slug is
 * stored, otherwise points at the docs.
 */
export function renderAddAnotherOrgAction(
  agentId: string,
  app: GitHubAppPrimary | null,
): string {
  if (!app) return "";
  if (app.slug) {
    return `<a href="/admin/agents/${escapeHtml(agentId)}/connect-github/add-org" class="btn btn-secondary" style="font-size:12px" rel="noopener noreferrer">Add another org</a>`;
  }
  return `<span style="font-size:12px;color:var(--vos-text-muted)">To install this App on another org, see <a href="https://github.com/app-vitals/shipwright/blob/main/docs/configuration-agent.md" rel="noopener noreferrer">the docs</a> (the App slug).</span>`;
}

export interface RenderGithubAppInstalledPageOptions {
  success: boolean;
  error?: string;
  /** Stored installation ID was kept; this was an additional-org install. */
  alreadyStored?: boolean;
  /** Enterprise auto-install: App was already installed on the org (created:false). */
  orgAlreadyInstalled?: boolean;
  /** When set, the success path links back to the agent's setup page. */
  agentId?: string;
}

/**
 * Shown after GET /admin/provision/github-app/installed succeeds or fails —
 * the manifest flow's `setup_url` target.
 */
export function renderGithubAppInstalledPage(
  userName: string,
  opts: RenderGithubAppInstalledPageOptions,
): string {
  const successLink = opts.agentId
    ? `<a href="/admin/agents/${escapeHtml(opts.agentId)}/setup" class="btn btn-primary">Continue to setup →</a>`
    : `<a href="/admin/provision" class="btn btn-secondary">Back to Provisioning</a>`;
  const bodyHtml = opts.success
    ? `<div class="alert alert-success">
        ${
          opts.orgAlreadyInstalled
            ? "<strong>GitHub App already installed</strong> on the organization."
            : opts.alreadyStored
              ? "<strong>Install received.</strong> — the agent's existing installation ID was left unchanged."
              : "<strong>GitHub App installed!</strong> — installation ID stored."
        }
      </div>
      ${successLink}`
    : `<div class="alert alert-error">${escapeHtml(opts.error ?? "GitHub App installation failed.")}</div>
      <a href="/admin/provision" class="btn btn-secondary">Try again</a>`;

  return renderAdminPage({
    title: "Provision Agent — Shipwright Admin",
    body: `${renderAdminToolbar(userName, "/admin/provision")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Provision Agent</h1>
    </div>
    <div class="provision-steps">
      <span class="provision-step">1. Create Slack App</span>
      <span class="provision-step">2. Install GitHub App</span>
      <span class="provision-step active">3. Complete</span>
    </div>
    <div class="card">
      ${bodyHtml}
    </div>
  </div>`,
  });
}

export interface RenderProvisionXappTokenPageOptions {
  agentId: string;
  error?: string;
  warning?: string;
}

// xapp-token page shown after OAuth callback completes — user pastes the Socket Mode app token.
export function renderProvisionXappTokenPage(
  userName: string,
  opts: RenderProvisionXappTokenPageOptions,
): string {
  const errorHtml = opts.error
    ? `<div class="alert alert-error">${escapeHtml(opts.error)}</div>`
    : "";
  // Non-fatal warning (UAP-2.1) — e.g. a GitHub PAT that failed to store
  // during the combined create+connect flow. Surfaced here so the operator
  // isn't misled into believing GH_TOKEN was connected after finishing Slack.
  const warningHtml = opts.warning
    ? `<div class="alert alert-warning">${escapeHtml(opts.warning)}</div>`
    : "";

  return renderAdminPage({
    title: "Complete Provisioning — Shipwright Admin",
    body: `${renderAdminToolbar(userName, "/admin/provision")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Provision Agent</h1>
    </div>
    <div class="provision-steps">
      <span class="provision-step">1. Create Slack App</span>
      <span class="provision-step">2. Authorize</span>
      <span class="provision-step">3. Bot Token</span>
      <span class="provision-step active">4. Add Socket Token</span>
    </div>
    <div class="card">
      <p style="font-size:14px;margin-bottom:16px;color:var(--vos-text-muted)">
        Open your Slack App's <strong>Socket Mode</strong> settings, enable Socket Mode,
        and generate an <strong>App-Level Token</strong> with <code class="mono">connections:write</code> scope.
        Paste the <code class="mono">xapp-</code> token below.
      </p>
      ${warningHtml}
      ${errorHtml}
      <form method="POST" action="/admin/agents/${escapeHtml(opts.agentId)}/connect-slack/app-token">
        <div class="form-group">
          <label class="form-label" for="xappToken">App-Level Token (xapp-)</label>
          <input
            id="xappToken"
            name="xappToken"
            type="password"
            class="form-input"
            placeholder="xapp-..."
            required
          />
        </div>
        <button type="submit" class="btn btn-primary">Save Token →</button>
      </form>
    </div>
  </div>`,
  });
}

export interface AgentOption {
  id: string;
  name: string;
  /** Owning account; used by the admin account filter. */
  accountId?: string | null;
}

export interface RenderProvisionCompletePageOptions {
  success: boolean;
  agentId?: string;
  error?: string;
}

export function renderProvisionCompletePage(
  userName: string,
  opts: RenderProvisionCompletePageOptions,
): string {
  const bodyHtml = opts.success
    ? `<div class="alert alert-success">
        <strong>Provisioning complete!</strong> — Slack app credentials and tokens stored.
      </div>
      <p style="font-size:14px;margin-bottom:16px;margin-top:16px">
        All credentials have been saved to the agent's env vars and system crons have been seeded.
        For a self-hosted agent, mint its own API key from the agent's detail page.
      </p>
      ${opts.agentId ? `<a href="/admin/agents/${escapeHtml(opts.agentId)}" class="btn btn-primary">View Agent →</a>` : ""}
      <a href="/admin/agents" class="btn btn-secondary" style="margin-left:8px">Back to Agents</a>`
    : `<div class="alert alert-error">${escapeHtml(opts.error ?? "Provisioning failed.")}</div>
      <a href="/admin/provision" class="btn btn-secondary">Try again</a>`;

  return renderAdminPage({
    title: "Provisioning Complete — Shipwright Admin",
    body: `${renderAdminToolbar(userName, "/admin/provision")}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Provision Agent</h1>
    </div>
    <div class="provision-steps">
      <span class="provision-step">1. Create Slack App</span>
      <span class="provision-step">2. Authorize</span>
      <span class="provision-step">3. Bot Token</span>
      <span class="provision-step active">4. Complete</span>
    </div>
    <div class="card">
      ${bodyHtml}
    </div>
  </div>`,
  });
}

// ─── Chat page ─────────────────────────────────────────────────────────────────

/**
 * Renders the top-level /admin/chat page.
 *
 * @param agents       - list of agents for the dropdown
 * @param selectedAgentId - the currently selected agent (from ?agentId=X)
 * @param threads      - thread list (null = chatClient absent → degraded mode)
 * @param userName     - logged-in user's email for the toolbar
 */

const threadPaneStyles = `
    .thread-pane-list { display:flex;flex-direction:column;gap:4px;margin-top:8px }
    .thread-pane-link { display:block;padding:8px 12px;border-radius:6px;font-size:13px;color:var(--vos-text-body);text-decoration:none;background:var(--vos-surface-muted);border:1px solid var(--vos-border) }
    .thread-pane-link:hover { background:var(--vos-brand-bg);color:var(--vos-brand) }
    .thread-pane-link.active { background:var(--vos-brand-bg);color:var(--vos-brand);font-weight:600 }`;

const chatPageStyles = `
    .chat-sidebar-new-thread-input { font-size:12px }
    @media (max-width:${BREAKPOINT_MOBILE_MAX}px) {
      .chat-sidebar-new-thread-input { font-size:16px }
      .chat-list-layout { flex-direction:column }
      .chat-list-sidebar { width:100%;max-width:100%;min-width:0 }
      /* chat-thread-layout: flex wrapper for thread+message area; stacks to column on mobile */
      .chat-thread-layout { flex-direction:column }
      /* ─── Mobile thread drawer (CFB-3.2) ──────────────────────────────────
         The sidebar becomes an off-canvas drawer instead of display:none, so
         the thread list is reachable on mobile. It is translated off the left
         edge by default and slid in when the checkbox is :checked. A scrim
         dims/blocks the background and closes the drawer on tap. */
      .chat-thread-sidebar {
        position:fixed;top:0;left:0;bottom:0;z-index:102;
        width:80%;max-width:300px;min-width:0;
        margin:0;border-radius:0;overflow-y:auto;
        transform:translateX(-100%);
        transition:transform 0.2s ease;
      }
      .chat-drawer-toggle:checked ~ .chat-thread-sidebar { transform:translateX(0) }
      /* Scrim toggles display (not just opacity) so it's genuinely absent from
         the a11y/visibility tree when closed — Playwright's toBeVisible() (and
         assistive tech) treat an opacity:0 element as still visible. */
      .chat-drawer-scrim {
        display:none;position:fixed;inset:0;z-index:101;
        background:rgba(0,0,0,0.4);cursor:pointer;
      }
      .chat-drawer-toggle:checked ~ .chat-drawer-scrim { display:block }
      .chat-drawer-hamburger { display:inline-block }
      @media (prefers-reduced-motion: reduce) {
        .chat-thread-sidebar { transition:none }
      }
      /* Collapse the header to a compact ~48px control row + 16px meta line so
         the message stream sits above the fold at 375px (criterion #4). The
         title rides inline in the control row; the thread-id meta stays as the
         single 16px line. Per-thread token stats and the rename/delete
         disclosure are pushed off-header on mobile (still reachable via the
         drawer / desktop) to keep the header under 96px. */
      .chat-thread-header { padding-top:2px;padding-bottom:2px }
      .chat-thread-header-top { margin-bottom:2px !important }
      .chat-thread-header .chat-drawer-hamburger { padding:4px 8px }
      .chat-thread-header .btn { margin-bottom:0 !important;padding:4px 10px }
      .chat-thread-header .page-title { font-size:15px;line-height:1.2;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis }
      .chat-thread-header .chat-thread-meta { margin-top:2px !important }
      .chat-thread-header .chat-thread-stats { display:none }
      .chat-thread-header .chat-thread-actions { display:none }
      .chat-bubble-inner { max-width:90% }
      #message-input { font-size:16px }
      /* Composer row: let the textarea keep adequate width instead of being
         squeezed to ~160px next to the Attach/Send buttons at narrow widths. */
      .chat-composer-row { flex-wrap:wrap }
      .chat-message-input { flex-basis:100%; }
      /* .chat-thread-page combines with .vos-page (specificity 0,2,0), which
         otherwise beats .vos-page's own mobile padding rule (0,1,0) — pin the
         effective mobile padding here. The bottom padding is intentionally
         small: the sticky composer carries its own safe-area bottom inset, and
         a large page bottom padding would steal scarce vertical space when the
         keyboard shrinks the viewport (CFB-3.2 criterion #3). */
      .chat-thread-page { padding:8px 12px 8px }
      /* Tighten the gap between the header and the message column so the
         message stream starts higher (criterion #4). */
      .chat-thread-layout { margin-top:8px !important }
    }`;

// ─── Chat thread page — class-driven bubble/composer styling (CFB-1.3) ────────
// These class names are shared verbatim between the server-rendered HTML
// (renderMessageBubble()) and the inline JS bubble builder (addBubble()) so
// the two renderers physically cannot drift apart — see the interpolation of
// CHAT_BUBBLE_CLASS/CHAT_BUBBLE_INNER_CLASS into `inlineScript` below.
const CHAT_BUBBLE_CLASS = "chat-bubble";
const CHAT_BUBBLE_INNER_CLASS = "chat-bubble-inner";
const CHAT_BUBBLE_INNER_WIDE_CLASS = "chat-bubble-inner--wide";

/** e.g. "chat-bubble--user" — role is attacker-controlled only via server data, never used unescaped in an attribute here since roles are a closed set (user/assistant/system/other). */
function chatBubbleRoleClass(role: string): string {
  return `${CHAT_BUBBLE_CLASS}--${role}`;
}

// ─── Live progress (CFB-2.3) ──────────────────────────────────────────────────

/**
 * Human-readable label per errorKind. Single source of truth: used by the
 * server renderer (renderChatMessageBubble) AND serialized into the inline JS
 * (JSON.stringify(ERROR_KIND_LABELS)) so the client copy is generated from
 * this exact object and cannot drift — same pattern as CHAT_BUBBLE_CLASS.
 * A kind not present here falls back to DEFAULT_ERROR_LABEL.
 * `cancelled`/`incomplete`/`stalled` (CFB-2.4) are also retryable — see
 * RETRYABLE_ERROR_KINDS below.
 */
export const ERROR_KIND_LABELS: Record<string, string> = {
  "rate-limited": "Rate limited",
  upstream: "Request failed",
  timeout: "Timed out",
  cancelled: "Cancelled",
  incomplete: "Incomplete",
  stalled: "Stalled",
};
const DEFAULT_ERROR_LABEL = "Error";

/** Resolve an errorKind to its label, with the shared default fallback. */
function errorKindLabel(kind: string): string {
  return ERROR_KIND_LABELS[kind] ?? DEFAULT_ERROR_LABEL;
}

/**
 * Error kinds recoverable via the Retry button (CFB-2.4) — the reply never
 * really completed (cancelled via heartbeat tick, cut off mid-stream, or
 * stalled out), so re-sending the originating user message is safe and
 * likely to succeed. Kinds like rate-limited/timeout/upstream are excluded:
 * those already represent a completed, failed round-trip.
 */
const RETRYABLE_ERROR_KINDS: ReadonlySet<string> = new Set([
  "cancelled",
  "incomplete",
  "stalled",
]);

// Stable DOM id/class for the live status bubble (elapsed + milestone). The
// server renders one when the last user message is unreplied, and the inline
// ticker JS finds/updates/creates it by this exact id so the "just loaded,
// agent still working" and "just sent, agent now working" bubbles are one and
// the same element.
const LIVE_STATUS_BUBBLE_ID = "live-status-bubble";
const LIVE_STATUS_ELAPSED_ID = "live-status-elapsed";
const LIVE_STATUS_MILESTONE_ID = "live-status-milestone";
const STALL_INDICATOR_CLASS = "chat-stall-indicator";

/**
 * Layer-1 elapsed-timer guarantee: the client-side 1s ticker computes
 * `now - createdAt` with ZERO network dependency. Layer-2 milestone text
 * refreshes off the existing messages.json poll (adaptive 2s pending / 10s
 * idle). STALL_WARN_AFTER_MS is a *visible warning* (not a giveup) shown once
 * progressSeq has been unchanged for this long; ABSOLUTE_MAX_MS is the only
 * hard stop.
 */
export const STALL_WARN_AFTER_MS: number = 120_000;
// 65min — mirrors DEFAULT_CLAIM_TTL_MS (Shipwright claim-ttl)
// (DEFAULT_CLAUDE_TIMEOUT_MS 1hr + CLAIM_TTL_BUFFER_MS 5min). Inline JS can't
// import the lib file, so the value is hardcoded here with this reference.
export const ABSOLUTE_MAX_MS: number = 3_900_000;

/**
 * Module-level pure bubble renderer (hoisted out of renderChatThreadPage in
 * CFB-2.3). Returns the exact HTML the server emits on a full page load; the
 * same string is returned as `bubbleHtml` from messages.json so polled bubbles
 * are byte-identical to reloaded ones. Every message bubble carries a stable
 * `data-message-id` so the client can dedupe via an id-based renderedIds set.
 *
 * `retryBody` (CFB-2.4) is the body of the most recent preceding user message
 * — when set and `m.errorKind` is one of RETRYABLE_ERROR_KINDS, the error
 * badge also renders a Retry button that resends that exact text. Callers
 * iterating a message list should track the last-seen user body and pass it
 * through per-message (see renderChatThreadPage and the messages.json route).
 *
 * `agentId` (VM-3.1) is needed to build the attachment-proxy URL
 * (`/admin/chat/:agentId/threads/:threadId/messages/:id/attachment`) used as
 * an audio attachment's `<audio src>` — defaults to "" for callers/tests that
 * don't pass it and don't care about attachment rendering.
 */
export function renderChatMessageBubble(
  m: ChatMessage,
  retryBody: string | null = null,
  agentId = "",
): string {
  const isUser = m.role === "user";
  const isAssistant = m.role === "assistant";
  const isSystem = m.role === "system";

  const bubbleRoleClass = chatBubbleRoleClass(
    isUser ? "user" : isAssistant ? "assistant" : isSystem ? "system" : "other",
  );
  const bubbleColor = isUser
    ? "var(--vos-brand)"
    : isAssistant
      ? "var(--vos-success-text)"
      : isSystem
        ? "var(--vos-warning-text)"
        : "var(--vos-text-body)";
  const bubbleInnerClass = isSystem
    ? `${CHAT_BUBBLE_INNER_CLASS} ${CHAT_BUBBLE_INNER_WIDE_CLASS}`
    : CHAT_BUBBLE_INNER_CLASS;

  // Render error badge if errorKind is set. cancelled/incomplete/stalled are
  // recoverable states (CFB-2.4), so they also render a Retry action that
  // re-sends the originating user message.
  let errorBadge = "";
  if (m.errorKind) {
    const retryable =
      RETRYABLE_ERROR_KINDS.has(m.errorKind) && retryBody !== null;
    const retryAction = retryable
      ? `<button type="button" class="chat-retry-btn" data-retry-body="${escapeHtml(retryBody as string)}" style="margin-left:8px;padding:2px 8px;background:var(--vos-surface);color:var(--vos-danger-text);border:1px solid var(--vos-danger-text);border-radius:4px;font-size:12px;font-weight:600;cursor:pointer">Retry</button>`
      : "";
    errorBadge = `<div style="margin-top:6px;padding:4px 8px;background:var(--vos-danger-bg);color:var(--vos-danger-text);border-radius:4px;font-size:12px;font-weight:600;display:inline-flex;align-items:center">${errorKindLabel(m.errorKind)}${retryAction}</div>`;
  }

  // Parse markers from assistant messages to extract URLs/paths and clean text
  let cleanedBody = m.body;
  let markerBadges = "";
  if (isAssistant) {
    const { cleaned, uploads, planUrls } = parseChatMarkers(m.body);
    cleanedBody = cleaned;

    // Render upload badges
    const uploadBadges = uploads
      .map((path) => {
        const filename = path.split("/").pop() || path;
        return `<div style="display:inline-block;margin-right:6px;margin-top:8px;padding:3px 8px;background:var(--vos-border);color:var(--vos-text-body);border-radius:6px;font-size:12px">📎 ${escapeHtml(filename)}</div>`;
      })
      .join("");

    // Render plan links
    const planLinks = planUrls
      .map(
        (url) =>
          `<a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;margin-right:6px;margin-top:8px;padding:3px 8px;background:var(--vos-info-bg);color:var(--vos-info-text);border-radius:6px;font-size:12px;text-decoration:none">View plan →</a>`,
      )
      .join("");

    markerBadges = uploadBadges + planLinks;
  }

  // Render body: assistant messages get markdown, others get escaped text
  const bodyHtml = isAssistant
    ? // nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format -- bubbleColor is a fixed CSS variable and renderMarkdown escapes the body with escapeHtml before adding its own attribute-free tags
      `<div style="font-size:14px;line-height:1.6;color:${bubbleColor}">${renderMarkdown(cleanedBody)}</div>`
    : // nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format -- bubbleColor is a fixed CSS variable and the body goes through escapeHtml
      `<div style="font-size:14px;white-space:pre-wrap;color:${bubbleColor}">${escapeHtml(m.body)}</div>`;

  // Attachment: an inline <audio> player for audio attachments (VM-3.1) —
  // mic-recorded user messages and VM-2.1's TTS-authored assistant replies —
  // otherwise the plain filename badge. Audio-ness is inferred from the
  // filename extension (see attachment-validation.ts's isAudioFilename); the
  // src hits the admin attachment-proxy route, which streams the message's
  // bytes from the chat service with a real audio/* Content-Type.
  const attachmentUrl = m.attachmentFilename
    ? `/admin/chat/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(m.threadId)}/messages/${encodeURIComponent(m.id)}/attachment`
    : "";
  // Assistant voice replies get a large tap-to-play control (COS-63.1) driven
  // by a hidden <audio>; user-uploaded clips keep the native controls.
  const voiceControl = `<div class="chat-voice" data-voice>
          <button type="button" class="chat-voice-play" aria-label="Play">&#9654;</button>
          <div class="chat-voice-meta">
            <div class="chat-voice-progress"><div class="chat-voice-bar"></div></div>
            <span class="chat-voice-time">0:00 / 0:00</span>
          </div>
          <audio hidden preload="metadata" src="${escapeHtml(attachmentUrl)}"></audio>
          <div class="chat-voice-error" hidden>Could not play this reply <a download href="${escapeHtml(attachmentUrl)}">Download</a></div>
        </div>`;
  const attachmentMedia = m.attachmentFilename
    ? isAudioFilename(m.attachmentFilename)
      ? isAssistant
        ? voiceControl
        : `<audio controls style="display:block;margin-top:8px;max-width:100%" src="${escapeHtml(attachmentUrl)}"></audio>`
      : isAssistant
        ? // Assistant-attached workspace files: the same chip, as a download
          // link through the attachment-proxy route.
          `<a download href="${escapeHtml(attachmentUrl)}" style="display:inline-block;margin-top:8px;padding:3px 8px;background:var(--vos-border);color:var(--vos-text-body);border-radius:6px;font-size:12px;text-decoration:none">📎 ${escapeHtml(m.attachmentFilename)}</a>`
        : `<div style="display:inline-block;margin-top:8px;padding:3px 8px;background:var(--vos-border);color:var(--vos-text-body);border-radius:6px;font-size:12px">📎 ${escapeHtml(m.attachmentFilename)}</div>`
    : "";

  let tokenBadge = "";
  if (isAssistant && m.tokens !== null && typeof m.tokens === "object") {
    const t = m.tokens as MessageTokens;
    const inTok = t.input_tokens ?? 0;
    const outTok = t.output_tokens ?? 0;
    const costPart = m.costUsd !== null ? ` · $${m.costUsd.toFixed(4)}` : "";
    tokenBadge = `<div style="font-size:11px;color:var(--vos-text-muted);margin-top:4px">${escapeHtml(`${inTok} in / ${outTok} out${costPart}`)}</div>`;
  }

  return `<div class="${CHAT_BUBBLE_CLASS} ${bubbleRoleClass}" data-message-id="${escapeHtml(m.id)}">
      <div class="${bubbleInnerClass}">
        <div style="font-size:11px;font-weight:600;color:${bubbleColor};margin-bottom:4px;text-transform:uppercase;letter-spacing:0.05em">${escapeHtml(m.role)}${renderChatAuthorship(m)}</div>
        ${bodyHtml}
        ${markerBadges}
        ${attachmentMedia}
        ${errorBadge}
        ${tokenBadge}
        <div style="font-size:11px;color:var(--vos-text-faint);margin-top:6px">${escapeHtml(new Date(m.createdAt).toLocaleString())}</div>
        ${isUser && !m.repliedAt ? renderChatMessageStatus(m) : ""}
      </div>
    </div>`;
}

/**
 * Labels of the per-message status shown under each unanswered user message.
 * Serialized into the inline JS so the poll's copy cannot drift.
 */
const CHAT_MESSAGE_STATUS_LABELS = {
  waiting: "Waiting for reply…",
  working: "Working…",
  cancelling: "Cancelling…",
};
const CHAT_MESSAGE_STATUS_CLASS = "chat-message-status";

/**
 * Status of one unanswered user message: cancelling once a cancel was
 * requested, the agent's current milestone (or "Working…") once claimed,
 * otherwise waiting. The inline JS mirrors this in pendingStatusLabel().
 */
function chatMessageStatusLabel(m: ChatMessage): string {
  if (m.cancelRequestedAt) return CHAT_MESSAGE_STATUS_LABELS.cancelling;
  if (m.claimedBy || m.claimed) {
    const phase = m.progressPhase as keyof typeof PROGRESS_LABELS | null;
    return (
      (phase && PROGRESS_LABELS[phase]) || CHAT_MESSAGE_STATUS_LABELS.working
    );
  }
  return CHAT_MESSAGE_STATUS_LABELS.waiting;
}

function renderChatMessageStatus(m: ChatMessage): string {
  return `<div class="${CHAT_MESSAGE_STATUS_CLASS}" data-status-for="${escapeHtml(m.id)}" role="status" style="font-size:11px;color:var(--vos-text-muted);font-style:italic;margin-top:4px">${escapeHtml(chatMessageStatusLabel(m))}</div>`;
}

/**
 * Retry text for every message in a loaded page (CFB-2.4), keyed by message
 * id: the body of the user message a reply answers. A reply that records
 * `inReplyToMessageId` resolves to exactly that message, so with several
 * unanswered messages each Retry resends its own text; when the answered
 * message is outside the loaded page the entry is null (no Retry button)
 * rather than a neighbour's text. Replies without the link (older chat
 * services) fall back to the most recent preceding user message.
 */
export function chatRetryBodies(
  messages: ChatMessage[],
): Map<string, string | null> {
  const userBodies = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "user") userBodies.set(m.id, m.body);
  }
  const out = new Map<string, string | null>();
  let lastUserBody: string | null = null;
  for (const m of messages) {
    out.set(
      m.id,
      m.inReplyToMessageId
        ? (userBodies.get(m.inReplyToMessageId) ?? null)
        : lastUserBody,
    );
    if (m.role === "user") lastUserBody = m.body;
  }
  return out;
}

/**
 * The newest unanswered user message in a loaded page — the one the live
 * status bubble (elapsed ticker, stall state) tracks. Not only the last
 * message: with two unanswered messages, the newer one may still be pending
 * after a reply to the older one landed below it.
 */
function newestPendingUserMessage(messages: ChatMessage[]): ChatMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && !m.repliedAt) return m;
  }
  return null;
}

/**
 * Author name and origin marker for a message bubble header (Feature 3): the
 * stored author's name (else email) and a "via MCP" marker for a message sent
 * through the MCP chat tools, so a person can tell what their assistant sent
 * from what they typed. Both are escaped. Empty for unauthored messages.
 */
function renderChatAuthorship(m: ChatMessage): string {
  const author = m.authorName || m.authorEmail;
  const authorHtml = author
    ? ` <span class="${CHAT_AUTHOR_CLASS}" style="text-transform:none;letter-spacing:0;font-weight:500">· ${escapeHtml(author)}</span>`
    : "";
  const originHtml =
    m.origin === "mcp"
      ? ` <span class="${CHAT_ORIGIN_MARKER_CLASS}" style="text-transform:none;letter-spacing:0;font-weight:500;padding:0 6px;border:1px solid currentColor;border-radius:8px">via MCP</span>`
      : "";
  return `${authorHtml}${originHtml}`;
}

/**
 * Creator and last activity under a thread link in the chat thread lists
 * (list page and thread-page sidebar). Escaped; empty when neither is known.
 */
function renderThreadLinkMeta(t: ChatThread): string {
  const parts: string[] = [];
  if (t.createdByEmail) parts.push(`by ${t.createdByEmail}`);
  if (t.origin === "mcp") parts.push("via MCP");
  if (t.lastActivityAt) {
    parts.push(new Date(t.lastActivityAt).toLocaleString());
  }
  if (parts.length === 0) return "";
  return `<span class="${THREAD_LINK_META_CLASS}" style="display:block;font-size:11px;color:var(--vos-text-faint);margin-top:2px">${escapeHtml(parts.join(" · "))}</span>`;
}

/**
 * Paging state of a chat thread list (list page and thread-page sidebar):
 * `cursor` is the page being shown (absent on the newest page), `nextCursor`
 * the chat service's cursor for the next older page (null/absent on the last).
 */
export interface ChatThreadListPaging {
  cursor?: string;
  nextCursor?: string | null;
}

/**
 * "Newest threads" / "Older threads" links under a thread list. `baseHref` is
 * the page URL with its fixed query (e.g. `/admin/chat?agentId=a`); the search
 * term is carried along so paging stays inside the server-side search.
 */
function renderThreadListPager(
  baseHref: string,
  q: string | undefined,
  paging: ChatThreadListPaging | undefined,
): string {
  if (!paging || (!paging.cursor && !paging.nextCursor)) return "";
  const sep = baseHref.includes("?") ? "&" : "?";
  const qPart = q ? `${sep}q=${encodeURIComponent(q)}` : "";
  const href = (cursor?: string) => {
    const base = `${baseHref}${qPart}`;
    if (!cursor) return base;
    const join = base.includes("?") ? "&" : "?";
    return `${base}${join}cursor=${encodeURIComponent(cursor)}`;
  };
  const newest = paging.cursor
    ? `<a href="${escapeHtml(href())}" class="btn btn-secondary chat-thread-pager-newest">Newest threads</a>`
    : "";
  const older = paging.nextCursor
    ? `<a href="${escapeHtml(href(paging.nextCursor))}" class="btn btn-secondary chat-thread-pager-older">Older threads</a>`
    : "";
  return `<div class="chat-thread-pager" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">${newest}${older}</div>`;
}

const CHAT_AUTHOR_CLASS = "chat-bubble-author";
const CHAT_ORIGIN_MARKER_CLASS = "chat-origin-marker";
const THREAD_LINK_META_CLASS = "thread-pane-meta";

/**
 * Server-rendered live status bubble shown when the last user message is
 * unreplied (`role === 'user' && !repliedAt`). Renders the elapsed timer seed
 * and (optionally) the current milestone. Uses stable ids so the inline
 * ticker finds and updates it on load without fabricating one. `progressPhase`
 * null ⇒ no milestone text (heartbeat hasn't reported a phase yet). The
 * elapsed seed is 0s server-side; the client ticker takes over immediately
 * from `data-created-at` with zero network dependency.
 */
function renderLiveStatusBubble(m: ChatMessage): string {
  const milestone =
    m.progressPhase &&
    PROGRESS_LABELS[m.progressPhase as keyof typeof PROGRESS_LABELS]
      ? PROGRESS_LABELS[m.progressPhase as keyof typeof PROGRESS_LABELS]
      : "";
  const milestoneHtml = `<span id="${LIVE_STATUS_MILESTONE_ID}">${escapeHtml(milestone)}</span>`;
  const createdAtMs = new Date(m.createdAt).getTime();
  const seq = m.progressSeq ?? 0;
  return `<div id="${LIVE_STATUS_BUBBLE_ID}" class="${CHAT_BUBBLE_CLASS} ${chatBubbleRoleClass("assistant")}" data-created-at="${createdAtMs}" data-progress-seq="${seq}">
      <div class="${CHAT_BUBBLE_INNER_CLASS}">
        <div style="font-size:14px;color:var(--vos-success-text);font-style:italic">
          ${milestoneHtml}
          <span id="${LIVE_STATUS_ELAPSED_ID}">working… (0s)</span>
        </div>
      </div>
    </div>`;
}

const chatThreadStyles = `
    /* The toolbar (.vos-toolbar) is a normal-flow sibling above .chat-thread-page,
       not fixed/absolute — so the page doesn't need to subtract a hardcoded
       toolbar height. Instead it grows to fill the remaining viewport via a
       flex-column body: min-height:100vh as a baseline, then min-height:100dvh
       as a progressive enhancement (dynamic viewport height accounts for
       mobile browser chrome that can grow the toolbar without breaking layout). */
    body { display:flex;flex-direction:column;min-height:100vh;min-height:100dvh;height:100dvh }
    .chat-thread-page { display:flex;flex-direction:column;flex:1;min-height:0;max-width:900px;margin:0 auto;padding:0 24px;width:100% }
    .chat-thread-header { padding-top:20px;padding-bottom:16px;flex-shrink:0 }
    /* Collapsed-by-default rename/delete disclosure (CFB-3.1 #5) — keeps the
       header compact above the fold regardless of viewport width. */
    .chat-thread-actions { margin-top:12px }
    .chat-thread-actions-summary { cursor:pointer;font-size:13px;color:var(--vos-text-muted);user-select:none }
    .chat-thread-actions-summary:hover { color:var(--vos-text-body) }
    .chat-messages-container { flex:1;overflow-y:auto;overscroll-behavior:contain;padding:8px 0;min-height:0 }
    .${CHAT_BUBBLE_CLASS} { display:flex;margin-bottom:12px }
    .${chatBubbleRoleClass("user")} { justify-content:flex-end }
    .${chatBubbleRoleClass("assistant")} { justify-content:flex-start }
    .${chatBubbleRoleClass("system")} { justify-content:center }
    .${chatBubbleRoleClass("other")} { justify-content:flex-start }
    .${CHAT_BUBBLE_INNER_CLASS} { max-width:70%;border-radius:12px;padding:12px 16px;box-shadow:0 1px 2px rgba(0,0,0,0.06);overflow-wrap:anywhere }
    /* renderMarkdown emits <pre><code> for fenced blocks — let long code lines
       scroll horizontally inside the bubble instead of forcing the whole page
       to overflow. Scoped to the bubble so it doesn't affect other <pre>. */
    .${CHAT_BUBBLE_INNER_CLASS} pre { overflow-x:auto }
    .${CHAT_BUBBLE_INNER_CLASS}.${CHAT_BUBBLE_INNER_WIDE_CLASS} { max-width:80% }
    .${chatBubbleRoleClass("user")} .${CHAT_BUBBLE_INNER_CLASS} { background:var(--vos-brand-bg) }
    .${chatBubbleRoleClass("assistant")} .${CHAT_BUBBLE_INNER_CLASS} { background:var(--vos-success-bg) }
    .${chatBubbleRoleClass("system")} .${CHAT_BUBBLE_INNER_CLASS} { background:var(--vos-warning-bg) }
    .${chatBubbleRoleClass("other")} .${CHAT_BUBBLE_INNER_CLASS} { background:var(--vos-surface-subtle) }
    /* Sticky composer: pins to the bottom of the scroll container so it stays
       reachable as messages grow. padding-bottom folds in the iOS safe-area
       inset plus --kb-inset (set by the visualViewport listener when the
       on-screen keyboard shrinks the visual viewport) so the composer isn't
       slid under the keyboard on iOS, where dvh does NOT shrink the layout. */
    .chat-composer-form { flex-shrink:0;position:sticky;bottom:0;background:var(--vos-bg);padding:16px 0;padding-bottom:calc(12px + env(safe-area-inset-bottom) + var(--kb-inset, 0px));border-top:1px solid var(--vos-border);margin-top:8px }
    .chat-composer-row { display:flex;gap:8px;align-items:flex-end }
    .chat-message-input { flex:1;resize:vertical;padding:10px 12px;border:1px solid var(--vos-border-strong);border-radius:8px;font-size:14px;font-family:inherit;line-height:1.5;outline:none }
    .chat-composer-btn { flex-shrink:0;height:44px }
    .chat-composer-btn--attach { padding:0 16px }
    .chat-composer-btn--mic { padding:0 16px }
    .chat-composer-btn--mic.chat-mic-recording { background:var(--vos-danger-bg);color:var(--vos-danger-text);border-color:var(--vos-danger-text) }
    /* Voice reply control (COS-63.1): 56px round tap target + progress. */
    .chat-voice { display:flex;align-items:center;gap:12px;margin-top:8px;flex-wrap:wrap }
    .chat-voice-play { width:56px;height:56px;min-width:56px;border-radius:50%;border:0;background:#2563eb;color:#fff;font-size:22px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0 }
    .chat-voice-play:focus-visible { outline:3px solid var(--vos-info-border);outline-offset:2px }
    .chat-voice-meta { flex:1;min-width:120px }
    .chat-voice-progress { height:4px;border-radius:2px;background:var(--vos-border-strong);overflow:hidden }
    .chat-voice-bar { height:100%;width:0;background:#2563eb }
    .chat-voice-time { display:block;margin-top:4px;font-size:12px;color:var(--vos-text-muted);font-variant-numeric:tabular-nums }
    .chat-voice-error { flex-basis:100%;font-size:13px;color:var(--vos-danger-text) }
    .chat-voice-error[hidden] { display:none }
    .chat-composer-btn--send { padding:0 20px }
    /* Live-progress stall state (CFB-2.3): when progressSeq hasn't advanced for
       STALL_WARN_AFTER_MS the status bubble gains .${STALL_INDICATOR_CLASS},
       which pulses to draw the eye. Motion is suppressed for users who ask for
       reduced motion — the amber colour still conveys the state statically. */
    .${STALL_INDICATOR_CLASS} { color:var(--vos-warning-text) }
    .${STALL_INDICATOR_CLASS} .${CHAT_BUBBLE_INNER_CLASS} { background:var(--vos-warning-bg);animation:chat-stall-pulse 1.4s ease-in-out infinite }
    @keyframes chat-stall-pulse { 0%,100% { opacity:1 } 50% { opacity:0.55 } }
    @media (prefers-reduced-motion: reduce) {
      .${STALL_INDICATOR_CLASS} .${CHAT_BUBBLE_INNER_CLASS} { animation:none }
    }
    /* ─── Thread drawer (CFB-3.2) ────────────────────────────────────────────
       CSS-only collapsible sidebar mirroring the toolbar hamburger idiom. On
       desktop the sidebar is an ordinary flex column and the drawer chrome
       (toggle checkbox, scrim, hamburger) is inert/hidden — everything below
       only activates inside the mobile @media block in chatPageStyles. DOM
       order is load-bearing: the checkbox precedes the sidebar so the ~ sibling
       combinator can reach it. */
    .chat-drawer-toggle { position:absolute;opacity:0;width:1px;height:1px;pointer-events:none }
    .chat-drawer-hamburger { display:none;background:none;border:1px solid var(--vos-border);border-radius:6px;font-size:18px;line-height:1;padding:6px 10px;cursor:pointer;color:var(--vos-text-body) }
    .chat-drawer-hamburger:hover { color:var(--vos-brand) }
    .chat-drawer-scrim { display:none }`;

export interface RenderChatPageOptions {
  accounts: { id: string; name: string }[];
  accountId?: string;
}

/** Which threads the chat list page shows. */
export interface RenderChatPageView {
  /** true: archived threads only (`?archived=1`); default: active threads. */
  archived?: boolean;
}

export function renderChatPage(
  agents: AgentOption[],
  selectedAgentId: string | undefined,
  threads: ChatThread[] | null,
  userName: string,
  q?: string,
  accountFilter?: RenderChatPageOptions,
  paging?: ChatThreadListPaging,
  view?: RenderChatPageView,
): string {
  const activePath = "/admin/chat";
  const accountId = accountFilter?.accountId;
  const accountFilterHtml = accountFilter
    ? renderAccountFilter({
        action: "/admin/chat",
        ...accountFilter,
      })
    : "";

  const agentOptions = agents
    .map(
      (a) =>
        `<option value="${escapeHtml(a.id)}"${a.id === selectedAgentId ? " selected" : ""}>${escapeHtml(a.name)}</option>`,
    )
    .join("\n");

  const agentSelector = `
    <form method="GET" action="/admin/chat" class="form-row" style="margin-bottom:24px">
      ${accountId ? `<input type="hidden" name="accountId" value="${escapeHtml(accountId)}">` : ""}
      <div class="form-group" style="max-width:320px">
        <label class="form-label" for="agentId">Agent</label>
        <select name="agentId" id="agentId" class="form-input" onchange="this.form.submit()">
          <option value="">— select an agent —</option>
          ${agentOptions}
        </select>
      </div>
    </form>`;

  let content: string;

  if (threads === null) {
    // Degraded mode — chat service not configured
    content = `
      <div class="alert alert-error">
        Chat service not configured. Set <code>SHIPWRIGHT_CHAT_SERVICE_URL</code> and
        <code>SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN</code> to enable this feature.
      </div>`;
  } else if (!selectedAgentId) {
    // No agent selected yet
    content = `
      <div class="empty-state">
        Select an agent above to view its threads.
      </div>`;
  } else {
    const archivedView = view?.archived === true;
    const listHref = `/admin/chat?agentId=${encodeURIComponent(selectedAgentId)}${accountId ? `&accountId=${encodeURIComponent(accountId)}` : ""}`;
    const archivedHref = `${listHref}&archived=1`;
    // Archived filter: archived threads leave the default list; this link
    // switches between the active and the archived list.
    const archivedToggle = archivedView
      ? `<a href="${escapeHtml(listHref)}" class="btn btn-secondary chat-archived-filter">Active threads</a>`
      : `<a href="${escapeHtml(archivedHref)}" class="btn btn-secondary chat-archived-filter">Archived threads</a>`;
    // Search box
    const searchForm = `
      <form method="GET" action="/admin/chat" class="form-row" style="margin-bottom:16px">
        <input type="hidden" name="agentId" value="${escapeHtml(selectedAgentId)}">
        ${accountId ? `<input type="hidden" name="accountId" value="${escapeHtml(accountId)}">` : ""}
        ${archivedView ? `<input type="hidden" name="archived" value="1">` : ""}
        <div class="form-group" style="max-width:320px">
          <input type="text" name="q" class="form-input" placeholder="Search threads…" value="${escapeHtml(q ?? "")}">
        </div>
        <button type="submit" class="btn btn-secondary">Search</button>
        ${archivedToggle}
      </form>`;

    // New thread form (above the thread list)
    const newThreadForm = `
      <form method="POST" action="/admin/chat/${escapeHtml(selectedAgentId)}/threads" style="margin-bottom:16px">
        <div class="form-row">
          <div class="form-group">
            <input type="text" name="title" class="form-input" placeholder="Thread title (optional)">
          </div>
          <button type="submit" class="btn btn-primary">New Thread</button>
        </div>
      </form>`;

    // Thread list pane
    const threadLinks =
      threads.length === 0
        ? `<div class="empty-state" style="padding:12px">${archivedView ? "No archived threads." : "No threads found."}</div>`
        : threads
            .map((t) => {
              const title = escapeHtml(t.title ?? "Untitled");
              return `<a href="/admin/chat/${escapeHtml(selectedAgentId)}/threads/${escapeHtml(t.id)}" class="thread-pane-link">${title}${renderThreadLinkMeta(t)}</a>`;
            })
            .join("\n");

    content = `
      ${searchForm}
      <div class="chat-list-layout" style="display:flex;gap:24px;align-items:flex-start">
        <div class="card chat-list-sidebar" style="min-width:240px;max-width:300px;flex-shrink:0">
          <div class="card-title">${archivedView ? "Archived threads" : "Threads"}</div>
          ${archivedView ? "" : newThreadForm}
          <div class="thread-pane-list">
            ${threadLinks}
          </div>
          ${renderThreadListPager(archivedView ? archivedHref : listHref, q, paging)}
        </div>
        <div style="flex:1">
          <div class="empty-state">Select a thread from the list to view messages.</div>
        </div>
      </div>`;
  }

  return renderAdminPage({
    title: "Chat — Shipwright Admin",
    extraStyles: `${threadPaneStyles}${chatPageStyles}
  `,
    body: `${renderAdminToolbar(userName, activePath)}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Chat</h1>
    </div>
    ${accountFilterHtml}
    ${agentSelector}
    ${content}
  </div>`,
  });
}

function formatTokenCount(n: number): string {
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}k`;
  }
  return String(n);
}

export interface RenderChatThreadPageOptions {
  stallWarnAfterMs?: number;
  // Push-notification toggle (CFB-4.2). When push is disabled server-side
  // (VAPID not fully configured), pushEnabled is false / vapidPublicKey is
  // absent, renderPushToggle returns "", and the page degrades to exactly the
  // CFB-3.2 page (acceptance criterion 6).
  pushEnabled?: boolean;
  vapidPublicKey?: string;
  /**
   * Cursor for the page of messages older than the loaded (newest) page; a
   * "Load older messages" control is shown when it is set.
   */
  olderMessagesCursor?: string | null;
  /** Server-side search term of the sidebar thread list. */
  threadsQuery?: string;
  /** Paging state of the sidebar thread list. */
  threadsPaging?: ChatThreadListPaging;
}

/**
 * A JS string literal safe inside an inline <script>: `<` is written as
 * \u003c so the value cannot close the element or open an HTML comment.
 */
function scriptString(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/**
 * Renders a thread detail page at /admin/chat/:agentId/threads/:threadId.
 *
 * @param agentId  - agent ID
 * @param thread   - thread object (null = chatClient absent -> degraded mode)
 * @param messages - messages for the thread (null = degraded mode)
 * @param threads  - list of all threads for the sidebar pane (null = not available)
 * @param userName - logged-in user's email for the toolbar
 */
export function renderChatThreadPage(
  agentId: string,
  thread: ChatThread | null,
  messages: ChatMessage[] | null,
  threadsOrUserName: ChatThread[] | null | string,
  userNameArg?: string,
  stats?: ThreadStats | null,
  opts?: RenderChatThreadPageOptions,
): string {
  // The stall-warning threshold is normally the 120s production default, but
  // the e2e suite overrides it to a tiny value (via a query param the route
  // handler forwards here) so the stall-state assertion doesn't need a real
  // two-minute wait. Production behaviour is unaffected.
  const stallWarnAfterMs = opts?.stallWarnAfterMs ?? STALL_WARN_AFTER_MS;
  // Support both 4-arg (threads omitted) and 5-arg call signatures
  const threads: ChatThread[] | null =
    typeof threadsOrUserName === "string" ? null : threadsOrUserName;
  const userName: string =
    typeof threadsOrUserName === "string"
      ? threadsOrUserName
      : (userNameArg ?? "");
  const activePath = "/admin/chat";

  if (thread === null || messages === null) {
    return renderAdminPage({
      title: "Thread - Shipwright Admin",
      body: `${renderAdminToolbar(userName, activePath)}
  <div class="vos-page">
    <div class="page-header">
      <h1 class="page-title">Thread</h1>
    </div>
    <div class="alert alert-error">
      Chat service not configured. Set <code>SHIPWRIGHT_CHAT_SERVICE_URL</code> and
      <code>SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN</code> to enable this feature.
    </div>
  </div>`,
    });
  }

  const threadId = thread.id;
  // rawTitle feeds renderAdminPage(), which HTML-escapes it itself; `title`
  // is the pre-escaped display string used inline in body markup below —
  // keep both to avoid double-escaping the <title> tag.
  const rawTitle = thread.title ?? "Untitled Thread";
  const title = thread.title ? escapeHtml(thread.title) : "Untitled Thread";

  // Track the most recent user message body while iterating so an error
  // reply's Retry button (CFB-2.4) can resend the exact text that triggered
  // it. renderChatMessageBubble is the module-level renderer (hoisted in
  // CFB-2.3) so the same retryBody-aware logic is shared with the
  // messages.json poll route.
  const retryBodies = chatRetryBodies(messages);
  const messageBubbles = messages
    .map((m) =>
      renderChatMessageBubble(m, retryBodies.get(m.id) ?? null, agentId),
    )
    .join("\n");

  // Server-render the live status bubble when a user message has no reply
  // yet — so a full-page reload mid-run shows the elapsed/milestone
  // immediately instead of a 3s-later blank until the first poll ticks in.
  const pendingMsg = newestPendingUserMessage(messages);
  const liveStatusBubble = pendingMsg ? renderLiveStatusBubble(pendingMsg) : "";

  // The page opens on the newest messages; older ones load on demand until
  // the first message is reached (the control is then removed).
  const loadOlder = opts?.olderMessagesCursor
    ? `<div id="load-older" class="chat-load-older" style="text-align:center;margin-bottom:12px"><button type="button" id="load-older-btn" class="btn btn-secondary" data-before="${escapeHtml(opts.olderMessagesCursor)}">Load older messages</button></div>`
    : "";

  const emptyState =
    messages.length === 0
      ? `<div class="empty-state" style="text-align:center;padding:48px 24px;color:var(--vos-text-faint)">No messages in this thread yet. Send a message to get started.</div>`
      : "";

  const safeAgentId = escapeHtml(agentId);
  const safeThreadId = escapeHtml(threadId);

  // Signed-out banner (ASX-1.2): hidden until a 401 from the poll, the upload
  // or the /admin/session.json probe reveals it. A plain link so a tap
  // returns the user to this exact thread after sign-in.
  const signedOutReturnTo = encodeURIComponent(
    `/admin/chat/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`,
  );
  const signedOutBanner = `<a id="signed-out-banner" class="chat-signed-out-banner" href="/admin/login?returnTo=${signedOutReturnTo}" role="alert" style="display:none;padding:10px 14px;margin-bottom:8px;background:var(--vos-warning-bg);color:var(--vos-warning-text);border:1px solid #f59e0b;border-radius:8px;font-size:14px;font-weight:600;text-decoration:none;text-align:center">You're signed out. Tap to sign in.</a>`;

  // Held-upload prompt (ASX-1.3): hidden until the thread loads with a
  // voice note / file that failed on a 401 and is waiting in IndexedDB.
  // Never auto-sent; the user chooses Resend or Discard.
  const heldUploadPrompt = `<div id="held-upload-prompt" class="chat-held-upload" role="status" style="display:none;padding:10px 14px;margin-bottom:8px;background:var(--vos-info-bg);color:var(--vos-info-text);border:1px solid var(--vos-info-border);border-radius:8px;font-size:14px"><span>You have an unsent voice note.</span> <button type="button" id="held-upload-resend" style="margin-left:8px;padding:4px 10px;border-radius:6px;border:1px solid var(--vos-info-text);background:var(--vos-info-text);color:var(--vos-primary-text);cursor:pointer">Resend</button> <button type="button" id="held-upload-discard" style="margin-left:4px;padding:4px 10px;border-radius:6px;border:1px solid var(--vos-info-border);background:var(--vos-surface);color:var(--vos-info-text);cursor:pointer">Discard</button></div>`;

  const renameForm = `
    <form method="POST" action="/admin/chat/${escapeHtml(agentId)}/threads/${escapeHtml(threadId)}/rename" style="margin-top:12px">
      <div class="form-row" style="align-items:center;gap:8px">
        <input type="text" name="title" class="form-input" placeholder="New title…" style="max-width:240px" required>
        <button type="submit" class="btn btn-secondary" style="white-space:nowrap">Rename</button>
      </div>
    </form>`;

  const deleteForm = `
    <form method="POST" action="/admin/chat/${escapeHtml(agentId)}/threads/${escapeHtml(threadId)}/delete" style="margin-top:8px" onsubmit="return confirm('Delete this thread?')">
      <button type="submit" class="btn btn-danger">Delete Thread</button>
    </form>`;

  // Archive / unarchive. The chat service refuses to archive a thread with a
  // queued or working message (it would never be claimed), so the button is
  // disabled while one is pending.
  const isArchived = Boolean(thread.archivedAt);
  const archiveForm = isArchived
    ? `
    <form method="POST" action="/admin/chat/${escapeHtml(agentId)}/threads/${escapeHtml(threadId)}/unarchive" style="margin-top:8px">
      <button type="submit" class="btn btn-secondary">Unarchive Thread</button>
    </form>`
    : `
    <form method="POST" action="/admin/chat/${escapeHtml(agentId)}/threads/${escapeHtml(threadId)}/archive" style="margin-top:8px">
      <button type="submit" class="btn btn-secondary"${pendingMsg ? ' disabled title="Wait for the reply before archiving"' : ""}>Archive Thread</button>
    </form>`;
  const archivedBadge = isArchived
    ? `<div class="chat-thread-archived" style="font-size:12px;color:var(--vos-warning-text);margin-top:4px">Archived. Sending a message brings it back.</div>`
    : "";

  // Collapsed by default so rename/delete controls don't eat vertical space
  // above the fold before any conversation is visible on a short mobile
  // viewport — a plain <details>/<summary> disclosure, no JS required.
  const threadActionsDetails = `
    <details class="chat-thread-actions">
      <summary class="chat-thread-actions-summary">Thread actions</summary>
      ${renameForm}
      ${archiveForm}
      ${deleteForm}
    </details>`;

  // Inline JS for the send/poll/live-progress flow (CFB-2.3).
  //
  // Two layers, per the brief:
  //   Layer 1 — a 1s client-side ticker computing now - createdAt with ZERO
  //     network dependency. A dead agent, dead chat service or offline laptop
  //     still ticks; that is the actual "never go silent" guarantee.
  //   Layer 2 — milestone text refreshed off the messages.json poll, adaptive
  //     2s while pending / 10s idle. The milestone is content, not the
  //     guarantee.
  //
  // The live status bubble (${LIVE_STATUS_BUBBLE_ID}) is a single element the
  // server may have rendered (mid-run reload) or the client creates on send.
  // Its data-created-at drives the ticker; data-progress-seq drives skew-free
  // stall detection (compare poll counts since progressSeq last changed, never
  // wall clocks).
  const inlineScript = `
<script>
(function() {
  var form = document.getElementById('send-form');
  var input = document.getElementById('message-input');
  var sendBtn = document.getElementById('send-btn');
  var attachBtn = document.getElementById('attach-btn');
  var fileInput = document.getElementById('file-input');
  var fileName = document.getElementById('file-name');
  var micBtn = document.getElementById('mic-btn');
  var container = document.getElementById('messages-container');
  var agentId = ${scriptString(agentId)};
  var threadId = ${scriptString(thread.id)};
  var sessionUrl = '/admin/session.json';
  var signedOutBanner = document.getElementById('signed-out-banner');
  var draftKey = 'chat-draft:' + agentId + ':' + threadId;
  var signedOut = false;
  var pendingUserBubble = null;
  var messagesJsonUrl = '/admin/chat/' + encodeURIComponent(agentId) + '/threads/' + encodeURIComponent(threadId) + '/messages.json';
  var uploadUrl = '/admin/chat/' + encodeURIComponent(agentId) + '/threads/' + encodeURIComponent(threadId) + '/messages/upload';

  // errorKind → label, generated from the server's single source of truth so
  // the two copies cannot drift.
  var ERROR_KIND_LABELS = ${JSON.stringify(ERROR_KIND_LABELS)};
  var DEFAULT_ERROR_LABEL = ${JSON.stringify(DEFAULT_ERROR_LABEL)};
  function errorKindLabel(kind) {
    return ERROR_KIND_LABELS[kind] || DEFAULT_ERROR_LABEL;
  }

  // Milestone labels, likewise serialized from lib/progress-phases.ts.
  var PROGRESS_LABELS = ${JSON.stringify(PROGRESS_LABELS)};

  // Per-message status of each unanswered user message, mirroring the
  // server's chatMessageStatusLabel() / renderChatMessageStatus().
  var STATUS_LABELS = ${JSON.stringify(CHAT_MESSAGE_STATUS_LABELS)};
  var STATUS_CLASS = ${JSON.stringify(CHAT_MESSAGE_STATUS_CLASS)};

  // Stall-warning threshold — 120s in prod; e2e overrides to a tiny value.
  var STALL_WARN_AFTER_MS = ${stallWarnAfterMs};
  // Hard ceiling: 65min, mirrors Shipwright's DEFAULT_CLAIM_TTL_MS
  // (1hr DEFAULT_CLAUDE_TIMEOUT_MS + 5min CLAIM_TTL_BUFFER_MS). Only hard stop.
  var ABSOLUTE_MAX_MS = ${ABSOLUTE_MAX_MS};

  var LIVE_STATUS_BUBBLE_ID = ${JSON.stringify(LIVE_STATUS_BUBBLE_ID)};
  var LIVE_STATUS_ELAPSED_ID = ${JSON.stringify(LIVE_STATUS_ELAPSED_ID)};
  var LIVE_STATUS_MILESTONE_ID = ${JSON.stringify(LIVE_STATUS_MILESTONE_ID)};
  var STALL_INDICATOR_CLASS = ${JSON.stringify(STALL_INDICATOR_CLASS)};
  var ASSISTANT_ROLE_CLASS = '${CHAT_BUBBLE_CLASS} ${chatBubbleRoleClass("assistant")}';

  // Poll cadence.
  var POLL_PENDING_MS = 2000; // adaptive fast poll while a reply is pending
  var POLL_IDLE_MS = 10000;   // slow idle poll for agent-initiated messages

  // Rendered-message dedupe: every server bubble carries data-message-id;
  // seed the set from what's already in the DOM so polls never double-render.
  var renderedIds = {};
  Array.prototype.forEach.call(
    container.querySelectorAll('[data-message-id]'),
    function(el) { renderedIds[el.getAttribute('data-message-id')] = true; }
  );

  var pollTimer = null;
  var tickerTimer = null;
  // Skew-free stall tracking: remember the progressSeq we last saw and the
  // wall-clock ms at which it last CHANGED (client clock only — never compared
  // against server timestamps).
  var lastProgressSeq = null;
  var lastProgressChangeMs = null;

  function escHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Optimistic user bubble (pre-round-trip; body is plain text, so no markdown
  // — matches the server's white-space:pre-wrap user rendering). Assistant and
  // reloaded bubbles are NEVER built here: they come from server bubbleHtml.
  // \`file\` (VM-3.1) may be a picked file OR a mic-recorded Blob/File — for
  // an audio file this renders an inline <audio> player immediately, using a
  // local object URL (no round-trip needed to preview what was just
  // recorded); everything else still gets the plain filename badge.
  function addUserBubble(body, file) {
    var color = 'var(--vos-brand)';
    var attachmentHtml = '';
    if (file) {
      if (file.type && file.type.indexOf('audio/') === 0) {
        attachmentHtml = '<audio controls style="display:block;margin-top:8px;max-width:100%" src="' + URL.createObjectURL(file) + '"></audio>';
      } else {
        attachmentHtml = '<div style="display:inline-block;margin-top:8px;padding:3px 8px;background:var(--vos-border);color:var(--vos-text-body);border-radius:6px;font-size:12px">📎 ' + escHtml(file.name) + '</div>';
      }
    }
    var bubble = document.createElement('div');
    bubble.className = '${CHAT_BUBBLE_CLASS} ${CHAT_BUBBLE_CLASS}--user';
    bubble.innerHTML = '<div class="${CHAT_BUBBLE_INNER_CLASS}">'
      + '<div style="font-size:11px;font-weight:600;color:' + color + ';margin-bottom:4px;text-transform:uppercase;letter-spacing:0.05em">user</div>'
      + '<div style="font-size:14px;white-space:pre-wrap;color:' + color + '">' + escHtml(body) + '</div>'
      + attachmentHtml
      + '</div>';
    insertBeforeLiveStatus(bubble);
    container.scrollTop = container.scrollHeight;
    return bubble;
  }

  // Insert a bubble before the live-status bubble (so status stays at the
  // bottom) or append if there's no live-status bubble.
  function insertBeforeLiveStatus(node) {
    var live = document.getElementById(LIVE_STATUS_BUBBLE_ID);
    if (live) container.insertBefore(node, live);
    else container.appendChild(node);
  }

  // Insert a server-rendered bubbleHtml string, deduped by id.
  function renderServerBubble(m) {
    if (!m || !m.id || renderedIds[m.id]) return false;
    renderedIds[m.id] = true;
    if (!m.bubbleHtml) return false;
    var tpl = document.createElement('template');
    tpl.innerHTML = m.bubbleHtml.trim();
    var node = tpl.content.firstChild;
    if (node) insertBeforeLiveStatus(node);
    return true;
  }

  function pendingStatusLabel(m) {
    if (m.cancelRequestedAt) return STATUS_LABELS.cancelling;
    if (m.claimedBy || m.claimed) {
      return (m.progressPhase && PROGRESS_LABELS[m.progressPhase]) || STATUS_LABELS.working;
    }
    return STATUS_LABELS.waiting;
  }

  function findBubble(id) {
    var bubbles = container.querySelectorAll('[data-message-id]');
    for (var i = 0; i < bubbles.length; i++) {
      if (bubbles[i].getAttribute('data-message-id') === id) return bubbles[i];
    }
    return null;
  }

  // Keep one user message's own status in sync with the poll: shown (and
  // relabelled) while it is unanswered, removed once its reply landed.
  function syncMessageStatus(m) {
    if (!m || m.role !== 'user' || !m.id) return;
    var bubble = findBubble(m.id);
    if (!bubble) return;
    var status = bubble.querySelector('.' + STATUS_CLASS);
    if (m.repliedAt) {
      if (status && status.parentNode) status.parentNode.removeChild(status);
      return;
    }
    if (!status) {
      var inner = bubble.querySelector('.${CHAT_BUBBLE_INNER_CLASS}');
      if (!inner) return;
      status = document.createElement('div');
      status.className = STATUS_CLASS;
      status.setAttribute('data-status-for', m.id);
      status.setAttribute('role', 'status');
      status.style.cssText = 'font-size:11px;color:var(--vos-text-muted);font-style:italic;margin-top:4px';
      inner.appendChild(status);
    }
    status.textContent = pendingStatusLabel(m);
  }

  // True when the user is within ~80px of the bottom, i.e. hasn't scrolled up
  // to read history. Polls only auto-scroll in that case.
  function isNearBottom() {
    return container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  }

  // Ensure the live status bubble exists (creating it on the client when the
  // user just sent a message and the server hasn't rendered one). Scrolls to
  // the bottom unless noScroll is true (poll with the user scrolled up).
  function ensureLiveStatusBubble(createdAtMs, noScroll) {
    var live = document.getElementById(LIVE_STATUS_BUBBLE_ID);
    if (live) return live;
    live = document.createElement('div');
    live.id = LIVE_STATUS_BUBBLE_ID;
    live.className = ASSISTANT_ROLE_CLASS;
    live.setAttribute('data-created-at', String(createdAtMs));
    live.setAttribute('data-progress-seq', '0');
    live.innerHTML = '<div class="${CHAT_BUBBLE_INNER_CLASS}">'
      + '<div style="font-size:14px;color:var(--vos-success-text);font-style:italic">'
      + '<span id="' + LIVE_STATUS_MILESTONE_ID + '"></span> '
      + '<span id="' + LIVE_STATUS_ELAPSED_ID + '">working… (0s)</span>'
      + '</div></div>';
    container.appendChild(live);
    if (!noScroll) container.scrollTop = container.scrollHeight;
    return live;
  }

  function removeLiveStatusBubble() {
    var live = document.getElementById(LIVE_STATUS_BUBBLE_ID);
    if (live && live.parentNode) live.parentNode.removeChild(live);
    lastProgressSeq = null;
    lastProgressChangeMs = null;
  }

  // Layer 1: the ZERO-network ticker. Runs every 1s off the live bubble's
  // data-created-at. Also applies the stall class when progressSeq has been
  // frozen past STALL_WARN_AFTER_MS, and hard-stops at ABSOLUTE_MAX_MS.
  function tick() {
    var live = document.getElementById(LIVE_STATUS_BUBBLE_ID);
    if (!live) return;
    var createdAtMs = Number(live.getAttribute('data-created-at')) || Date.now();
    var elapsedMs = Date.now() - createdAtMs;
    var elapsedSec = Math.max(0, Math.round(elapsedMs / 1000));
    var elapsedEl = document.getElementById(LIVE_STATUS_ELAPSED_ID);
    if (elapsedEl) elapsedEl.textContent = 'working… (' + elapsedSec + 's)';

    // Stall detection is time-since-progressSeq-last-changed, on the client
    // clock only. Seed the change time on first sight.
    if (lastProgressChangeMs === null) lastProgressChangeMs = Date.now();
    var stalledFor = Date.now() - lastProgressChangeMs;
    if (stalledFor >= STALL_WARN_AFTER_MS) {
      live.classList.add(STALL_INDICATOR_CLASS);
    } else {
      live.classList.remove(STALL_INDICATOR_CLASS);
    }

    if (elapsedMs >= ABSOLUTE_MAX_MS) {
      // Only hard stop: replace the live bubble with a terminal error and
      // stop everything.
      stopAll();
      removeLiveStatusBubble();
      var errBubble = document.createElement('div');
      errBubble.className = ASSISTANT_ROLE_CLASS;
      errBubble.innerHTML = '<div class="${CHAT_BUBBLE_INNER_CLASS}">'
        + '<div style="margin-top:0;padding:4px 8px;background:var(--vos-danger-bg);color:var(--vos-danger-text);border-radius:4px;font-size:12px;font-weight:600">Request timed out. Please try again.</div>'
        + '</div>';
      container.appendChild(errBubble);
      enableSend();
    }
  }

  function startTicker() {
    if (tickerTimer) return;
    tick();
    tickerTimer = setInterval(tick, 1000);
  }

  function updateMilestone(phase) {
    var el = document.getElementById(LIVE_STATUS_MILESTONE_ID);
    if (!el) return;
    el.textContent = phase && PROGRESS_LABELS[phase] ? PROGRESS_LABELS[phase] : '';
  }

  function stopPolling() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }
  function stopTicker() {
    if (tickerTimer) { clearInterval(tickerTimer); tickerTimer = null; }
  }
  function stopAll() { stopPolling(); stopTicker(); }

  function enableSend() {
    if (signedOut) return;
    sendBtn.disabled = false;
    sendBtn.textContent = 'Send';
    if (micBtn) micBtn.disabled = false;
  }

  // Draft persistence (ASX-1.2): unsent text survives a sign-in round trip.
  // localStorage can throw (private mode, quota), so every access is guarded.
  function saveDraft(text) {
    try {
      if (text) localStorage.setItem(draftKey, text);
      else localStorage.removeItem(draftKey);
    } catch (e) {}
  }
  function loadDraft() {
    try { return localStorage.getItem(draftKey) || ''; } catch (e) { return ''; }
  }
  function clearDraft() { saveDraft(''); }

  // Signed-out state (ASX-1.2): a 401 from the poll, the upload or the
  // session probe. Shows the banner, halts the poll loop and live ticker,
  // drops the pending bubble and disables send/mic. Idempotent.
  function showSignedOut() {
    signedOut = true;
    stopAll();
    removeLiveStatusBubble();
    if (pendingUserBubble && pendingUserBubble.parentNode) {
      pendingUserBubble.parentNode.removeChild(pendingUserBubble);
    }
    pendingUserBubble = null;
    saveDraft(input.value.trim());
    sendBtn.disabled = true;
    if (micBtn) micBtn.disabled = true;
    if (signedOutBanner) signedOutBanner.style.display = 'block';
    hideHeldPrompt();
  }

  // Held uploads (ASX-1.3): a voice note / file whose upload hit a 401 is
  // kept in IndexedDB, keyed by agent+thread (one record per thread, the most
  // recent wins). Every call is wrapped so a missing or failing IndexedDB
  // (private mode, quota) silently degrades to the plain signed-out banner.
  var HELD_DB = 'chat-held-uploads';
  var HELD_STORE = 'held-uploads';
  var heldKey = agentId + ':' + threadId;
  var heldPrompt = document.getElementById('held-upload-prompt');
  function openHeldDb(cb) {
    try {
      if (!window.indexedDB) { cb(null); return; }
      var req = indexedDB.open(HELD_DB, 1);
      req.onupgradeneeded = function() {
        try { req.result.createObjectStore(HELD_STORE); } catch (e) {}
      };
      req.onsuccess = function() { cb(req.result); };
      req.onerror = function() { cb(null); };
      req.onblocked = function() { cb(null); };
    } catch (e) { cb(null); }
  }
  function heldOp(mode, run, done) {
    openHeldDb(function(db) {
      if (!db) { done(null); return; }
      var result = null;
      try {
        var tx = db.transaction(HELD_STORE, mode);
        var req = run(tx.objectStore(HELD_STORE));
        if (req) req.onsuccess = function() { result = req.result; };
        tx.oncomplete = function() { try { db.close(); } catch (e) {} done(result); };
        tx.onerror = tx.onabort = function() { try { db.close(); } catch (e) {} done(null); };
      } catch (e) {
        try { db.close(); } catch (e2) {}
        done(null);
      }
    });
  }
  function holdUpload(file, then) {
    var called = false;
    function finish() { if (!called) { called = true; if (then) then(); } }
    try {
      heldOp('readwrite', function(store) {
        return store.put({ file: file, name: file.name, type: file.type, savedAt: Date.now() }, heldKey);
      }, finish);
    } catch (e) { finish(); }
  }
  function loadHeld(cb) {
    try {
      heldOp('readonly', function(store) { return store.get(heldKey); }, function(rec) {
        try { cb(rec && rec.file ? rec : null); } catch (e) {}
      });
    } catch (e) { cb(null); }
  }
  function deleteHeld(then) {
    var called = false;
    function finish() { if (!called) { called = true; if (then) then(); } }
    try {
      heldOp('readwrite', function(store) { return store.delete(heldKey); }, finish);
    } catch (e) { finish(); }
  }
  function hideHeldPrompt() {
    if (heldPrompt) heldPrompt.style.display = 'none';
  }
  function showHeldPromptIfAny() {
    if (signedOut || !heldPrompt) return;
    loadHeld(function(rec) {
      if (rec && !signedOut) heldPrompt.style.display = 'block';
    });
  }

  // Cheap probe so an app left open learns it is signed out as soon as the
  // user comes back, before they record or send anything. Network errors are
  // ignored — only an explicit 401 means signed out.
  function checkSession() {
    if (signedOut) return;
    fetch(sessionUrl, { headers: { 'Accept': 'application/json' }, credentials: 'same-origin' })
      .then(function(r) { if (r.status === 401) showSignedOut(); })
      .catch(function() {});
  }
  document.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'visible') checkSession();
  });
  window.addEventListener('focus', checkSession);
  window.addEventListener('pageshow', checkSession);

  // Adaptive poll: fast while a reply is pending, slow while idle (so
  // agent-initiated messages still appear without a reload).
  function schedulePoll(delay) {
    stopPolling();
    pollTimer = setTimeout(poll, delay);
  }

  // messages.json response → parsed body, or null after a 401 (signed out).
  function jsonOrSignedOut(r) {
    if (r.status === 401) {
      showSignedOut();
      return null;
    }
    return r.json();
  }

  function poll() {
    fetch(messagesJsonUrl, { headers: { 'Accept': 'application/json' } })
      .then(jsonOrSignedOut)
      .then(function(data) {
        if (!data || signedOut) return;
        var msgs = data.messages || [];

        // Capture before rendering new bubbles grows scrollHeight.
        var stickToBottom = isNearBottom();

        // Render every new (un-rendered) message from the server, in order —
        // fixes "only the last reply appears" and "agent-initiated messages
        // need a reload". Assistant/user/system all go through server
        // bubbleHtml, which already includes any Retry button (CFB-2.4) since
        // the server computes retryBody per-message; wire up any new buttons
        // after insertion (see wireRetryButtons below).
        for (var i = 0; i < msgs.length; i++) {
          renderServerBubble(msgs[i]);
          syncMessageStatus(msgs[i]);
        }
        wireRetryButtons();

        // A reply is still pending while any user message is unanswered; the
        // live status bubble follows the newest one (not just the last
        // message — a reply to an older message can land below a newer one).
        var pending = null;
        for (var j = msgs.length - 1; j >= 0; j--) {
          if (msgs[j].role === 'user' && !msgs[j].repliedAt) { pending = msgs[j]; break; }
        }

        if (pending) {
          // Keep the live status bubble present and in sync.
          var createdAtMs = pending.createdAt ? new Date(pending.createdAt).getTime() : Date.now();
          var live = ensureLiveStatusBubble(createdAtMs, !stickToBottom);
          live.setAttribute('data-created-at', String(createdAtMs));
          startTicker();
          updateMilestone(pending.progressPhase);

          // Skew-free stall tracking: reset the change clock only when
          // progressSeq actually advances.
          var seq = typeof pending.progressSeq === 'number' ? pending.progressSeq : 0;
          if (lastProgressSeq === null || seq !== lastProgressSeq) {
            lastProgressSeq = seq;
            lastProgressChangeMs = Date.now();
          }
          live.setAttribute('data-progress-seq', String(seq));

          if (stickToBottom) container.scrollTop = container.scrollHeight;
          schedulePoll(POLL_PENDING_MS);
        } else {
          // No reply pending: reply landed (or nothing in flight). Tear down
          // the live status bubble and re-enable send, then keep a slow idle
          // poll running so agent-initiated messages still show up live.
          removeLiveStatusBubble();
          stopTicker();
          enableSend();
          if (stickToBottom) container.scrollTop = container.scrollHeight;
          schedulePoll(POLL_IDLE_MS);
        }
      })
      .catch(function() {
        // Network error — Layer 1 ticker keeps going untouched; just retry the
        // poll on the pending cadence.
        if (signedOut) return;
        schedulePoll(POLL_PENDING_MS);
      });
  }

  // Attach-file button opens the hidden file input; show the chosen name.
  if (attachBtn && fileInput) {
    attachBtn.addEventListener('click', function() {
      fileInput.click();
    });
    fileInput.addEventListener('change', function() {
      var f = fileInput.files && fileInput.files[0];
      fileName.textContent = f ? ('📎 ' + f.name) : '';
    });
  }

  // Mic-record button (VM-3.1): records via MediaRecorder and submits the
  // resulting Blob through the SAME sendText()/upload flow as a picked file
  // — no separate endpoint. Click once to start, click again (or the button
  // relabels to a stop icon) to stop and send. Candidate MIME types are
  // ordered by preference; attachment-validation.ts's allowlist accepts all
  // three so whichever the browser actually supports still uploads cleanly.
  var MIC_MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg', 'audio/mp4'];
  var mediaRecorder = null;
  var micStream = null;
  var recordedChunks = [];

  function micSupported() {
    return !!(window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function stopMicStream() {
    if (micStream) {
      micStream.getTracks().forEach(function(t) { t.stop(); });
      micStream = null;
    }
  }

  function setMicRecordingUI(recording) {
    if (!micBtn) return;
    micBtn.textContent = recording ? '⏹' : '🎤';
    micBtn.classList.toggle('chat-mic-recording', recording);
    micBtn.setAttribute('aria-label', recording ? 'Stop recording' : 'Record a voice message');
  }

  if (micBtn) {
    if (!micSupported()) {
      // Graceful degradation: no MediaRecorder/getUserMedia in this browser
      // (or non-HTTPS context) — hide the button rather than offer a dead
      // control.
      micBtn.style.display = 'none';
    } else {
      micBtn.addEventListener('click', function() {
        if (mediaRecorder && mediaRecorder.state === 'recording') {
          mediaRecorder.stop();
          return;
        }
        navigator.mediaDevices.getUserMedia({ audio: true }).then(function(stream) {
          micStream = stream;
          recordedChunks = [];
          var mimeType = '';
          for (var i = 0; i < MIC_MIME_CANDIDATES.length; i++) {
            if (window.MediaRecorder.isTypeSupported && window.MediaRecorder.isTypeSupported(MIC_MIME_CANDIDATES[i])) {
              mimeType = MIC_MIME_CANDIDATES[i];
              break;
            }
          }
          try {
            mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType: mimeType }) : new MediaRecorder(stream);
          } catch (e) {
            stopMicStream();
            return;
          }
          mediaRecorder.addEventListener('dataavailable', function(e) {
            if (e.data && e.data.size > 0) recordedChunks.push(e.data);
          });
          mediaRecorder.addEventListener('stop', function() {
            stopMicStream();
            setMicRecordingUI(false);
            var rawType = mediaRecorder.mimeType || mimeType || 'audio/webm';
            // Chromium reports audio-only recordings as video/webm; normalize so
            // the File is never non-audio/*.
            var blobType = rawType.indexOf('audio/') === 0 ? rawType : rawType.replace(/^[^;/]*/, 'audio');
            var blob = new Blob(recordedChunks, { type: blobType });
            recordedChunks = [];
            if (blob.size === 0) return;
            var ext = blobType.indexOf('ogg') !== -1 ? 'ogg' : blobType.indexOf('mp4') !== -1 ? 'm4a' : 'webm';
            var file = new File([blob], 'recording-' + Date.now() + '.' + ext, { type: blobType });
            sendText('', file);
          });
          mediaRecorder.start();
          setMicRecordingUI(true);
        }).catch(function() {
          // Permission denied, no mic, or blocked context — no-op; the
          // button simply stays in its idle state.
        });
      });
    }
  }

  function clearFile() {
    if (fileInput) fileInput.value = '';
    if (fileName) fileName.textContent = '';
  }

  function sendText(text, file) {
    if (!text && !file) return;

    // Disable send button (and mic — no recording mid-send)
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending…';
    if (micBtn) micBtn.disabled = true;

    // Build multipart body before clearing the inputs
    var fd = new FormData();
    fd.append('body', text);
    if (file) fd.append('file', file);

    // Add user bubble optimistically (with attachment preview if present).
    pendingUserBubble = addUserBubble(text, file);

    // Show the live status bubble + start the ticker immediately — Layer 1
    // begins ticking with zero network dependency.
    ensureLiveStatusBubble(Date.now());
    lastProgressSeq = null;
    lastProgressChangeMs = Date.now();
    startTicker();

    // POST multipart to the upload endpoint
    fetch(uploadUrl, {
      method: 'POST',
      headers: { 'Accept': 'application/json' },
      body: fd
    }).then(function(r) {
      if (r.status === 401) {
        // Keep the unsent text so it survives the sign-in round trip.
        if (text) input.value = text;
        if (file) holdUpload(file, showSignedOut);
        else showSignedOut();
        return;
      }
      if (!r.ok) {
        return r.json().then(function(data) {
          stopAll();
          removeLiveStatusBubble();
          var errBubble = document.createElement('div');
          errBubble.className = ASSISTANT_ROLE_CLASS;
          errBubble.innerHTML = '<div class="${CHAT_BUBBLE_INNER_CLASS}">'
            + '<div style="margin-top:0;padding:4px 8px;background:var(--vos-danger-bg);color:var(--vos-danger-text);border-radius:4px;font-size:12px;font-weight:600">' + escHtml((data && data.error) || 'Upload failed.') + '</div>'
            + '</div>';
          container.appendChild(errBubble);
          enableSend();
        });
      } else {
        // Success: parse response and seed renderedIds to prevent duplicate rendering
        return r.json().then(function(data) {
          if (data && data.message && data.message.id) {
            renderedIds[data.message.id] = true;
            // Lets the poll attach and clear this message's own status.
            if (pendingUserBubble) pendingUserBubble.setAttribute('data-message-id', data.message.id);
          }
          pendingUserBubble = null;
          clearDraft();
        });
      }
    }).catch(function() {
      // POST failed — Layer 1 ticker keeps going; poll loop still starts.
      // Keep the text as a draft in case the user reloads.
      if (text) saveDraft(text);
    });

    // Start the fast poll loop.
    schedulePoll(POLL_PENDING_MS);
  }

  form.addEventListener('submit', function(e) {
    e.preventDefault();
    var text = input.value.trim();
    var file = fileInput && fileInput.files && fileInput.files[0];
    if (signedOut || (!text && !file)) return;
    // Persist before clearing so a failed send never loses the text.
    saveDraft(text);
    input.value = '';
    clearFile();
    sendText(text, file);
  });

  input.addEventListener('input', function() { saveDraft(input.value.trim()); });

  // Held-upload prompt actions (ASX-1.3). Resend goes through sendText; the
  // record is deleted first so a repeat 401 simply re-holds it.
  var heldResendBtn = document.getElementById('held-upload-resend');
  var heldDiscardBtn = document.getElementById('held-upload-discard');
  if (heldResendBtn) heldResendBtn.addEventListener('click', function() {
    if (signedOut) return;
    loadHeld(function(rec) {
      hideHeldPrompt();
      if (!rec) return;
      deleteHeld(function() { sendText('', rec.file); });
    });
  });
  if (heldDiscardBtn) heldDiscardBtn.addEventListener('click', function() {
    hideHeldPrompt();
    deleteHeld();
  });
  showHeldPromptIfAny();
  var restoredDraft = loadDraft();
  if (restoredDraft && !input.value) input.value = restoredDraft;

  // Retry buttons (CFB-2.4) resend the exact user message body that
  // triggered the errored/cancelled/incomplete/stalled reply — rendered
  // server-side as a data attribute on each button (see
  // renderChatMessageBubble). Buttons can arrive either on initial page load
  // or later via renderServerBubble during a poll (which dedupes by
  // data-message-id, so a given button is only ever inserted into the DOM
  // once); re-running this after every render pass is therefore safe and
  // never double-wires a button.
  function wireRetryButtons() {
    document.querySelectorAll('.chat-retry-btn').forEach(function(btn) {
      if (btn.dataset.wired) return;
      btn.dataset.wired = '1';
      btn.addEventListener('click', function() {
        if (btn.disabled) return;
        var body = btn.getAttribute('data-retry-body');
        if (!body) return;
        btn.disabled = true;
        sendText(body, null);
      });
    });
  }
  wireRetryButtons();

  // Load older messages (newest page first): fetch the page before the
  // oldest loaded message and insert it above, keeping the reader's place.
  // The control disappears once the first message is loaded.
  var loadOlderWrap = document.getElementById('load-older');
  var loadOlderBtn = document.getElementById('load-older-btn');
  function loadOlder() {
    var before = loadOlderBtn.getAttribute('data-before');
    if (!before || loadOlderBtn.disabled) return;
    loadOlderBtn.disabled = true;
    fetch(messagesJsonUrl + '?before=' + encodeURIComponent(before), { headers: { 'Accept': 'application/json' } })
      .then(jsonOrSignedOut)
      .then(function(data) {
        if (!data) return;
        var msgs = data.messages || [];
        var anchor = loadOlderWrap.nextSibling;
        var prevHeight = container.scrollHeight;
        var prevTop = container.scrollTop;
        for (var i = 0; i < msgs.length; i++) {
          var m = msgs[i];
          if (!m || !m.id || renderedIds[m.id] || !m.bubbleHtml) continue;
          renderedIds[m.id] = true;
          var tpl = document.createElement('template');
          tpl.innerHTML = m.bubbleHtml.trim();
          var node = tpl.content.firstChild;
          if (node) container.insertBefore(node, anchor);
        }
        wireRetryButtons();
        container.scrollTop = prevTop + (container.scrollHeight - prevHeight);
        if (data.nextCursor) {
          loadOlderBtn.setAttribute('data-before', data.nextCursor);
          loadOlderBtn.disabled = false;
        } else if (loadOlderWrap.parentNode) {
          loadOlderWrap.parentNode.removeChild(loadOlderWrap);
        }
      })
      .catch(function() { loadOlderBtn.disabled = false; });
  }
  if (loadOlderWrap && loadOlderBtn) loadOlderBtn.addEventListener('click', loadOlder);

  // On load: if the server rendered a live status bubble (mid-run reload),
  // start the ticker immediately and begin polling on the pending cadence.
  // Otherwise begin a slow idle poll so agent-initiated messages appear live.
  var serverLive = document.getElementById(LIVE_STATUS_BUBBLE_ID);
  if (serverLive) {
    var seedSeq = Number(serverLive.getAttribute('data-progress-seq'));
    lastProgressSeq = isNaN(seedSeq) ? 0 : seedSeq;
    lastProgressChangeMs = Date.now();
    startTicker();
    schedulePoll(POLL_PENDING_MS);
  } else {
    schedulePoll(POLL_IDLE_MS);
  }

  // Scroll to bottom on load
  container.scrollTop = container.scrollHeight;
})();
</script>`;

  // Voice reply control (COS-63.1). Standalone block: media events don't
  // bubble, so listen in the capture phase on document — that also covers
  // bubbles inserted later by polling with no per-node wiring.
  const voiceScript = `
<script>
(function() {
  function fmt(t) {
    if (!isFinite(t) || t < 0) t = 0;
    var m = Math.floor(t / 60), s = Math.floor(t % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  function root(el) { return el && el.closest ? el.closest('[data-voice]') : null; }
  function paint(audio) {
    var box = root(audio);
    if (!box) return;
    var dur = audio.duration, cur = audio.currentTime || 0;
    box.querySelector('.chat-voice-time').textContent = fmt(cur) + ' / ' + fmt(dur);
    box.querySelector('.chat-voice-bar').style.width = (isFinite(dur) && dur > 0 ? Math.min(100, cur / dur * 100) : 0) + '%';
  }
  function setPlaying(audio, playing) {
    var box = root(audio);
    if (!box) return;
    var btn = box.querySelector('.chat-voice-play');
    btn.innerHTML = playing ? '&#10074;&#10074;' : '&#9654;';
    btn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  }
  function showError(audio) {
    var box = root(audio);
    if (!box) return;
    box.querySelector('.chat-voice-play').hidden = true;
    box.querySelector('.chat-voice-meta').hidden = true;
    box.querySelector('.chat-voice-error').hidden = false;
  }
  ['timeupdate', 'loadedmetadata', 'durationchange'].forEach(function(ev) {
    document.addEventListener(ev, function(e) { if (e.target.tagName === 'AUDIO') paint(e.target); }, true);
  });
  document.addEventListener('play', function(e) { if (e.target.tagName === 'AUDIO') setPlaying(e.target, true); }, true);
  document.addEventListener('pause', function(e) { if (e.target.tagName === 'AUDIO') setPlaying(e.target, false); }, true);
  document.addEventListener('ended', function(e) {
    if (e.target.tagName !== 'AUDIO') return;
    setPlaying(e.target, false);
    paint(e.target);
  }, true);
  document.addEventListener('error', function(e) { if (e.target.tagName === 'AUDIO' && root(e.target)) showError(e.target); }, true);
  document.addEventListener('click', function(e) {
    var btn = e.target.closest ? e.target.closest('.chat-voice-play') : null;
    var box = root(btn);
    if (!box) return;
    var audio = box.querySelector('audio');
    if (!audio) return;
    if (!audio.paused) { audio.pause(); return; }
    var others = document.querySelectorAll('[data-voice] audio');
    for (var i = 0; i < others.length; i++) if (others[i] !== audio) others[i].pause();
    var p;
    try { p = audio.play(); } catch (err) { showError(audio); return; }
    if (p && p.catch) p.catch(function() { if (audio.error) showError(audio); });
  });
})();
</script>`;

  // Standalone drawer + keyboard-inset script (CFB-3.2). Deliberately emitted
  // as its OWN <script> block — NOT inside the progress IIFE above — so the two
  // concerns don't fight the ongoing live-progress rewrite. Three tiny jobs:
  //   1. visualViewport → --kb-inset: on iOS the on-screen keyboard shrinks the
  //      VISUAL viewport but leaves the LAYOUT viewport (and dvh) alone, sliding
  //      the sticky composer under the keyboard. Setting --kb-inset to the
  //      occluded height lets CSS pad the composer back into view. Guarded by
  //      `if (!vv) return` — no speculative fallback for browsers without it.
  //   2. aria-expanded sync on the hamburger, mirroring the toolbar idiom.
  //   3. Escape closes the drawer (a bare checkbox can't listen for keys).
  const drawerScript = `
<script>
(function() {
  var vv = window.visualViewport;
  if (!vv) return;
  var root = document.documentElement;
  function updateKbInset() {
    // Occluded height = layout viewport height minus the visual viewport
    // height (plus its offset). Clamp to >= 0. On Android where dvh already
    // shrinks the layout this stays ~0, which is correct.
    var occluded = window.innerHeight - vv.height - vv.offsetTop;
    root.style.setProperty('--kb-inset', (occluded > 0 ? occluded : 0) + 'px');
  }
  vv.addEventListener('resize', updateKbInset);
  vv.addEventListener('scroll', updateKbInset);
  updateKbInset();
})();
(function() {
  var toggle = document.getElementById('chat-drawer-toggle');
  if (!toggle) return;
  var burger = document.querySelector('.chat-drawer-hamburger');
  function syncAria() {
    if (burger) burger.setAttribute('aria-expanded', toggle.checked ? 'true' : 'false');
  }
  toggle.addEventListener('change', syncAria);
  document.addEventListener('keydown', function(e) {
    if ((e.key === 'Escape' || e.key === 'Esc') && toggle.checked) {
      toggle.checked = false;
      syncAria();
    }
  });
})();
</script>`;

  // Thread list sidebar pane
  // NOTE: no inline font-size here — an inline style would beat the
  // .form-input mobile @media override by specificity and reintroduce the
  // iOS Safari zoom-on-focus defect. Sizing is handled entirely via the
  // .chat-sidebar-new-thread-input class below.
  const newThreadForm = `
    <form method="POST" action="/admin/chat/${escapeHtml(agentId)}/threads" style="margin-bottom:12px">
      <div class="form-row" style="gap:6px">
        <input type="text" name="title" class="form-input chat-sidebar-new-thread-input" placeholder="New thread title…">
        <button type="submit" class="btn btn-primary" style="white-space:nowrap;padding:6px 10px">New Thread</button>
      </div>
    </form>`;

  // Server-side search over all of the agent's threads; submits back to this
  // thread page so the conversation stays open while the list narrows.
  const threadPageHref = `/admin/chat/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(threadId)}`;
  const sidebarSearchForm = `
    <form method="GET" action="${escapeHtml(threadPageHref)}" class="chat-sidebar-search" style="margin-bottom:12px">
      <div class="form-row" style="gap:6px">
        <input type="text" name="q" class="form-input chat-sidebar-new-thread-input" placeholder="Search threads…" value="${escapeHtml(opts?.threadsQuery ?? "")}">
        <button type="submit" class="btn btn-secondary" style="white-space:nowrap;padding:6px 10px">Search</button>
      </div>
    </form>`;

  const threadLinks = threads
    ? threads.length === 0
      ? `<div class="empty-state" style="padding:12px">No threads.</div>`
      : threads
          .map((t) => {
            const tTitle = escapeHtml(t.title ?? "Untitled");
            const isActive = t.id === threadId;
            return `<a href="/admin/chat/${escapeHtml(agentId)}/threads/${escapeHtml(t.id)}" class="thread-pane-link${isActive ? " active" : ""}">${tTitle}${renderThreadLinkMeta(t)}</a>`;
          })
          .join("\n")
    : "";

  const sidebar =
    threads !== null
      ? `<div id="chat-thread-sidebar-panel" class="card chat-thread-sidebar" style="min-width:220px;max-width:280px;flex-shrink:0">
          <div class="card-title">Threads</div>
          ${newThreadForm}
          ${sidebarSearchForm}
          <div class="thread-pane-list">
            ${threadLinks}
          </div>
          ${renderThreadListPager(threadPageHref, opts?.threadsQuery, opts?.threadsPaging)}
        </div>`
      : "";

  // Drawer chrome (CFB-3.2). Only render the CSS-only toggle + scrim + hamburger
  // when there's actually a sidebar to reveal — in degraded/no-threads mode the
  // sidebar ternary yields "" and the drawer would be an empty shell. DOM order
  // is load-bearing: the checkbox must precede the sidebar and scrim so the
  // `~` sibling combinator can reach them from `:checked`.
  const drawerToggle = sidebar
    ? `<input type="checkbox" id="chat-drawer-toggle" class="chat-drawer-toggle" aria-hidden="true">`
    : "";
  const drawerScrim = sidebar
    ? `<label for="chat-drawer-toggle" class="chat-drawer-scrim" aria-label="Close thread list"></label>`
    : "";
  // aria-controls references the revealed panel's own id (not the checkbox) —
  // matches the aria-controls="vos-nav-content" pattern in lib/web/toolbar.ts.
  const drawerHamburger = sidebar
    ? `<label for="chat-drawer-toggle" class="chat-drawer-hamburger" role="button" tabindex="0" aria-label="Toggle thread list" aria-expanded="false" aria-controls="chat-thread-sidebar-panel">☰</label>`
    : "";

  return renderAdminPage({
    title: `${rawTitle} - Shipwright Admin`,
    // NOTE: chatThreadStyles must be concatenated before chatPageStyles here —
    // chatPageStyles's mobile @media (max-width:640px) override for
    // .chat-bubble-inner has the same specificity as chatThreadStyles's
    // unconditional base rule, so whichever is concatenated *last* wins the
    // cascade. Putting chatPageStyles last ensures the mobile override
    // actually takes effect at ≤640px instead of being silently shadowed.
    extraStyles: `${threadPaneStyles}${chatThreadStyles}${chatPageStyles}
  `,
    body: `${renderAdminToolbar(userName, activePath)}
  <div class="vos-page chat-thread-page">
    <div class="page-header chat-thread-header">
      <div>
        <div class="chat-thread-header-top" style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
          ${drawerHamburger}
          <a href="/admin/chat?agentId=${
            // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- HTML attribute, not script; safeAgentId is escapeHtml(agentId)
            safeAgentId
          }" class="btn btn-secondary">&larr; Back to threads</a>
        </div>
        <h1 class="page-title">${title}</h1>
        <div class="chat-thread-meta" style="font-size:12px;color:var(--vos-text-faint);margin-top:4px">Thread <span class="mono">${
          // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- HTML text, not script; safeThreadId is escapeHtml(threadId)
          safeThreadId
        }</span></div>
        ${archivedBadge}
        ${
          stats &&
          (
            stats.totalInputTokens > 0 ||
              stats.totalOutputTokens > 0 ||
              stats.totalCostUsd > 0
          )
            ? `<div class="chat-thread-stats" style="font-size:12px;color:var(--vos-text-muted);margin-top:4px">${escapeHtml(`${formatTokenCount(stats.totalInputTokens)} in / ${formatTokenCount(stats.totalOutputTokens)} out | $${stats.totalCostUsd.toFixed(4)}`)}</div>`
            : ""
        }
        ${threadActionsDetails}
        ${renderPushToggle({
          pushEnabled: opts?.pushEnabled ?? false,
          vapidPublicKey: opts?.vapidPublicKey ?? "",
          agentId,
          threadId,
        })}
      </div>
    </div>
    <div class="chat-thread-layout" style="display:flex;gap:24px;flex:1;min-height:0;margin-top:16px">
      ${drawerToggle}
      ${sidebar}
      ${drawerScrim}
      <div style="flex:1;min-width:0;min-height:0;display:flex;flex-direction:column">
        ${signedOutBanner}
        ${heldUploadPrompt}
        <!-- Messages area (scrollable) -->
        <div id="messages-container" class="chat-messages-container">
          ${loadOlder}
          ${
            // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- HTML body, not script; renderChatMessageBubble passes message text through escapeHtml or renderMarkdown
            messageBubbles
          }
          ${liveStatusBubble}
          ${emptyState}
        </div>

        <!-- Send form -->
        <form id="send-form" enctype="multipart/form-data" class="chat-composer-form">
          <div class="chat-composer-row">
            <textarea
              id="message-input"
              name="body"
              rows="3"
              placeholder="Type a message..."
              class="chat-message-input"
            ></textarea>
            <input type="file" id="file-input" name="file" style="display:none" accept="text/*,image/*,application/pdf,application/json">
            <button
              type="button"
              id="mic-btn"
              class="btn btn-secondary chat-composer-btn chat-composer-btn--mic"
              aria-label="Record a voice message"
              title="Record a voice message"
            >🎤</button>
            <button
              type="button"
              id="attach-btn"
              class="btn btn-secondary chat-composer-btn chat-composer-btn--attach"
            >Attach file</button>
            <button
              type="submit"
              id="send-btn"
              class="btn btn-primary chat-composer-btn chat-composer-btn--send"
            >Send</button>
          </div>
          <div id="file-name" style="font-size:12px;color:var(--vos-text-muted);margin-top:6px;min-height:16px"></div>
        </form>
      </div>
    </div>
  </div>`,
    bodyEnd: `${inlineScript}\n${voiceScript}\n${drawerScript}`,
  });
}
