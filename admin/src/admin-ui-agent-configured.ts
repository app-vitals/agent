// The "Configured" card at the top of the agent Overview: one row per area
// saying what is set up and what needs attention. Rows are built by pure
// functions from data the page already holds; the renderer only escapes and
// lays them out.

import { formatSyncTime } from "./admin-ui-installation-repos-pages.ts";
import { type AgentSection, relativeTime } from "./admin-ui-pages.ts";

export type ConfiguredRowStatus = "ok" | "attention" | "neutral";

export interface ConfiguredRow {
  label: string;
  text: string;
  status: ConfiguredRowStatus;
  /** The agent tab that fixes or edits this area. */
  href: string;
}

/** Builds the path of an agent section (agentSectionPath bound to the agent). */
export type ConfiguredSectionHref = (section: AgentSection) => string;

export interface ConfiguredTemplateInput {
  detached: boolean;
  /** Labels of the template fields that differ from the agent. */
  differingFields: readonly string[];
}

export interface ConfiguredSetupStepInput {
  id: string;
  connected: boolean;
  href: string;
}

export interface ConfiguredMcpServerInput {
  enabled: boolean;
  transport?: "stdio" | "http" | "builtin";
  authType?: "none" | "header" | "oauth" | null;
  oauthStatus?: "pending" | "connected" | "reconnect_needed" | null;
}

/** One condition from the agent's last report. */
export interface ConfiguredConditionInput {
  /** An AgentConditionType; any other value shows nothing. */
  type: string;
  runtime?: "claude" | "codex";
  endsAt?: string;
}

export interface ConfiguredConditionsInput {
  conditions: readonly ConfiguredConditionInput[];
  reportedAt: Date;
  now: Date;
  timezone: string;
  /** The Connections tab shows the Model sign-in card. */
  modelSignInAvailable: boolean;
}

export interface ConfiguredCardInput {
  href: ConfiguredSectionHref;
  /** Absent when templates are not available for this agent. */
  template?: ConfiguredTemplateInput;
  setupSteps: readonly ConfiguredSetupStepInput[];
  reposCount: number;
  envCount: number;
  missingRequiredEnv: readonly string[];
  /** The agent's own image; absent or null means the platform default. */
  imageId?: string | null;
  servicesCount: number;
  cronsActive: number;
  cronsTotal: number;
  toolsCount: number;
  pluginsCount: number;
  mcpServers: readonly ConfiguredMcpServerInput[];
  /** OAuth connect is set up (the Connections tab's Connect action exists). */
  mcpOAuthEnabled: boolean;
  membersCount: number;
  reviewAllowlistSet: boolean;
  patchAllowlistSet: boolean;
  /** The agent's last report; absent when it has none. */
  conditions?: ConfiguredConditionsInput;
}

/** A report older than three of the runtime's 5 minute heartbeats is stale. */
export const CONDITIONS_STALE_MS: number = 15 * 60 * 1000;

const MODEL_LOGIN_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude login",
  codex: "Codex login",
};

