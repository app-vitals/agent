/**
 * admin/src/admin-ui-credential-routes.ts
 * Agent detail page, Connections tab: the Credential routes card. Each route
 * (generated platform routes and custom ones) is one row saying who can read
 * its credential and where it comes from; kind, upstream, policy and the
 * placeholder variables sit behind a details view. It never renders a
 * credential value: only names and a yes/no.
 *
 * Custom routes can be added, edited and deleted by callers who can manage
 * the agent. With the secret store wired, the add form creates (or picks) the
 * secret and the route in one submit. Values are write-only: an input never
 * carries one. A value stored on the route itself (an older route) is kept on
 * edit, but no form takes a new one.
 * Platform-managed routes are never editable. Platform groups are always on,
 * so there is no switch.
 */

import {
  CUSTOM_PLATFORM_SOURCE_NAMES,
  credentialSourceTokenVar,
  googleServiceAccountOf,
  NPM_PUBLIC_REGISTRY_URL,
  PLATFORM_SOURCE_PREFIX,
  platformCredentialSource,
  platformRecordName,
} from "@app-vitals/agent-lib/credential-source";
import {
  type AgentSecretsView,
  existingSecretOptions,
  renderAccess,
  renderRowSecrets,
  SUGGEST_NAMES_JS,
} from "./admin-ui-connections-pages.ts";
import { escapeHtml } from "./admin-ui-styles.ts";
import {
  type AgentCredentialRouteView,
  CREDENTIAL_ROUTE_KINDS,
  type CredentialRouteKind,
  type CredentialRoutePolicy,
  type CredentialRouteRule,
} from "./agent-credential-routes.ts";
import { type ConnectionAccess, routeAccess } from "./connection-rows.ts";
import { PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX } from "./default-credential-routes.ts";
import {
  SECRET_SOURCE_PREFIX,
  secretDestinationFingerprint,
} from "./secret-references.ts";

/** One route as the card renders it. Carries no credential value. */
export interface CredentialRouteItem {
  /** Route id; the edit and delete forms address a stored route by it. */
  id?: string;
  /** Method allowlist of the policy. */
  methods?: string[];
  /** Path allowlist of the policy. */
  paths?: string[];
  /** Method and path pairs allowed on top of `methods` x `paths`. */
  rules?: readonly CredentialRouteRule[];
  name: string;
  kind: CredentialRouteKind;
  upstream: string;
  /**
   * `platform:NAME`, `github-app`, `secret:NAME`,
   * `google-service-account:EMAIL` or `literal`.
   */
  credentialSource: string;
  /** Generated from code (a platform group) rather than stored. */
  generated: boolean;
  /** A credential is available now (never its value). */
  available: boolean;
  /** CFGUX-10.6: where the row comes from; absent reads as custom. */
  source?: "template" | "custom";
  /** False for a switched-off route; absent reads as enabled. */
  enabled?: boolean;
  /** The variables the runtime sets to the broker address and placeholder. */
  urlEnvVar?: string;
  tokenEnvVar?: string;
  /** `npm` routes: the private registry's scopes and the other registry. */
  scopes?: string[];
  publicUpstream?: string;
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
  /** Whether a Google service account is in the allowlist; absent: none is. */
  googleServiceAccountAllowed?: (email: string) => boolean;
}

export function toCredentialRouteItem(
  view: AgentCredentialRouteView,
  input: CredentialAvailabilityInput,
): CredentialRouteItem {
  const source = view.credentialSource;
  const google = googleServiceAccountOf(source);
  let available: boolean;
  // The broker holds a token for an App agent and for a PAT agent alike; the
  // PAT counts only when the runtime credential record holds it.
  if (source === "github-app")
    available =
      input.hasGithubApp ||
      input.runtimeCredentialNames?.has("GH_TOKEN") === true;
  else if (source === "literal") available = view.hasLiteral;
  else if (google !== null)
    available = input.googleServiceAccountAllowed?.(google) === true;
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
    ...(view.policy.rules ? { rules: view.policy.rules } : {}),
    name: view.name,
    kind: view.kind,
    upstream: view.upstream,
    credentialSource: source,
    generated: view.id.startsWith(PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX),
    available,
    source: view.source === "template" ? "template" : "custom",
    ...(view.enabled === false ? { enabled: false } : {}),
    ...(view.urlEnvVar ? { urlEnvVar: view.urlEnvVar } : {}),
    ...(view.tokenEnvVar ? { tokenEnvVar: view.tokenEnvVar } : {}),
    ...(view.scopes ? { scopes: view.scopes } : {}),
    ...(view.publicUpstream ? { publicUpstream: view.publicUpstream } : {}),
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
  /** The agent's secrets; present when the secret store is wired. */
  secrets?: AgentSecretsView;
  /** Names of the agent's env vars. */
  envKeys?: ReadonlySet<string>;
  /** Offer a Google service account as a route's credential. */
  googleServiceAccounts?: boolean;
}

