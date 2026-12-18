// The "Configured" card at the top of the agent Overview: one row per area
// saying what is set up and what needs attention. Rows are built by pure
// functions from data the page already holds; the renderer only escapes and
// lays them out.

import type { AgentSection } from "./admin-ui-pages.ts";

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
  /** OAuth connect is set up (the Integrations tab's Connect action exists). */
  mcpOAuthEnabled: boolean;
  membersCount: number;
  reviewAllowlistSet: boolean;
  patchAllowlistSet: boolean;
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
 * with no OAuth connection counts only under the Integrations tab's own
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

export function integrationsRow(
  toolsCount: number,
  pluginsCount: number,
  servers: readonly ConfiguredMcpServerInput[],
  oauthEnabled: boolean,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  const needAuth = servers.filter((s) =>
    mcpNeedsAuthorization(s, oauthEnabled),
  ).length;
  const parts = [
    plural(toolsCount, "tool"),
    plural(pluginsCount, "plugin"),
    plural(servers.length, "MCP server"),
  ];
  const base = { label: "Integrations", href: href("integrations") };
  if (needAuth > 0) {
    return {
      ...base,
      text: `${parts.join(", ")}; ${plural(needAuth, "server")} to authorize`,
      status: "attention",
    };
  }
  const empty = toolsCount + pluginsCount + servers.length === 0;
  return {
    ...base,
    text: parts.join(", "),
    status: empty ? "neutral" : "ok",
  };
}

export function accessRow(
  membersCount: number,
  reviewAllowlistSet: boolean,
  patchAllowlistSet: boolean,
  href: ConfiguredSectionHref,
): ConfiguredRow {
  const list = (set: boolean) => (set ? "set" : "not set");
  return {
    label: "Access",
    text: `${plural(membersCount, "member")}; review allowlist ${list(reviewAllowlistSet)}, patch allowlist ${list(patchAllowlistSet)}`,
    status: "neutral",
    href: href("access"),
  };
}

export function buildConfiguredRows(
  input: ConfiguredCardInput,
): ConfiguredRow[] {
  const { href } = input;
  return [
    ...(input.template ? [templateRow(input.template, href)] : []),
    ...input.setupSteps.map(setupStepRow),
    reposRow(input.reposCount, href),
    envRow(input.envCount, input.missingRequiredEnv, href),
    imageServicesRow(input.imageId, input.servicesCount, href),
    cronsRow(input.cronsActive, input.cronsTotal, href),
    integrationsRow(
      input.toolsCount,
      input.pluginsCount,
      input.mcpServers,
      input.mcpOAuthEnabled,
      href,
    ),
    accessRow(
      input.membersCount,
      input.reviewAllowlistSet,
      input.patchAllowlistSet,
      href,
    ),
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
