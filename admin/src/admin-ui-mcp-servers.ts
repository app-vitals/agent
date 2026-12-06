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

import { escapeHtml } from "./admin-ui-styles.ts";
import { MASKED_CREDENTIAL } from "./agent-mcp-servers.ts";

/** One server as the card renders it (the masked admin wire shape). */
export interface McpServerItem {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command: string | null;
  args: string[];
  url: string | null;
  toolAllowlist: string[];
  enabled: boolean;
  /** Credential names mapped to the masked placeholder. */
  credentials: Record<string, string>;
  /** Who authorized the connection; null for servers added before MCP-1.3. */
  authorizedBy?: string | null;
  /** Free text: the account the server connects as. */
  identityLabel?: string | null;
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

function identityCell(s: McpServerItem): string {
  const connected = s.identityLabel
    ? `<div data-identity-label>connected as ${escapeHtml(s.identityLabel)}</div>`
    : "";
  const by = s.authorizedBy
    ? `<div data-authorized-by>authorized by ${escapeHtml(s.authorizedBy)}</div>`
    : "";
  return connected || by
    ? `${connected}${by}`
    : `<span style="color:var(--vos-text-muted)">unknown</span>`;
}

function renderRow(
  agentId: string,
  s: McpServerItem,
  canManage: boolean,
): string {
  const base = `/admin/agents/${escapeHtml(agentId)}/mcp-servers/${escapeHtml(s.id)}`;
  const target = s.transport === "http" ? s.url : s.command;
  const nameField = `<input name="name" type="text" class="form-input mono" value="${escapeHtml(s.name)}" required />`;
  return `<tr data-mcp-server="${escapeHtml(s.name)}"${s.enabled ? "" : ' style="opacity:.6"'}>
      <td class="mono">${escapeHtml(s.name)}</td>
      <td>${badge(s.transport, "gray")}</td>
      <td class="mono">${escapeHtml(target ?? "")}</td>
      <td class="mono">${s.args.map((a) => escapeHtml(a)).join(" ")}</td>
      <td class="mono">${s.toolAllowlist.length === 0 ? `<span style="color:var(--vos-text-muted)">all tools</span>` : s.toolAllowlist.map((t) => escapeHtml(t)).join(", ")}</td>
      <td>${credentialsCell(s.credentials)}</td>
      <td>${identityCell(s)}</td>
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
            ${nameField}
            ${transportFields(s.transport, s)}
            <textarea name="toolAllowlist" class="form-input mono" rows="2" placeholder="tool allowlist, one per line (blank = all tools)">${escapeHtml(s.toolAllowlist.join("\n"))}</textarea>
            <input name="identityLabel" type="text" class="form-input" placeholder="connected as (e.g. bot account name)" value="${escapeHtml(s.identityLabel ?? "")}" />
            <textarea name="credentials" class="form-input mono" rows="3" placeholder="NAME=value (blank keeps stored credentials)" autocomplete="off"></textarea>
            <p style="font-size:12px;color:var(--vos-text-muted);margin:0">${escapeHtml(CREDENTIAL_HELP_EDIT)}</p>
            <button type="submit" class="btn btn-primary" style="align-self:flex-start;font-size:12px">Save</button>
          </form>
        </details>`
          : ""
      }
      </td>
    </tr>`;
}

function renderAddForm(agentId: string): string {
  const action = `/admin/agents/${escapeHtml(agentId)}/mcp-servers`;
  const form = (transport: "stdio" | "http") => `
      <form method="POST" action="${action}" id="add-mcp-${transport}-form" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:flex-start">
        <input type="hidden" name="transport" value="${transport}" />
        <input name="name" type="text" class="form-input mono" placeholder="name (e.g. docs)" required />
        ${transportFields(transport)}
        <textarea name="toolAllowlist" class="form-input mono" rows="2" placeholder="tool allowlist, one per line (blank = all tools)"></textarea>
        <input name="identityLabel" type="text" class="form-input" placeholder="connected as (optional)" />
        <textarea name="credentials" class="form-input mono" rows="2" placeholder="NAME=value" autocomplete="off"></textarea>
        <button type="submit" class="btn btn-primary">Add ${transport} server</button>
      </form>`;
  return `${form("stdio")}${form("http")}
      <p style="color:var(--vos-text-muted);font-size:12px;margin-top:8px">${escapeHtml(CREDENTIAL_HELP_ADD)}</p>`;
}

/** The MCP Servers card. `canManage` false renders the list only. */
export function renderMcpServersCard(
  agentId: string,
  servers: readonly McpServerItem[],
  canManage: boolean,
): string {
  const rows =
    servers.map((s) => renderRow(agentId, s, canManage)).join("\n") ||
    `<tr><td colspan="9" class="empty-state">No MCP servers.</td></tr>`;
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
              <th>Identity</th>
              <th>State</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
      ${canManage ? renderAddForm(agentId) : ""}
    </div>`;
}