const BTN = 'style="font-size:11px;padding:3px 8px"';

/** Said on every form that can save an npm route. */
export const NPM_BROKER_NOTE: string =
  "All of the agent's npm packages will download through the broker, not only the listed scopes. The broker uses the credential for the listed scopes only, and npm routes are read-only (GET and HEAD).";

/**
 * Shows a route form's npm fields only while its kind is npm, and hides the
 * fields npm ignores. The kind select carries `data-route-kind`.
 */
export const NPM_FORM_STYLE: string = `<style>
      form:has(select[data-route-kind] option[value="npm"]:checked) [data-not-npm] { display: none !important; }
      form:not(:has(select[data-route-kind] option[value="npm"]:checked)) [data-npm-only] { display: none !important; }
    </style>`;

/** The policy of an npm route made by a form: it has no method or path fields. */
export function defaultNpmPolicy(): CredentialRoutePolicy {
  return { methods: ["GET", "HEAD"], paths: ["/**"] };
}

function routeKindOptions(selected?: string): string {
  return CREDENTIAL_ROUTE_KINDS.map(
    (k) =>
      `<option value="${k}"${k === selected ? " selected" : ""}>${k}</option>`,
  ).join("");
}

/** Shared fields of the add and edit forms. Never renders a secret value. */
function routeFields(r?: CredentialRouteItem): string {
  return `<input name="name" type="text" class="form-input mono" placeholder="name (e.g. widgets)" value="${escapeHtml(r?.name ?? "")}" required />
        <select name="kind" class="form-input" data-route-kind>${routeKindOptions(r?.kind)}</select>
        <input name="upstream" type="text" class="form-input mono" title="Upstream URL (npm routes: the private registry, https)" placeholder="https://api.example.com" value="${escapeHtml(r?.upstream ?? "")}" required />
        <div data-npm-only style="display:flex;flex-direction:column;gap:6px;max-width:420px">
          <input name="scopes" type="text" class="form-input mono" title="Package scopes of the private registry" placeholder="scopes, comma separated (e.g. @example-scope)" value="${escapeHtml((r?.scopes ?? []).join(", "))}" />
          <input name="publicUpstream" type="text" class="form-input mono" title="Public registry, for every other package" placeholder="${NPM_PUBLIC_REGISTRY_URL}" value="${escapeHtml(r?.publicUpstream ?? NPM_PUBLIC_REGISTRY_URL)}" />
          <div style="font-size:12px;color:var(--vos-text-muted)">${escapeHtml(NPM_BROKER_NOTE)}</div>
        </div>
        <input name="methods" data-not-npm type="text" class="form-input mono" placeholder="methods, comma separated (e.g. GET,POST or *)" value="${escapeHtml((r?.methods ?? ["GET"]).join(","))}" required />
        <textarea name="paths" data-not-npm class="form-input mono" rows="2" placeholder="paths, one per line (e.g. /v1/**)" required>${escapeHtml((r?.paths ?? ["/**"]).join("\n"))}</textarea>`;
}

/** The URL and token variable names of an http route. */
function envVarFields(r?: CredentialRouteItem): string {
  return `<input name="urlEnvVar" data-not-npm type="text" class="form-input mono" title="URL variable: set to the route's broker address (http routes)" placeholder="URL variable (e.g. WIDGETS_URL)" value="${escapeHtml(r?.urlEnvVar ?? "")}" />
        <input name="tokenEnvVar" data-not-npm type="text" class="form-input mono" title="Token variable: set to a placeholder (optional)" placeholder="token variable (e.g. WIDGETS_TOKEN)" value="${escapeHtml(r?.tokenEnvVar ?? "")}" />`;
}

/** CFGUX-10.6: Template or Agent label of a row; generated rows are Default. */
function sourceBadge(r: CredentialRouteItem): string {
  if (r.generated) {
    return ` <span data-row-source="default" data-source="built-in" class="badge badge-template">Default</span>`;
  }
  return r.source === "template"
    ? ` <span data-row-source="template" data-source="template" class="badge badge-template">Template</span>`
    : ` <span data-row-source="agent" data-source="custom" class="badge badge-gray">Agent</span>`;
}

