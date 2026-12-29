/**
 * admin/src/admin-ui-mcp-servers.ts
 * Agent detail page: the MCP Servers card (Extensions section) and the pure
 * form parsing behind its routes.
 *
 * Credentials (env for stdio, headers for http) are write-only. The card
 * renders credential names with a masked value and never a real one. In the
 * edit form, blank credentials mean "keep the stored set"; any text replaces
 * the whole set, because stored values can never be read back to merge with.
 * Parse errors name a line number, never the line's content.
 */

import {
  type AgentSecretsView,
  existingSecretOptions,
  renderAccess,
  renderRowSecrets,
  SUGGEST_NAMES_JS,
} from "./admin-ui-connections-pages.ts";
import { escapeHtml } from "./admin-ui-styles.ts";
import {
  MASKED_CREDENTIAL,
  type McpSecretHeaderRef,
} from "./agent-mcp-server-contract.ts";
import { mcpAccess, suggestRouteNames } from "./connection-rows.ts";
import {
  SLACK_BUILTIN_TOOLS,
  type SlackBuiltinSettings,
} from "./mcp-builtin-slack.ts";
import { secretDestinationFingerprint } from "./secret-references.ts";

/** One server as the card renders it (the masked admin wire shape). */
export interface McpServerItem {
  id: string;
  name: string;
  transport: "stdio" | "http" | "builtin";
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  enabled: boolean;
  /** Credential names mapped to the masked placeholder. */
  credentials: Record<string, string>;
  /** http only: headers that send a secret (names, never values). */
  secretHeaders?: Record<string, McpSecretHeaderRef>;
  /** Who authorized the connection; null for servers added before MCP-1.3. */
  authorizedBy?: string | null;
  /** Free text: the account the server connects as. */
  identityLabel?: string | null;
  /** Built-in kind (transport "builtin"). */
  builtin?: "slack" | null;
  /** Non-secret settings of a built-in entry. */
  settings?: SlackBuiltinSettings | null;
  /** OAuth connection state; null/absent when the server has no connection. */
  oauthStatus?: "pending" | "connected" | "reconnect_needed" | null;
  /** CFGUX-10.4: where the row comes from; absent reads as custom. */
  source?: "template" | "custom";
  /** CFGUX-10.4: how the server authenticates; absent reads as header. */
  authType?: "none" | "header" | "oauth";
  /**
   * MCP setup UX 2.1: the agent's MCP proxy's last report for the server;
   * null/absent when there is none (never reported, or disabled).
   */
  backendStatus?: McpServerItemBackendStatus | null;
}

/** The reported backend state and advertised tool names of one server. */
export interface McpServerItemBackendStatus {
  state: "connected" | "zero_tools" | "failed" | "needs_reconnect";
  /** Advertised tool names, before the allowlist filter. */
  tools: string[];
  reportedAt: string;
}

/** Result of probing a URL, carried between the probe and the next step. */
export interface McpProbeStep {
  authType: "none" | "oauth" | "header";
  name: string;
  url: string;
  /** OAuth only: the server created for the sign-in. */
  serverId?: string;
  issuer?: string | null;
  supportsAutoRegistration?: boolean;
}

export interface McpCardOptionsOauth {
  /** The exact redirect URI to register at the provider for a server. */
  callbackUrl: (serverId: string) => string;
}

export interface McpCardOptions {
  /** Present when OAuth is configured: enables probe, Connect and Advanced. */
  oauth?: McpCardOptionsOauth;
  /** The step shown after a probe. */
  probe?: McpProbeStep;
  /** The agent's secrets; present when the secret store is wired. */
  secrets?: AgentSecretsView;
}

const PROBE_AUTH_TYPES = ["none", "oauth", "header"] as const;

/** Reads the probe step from the redirect query; never carries a secret. */
export function parseProbeStep(
  q: (key: string) => string | undefined,
): McpProbeStep | undefined {
  const authType = PROBE_AUTH_TYPES.find((t) => t === q("mcpProbe"));
  const name = q("mcpName") ?? "";
  const url = q("mcpUrl") ?? "";
  if (!authType || !name || !url) return undefined;
  const serverId = q("mcpServer");
  const issuer = q("mcpIssuer");
  return {
    authType,
    name,
    url,
    ...(serverId ? { serverId } : {}),
    ...(issuer ? { issuer } : {}),
    supportsAutoRegistration: q("mcpAuto") === "1",
  };
}

/**
 * The header credential for a pasted token. A bare token on Authorization
 * gets the Bearer scheme.
 */
export function buildHeaderCredentials(
  headerName: string,
  token: string,
): ParsedCredentials {
  const name = headerName.trim();
  const value = token.trim();
  if (!name) return { ok: false, error: "header name is required" };
  if (!value) return { ok: false, error: "token is required" };
  const bare = name.toLowerCase() === "authorization" && !/\s/.test(value);
  return {
    ok: true,
    credentials: { [name]: bare ? `Bearer ${value}` : value },
  };
}

