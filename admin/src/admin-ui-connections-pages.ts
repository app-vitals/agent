/**
 * admin/src/admin-ui-connections-pages.ts
 * Markup of the Connections tab's shared parts: what a row says about its
 * credential, the stored token forms, the secret forms on a row, the secrets
 * tied to no connection,
 * the secret fields of the generic forms and the Overview's needs-setup list.
 * Takes names and flags only; no value is ever rendered.
 */

import { escapeHtml } from "./admin-ui-styles.ts";
import {
  type ConnectionAccess,
  type ConnectionSource,
  DELIVERY_LABELS,
  type NeedsSetupItem,
  type RowSecret,
  SOURCE_LABELS,
  type StandaloneSecret,
} from "./connection-rows.ts";
import type { EffectiveSecret, SecretDelivery } from "./secret-store.ts";

/** An account secret an owner may attach: its id and name only. */
export interface AttachableSecret {
  id: string;
  name: string;
}

/** What the page knows about the agent's secrets. Never a value. */
export interface AgentSecretsView {
  effective: readonly EffectiveSecret[];
  /** A platform admin, or the owner of the agent's account. */
  mayUseAccountSecrets: boolean;
  accountId: string | null;
  /** Account secrets not yet attached to the agent; owners and admins only. */
  accountSecrets: readonly AttachableSecret[];
  /** Every account secret, attached or not, for the model sign-in picker. */
  allAccountSecrets?: readonly AttachableSecret[];
  /** MCP servers whose shared secrets are approved. */
  approvedMcpServerIds?: ReadonlySet<string>;
  /** Names whose value the agent never receives, even when exposed. */
  unreadableNames?: ReadonlySet<string>;
}

const MUTED = "font-size:12px;color:var(--vos-text-muted)";
const SMALL_BTN = 'style="font-size:11px;padding:3px 8px"';

const agentBase = (agentId: string): string =>
  `/admin/agents/${escapeHtml(agentId)}`;

/** A stored token the Connections tab sets, replaces and removes. */
export interface ConnectionToken {
  name: string;
  label: string;
}

export const CHAT_CONNECTION_TOKENS: readonly ConnectionToken[] = [
  { name: "SLACK_BOT_TOKEN", label: "Slack bot token" },
  { name: "SLACK_APP_TOKEN", label: "Slack app-level token" },
];

export const SOURCE_CONTROL_CONNECTION_TOKEN: ConnectionToken = {
  name: "GH_TOKEN",
  label: "GitHub personal access token",
};

export const VOICE_CONNECTION_TOKENS: readonly ConnectionToken[] = [
  { name: "GROQ_API_KEY", label: "Groq API key" },
  { name: "ELEVENLABS_API_KEY", label: "ElevenLabs API key" },
];

export const CONNECTION_TOKEN_NAMES: readonly string[] = [
  ...CHAT_CONNECTION_TOKENS,
  SOURCE_CONTROL_CONNECTION_TOKEN,
  ...VOICE_CONNECTION_TOKENS,
].map((t) => t.name);

export interface ConnectionTokenRowOptions {
  agentId: string;
  token: ConnectionToken;
  /** The runtime credential record holds a value. */
  stored: boolean;
  removeLabel?: string;
}

/** Set or replace, and remove, one stored token. The value is write-only. */
export function renderConnectionToken(opts: ConnectionTokenRowOptions): string {
  const { token, stored } = opts;
  const action = `${agentBase(opts.agentId)}/connection-tokens/${token.name}`;
  const remove = stored
    ? `<form method="POST" action="${action}/delete">
          <button type="submit" class="btn btn-danger" ${SMALL_BTN}>${opts.removeLabel ?? "Remove"}</button>
        </form>`
    : "";
  return `<div data-connection-token="${token.name}" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
        <span style="font-size:13px">${token.label}: ${stored ? "stored" : "not set"}</span>
        <form method="POST" action="${action}" style="display:flex;gap:6px">
          ${valueInput(`${stored ? "new " : ""}${token.label}`)}
          <button type="submit" class="btn btn-secondary" ${SMALL_BTN}>${stored ? "Replace" : "Save"}</button>
        </form>
        ${remove}
      </div>`;
}

export function renderRowSource(source: ConnectionSource): string {
  return `<span class="badge badge-gray" data-row-source="${source}">${SOURCE_LABELS[source]}</span>`;
}

/** Delivery, status, reader and origin of one connection. */
export function renderAccess(
  access: ConnectionAccess,
  attrs: string = "",
): string {
  const line = (term: string, value: string) =>
    `<div><dt style="display:inline;font-weight:600">${term}:</dt> <dd style="display:inline;margin:0">${escapeHtml(value)}</dd></div>`;
  return `<dl class="connection-access"${attrs} data-state="${access.state}" style="font-size:12px;margin:0 0 8px">
        ${line("Delivery", DELIVERY_LABELS[access.delivery])}
        ${line("Source", SOURCE_LABELS[access.source])}
        ${line("Status", access.status)}
        ${line("Read by", access.reader)}
        ${line("Comes from", access.origin)}
      </dl>`;
}