function accessOf(
  r: CredentialRouteItem,
  opts: CredentialRoutesCardOptions | undefined,
): ConnectionAccess {
  return routeAccess({
    ...r,
    secrets: new Map(opts?.secrets?.effective.map((s) => [s.name, s])),
    envKeys: opts?.envKeys ?? new Set(),
    ...(opts?.secrets?.unreadableNames
      ? { unreadableNames: opts.secrets.unreadableNames }
      : {}),
  });
}

const rulesText = (rules: readonly CredentialRouteRule[]): string =>
  rules.map((r) => `${r.method} ${r.path}`).join(", ");

/** Route internals and placeholders, folded away. */
function routeDetails(r: CredentialRouteItem): string {
  const line = (term: string, value: string) =>
    `<div>${term}: <span class="mono">${escapeHtml(value)}</span></div>`;
  return `<details data-route-details style="font-size:12px;margin-top:4px">
                <summary style="cursor:pointer;color:var(--vos-text-muted)">Route details</summary>
                ${line("Kind", r.kind)}
                ${line("Upstream", r.upstream)}
                ${r.scopes ? line("Scopes", r.scopes.join(", ")) : ""}
                ${r.publicUpstream ? line("Public registry", r.publicUpstream) : ""}
                ${line("Methods", (r.methods ?? []).join(", "))}
                ${line("Paths", (r.paths ?? []).join(", "))}
                ${r.rules?.length ? line("Extra rules", rulesText(r.rules)) : ""}
                ${line("Credential source", r.credentialSource)}
                ${line("Origin", r.generated ? "generated" : "custom")}
                ${line("URL variable", r.urlEnvVar ?? "none")}
                ${line("Token variable", r.tokenEnvVar ?? "none")}
              </details>`;
}

/**
 * The value the approval checkbox posts: a digest of what the edit form cannot
 * change but the approval covers. A save is refused when it no longer matches,
 * so an owner approves only what the page showed.
 */
export function routeApprovalToken(
  credentialSource: string,
  rules: readonly CredentialRouteRule[] | undefined,
  /** npm routes: the forms cannot change the methods and paths either. */
  npmPolicy?: CredentialRoutePolicy,
): string {
  return secretDestinationFingerprint([
    credentialSource,
    (rules ?? []).map((r) => [r.method, r.path]),
    ...(npmPolicy ? [npmPolicy.methods, npmPolicy.paths] : []),
  ]);
}

/** Owners approve sending a shared secret by saving with this ticked. */
function approveField(
  r: CredentialRouteItem,
  access: ConnectionAccess,
  opts: CredentialRoutesCardOptions,
): string {
  const shared = access.secrets.find((s) => s.owner === "account");
  if (!shared || r.available || !opts.secrets?.mayUseAccountSecrets) return "";
  const extra = r.rules?.length
    ? `, including these calls beyond the methods and paths above: <span class="mono">${escapeHtml(rulesText(r.rules))}</span>`
    : "";
  const npmPolicy =
    r.kind === "npm"
      ? { methods: r.methods ?? [], paths: r.paths ?? [] }
      : undefined;
  return `<label style="font-size:12px"><input type="checkbox" name="approveSecret" value="${routeApprovalToken(r.credentialSource, r.rules, npmPolicy)}" /> Approve sending the shared secret ${escapeHtml(shared.name)} to this destination${extra}</label>`;
}