/** Rows for what the agent reports is wrong or paused right now. */
export function conditionRows(
  input: ConfiguredConditionsInput,
  href: ConfiguredSectionHref,
): ConfiguredRow[] {
  const { now, reportedAt, timezone } = input;
  const stale = now.getTime() - reportedAt.getTime() > CONDITIONS_STALE_MS;
  // Every sentence starts with an ordinary word, so lowering it is safe.
  const dated = (text: string): string =>
    stale
      ? `Last updated ${relativeTime(reportedAt, now)}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`
      : text;
  const github = `${href("connections")}#github-connection`;
  const modelLogin = input.modelSignInAvailable
    ? `${href("connections")}#model-sign-in`
    : `${href("environment")}#env-vars`;

  const rows: ConfiguredRow[] = [];
  let pausedUntil: number | undefined;
  for (const c of input.conditions) {
    if (c.type === "model-login-rejected") {
      const label = MODEL_LOGIN_NAMES[c.runtime ?? ""] ?? "Model login";
      rows.push({
        label,
        text: dated(`The ${label} was rejected; scheduled runs are paused`),
        status: "attention",
        href: modelLogin,
      });
    } else if (
      c.type === "github-login-rejected" ||
      c.type === "github-login-missing"
    ) {
      rows.push({
        label: "GitHub login",
        text: dated(
          c.type === "github-login-rejected"
            ? "The GitHub login was rejected"
            : "No GitHub login is available to the agent",
        ),
        status: "attention",
        href: github,
      });
    } else if (c.type === "github-rate-limit") {
      const end = Date.parse(c.endsAt ?? "");
      if (end > now.getTime()) pausedUntil = Math.max(end, pausedUntil ?? end);
    }
  }
  if (pausedUntil !== undefined) {
    const until = formatSyncTime(new Date(pausedUntil).toISOString(), timezone);
    rows.push({
      label: "GitHub rate limit",
      text: dated(`Paused until ${until}`),
      status: "neutral",
      href: github,
    });
  }
  return rows;
}

function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function templateRow(
  template: ConfiguredTemplateInput,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  const base = { label: "Template", href: href("general") };
  if (template.detached) {
    return { ...base, text: "Detached from its template", status: "neutral" };
  }
  const n = template.differingFields.length;
  if (n > 0) {
    return {
      ...base,
      text: `Following; ${plural(n, "field")} differ from the template (${template.differingFields.join(", ")})`,
      status: "attention",
    };
  }
  return { ...base, text: "Following its template", status: "ok" };
}

export function setupStepRow(step: ConfiguredSetupStepInput): ConfiguredRow {
  const label = step.id === "slack" ? "Slack" : "GitHub";
  return step.connected
    ? { label, text: "Connected", status: "ok", href: step.href }
    : { label, text: "Not connected", status: "attention", href: step.href };
}

export function reposRow(
  count: number,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  return {
    label: "Repos",
    text: count === 0 ? "No repos" : plural(count, "repo"),
    status: count === 0 ? "neutral" : "ok",
    href: href("environment"),
  };
}

export function envRow(
  count: number,
  missingRequired: readonly string[],
  href: ConfiguredSectionHref,
): ConfiguredRow {
  const base = { label: "Environment variables", href: href("environment") };
  const set = `${count} set`;
  if (missingRequired.length > 0) {
    return {
      ...base,
      text: `${set}; missing required: ${missingRequired.join(", ")}`,
      status: "attention",
    };
  }
  return { ...base, text: set, status: count === 0 ? "neutral" : "ok" };
}

export function imageServicesRow(
  imageId: string | null | undefined,
  servicesCount: number,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  const image = imageId ? "Custom image" : "Platform default image";
  const services =
    servicesCount === 0 ? "no services" : plural(servicesCount, "service");
  return {
    label: "Image and services",
    text: `${image}; ${services}`,
    status: "neutral",
    href: href("environment"),
  };
}

export function cronsRow(
  active: number,
  total: number,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  return {
    label: "Crons",
    text: total === 0 ? "No crons" : `${active} of ${total} active`,
    status: total === 0 || active === 0 ? "neutral" : "ok",
    href: href("automation"),
  };
}

/**
 * An enabled MCP server that still needs the user to authorize it. A server
 * with no OAuth connection counts only under the Connections tab's own
 * "not connected" rule (`isNotConnected` in admin-ui-mcp-servers.ts): OAuth
 * is set up, the transport is http and the auth type is oauth. Otherwise the
 * tab shows no badge or Connect action, so the warning could never clear.
 */
export function mcpNeedsAuthorization(
  s: ConfiguredMcpServerInput,
  oauthEnabled: boolean,
): boolean {
  if (!s.enabled) return false;
  if (s.oauthStatus === "pending" || s.oauthStatus === "reconnect_needed") {
    return true;
  }
  return (
    oauthEnabled &&
    s.transport === "http" &&
    s.authType === "oauth" &&
    !s.oauthStatus
  );
}

