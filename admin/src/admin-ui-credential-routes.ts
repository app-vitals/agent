/**
 * admin/src/admin-ui-credential-routes.ts
 * Agent detail page, Configuration section: the Credential routes card. It
 * lists the agent's routes (generated platform routes and custom ones) with
 * kind, upstream, credential source and whether a credential is available.
 * It never renders a credential value: only the source name and a yes/no.
 *
 * Custom routes can be added, edited and deleted by callers who can manage
 * the agent (literal credentials only). The secret is write-only: an input
 * never carries a value, and leaving it blank on edit keeps the stored one.
 * Platform-managed routes are never editable. Platform groups are always on,
 * so there is no switch.
 */

import {
  CUSTOM_PLATFORM_SOURCE_NAMES,
  credentialSourceTokenVar,
  PLATFORM_SOURCE_PREFIX,
  platformCredentialSource,
  platformRecordName,
} from "@app-vitals/agent-lib/credential-source";
import { escapeHtml } from "./admin-ui-styles.ts";
import {
  type AgentCredentialRouteView,
  CREDENTIAL_ROUTE_KINDS,
  type CredentialRouteKind,
  type CredentialRoutePolicy,
} from "./agent-credential-routes.ts";
import { PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX } from "./default-credential-routes.ts";
import { SECRET_SOURCE_PREFIX } from "./secret-references.ts";

/** One route as the card renders it. Carries no credential value. */
export interface CredentialRouteItem {
  /** Route id; the edit and delete forms address a stored route by it. */
  id?: string;
  /** Method allowlist of the policy. */
  methods?: string[];
  /** Path allowlist of the policy. */
  paths?: string[];
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  /** `platform:NAME`, `github-app`, `secret:NAME` or `literal`. */
  credentialSource: string;
  /** Generated from code (a platform group) rather than stored. */
  generated: boolean;
  /** A credential is available now (never its value). */
  available: boolean;
  /** CFGUX-10.6: where the row comes from; absent reads as custom. */
  source?: "template" | "custom";
}

/** What the page knows about an agent, to judge credential availability. */
export interface CredentialAvailabilityInput {
  /** Names of the agent's env keys (values are never passed in). */
  envKeys: ReadonlySet<string>;
  /** Names in the runtime credential record (no values). Optional. */
  runtimeCredentialNames?: ReadonlySet<string>;
  /** The agent has a GitHub App. */
  hasGithubApp: boolean;
  /** Ids of `secret:NAME` routes whose secret would be sent. Optional. */
  availableSecretRouteIds?: ReadonlySet<string>;
}

export function toCredentialRouteItem(
  view: AgentCredentialRouteView,
  input: CredentialAvailabilityInput,
): CredentialRouteItem {
  const source = view.credentialSource;
  let available: boolean;
  // The broker holds a token for an App agent and for a PAT agent alike; the
  // PAT counts only when the runtime credential record holds it.
  if (source === "github-app")
    available =
      input.hasGithubApp ||
      input.runtimeCredentialNames?.has("GH_TOKEN") === true;
  else if (source === "literal") available = view.hasLiteral;
  else if (source.startsWith(SECRET_SOURCE_PREFIX))
    // The service decides: the agent receives the secret and, for a shared
    // account secret, its destination is approved.
    available = input.availableSecretRouteIds?.has(view.id) === true;
  else {
    // `platform:NAME`: a record-backed source (slack-bot, groq, elevenlabs,
    // admin) is resolved from the runtime credential record only, so a
    // leftover bundle copy does not count; the others read the env var.
    const platform = source.startsWith(PLATFORM_SOURCE_PREFIX)
      ? platformCredentialSource(source.slice(PLATFORM_SOURCE_PREFIX.length))
      : null;
    const recordName = platform ? platformRecordName(platform) : null;
    if (recordName !== null)
      available = input.runtimeCredentialNames?.has(recordName) === true;
    else {
      const tokenVar = credentialSourceTokenVar(source);
      available = tokenVar !== null && input.envKeys.has(tokenVar);
    }
  }
  return {
    id: view.id,
    methods: view.policy.methods,
    paths: view.policy.paths,
    name: view.name,
    kind: view.kind,
    upstream: view.upstream,
    credentialSource: source,
    generated: view.id.startsWith(PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX),
    available,
    source: view.source === "template" ? "template" : "custom",
  };
}