function renderRow(
  r: CredentialRouteItem,
  opts: CredentialRoutesCardOptions | undefined,
  editable: boolean,
): string {
  const access = accessOf(r, opts);
  const manage = editable && opts?.canManage === true;
  let actions = "";
  if (manage && r.id) {
    const base = `/admin/agents/${escapeHtml(opts.agentId)}/credential-routes/${escapeHtml(r.id)}`;
    const credential =
      r.kind === "npm" && opts.secrets ? editSecretFields(opts.secrets) : "";
    const extra = [
      credential,
      opts.secrets && r.kind === "http" ? envVarFields(r) : "",
      approveField(r, access, opts),
    ].join("");
    actions = `
        <form method="POST" action="${base}/delete" style="display:inline">
          <button type="submit" class="btn btn-danger" ${BTN}>Delete</button>
        </form>
        <details style="margin-top:6px">
          <summary class="btn btn-secondary" style="cursor:pointer;font-size:11px;padding:3px 8px;list-style:none;display:inline-block">Edit</summary>
          <form method="POST" action="${base}/update" class="edit-credential-route-form" style="display:flex;flex-direction:column;gap:6px;margin-top:6px;min-width:280px">
            ${routeFields(r)}
            ${extra}
            <button type="submit" class="btn btn-primary" style="align-self:flex-start;font-size:12px">Save</button>
          </form>
        </details>`;
  }
  const actionCell = manage ? `<td>${actions}</td>` : "";
  const secretControls = editable
    ? renderRowSecrets(
        opts?.agentId ?? "",
        access.secrets,
        opts?.secrets,
        manage,
      )
    : "";
  return `<tr data-credential-route="${escapeHtml(r.name)}">
              <td>${escapeHtml(r.name)}${sourceBadge(r)}
              ${routeDetails(r)}</td>
              <td>${renderAccess(access)}${secretControls}</td>
              <td data-credential="${r.available ? "available" : "missing"}">${r.available ? "available" : "missing"}</td>${actionCell}
            </tr>`;
}

function tableHead(withActions: boolean): string {
  return `<thead>
            <tr>
              <th>Name</th>
              <th>Access</th>
              <th>Credential</th>${withActions ? "\n              <th></th>" : ""}
            </tr>
          </thead>`;
}

const NO_CUSTOM_ROUTES =
  "No custom credential routes. Platform routes (task store, admin, chat, git) are managed for you.";

const ADD_HELP =
  "Name a platform-held credential (Slack bot token, Groq or ElevenLabs key). Secrets are not available here, so a route with its own credential cannot be added.";

const ADD_SECRET_HELP =
  "One step: the secret and the route are saved together, and the agent gets the broker address and a placeholder in the variables named here. Do not set those variables yourself.";

function platformSelect(noneLabel: string): string {
  return `<select name="platformCredential" data-not-npm class="form-input" title="Credential source">
          <option value="">${noneLabel}</option>${CUSTOM_PLATFORM_SOURCE_NAMES.map((n) => `<option value="${escapeHtml(n)}">platform:${escapeHtml(n)}</option>`).join("")}
        </select>`;
}

/** The name, value and existing-secret inputs of a route's credential. */
function secretInputs(secrets: AgentSecretsView): string {
  return `<input name="secretName" type="text" class="form-input mono" placeholder="secret name (new secret)" />
        <input name="credentialValue" type="password" class="form-input mono" placeholder="value (new secret, write-only)" autocomplete="new-password" />
        <select name="existingSecret" class="form-input" title="Existing secret">${existingSecretOptions(secrets)}</select>`;
}

/** The npm edit form can also move the route to another secret. */
function editSecretFields(secrets: AgentSecretsView): string {
  return `<select name="secretMode" class="form-input" title="Credential">
          <option value="keep">keep the current credential</option>
          <option value="new">new secret</option>
          <option value="existing">existing secret</option>
        </select>
        ${secretInputs(secrets)}`;
}

/** Typed, not picked: the page never lists the operator's allowlist. */
export function googleServiceAccountInput(value = ""): string {
  return `<input name="googleServiceAccount" data-not-npm type="text" class="form-input mono" title="Google service account from the operator's allowlist (http routes to googleapis.com)" placeholder="NAME@PROJECT.iam.gserviceaccount.com" value="${escapeHtml(value)}" />`;
}

/** Secret fields of the add form: a new value, or an existing secret. */
function addSecretFields(secrets: AgentSecretsView, google: boolean): string {
  return `<select name="secretMode" class="form-input" title="Credential">
          <option value="new">new secret</option>
          <option value="existing">existing secret</option>
          <option value="platform" data-not-npm>platform-held credential</option>${google ? '\n          <option value="google" data-not-npm>Google service account (no key)</option>' : ""}
        </select>
        ${secretInputs(secrets)}
        ${platformSelect("platform credential (none)")}
        ${google ? googleServiceAccountInput() : ""}
        ${envVarFields()}`;
}