const valueInput = (label: string): string =>
  `<input name="value" type="password" class="form-input mono" placeholder="${escapeHtml(label)}" autocomplete="new-password" required />`;

/** Replace the value of one of the agent's own secrets. */
function replaceForm(agentId: string, name: string): string {
  return `<form method="POST" action="${agentBase(agentId)}/secrets/${escapeHtml(name)}/replace" style="display:flex;gap:6px;margin-top:4px">
          ${valueInput(`new value of ${name}`)}
          <button type="submit" class="btn btn-secondary" ${SMALL_BTN}>Replace</button>
        </form>`;
}

/** Give a secret a connection names but the agent does not have. */
function addMissingForm(agentId: string, name: string): string {
  return `<form method="POST" action="${agentBase(agentId)}/secrets" style="display:flex;gap:6px;margin-top:4px">
          <input type="hidden" name="name" value="${escapeHtml(name)}" />
          <input type="hidden" name="delivery" value="broker" />
          ${valueInput(`value of ${name}`)}
          <button type="submit" class="btn btn-secondary" ${SMALL_BTN}>Add value</button>
        </form>`;
}

function sharedNote(view: AgentSecretsView, name: string): string {
  const manage =
    view.mayUseAccountSecrets && view.accountId
      ? ` <a href="/admin/settings/secrets?accountId=${escapeHtml(encodeURIComponent(view.accountId))}">Manage in Settings &gt; Secrets</a>`
      : " (read-only here)";
  return `<div style="${MUTED}">${escapeHtml(name)}: shared secret${manage}</div>`;
}

/** What the delivery, delete and detach buttons of one secret need. */
interface SecretControlTarget {
  name: string;
  owner: "agent" | "account";
  delivery: SecretDelivery;
  /** Set, with attachmentId, for a shared secret attached to this agent. */
  secretId?: string;
  attachmentId?: string;
}

/**
 * Delivery and delete (own) or detach (shared, for owners and admins) buttons.
 * Empty when the viewer may do neither: a member on a shared secret, or anyone
 * on one a template attaches.
 */
function secretButtons(
  agentId: string,
  s: SecretControlTarget,
  view: AgentSecretsView,
): string {
  const next = s.delivery === "exposed" ? "broker" : "exposed";
  const nextLabel =
    next === "exposed"
      ? "Expose to the agent (it can read the value)"
      : "Use the broker";
  const button = (action: string, label: string, hidden: string, cls: string) =>
    `<form method="POST" action="${action}" style="display:inline">${hidden}
          <button type="submit" class="btn ${cls}" ${SMALL_BTN}>${label}</button>
        </form>`;
  const delivery = `<input type="hidden" name="delivery" value="${next}" />`;
  if (s.owner === "agent") {
    const base = `${agentBase(agentId)}/secrets/${escapeHtml(s.name)}`;
    return `${button(`${base}/delivery`, nextLabel, delivery, "btn-secondary")}
        ${button(`${base}/delete`, "Delete", "", "btn-danger")}`;
  }
  if (!view.mayUseAccountSecrets || !s.secretId || !s.attachmentId) return "";
  const base = `${agentBase(agentId)}/secret-attachments/${escapeHtml(s.attachmentId)}`;
  const id = `<input type="hidden" name="secretId" value="${escapeHtml(s.secretId)}" />`;
  return `${button(`${base}/delivery`, nextLabel, id + delivery, "btn-secondary")}
        ${button(`${base}/delete`, "Detach", id, "btn-danger")}`;
}

/** The buttons of the secret a connection names, when the agent has it. */
function rowButtons(
  agentId: string,
  name: string,
  view: AgentSecretsView,
  canManage: boolean,
): string {
  const s = view.effective.find((e) => e.name === name);
  if (!canManage || !s) return "";
  return secretButtons(
    agentId,
    {
      name,
      owner: s.source,
      delivery: s.delivery,
      ...(s.source === "account" && s.via === "agent"
        ? { secretId: s.secretId, attachmentId: s.attachmentId }
        : {}),
    },
    view,
  );
}

/** The secret controls on a connection's row. */
export function renderRowSecrets(
  agentId: string,
  secrets: readonly RowSecret[],
  view: AgentSecretsView | undefined,
  canManage: boolean,
): string {
  if (!view) return "";
  return secrets
    .map((s) => {
      const buttons = rowButtons(agentId, s.name, view, canManage);
      if (s.owner === "account") {
        return `${sharedNote(view, s.name)}${buttons}`;
      }
      if (!canManage) return "";
      return s.owner === "agent"
        ? `${replaceForm(agentId, s.name)}${buttons}`
        : addMissingForm(agentId, s.name);
    })
    .join("");
}