export function toolsRow(
  toolsCount: number,
  pluginsCount: number,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  return {
    label: "Tools & plugins",
    text: `${plural(toolsCount, "tool")}, ${plural(pluginsCount, "plugin")}`,
    status: toolsCount + pluginsCount === 0 ? "neutral" : "ok",
    href: href("tools"),
  };
}

export function mcpRow(
  servers: readonly ConfiguredMcpServerInput[],
  oauthEnabled: boolean,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  const needAuth = servers.filter((s) =>
    mcpNeedsAuthorization(s, oauthEnabled),
  ).length;
  const base = { label: "MCP servers", href: href("connections") };
  const count = plural(servers.length, "MCP server");
  if (needAuth > 0) {
    return {
      ...base,
      text: `${count}; ${plural(needAuth, "server")} to authorize`,
      status: "attention",
    };
  }
  return {
    ...base,
    text: count,
    status: servers.length === 0 ? "neutral" : "ok",
  };
}

export function membersRow(
  membersCount: number,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  return {
    label: "Members",
    text: plural(membersCount, "member"),
    status: "neutral",
    href: `${href("general")}#people`,
  };
}

export function allowlistsRow(
  reviewAllowlistSet: boolean,
  patchAllowlistSet: boolean,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  const list = (set: boolean) => (set ? "set" : "not set");
  return {
    label: "Author allowlists",
    text: `review ${list(reviewAllowlistSet)}, patch ${list(patchAllowlistSet)}`,
    status: "neutral",
    href: href("policy"),
  };
}

export function buildConfiguredRows(
  input: ConfiguredCardInput,
): ConfiguredRow[] {
  const { href } = input;
  return [
    ...(input.conditions ? conditionRows(input.conditions, href) : []),
    ...(input.template ? [templateRow(input.template, href)] : []),
    ...input.setupSteps.map(setupStepRow),
    reposRow(input.reposCount, href),
    envRow(input.envCount, input.missingRequiredEnv, href),
    imageServicesRow(input.imageId, input.servicesCount, href),
    cronsRow(input.cronsActive, input.cronsTotal, href),
    toolsRow(input.toolsCount, input.pluginsCount, href),
    mcpRow(input.mcpServers, input.mcpOAuthEnabled, href),
    membersRow(input.membersCount, href),
    allowlistsRow(input.reviewAllowlistSet, input.patchAllowlistSet, href),
  ];
}

export function countAttention(rows: readonly ConfiguredRow[]): number {
  return rows.filter((r) => r.status === "attention").length;
}

export function configuredHeading(attention: number): string {
  return attention === 0
    ? "Configured: nothing needs attention"
    : `Configured: ${attention} ${attention === 1 ? "area needs" : "areas need"} attention`;
}

const STATUS_MARK: Readonly<Record<ConfiguredRowStatus, string>> = {
  ok: "✅",
  attention: "⚠️",
  neutral: "•",
};

/** Render the card; `escape` is the page's HTML escaper. */
export function renderConfiguredCard(
  rows: readonly ConfiguredRow[],
  esc: (s: string) => string,
): string {
  const attention = countAttention(rows);
  const items = rows
    .map(
      (r) =>
        `<li class="configured-row" data-status="${r.status}" data-row="${esc(r.label)}" style="display:flex;justify-content:space-between;gap:12px;padding:6px 0;font-size:13px">
        <span>${STATUS_MARK[r.status]} <strong>${esc(r.label)}</strong>: ${esc(r.text)}</span>
        <a href="${esc(r.href)}">${r.status === "attention" ? "Fix" : "View"}</a>
      </li>`,
    )
    .join("\n");
  return `<div class="card" id="configured" data-attention="${attention}">
      <div class="card-title">${esc(configuredHeading(attention))}</div>
      <ul style="list-style:none;padding:0;margin:0">
        ${items}
      </ul>
    </div>`;
}