function renderAddForm(opts: CredentialRoutesCardOptions): string {
  const action = `/admin/agents/${escapeHtml(opts.agentId)}/credential-routes`;
  const google = opts.googleServiceAccounts === true;
  const credential = opts.secrets
    ? addSecretFields(opts.secrets, google)
    : `${platformSelect("choose a platform credential")}${google ? googleServiceAccountInput() : ""}`;
  return `${NPM_FORM_STYLE}
      <form method="POST" action="${action}" id="add-credential-route-form"${opts.secrets ? " data-suggest-names" : ""} style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:flex-start">
        ${routeFields()}
        ${credential}
        <button type="submit" class="btn btn-primary">Add route</button>
      </form>
      <p style="color:var(--vos-text-muted);font-size:12px;margin-top:8px">${escapeHtml(opts.secrets ? ADD_SECRET_HELP : ADD_HELP)}</p>${opts.secrets ? SUGGEST_NAMES_JS : ""}`;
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
  const cols = manage ? 4 : 3;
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
      </div>${manage && opts ? renderAddForm(opts) : ""}${platformSection}
    </div>`;
}

/** Fields of the add and edit forms, parsed. Carries the secret only in memory. */
export interface CredentialRouteFormFields {
  name: string;
  kind: string;
  upstream: string;
  policy: CredentialRoutePolicy;
  /** The value of a new secret; blank input is omitted. */
  credentialValue?: string;
  /** Platform-held credential name chosen in the add form. */
  platformCredential?: string;
  /** Where the add form's credential comes from; absent on older posts. */
  secretMode?: "new" | "existing" | "platform" | "google";
  /** The Google service account typed in the add form. */
  googleServiceAccount?: string;
  /** The secret a `new` or `existing` mode names. */
  secretName?: string;
  /** Present only when the form carried the field; "" clears the variable. */
  urlEnvVar?: string;
  tokenEnvVar?: string;
  /** An owner ticked the shared-secret approval (see routeApprovalToken). */
  approveSecret?: string;
  /** npm fields, present only when the form carried them. */
  scopes?: string[];
  publicUpstream?: string;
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
  const mode = text("secretMode");
  const secretMode =
    mode === "new" ||
    mode === "existing" ||
    mode === "platform" ||
    mode === "google"
      ? mode
      : null;
  const google = text("googleServiceAccount").trim();
  const secretName = text(
    secretMode === "existing" ? "existingSecret" : "secretName",
  ).trim();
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
    ...(google === "" ? {} : { googleServiceAccount: google }),
    ...(secretMode ? { secretMode, secretName } : {}),
    ...(form.has("urlEnvVar") ? { urlEnvVar: text("urlEnvVar").trim() } : {}),
    ...(form.has("tokenEnvVar")
      ? { tokenEnvVar: text("tokenEnvVar").trim() }
      : {}),
    ...(form.has("scopes") ? { scopes: list(text("scopes"), /[,\s]+/) } : {}),
    ...(form.has("publicUpstream")
      ? { publicUpstream: text("publicUpstream").trim() }
      : {}),
    ...(form.has("approveSecret")
      ? { approveSecret: text("approveSecret") }
      : {}),
  };
}

/**
 * Why an edit cannot be saved as posted: it carries a value or secret choice
 * the save would drop. Null when everything posted is used. `movesSecret`: the
 * save points the route at the posted secret. The name of the secret the route
 * already uses is not a change. The message never repeats posted text.
 */
export function ignoredCredentialInput(
  form: FormData,
  credentialSource: string,
  movesSecret: boolean,
): string | null {
  const text = (k: string) => form.get(k)?.toString() ?? "";
  const current = credentialSource.startsWith(SECRET_SOURCE_PREFIX)
    ? credentialSource.slice(SECRET_SOURCE_PREFIX.length)
    : "";
  const names = (k: string) => !["", current].includes(text(k).trim());
  const mode = text("secretMode");
  const typed = text("credentialValue") !== "";
  if (movesSecret) {
    if (mode === "existing" && (typed || names("secretName"))) {
      return "an existing secret keeps its own name and value: clear the new secret fields, or choose new secret";
    }
    if (mode === "new" && names("existingSecret")) {
      return "clear the existing secret choice, or choose existing secret";
    }
    return null;
  }
  if (mode === "new" || mode === "existing") {
    return "only an npm route can move to another secret here: keep the current credential";
  }
  if (typed && credentialSource === "literal") {
    return "the typed value was not saved: a value can no longer be stored on a route, so move the credential to a secret instead";
  }
  if (typed) {
    return "the typed value was not saved: this route keeps its current credential, so replace the secret's value instead, or choose new secret on an npm route";
  }
  if (names("secretName") || names("existingSecret")) {
    return "the route keeps its current credential: clear the secret fields, or choose new or existing secret";
  }
  return null;
}