/** `<option>`s of the secrets a generic form may reference. */
export function existingSecretOptions(view: AgentSecretsView): string {
  const usable = view.effective.filter(
    (s) => s.source === "agent" || view.mayUseAccountSecrets,
  );
  return `<option value="">choose an existing secret</option>${usable
    .map(
      (s) =>
        `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}${s.source === "account" ? " (shared)" : ""}</option>`,
    )
    .join("")}`;
}

/**
 * Fills the secret and variable names of the generic forms from the name field
 * until the operator types their own. Mirrors suggestRouteNames.
 */
export const SUGGEST_NAMES_JS: string = `<script data-suggest-route-names>
      (function() {
        var suffix = { urlEnvVar: '_URL', tokenEnvVar: '_TOKEN', secretName: '_TOKEN' };
        document.addEventListener('input', function(e) {
          var t = e.target;
          if (!(t instanceof HTMLInputElement)) return;
          var form = t.closest('form[data-suggest-names]');
          if (!form) return;
          if (suffix[t.name]) { t.dataset.edited = t.value ? '1' : ''; return; }
          if (t.name !== 'name') return;
          var slug = t.value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
          if (/^[0-9]/.test(slug)) slug = '_' + slug;
          Object.keys(suffix).forEach(function(field) {
            var input = form.querySelector('input[name="' + field + '"]');
            if (input && !input.dataset.edited) input.value = slug ? slug + suffix[field] : '';
          });
        });
      })();
    </script>`;

function deliverySelect(selected: string): string {
  return `<select name="delivery" class="form-input" title="Delivery">
          <option value="broker"${selected === "broker" ? " selected" : ""}>credential broker (default)</option>
          <option value="exposed"${selected === "exposed" ? " selected" : ""}>exposed to the agent (it can read the value)</option>
        </select>`;
}

/** Replace, delivery and delete controls of a secret tied to no connection. */
function standaloneActions(
  agentId: string,
  s: StandaloneSecret,
  view: AgentSecretsView,
): string {
  const buttons = secretButtons(agentId, s, view);
  return s.owner === "agent"
    ? `${replaceForm(agentId, s.name)}
        ${buttons}`
    : `${sharedNote(view, s.name)}
        ${buttons}`;
}

export interface StandaloneSecretsCardOptions {
  agentId: string;
  secrets: readonly StandaloneSecret[];
  view: AgentSecretsView;
  canManage: boolean;
}

/** Secrets not tied to a connection, with the add and attach forms. */
export function renderStandaloneSecretsCard(
  opts: StandaloneSecretsCardOptions,
): string {
  const { agentId, view, canManage } = opts;
  const rows =
    opts.secrets
      .map(
        (s) => `<tr data-secret-row="${escapeHtml(s.name)}">
              <td class="mono">${escapeHtml(s.name)} ${renderRowSource(s.source)}</td>
              <td>${renderAccess({
                delivery: s.effectiveDelivery,
                source: s.source,
                state: s.effectiveDelivery === "undelivered" ? "off" : "ready",
                status: s.status,
                reader: s.reader,
                origin: s.origin,
                secrets: [],
              })}</td>
              <td>${canManage ? standaloneActions(agentId, s, view) : ""}</td>
            </tr>`,
      )
      .join("\n") ||
    `<tr><td colspan="3" class="empty-state">No other secrets.</td></tr>`;
  const add = canManage
    ? `<form method="POST" action="${agentBase(agentId)}/secrets" id="add-secret-form" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <input name="name" type="text" class="form-input mono" placeholder="NAME (e.g. API_KEY)" required />
        ${valueInput("value (write-only)")}
        ${deliverySelect("broker")}
        <button type="submit" class="btn btn-primary">Add secret</button>
      </form>`
    : "";
  const attach =
    canManage && view.mayUseAccountSecrets && view.accountSecrets.length > 0
      ? `<form method="POST" action="${agentBase(agentId)}/secret-attachments" id="attach-secret-form" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <select name="secretId" class="form-input" title="Shared secret" required>${view.accountSecrets
          .map(
            (a) =>
              `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`,
          )
          .join("")}</select>
        ${deliverySelect("broker")}
        <button type="submit" class="btn btn-secondary">Attach shared secret</button>
      </form>`
      : "";
  return `<div class="card" id="agent-secrets-card">
      <div class="card-title">Other secrets</div>
      <div class="data-table-wrapper">
        <table class="data-table" id="agent-secrets-table">
          <thead><tr><th>Name</th><th>Access</th><th></th></tr></thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>${add}${attach}
    </div>`;
}

/** The Overview's needs-setup list; empty when nothing needs setup. */
export function renderNeedsSetupCard(items: readonly NeedsSetupItem[]): string {
  if (items.length === 0) return "";
  return `<div class="card" id="needs-setup">
      <div class="card-title">Needs setup</div>
      <ul style="margin:0;padding-left:18px;font-size:13px">
        ${items
          .map(
            (i) =>
              `<li><strong>${escapeHtml(i.label)}</strong>: ${escapeHtml(i.reason)} <a href="${escapeHtml(i.href)}">Set up</a></li>`,
          )
          .join("\n        ")}
      </ul>
    </div>`;
}