/** What the card needs to render its controls. */
export interface CredentialRoutesCardOptions {
  /** The agent the forms post to. */
  agentId: string;
  /** Caller may add, edit and delete custom routes. */
  canManage: boolean;
  /** Validation or conflict message from the last submit, shown inline. */
  error?: string;
}

const BTN = 'style="font-size:11px;padding:3px 8px"';

function routeKindOptions(selected?: string): string {
  return CREDENTIAL_ROUTE_KINDS.map(
    (k) =>
      `<option value="${k}"${k === selected ? " selected" : ""}>${k}</option>`,
  ).join("");
}

/** Shared fields of the add and edit forms. Never renders a secret value. */
function routeFields(r?: CredentialRouteItem): string {
  const literal = !r || r.credentialSource === "literal";
  const valueField = literal
    ? `<input name="credentialValue" type="password" class="form-input mono" placeholder="${r ? "secret (blank keeps the stored one)" : "secret (write-only)"}" autocomplete="new-password" />`
    : "";
  return `<input name="name" type="text" class="form-input mono" placeholder="name (e.g. widgets)" value="${escapeHtml(r?.name ?? "")}" required />
        <select name="kind" class="form-input">${routeKindOptions(r?.kind)}</select>
        <input name="upstream" type="text" class="form-input mono" placeholder="https://api.example.com" value="${escapeHtml(r?.upstream ?? "")}" required />
        <input name="methods" type="text" class="form-input mono" placeholder="methods, comma separated (e.g. GET,POST or *)" value="${escapeHtml((r?.methods ?? ["GET"]).join(","))}" required />
        <textarea name="paths" class="form-input mono" rows="2" placeholder="paths, one per line (e.g. /v1/**)" required>${escapeHtml((r?.paths ?? ["/**"]).join("\n"))}</textarea>
        ${valueField}`;
}

/** CFGUX-10.6: Template or Agent label of a row; generated rows are Default. */
function sourceBadge(r: CredentialRouteItem): string {
  if (r.generated) {
    return ` <span data-source="built-in" class="badge badge-template">Default</span>`;
  }
  return r.source === "template"
    ? ` <span data-source="template" class="badge badge-template">Template</span>`
    : ` <span data-source="custom" class="badge badge-gray">Agent</span>`;
}

function renderRow(
  r: CredentialRouteItem,
  opts: CredentialRoutesCardOptions | undefined,
  editable: boolean,
): string {
  let actions = "";
  if (editable && opts?.canManage && r.id) {
    const base = `/admin/agents/${escapeHtml(opts.agentId)}/credential-routes/${escapeHtml(r.id)}`;
    actions = `
        <form method="POST" action="${base}/delete" style="display:inline">
          <button type="submit" class="btn btn-danger" ${BTN}>Delete</button>
        </form>
        <details style="margin-top:6px">
          <summary class="btn btn-secondary" style="cursor:pointer;font-size:11px;padding:3px 8px;list-style:none;display:inline-block">Edit</summary>
          <form method="POST" action="${base}/update" class="edit-credential-route-form" style="display:flex;flex-direction:column;gap:6px;margin-top:6px;min-width:280px">
            ${routeFields(r)}
            <button type="submit" class="btn btn-primary" style="align-self:flex-start;font-size:12px">Save</button>
          </form>
        </details>`;
  }
  const actionCell = editable && opts?.canManage ? `<td>${actions}</td>` : "";
  return `<tr data-credential-route="${escapeHtml(r.name)}">
              <td>${escapeHtml(r.name)}${sourceBadge(r)}</td>
              <td>${escapeHtml(r.kind)}</td>
              <td>${escapeHtml(r.upstream)}</td>
              <td>${escapeHtml(r.credentialSource)}</td>
              <td>${r.generated ? "generated" : "custom"}</td>
              <td data-credential="${r.available ? "available" : "missing"}">${r.available ? "available" : "missing"}</td>${actionCell}
            </tr>`;
}

function tableHead(withActions: boolean): string {
  return `<thead>
            <tr>
              <th>Name</th>
              <th>Kind</th>
              <th>Upstream</th>
              <th>Source</th>
              <th>Origin</th>
              <th>Credential</th>${withActions ? "\n              <th></th>" : ""}
            </tr>
          </thead>`;
}