export type ParsedCredentials =
  | { ok: true; credentials: Record<string, string> }
  | { ok: false; error: string };

/** `NAME=value` per line; blank lines are skipped. */
export function parseCredentialLines(raw: string): ParsedCredentials {
  const credentials: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (line === "") continue;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      return {
        ok: false,
        error: `credentials line ${i + 1} must be NAME=value`,
      };
    }
    credentials[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return { ok: true, credentials };
}

/** One entry per line (commas also split, for the allowlist). */
export function parseLines(raw: string, splitCommas = false): string[] {
  return raw
    .split(splitCommas ? /[\r\n,]+/ : /\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

export interface McpServerFormFields {
  name?: string;
  command?: string | null;
  args?: string[];
  url?: string | null;
  toolAllowlist: string[];
  identityLabel: string | null;
}

/** Transport-specific fields of the add/edit form (never the credentials). */
export function readMcpServerForm(
  form: FormData,
  transport: "stdio" | "http",
): McpServerFormFields {
  const text = (k: string) => form.get(k)?.toString() ?? "";
  const base = {
    toolAllowlist: parseLines(text("toolAllowlist"), true),
    identityLabel: text("identityLabel").trim() || null,
  };
  const name = text("name").trim();
  const withName = name ? { name } : {};
  return transport === "stdio"
    ? {
        ...withName,
        ...base,
        command: text("command").trim() || null,
        args: parseLines(text("args")),
        url: null,
      }
    : {
        ...withName,
        ...base,
        command: null,
        args: [],
        url: text("url").trim() || null,
      };
}

export interface BuiltinSlackFormFieldsSettings {
  allowChannels: string[];
  denyChannels: string[];
  allowBroadcast: boolean;
  rateLimitPerMin: number | null;
}

export interface BuiltinSlackFormFields {
  toolAllowlist: string[];
  identityLabel: string | null;
  settings: BuiltinSlackFormFieldsSettings;
}

/**
 * Settings of the built-in Slack form. Channel ids split on lines or commas;
 * a blank rate limit means the runtime default, anything else is passed on for
 * the service to validate (positive integer).
 */
export function readBuiltinSlackForm(form: FormData): BuiltinSlackFormFields {
  const text = (k: string) => form.get(k)?.toString() ?? "";
  const rate = text("rateLimitPerMin").trim();
  return {
    toolAllowlist: form.getAll("toolAllowlist").map((v) => v.toString()),
    identityLabel: text("identityLabel").trim() || null,
    settings: {
      allowChannels: parseLines(text("allowChannels"), true),
      denyChannels: parseLines(text("denyChannels"), true),
      allowBroadcast: form.get("allowBroadcast") !== null,
      rateLimitPerMin: rate === "" ? null : Number(rate),
    },
  };
}

/** The allowlist textarea text for a tool selection: one name per line. */
export function serializeToolSelection(names: readonly string[]): string {
  return names.join("\n");
}

const TOOL_PICKER_EMPTY =
  "No tool names yet: the agent has not reported this server's tools. Status must report first (see the Status column once the server is saved and enabled), then load tools again.";

/**
 * MCP setup UX 2.3: a "Load tools" control for the add and edit forms. It lists
 * the tool names the proxy reported as checkboxes, none selected by default
 * (read-style tools are never guessed). "Use selected tools" writes the checked
 * names into the form's allowlist textarea. The checkboxes carry no `name`, so
 * they are never submitted themselves. With no reported tools it explains that
 * status must report first instead of showing an empty list.
 */
function toolPicker(s?: McpServerItem): string {
  const tools = s?.backendStatus?.tools ?? [];
  const body =
    tools.length === 0
      ? `<p data-tool-picker-empty style="font-size:12px;color:var(--vos-text-muted);margin:0">${escapeHtml(TOOL_PICKER_EMPTY)}</p>`
      : `<fieldset style="border:0;padding:0;margin:0"><legend style="font-size:12px;color:var(--vos-text-muted)">Reported tools (none selected)</legend>${tools
          .map(
            (t) =>
              `<label style="font-size:12px;display:block"><input type="checkbox" data-tool-option value="${escapeHtml(t)}" /> <span class="mono">${escapeHtml(t)}</span></label>`,
          )
          .join(
            "",
          )}</fieldset><button type="button" data-apply-tools class="btn btn-secondary" style="font-size:11px;padding:3px 8px;margin-top:4px">Use selected tools</button>`;
  return `<div data-tool-picker style="flex-basis:100%">
          <button type="button" data-load-tools class="btn btn-secondary" style="font-size:11px;padding:3px 8px" aria-expanded="false">Load tools</button>
          <div data-tool-picker-panel hidden style="margin-top:4px">${body}</div>
        </div>`;
}

/** Page script for every picker: toggle the panel, apply the selection. */
const TOOL_PICKER_JS = `<script>
      (function() {
        document.addEventListener('click', function(e) {
          var t = e.target;
          if (!(t instanceof Element)) return;
          var picker = t.closest('[data-tool-picker]');
          if (!picker) return;
          var panel = picker.querySelector('[data-tool-picker-panel]');
          if (t.closest('[data-load-tools]')) {
            panel.hidden = !panel.hidden;
            t.closest('[data-load-tools]').setAttribute('aria-expanded', String(!panel.hidden));
          } else if (t.closest('[data-apply-tools]')) {
            var names = Array.prototype.map.call(
              picker.querySelectorAll('[data-tool-option]:checked'),
              function(c) { return c.value; });
            var area = picker.closest('form').querySelector('textarea[name="toolAllowlist"]');
            if (area) area.value = names.join('\\n');
          }
        });
      })();
    </script>`;

function badge(text: string, kind: string): string {
  return `<span class="badge badge-${kind}">${escapeHtml(text)}</span>`;
}

function credentialsCell(credentials: Record<string, string>): string {
  const names = Object.keys(credentials);
  if (names.length === 0) {
    return `<span style="color:var(--vos-text-muted)">none</span>`;
  }
  // Names only plus the fixed mask: the stored value is never rendered.
  return names
    .map(
      (n) =>
        `<div class="mono" data-credential="${escapeHtml(n)}">${escapeHtml(n)}: ${escapeHtml(MASKED_CREDENTIAL)}</div>`,
    )
    .join("");
}

const CREDENTIAL_HELP_ADD =
  "One NAME=value per line (env vars for stdio, headers for http). Values are write-only and shown masked after saving.";
const CREDENTIAL_HELP_EDIT =
  "Leave blank to keep the stored credentials. Any text replaces the whole set, so re-enter every NAME=value pair you want to keep.";

function transportFields(
  transport: "stdio" | "http",
  s?: McpServerItem,
): string {
  if (transport === "http") {
    return `<input name="url" type="text" class="form-input mono" placeholder="https://mcp.example.com/mcp" value="${escapeHtml(s?.url ?? "")}" required />`;
  }
  return `<input name="command" type="text" class="form-input mono" placeholder="command (e.g. npx)" value="${escapeHtml(s?.command ?? "")}" required />
        <textarea name="args" class="form-input mono" rows="2" placeholder="args, one per line">${escapeHtml((s?.args ?? []).join("\n"))}</textarea>`;
}

/**
 * CFGUX-10.4: an http server whose auth type is oauth with no OAuth
 * connection, on a card where OAuth is configured (for example a
 * template-seeded OAuth server): it reads "not connected" with Connect open.
 * A `none` or `header` server never does, credentials or not.
 */
function isNotConnected(s: McpServerItem, oauthEnabled: boolean): boolean {
  return (
    oauthEnabled &&
    s.transport === "http" &&
    s.authType === "oauth" &&
    !s.oauthStatus
  );
}

function sourceBadge(s: McpServerItem): string {
  return s.source === "template"
    ? `<span data-row-source="template" data-source="template" class="badge badge-template">Template</span>`
    : `<span data-row-source="agent" data-source="custom" class="badge badge-gray">Agent</span>`;
}

/** Who can read the server's credential, and its secrets' controls. */
function accessCell(
  agentId: string,
  s: McpServerItem,
  canManage: boolean,
  opts: McpCardOptions | undefined,
): string {
  const view = opts?.secrets;
  const access = mcpAccess({
    ...s,
    credentialNames: Object.keys(s.credentials),
    oauthEnabled: !!opts?.oauth,
    secrets: new Map(view?.effective.map((e) => [e.name, e])),
    ...(view?.approvedMcpServerIds
      ? { approved: view.approvedMcpServerIds.has(s.id) }
      : {}),
    ...(view?.unreadableNames ? { unreadableNames: view.unreadableNames } : {}),
  });
  return `${renderAccess(access)}${renderRowSecrets(agentId, access.secrets, view, canManage)}`;
}

/**
 * The value the approval checkbox posts: a digest of the secret headers, which
 * the edit form cannot change. A save is refused when it no longer matches, so
 * an owner approves only what the page showed.
 */
export function mcpApprovalToken(
  secretHeaders: Readonly<Record<string, McpSecretHeaderRef>>,
): string {
  return secretDestinationFingerprint(
    Object.entries(secretHeaders)
      .map(([header, ref]) => [header, ref.secret, ref.scheme ?? ""])
      .sort(([a = ""], [b = ""]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/** Owners approve sending a shared secret by saving with this ticked. */
function approveSecretField(
  s: McpServerItem,
  view: AgentSecretsView | undefined,
): string {
  if (!view?.mayUseAccountSecrets || view.approvedMcpServerIds?.has(s.id)) {
    return "";
  }
  const headers = s.secretHeaders ?? {};
  const shared = Object.entries(headers).filter(([, ref]) =>
    view.effective.some((e) => e.source === "account" && e.name === ref.secret),
  );
  if (shared.length === 0) return "";
  const sent = shared
    .map(
      ([header, ref]) =>
        `${ref.secret} as ${header}${ref.scheme ? ` (${ref.scheme})` : ""}`,
    )
    .join(", ");
  return `<label style="font-size:12px"><input type="checkbox" name="approveSecret" value="${mcpApprovalToken(headers)}" /> Approve sending to this server the shared secret <span class="mono">${escapeHtml(sent)}</span></label>`;
}

function oauthBadge(s: McpServerItem, oauthEnabled = false): string {
  if (isNotConnected(s, oauthEnabled)) {
    return `<div data-oauth-status="not_connected">${badge("not connected", "warning")}</div>`;
  }
  if (s.oauthStatus === "connected") {
    return `<div data-oauth-status="connected">${badge("connected", "green")}</div>`;
  }
  if (s.oauthStatus === "reconnect_needed") {
    return `<div data-oauth-status="reconnect_needed">${badge("needs reconnect", "warning")}</div>`;
  }
  if (s.oauthStatus === "pending") {
    return `<div data-oauth-status="pending">${badge("sign-in pending", "gray")}</div>`;
  }
  return "";
}

function toolCount(n: number): string {
  return `${n} tool${n === 1 ? "" : "s"}`;
}

/** Advertised tool names, folded away (they help fill the allowlist). */
function advertisedTools(tools: readonly string[]): string {
  if (tools.length === 0) return "";
  return `<details data-backend-tools style="margin-top:4px"><summary style="cursor:pointer;font-size:12px;color:var(--vos-text-muted)">advertised tools</summary><div class="mono" style="font-size:12px">${tools.map((t) => escapeHtml(t)).join(", ")}</div></details>`;
}

/**
 * MCP setup UX 2.1: the backend state the proxy last reported, e.g.
 * "connected, 12 tools" or "failed to connect". A connected server that
 * exposes nothing (blank allowlist, or no allowlisted tool advertised) says
 * so. A disabled server shows nothing.
 */
function backendStatusCell(s: McpServerItem): string {
  if (!s.enabled) return "";
  const st = s.backendStatus;
  const muted = (text: string) =>
    `<div style="font-size:12px;color:var(--vos-text-muted)">${escapeHtml(text)}</div>`;
  const wrap = (state: string, body: string) =>
    `<div data-backend-state="${state}"${st ? ` title="reported ${escapeHtml(st.reportedAt)}"` : ""}>${body}</div>`;
  if (!st) return wrap("unknown", muted("not reported yet"));
  switch (st.state) {
    case "connected":
      return wrap(
        "connected",
        `${badge(`connected, ${toolCount(st.tools.length)}`, "green")}${advertisedTools(st.tools)}`,
      );
    case "zero_tools":
      return wrap(
        "zero_tools",
        `${badge(`connected, ${toolCount(st.tools.length)}`, "warning")}<div data-backend-pointer style="font-size:12px;color:var(--vos-text-muted)">${escapeHtml(
          s.toolAllowlist.length === 0
            ? "no tools exposed: the allowlist is blank"
            : "no tools exposed: no advertised tool is on the allowlist",
        )}</div>${advertisedTools(st.tools)}`,
      );
    case "needs_reconnect":
      return wrap("needs_reconnect", badge("needs reconnect", "warning"));
    default:
      return wrap("failed", badge("failed to connect", "warning"));
  }
}

function identityCell(s: McpServerItem, oauthEnabled = false): string {
  const status = oauthBadge(s, oauthEnabled);
  const connected = s.identityLabel
    ? `<div data-identity-label>connected as ${escapeHtml(s.identityLabel)}</div>`
    : "";
  const by = s.authorizedBy
    ? `<div data-authorized-by>authorized by ${escapeHtml(s.authorizedBy)}</div>`
    : "";
  return connected || by || status
    ? `${status}${connected}${by}`
    : `<span style="color:var(--vos-text-muted)">unknown</span>`;
}

/** Settings panel of the built-in Slack entry (add and edit share it). */
function builtinSlackFields(s?: McpServerItem): string {
  const settings = s?.settings;
  // A new entry starts with every tool checked; an existing one shows its own.
  const allowed = new Set(s ? s.toolAllowlist : SLACK_BUILTIN_TOOLS);
  const tools = SLACK_BUILTIN_TOOLS.map(
    (t) =>
      `<label style="font-size:12px;display:block"><input type="checkbox" name="toolAllowlist" value="${t}"${allowed.has(t) ? " checked" : ""} /> <span class="mono">${t}</span></label>`,
  ).join("");
  return `<div data-builtin-settings="slack" style="display:flex;flex-direction:column;gap:6px">
            <textarea name="allowChannels" class="form-input mono" rows="2" placeholder="allowed channel ids, one per line (blank = any channel)">${escapeHtml((settings?.allowChannels ?? []).join("\n"))}</textarea>
            <textarea name="denyChannels" class="form-input mono" rows="2" placeholder="denied channel ids, one per line">${escapeHtml((settings?.denyChannels ?? []).join("\n"))}</textarea>
            <label style="font-size:12px"><input type="checkbox" name="allowBroadcast"${settings?.allowBroadcast ? " checked" : ""} /> allow broadcast mentions (channel, here, everyone, user groups)</label>
            <input name="rateLimitPerMin" type="number" min="1" step="1" class="form-input" placeholder="rate limit per minute (blank = default)" value="${settings?.rateLimitPerMin ?? ""}" />
            <fieldset style="border:0;padding:0;margin:0"><legend style="font-size:12px;color:var(--vos-text-muted)">Tools (at least one required; unchecked tools are not exposed)</legend>${tools}</fieldset>
            <input name="identityLabel" type="text" class="form-input" placeholder="connected as (optional)" value="${escapeHtml(s?.identityLabel ?? "")}" />
            <p style="font-size:12px;color:var(--vos-text-muted);margin:0">Non-secret settings only. The built-in Slack entry stores no credential.</p>
          </div>`;
}

/**
 * Connect (OAuth) form: Advanced holds the callback URL to register at the
 * provider plus the optional client ID and a write-only secret. The secret
 * input is never given a value.
 */
function renderConnectForm(
  agentId: string,
  serverId: string,
  callbackUrl: string,
  label: string,
  supportsAutoRegistration?: boolean,
): string {
  const action = `/admin/agents/${escapeHtml(agentId)}/mcp-servers/${escapeHtml(serverId)}/oauth/start`;
  const hint =
    supportsAutoRegistration === false
      ? "This provider does not register clients automatically: register the callback URL and enter the client ID below."
      : "Only needed when the provider requires a pre-registered client.";
  return `<form method="POST" action="${action}" class="connect-mcp-form" style="display:flex;flex-direction:column;gap:6px;margin-top:6px;min-width:280px">
            <details${supportsAutoRegistration === false ? " open" : ""} data-advanced>
              <summary style="cursor:pointer;font-size:12px">Advanced</summary>
              <p style="font-size:12px;color:var(--vos-text-muted);margin:6px 0">Callback URL to register at the provider:</p>
              <input type="text" readonly class="form-input mono" data-callback-url value="${escapeHtml(callbackUrl)}" />
              <p style="font-size:12px;color:var(--vos-text-muted);margin:6px 0">${escapeHtml(hint)}</p>
              <input name="clientId" type="text" class="form-input mono" placeholder="client ID (optional)" autocomplete="off" />
              <input name="clientSecret" type="password" class="form-input mono" placeholder="client secret (write-only)" autocomplete="new-password" />
            </details>
            <input name="identityLabel" type="text" class="form-input" placeholder="connected as (optional, e.g. bot account name)" />
            <button type="submit" class="btn btn-primary" style="align-self:flex-start;font-size:12px">${escapeHtml(label)}</button>
          </form>`;
}

function renderOAuthActions(
  agentId: string,
  s: McpServerItem,
  callbackUrl: string,
): string {
  if (s.transport !== "http") return "";
  const notConnected = isNotConnected(s, true);
  const base = `/admin/agents/${escapeHtml(agentId)}/mcp-servers/${escapeHtml(s.id)}`;
  const label =
    s.oauthStatus === "connected" || s.oauthStatus === "reconnect_needed"
      ? "Reconnect"
      : "Connect";
  const disconnect = s.oauthStatus
    ? `<form method="POST" action="${base}/oauth/disconnect" style="display:inline">
          <button type="submit" class="btn btn-secondary" style="font-size:11px;padding:3px 8px">Disconnect</button>
        </form>`
    : "";
  return `${disconnect}
        <details style="margin-top:6px"${notConnected ? " open data-connect-ready" : ""}>
          <summary class="btn btn-secondary" style="cursor:pointer;font-size:11px;padding:3px 8px;list-style:none;display:inline-block">${label}</summary>
          ${renderConnectForm(agentId, s.id, callbackUrl, `${label} with OAuth`)}
        </details>`;
}

function renderRow(
  agentId: string,
  s: McpServerItem,
  canManage: boolean,
  opts?: McpCardOptions,
): string {
  const base = `/admin/agents/${escapeHtml(agentId)}/mcp-servers/${escapeHtml(s.id)}`;
  const builtin = s.transport === "builtin";
  const target = builtin ? "" : s.transport === "http" ? s.url : s.command;
  const nameField = `<input name="name" type="text" class="form-input mono" value="${escapeHtml(s.name)}" required />`;
  return `<tr data-mcp-server="${escapeHtml(s.name)}"${s.enabled ? "" : ' style="opacity:.6"'}>
      <td class="mono">${escapeHtml(s.name)} ${sourceBadge(s)}</td>
      <td>${badge(builtin ? `built-in ${s.builtin ?? ""}`.trim() : s.transport, "gray")}</td>
      <td class="mono">${escapeHtml(target ?? "")}</td>
      <td class="mono">${s.args.map((a) => escapeHtml(a)).join(" ")}</td>
      <td class="mono">${s.toolAllowlist.length === 0 ? (builtin ? `<span data-builtin-inert style="color:var(--vos-text-muted)">inert: no tools allowed</span>` : `<span data-inert style="color:var(--vos-text-muted)">inert: no tools exposed</span>`) : s.toolAllowlist.map((t) => escapeHtml(t)).join(", ")}</td>
      <td>${credentialsCell(s.credentials)}</td>
      <td data-access>${accessCell(agentId, s, canManage, opts)}</td>
      <td>${identityCell(s, !!opts?.oauth)}</td>
      <td data-backend-status>${backendStatusCell(s)}</td>
      <td>${s.enabled ? badge("enabled", "green") : badge("disabled", "gray")}</td>
      <td>${
        canManage
          ? `
        <form method="POST" action="${base}/toggle" style="display:inline">
          <input type="hidden" name="enabled" value="${s.enabled ? "false" : "true"}" />
          <button type="submit" class="btn btn-secondary" style="font-size:11px;padding:3px 8px">${s.enabled ? "Disable" : "Enable"}</button>
        </form>
        <form method="POST" action="${base}/delete" style="display:inline">
          <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Delete</button>
        </form>
        <details style="margin-top:6px">
          <summary class="btn btn-secondary" style="cursor:pointer;font-size:11px;padding:3px 8px;list-style:none;display:inline-block">Edit</summary>
          <form method="POST" action="${base}/update" class="edit-mcp-server-form" style="display:flex;flex-direction:column;gap:6px;margin-top:6px;min-width:280px">
            ${
              builtin
                ? builtinSlackFields(s)
                : `${nameField}
            ${transportFields(s.transport as "stdio" | "http", s)}
            <textarea name="toolAllowlist" class="form-input mono" rows="2" placeholder="tool allowlist, one per line (required for tools to be exposed)">${escapeHtml(s.toolAllowlist.join("\n"))}</textarea>
            ${toolPicker(s)}
            <input name="identityLabel" type="text" class="form-input" placeholder="connected as (e.g. bot account name)" value="${escapeHtml(s.identityLabel ?? "")}" />
            <textarea name="credentials" class="form-input mono" rows="3" placeholder="NAME=value (blank keeps stored credentials)" autocomplete="off"></textarea>
            <p style="font-size:12px;color:var(--vos-text-muted);margin:0">${escapeHtml(CREDENTIAL_HELP_EDIT)}</p>
            ${approveSecretField(s, opts?.secrets)}`
            }
            <button type="submit" class="btn btn-primary" style="align-self:flex-start;font-size:12px">Save</button>
          </form>
        </details>${opts?.oauth ? renderOAuthActions(agentId, s, opts.oauth.callbackUrl(s.id)) : ""}`
          : ""
      }
      </td>
    </tr>`;
}

const PANEL_STYLE =
  "margin-top:12px;padding:12px;border:1px solid var(--vos-border,#ddd);border-radius:6px";

/** A titled, bordered panel for one add form; findable by role=group + title. */
function renderAddPanel(
  id: string,
  title: string,
  hint: string,
  form: string,
): string {
  return `
      <section role="group" id="${id}" aria-labelledby="${id}-title" style="${PANEL_STYLE}">
        <h3 id="${id}-title" style="font-size:14px;margin:0">${escapeHtml(title)}</h3>
        <p style="color:var(--vos-text-muted);font-size:12px;margin:2px 0 0">${escapeHtml(hint)}</p>${form}
      </section>`;
}

function renderAddBuiltinForm(agentId: string): string {
  const action = `/admin/agents/${escapeHtml(agentId)}/mcp-servers`;
  return renderAddPanel(
    "add-mcp-builtin-slack-section",
    "Built-in Slack",
    "Use the platform's Slack integration; no command or URL needed.",
    `
      <form method="POST" action="${action}" id="add-mcp-builtin-slack-form" style="display:flex;flex-direction:column;gap:8px;margin-top:12px;max-width:420px">
        <input type="hidden" name="transport" value="builtin" />
        <input type="hidden" name="builtin" value="slack" />
        ${SLACK_BUILTIN_TOOLS.map((t) => `<input type="hidden" name="toolAllowlist" value="${t}" />`).join("")}
        <p style="font-size:12px;color:var(--vos-text-muted);margin:0">Added with every Slack tool allowed. Edit the entry to narrow tools or channels.</p>
        <button type="submit" class="btn btn-primary" style="align-self:flex-start">Add built-in Slack</button>
      </form>`,
  );
}

const HTTP_CREDENTIALS_EXAMPLE = "Authorization=Bearer <token>";
const HTTP_CREDENTIALS_HINT =
  "One Name=value header per line. Some servers need a 'Bearer ' prefix before the token, e.g. Name=Bearer <token>.";
const STDIO_CREDENTIALS_HINT =
  "Environment variables for the command, one NAME=value per line.";

/** Token fields of the HTTP form: saved as a secret the server references. */
function tokenSecretFields(secrets: AgentSecretsView): string {
  return `<fieldset style="border:0;padding:0;margin:0;display:flex;gap:8px;flex-wrap:wrap">
          <legend style="font-size:12px;font-weight:600">Token (stored as a secret)</legend>
          <select name="secretMode" class="form-input" title="Token secret">
            <option value="new">new secret</option>
            <option value="existing">existing secret</option>
          </select>
          <input name="secretHeader" type="text" class="form-input mono" value="Authorization" placeholder="header name" />
          <input name="secretScheme" type="text" class="form-input mono" value="Bearer" placeholder="scheme (optional)" />
          <input name="secretName" type="text" class="form-input mono" placeholder="secret name" />
          <input name="secretValue" type="password" class="form-input mono" placeholder="token (blank: no token secret)" autocomplete="new-password" />
          <select name="existingSecret" class="form-input" title="Existing secret">${existingSecretOptions(secrets)}</select>
        </fieldset>`;
}

function renderAddForm(agentId: string, secrets?: AgentSecretsView): string {
  const action = `/admin/agents/${escapeHtml(agentId)}/mcp-servers`;
  const form = (transport: "stdio" | "http") => {
    const http = transport === "http";
    const label = http ? "Headers (credentials)" : "Environment variables";
    const hint = http ? HTTP_CREDENTIALS_HINT : STDIO_CREDENTIALS_HINT;
    const placeholder = http ? HTTP_CREDENTIALS_EXAMPLE : "NAME=value";
    const cid = `add-mcp-${transport}-credentials`;
    return `
      <form method="POST" action="${action}" id="add-mcp-${transport}-form"${http && secrets ? " data-suggest-names" : ""} style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:flex-start">
        <input type="hidden" name="transport" value="${transport}" />
        <input name="name" type="text" class="form-input mono" placeholder="name (e.g. docs)" required />
        ${transportFields(transport)}
        ${http && secrets ? tokenSecretFields(secrets) : ""}
        <textarea name="toolAllowlist" class="form-input mono" rows="2" placeholder="tool allowlist, one per line (required for tools to be exposed)"></textarea>
        ${toolPicker()}
        <input name="identityLabel" type="text" class="form-input" placeholder="connected as (optional)" />
        <div style="display:flex;flex-direction:column;gap:2px">
          <label for="${cid}" style="font-size:12px;font-weight:600">${escapeHtml(label)}</label>
          <textarea id="${cid}" name="credentials" class="form-input mono" rows="2" placeholder="${escapeHtml(placeholder)}" autocomplete="off"></textarea>
          <span style="color:var(--vos-text-muted);font-size:11px">${escapeHtml(hint)}</span>
        </div>
        <button type="submit" class="btn btn-primary">Add ${transport} server</button>
      </form>`;
  };
  return `${renderAddPanel("add-mcp-http-section", "HTTP server with token", "Use this when the server takes an API key or Bearer header.", form("http"))}${renderAddPanel("add-mcp-stdio-section", "Command (stdio)", "Use this for a local command-line server that the agent runs itself.", form("stdio"))}
      <p style="color:var(--vos-text-muted);font-size:12px;margin-top:8px">${escapeHtml(CREDENTIAL_HELP_ADD)}</p>${secrets ? SUGGEST_NAMES_JS : ""}`;
}

function renderProbeForm(agentId: string): string {
  return renderAddPanel(
    "add-mcp-oauth-section",
    "Connect with OAuth",
    "Use this when the server signs you in; we check it first.",
    `
      <form method="POST" action="/admin/agents/${escapeHtml(agentId)}/mcp-servers/probe" id="add-mcp-url-form" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:flex-start">
        <input name="name" type="text" class="form-input mono" placeholder="name (e.g. docs)" required />
        <input name="url" type="text" class="form-input mono" placeholder="https://mcp.example.com/mcp" required />
        <button type="submit" class="btn btn-primary">Check server</button>
      </form>`,
  );
}

const SAVE_BUTTON = `<button type="submit" class="btn btn-primary" style="align-self:flex-start;font-size:12px">`;

/** The next step after a probe: Connect, a masked token field, or save. */
function renderProbeStep(
  agentId: string,
  step: McpProbeStep,
  opts: McpCardOptions,
  servers: readonly McpServerItem[],
): string {
  const action = `/admin/agents/${escapeHtml(agentId)}/mcp-servers`;
  const hidden = `<input type="hidden" name="transport" value="http" />
        <input type="hidden" name="name" value="${escapeHtml(step.name)}" />
        <input type="hidden" name="url" value="${escapeHtml(step.url)}" />`;
  const wrap = (kind: string, body: string) =>
    `<div id="mcp-probe-step" data-probe="${kind}" style="margin-top:12px;padding:12px;border:1px solid var(--vos-border,#ddd);border-radius:6px">
        <div style="font-size:13px;margin-bottom:6px"><strong>${escapeHtml(step.name)}</strong> <span class="mono">${escapeHtml(step.url)}</span></div>
        ${body}
      </div>`;
  if (step.authType === "oauth") {
    const server = step.serverId
      ? servers.find((x) => x.id === step.serverId)
      : undefined;
    if (!server || !opts.oauth) return "";
    return wrap(
      "oauth",
      `<p style="font-size:12px;margin:0 0 6px">This server uses OAuth${step.issuer ? ` (${escapeHtml(step.issuer)})` : ""}. Connect to sign in as the account the agent should use.</p>
        ${renderConnectForm(agentId, server.id, opts.oauth.callbackUrl(server.id), "Connect", step.supportsAutoRegistration)}`,
    );
  }
  if (step.authType === "header") {
    return wrap(
      "header",
      `<form method="POST" action="${action}" style="display:flex;flex-direction:column;gap:6px;min-width:280px">
        ${hidden}
        <p style="font-size:12px;margin:0">This server needs a token sent as a header. The token is write-only.</p>
        <input name="headerName" type="text" class="form-input mono" value="Authorization" placeholder="header name" required />
        <input name="headerToken" type="password" class="form-input mono" placeholder="token" autocomplete="new-password" required />
        ${opts.secrets ? `<input name="secretName" type="text" class="form-input mono" title="Name of the secret that stores the token" value="${escapeHtml(suggestRouteNames(step.name).secretName)}" required />` : ""}
        <input name="identityLabel" type="text" class="form-input" placeholder="connected as (optional)" />
        ${SAVE_BUTTON}Save server</button>
      </form>`,
    );
  }
  return wrap(
    "none",
    `<form method="POST" action="${action}" style="display:flex;flex-direction:column;gap:6px">
        ${hidden}
        <p style="font-size:12px;margin:0">This server is open: no sign-in or token is needed.</p>
        ${SAVE_BUTTON}Save server</button>
      </form>`,
  );
}

/** The MCP Servers card. `canManage` false renders the list only. */
export function renderMcpServersCard(
  agentId: string,
  servers: readonly McpServerItem[],
  canManage: boolean,
  opts?: McpCardOptions,
): string {
  const hasSlack = servers.some(
    (s) => s.transport === "builtin" && s.builtin === "slack",
  );
  const rows =
    servers.map((s) => renderRow(agentId, s, canManage, opts)).join("\n") ||
    `<tr><td colspan="11" class="empty-state">No MCP servers.</td></tr>`;
  return `<div class="card" id="mcp-servers-card">
      <div class="card-title">MCP Servers</div>
      <div class="data-table-wrapper">
        <table class="data-table" id="mcp-servers-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Transport</th>
              <th>Command / URL</th>
              <th>Args</th>
              <th>Allowlist</th>
              <th>Credentials</th>
              <th>Access</th>
              <th>Identity</th>
              <th>Status</th>
              <th>State</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
      ${canManage && opts?.oauth ? renderProbeForm(agentId) : ""}
      ${canManage && opts?.oauth && opts.probe ? renderProbeStep(agentId, opts.probe, opts, servers) : ""}
      ${canManage ? renderAddForm(agentId, opts?.secrets) : ""}
      ${canManage ? TOOL_PICKER_JS : ""}
      ${canManage && !hasSlack ? renderAddBuiltinForm(agentId) : ""}
    </div>`;
}