const NO_CUSTOM_ROUTES =
  "No custom credential routes. Platform routes (task store, admin, chat, git) are managed for you.";

const ADD_HELP =
  "Use a stored secret, or name a platform-held credential (Slack bot token, Groq or ElevenLabs key) and no secret is needed. The secret is write-only and never shown again; leave it blank when editing to keep the stored one.";

function renderAddForm(agentId: string): string {
  const action = `/admin/agents/${escapeHtml(agentId)}/credential-routes`;
  return `
      <form method="POST" action="${action}" id="add-credential-route-form" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:flex-start">
        ${routeFields()}
        <select name="platformCredential" class="form-input" title="Credential source">
          <option value="">stored secret (literal)</option>${CUSTOM_PLATFORM_SOURCE_NAMES.map((n) => `<option value="${escapeHtml(n)}">platform:${escapeHtml(n)}</option>`).join("")}
        </select>
        <button type="submit" class="btn btn-primary">Add route</button>
      </form>
      <p style="color:var(--vos-text-muted);font-size:12px;margin-top:8px">${escapeHtml(ADD_HELP)}</p>`;
}

/**
 * Custom routes are shown to everyone. Generated platform routes are shown
 * only to platform admins, inside a collapsed section, and are never
 * editable. Add, edit and delete controls render only when `opts.canManage`.
 */
export function renderCredentialRoutesCard(
  routes: readonly CredentialRouteItem[],
  isAdmin: boolean,
  opts?: CredentialRoutesCardOptions,
): string {
  const custom = routes.filter((r) => !r.generated);
  const generated = routes.filter((r) => r.generated);
  const manage = opts?.canManage === true;
  const cols = manage ? 7 : 6;
  const rows =
    custom.map((r) => renderRow(r, opts, true)).join("\n") ||
    `<tr><td colspan="${cols}" class="empty-state">${NO_CUSTOM_ROUTES}</td></tr>`;
  const platformSection =
    isAdmin && generated.length > 0
      ? `
      <details id="credential-routes-platform">
        <summary>Platform-managed routes</summary>
        <div class="data-table-wrapper">
          <table class="data-table" id="credential-routes-platform-table">
            ${tableHead(false)}
            <tbody>
              ${generated.map((r) => renderRow(r, opts, false)).join("\n")}
            </tbody>
          </table>
        </div>
      </details>`
      : "";
  const error = opts?.error
    ? `<div class="alert alert-error" id="credential-routes-error">${escapeHtml(opts.error)}</div>`
    : "";
  return `<div class="card" id="credential-routes-card">
      <div class="card-title">Credential routes</div>${error}
      <div class="data-table-wrapper">
        <table class="data-table" id="credential-routes-table">
          ${tableHead(manage)}
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>${manage && opts ? renderAddForm(opts.agentId) : ""}${platformSection}
    </div>`;
}

/** Fields of the add and edit forms, parsed. Carries the secret only in memory. */
export interface CredentialRouteFormFields {
  name: string;
  kind: string;
  upstream: string;
  policy: CredentialRoutePolicy;
  /** Blank input is omitted so an edit keeps the stored secret. */
  credentialValue?: string;
  /** Platform-held credential name chosen in the add form; blank means a literal. */
  platformCredential?: string;
}

/** Reads the add/edit form. Validation is left to the service (422). */
export function readCredentialRouteForm(
  form: FormData,
): CredentialRouteFormFields {
  const text = (k: string) => form.get(k)?.toString() ?? "";
  const list = (raw: string, sep: RegExp) =>
    raw
      .split(sep)
      .map((v) => v.trim())
      .filter((v) => v !== "");
  const value = text("credentialValue");
  const platform = text("platformCredential").trim();
  return {
    name: text("name").trim(),
    kind: text("kind").trim(),
    upstream: text("upstream").trim(),
    policy: {
      methods: list(text("methods"), /[,\s]+/),
      paths: list(text("paths"), /\r?\n/),
    },
    ...(value === "" ? {} : { credentialValue: value }),
    ...(platform === "" ? {} : { platformCredential: platform }),
  };
}
