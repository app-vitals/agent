/**
 * admin/src/admin-ui-templates-pages.ts
 * Render function for the Settings > Templates editor (ATP-2.3).
 * Pure string -> string; routes live in admin-ui-templates.ts.
 *
 * Secret env values arrive already masked ("***") from the template service;
 * the page only ever echoes what it is given, and posting the mask back keeps
 * the stored secret.
 *
 * The page uses the agent page's tabs, card titles, rows and source labels
 * (admin-ui-pages.ts), so a setting sits in the same place in both. Only the
 * selected tab is rendered.
 */

import { NPM_PUBLIC_REGISTRY_URL } from "@app-vitals/agent-lib/credential-source";
import {
  googleServiceAccountInput,
  NPM_BROKER_NOTE,
  NPM_FORM_STYLE,
} from "./admin-ui-credential-routes.ts";
import {
  type InlineHelpId,
  renderHelpTip,
  renderInlineHelp,
} from "./admin-ui-help-catalogue.ts";
import { renderAdminPage } from "./admin-ui-layout.ts";
import {
  AGENT_SECTION_LABELS,
  AGENT_SECTIONS,
  type AgentSection,
  TEMPLATE_SETTING_LABELS,
} from "./admin-ui-pages.ts";
import {
  buildSettingsNav,
  renderSettingsLayout,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";
import { escapeHtml } from "./admin-ui-styles.ts";
import { CREDENTIAL_ROUTE_KINDS } from "./agent-credential-routes.ts";
import { sourceValueBadge } from "./agent-source-label.ts";
import {
  AGENT_TEMPLATE_COVERAGE,
  type TemplateCoverageEntry,
} from "./agent-template-coverage.ts";
import {
  getTemplateField,
  templateFieldDefault,
} from "./agent-template-fields.ts";
import {
  type AgentTemplateItemKind,
  isTemplateSettingKey,
  TEMPLATE_PROVISIONING_SETTING_KEYS,
  type TemplateSettingKey,
} from "./agent-template-items.ts";
import { templateGoogleServiceAccount } from "./agent-template-credential-routes.ts";
import {
  type SpecialtyDefaultSet,
  specialtyDefaultLayer,
} from "./agent-template-merge.ts";
import { templateSecretRefs } from "./agent-template-secrets.ts";
import {
  SLACK_BUILTIN_NAME,
  SLACK_BUILTIN_TOOLS,
} from "./mcp-builtin-slack.ts";
import { MODEL_SIGN_IN_METHODS } from "./model-sign-in.ts";
import { AGENT_PHASES } from "./openapi-schemas.ts";

export const ADMIN_TEMPLATES_PATH: string = "/admin/settings/templates";

const BASE = ADMIN_TEMPLATES_PATH;

export interface TemplateScopeOption {
  value: string;
  label: string;
}

export interface TemplateImageOption {
  id: string;
  label: string;
  /** False for an image that has no resolved digest yet (cannot be assigned). */
  selectable: boolean;
}

export interface TemplateItemRow {
  kind: AgentTemplateItemKind;
  key: string;
  payload: Record<string, unknown>;
  /** TMK-3.2: "helm" for items applied from SHIPWRIGHT_TEMPLATE_SEED. */
  managedBy?: string;
}

/**
 * TMK-3.2: the "from Helm values" badge for a seeded item ("" otherwise).
 * Seeded items stay editable; the next admin boot overwrites the edit.
 */
export function managedByBadge(
  item: Pick<TemplateItemRow, "managedBy">,
): string {
  return item.managedBy === "helm"
    ? ` <span class="badge badge-template">from Helm values</span>`
    : "";
}

export interface TemplatesPageOpts {
  userEmail: string;
  /** Viewer is an admin (drives adminOnly sidebar items). */
  isAdmin?: boolean;
  /** Settings sidebar nav; defaults to the base Platform nav. */
  nav?: SettingsNav;
  /** Accounts known to the caller; names the selected one (picked in the navbar). */
  accountOptions: TemplateScopeOption[];
  specialtyOptions: TemplateScopeOption[];
  /** The account being edited. `specialty` is "" only when no type exists. */
  accountId: string;
  specialty: string;
  /** Items of the template at the selected scope (empty when none exists yet). */
  items: TemplateItemRow[];
  templateExists: boolean;
  /**
   * CFGUX-8.5: the selected account's images for the image select. Absent
   * (no image service) hides the select.
   */
  accountImages?: TemplateImageOption[];
  /**
   * Names of the account's secrets, for credential routes. Absent (no secret store)
   * offers a stored value only.
   */
  accountSecretNames?: readonly string[];
  /** Offer a Google service account as a route's credential. */
  googleServiceAccounts?: boolean;
  /**
   * The selected agent type's specialist defaults, shown as read-only
   * "Default" rows (crons, tools, plugins). Absent with no type selected.
   */
  builtinDefaults?: SpecialtyDefaultSet;
  /**
   * "kind:key" of a Default row whose Override was clicked: that card's add
   * form is prefilled from the default. Ignored unless it names a default.
   */
  override?: string;
  error?: string;
  notice?: string;
  /** The tab to render; Overview when absent. */
  section?: AgentSection;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const valueText = (v: unknown): string =>
  typeof v === "number" || typeof v === "boolean" ? String(v) : str(v);

function options(opts: TemplateScopeOption[], selected: string): string {
  return opts
    .map(
      (o) =>
        `<option value="${escapeHtml(o.value)}"${o.value === selected ? " selected" : ""}>${escapeHtml(o.label)}</option>`,
    )
    .join("");
}

function scopePicker(o: TemplatesPageOpts): string {
  return `<form method="GET" action="${BASE}" class="template-scope" style="display:flex;gap:8px;align-items:end;flex-wrap:wrap">
      <input type="hidden" name="accountId" value="${escapeHtml(o.accountId)}" /><input type="hidden" name="section" value="${activeSection(o)}" />
      <div class="template-account"><span class="help-text">Account</span> <strong>${escapeHtml(o.accountOptions.find((a) => a.value === o.accountId)?.label ?? o.accountId)}</strong></div>
      <label>Agent type <select name="specialty" class="form-input">${options(o.specialtyOptions, o.specialty)}</select></label>
      <button type="submit" class="btn btn-secondary">Open template</button>
    </form>`;
}

const activeSection = (o: TemplatesPageOpts): AgentSection =>
  o.section ?? "general";

/** Scope and tab of every card form: a save (or its error) stays on the tab. */
function scopeFields(o: TemplatesPageOpts): string {
  return `<input type="hidden" name="section" value="${activeSection(o)}" /><input type="hidden" name="accountId" value="${escapeHtml(o.accountId)}" /><input type="hidden" name="specialty" value="${escapeHtml(o.specialty)}" />`;
}

const checked = (b: unknown, dflt = true) =>
  (b === undefined ? dflt : b !== false) ? " checked" : "";

const PROVISIONING_SETTING_LABELS: Record<string, string> = {
  githubAppWorkflows: "Allow the GitHub App to edit workflow files",
  githubAppActions: "Allow the GitHub App to re-run workflow runs",
};

function settingLabel(key: string): string {
  if (isTemplateSettingKey(key)) return TEMPLATE_SETTING_LABELS[key];
  return PROVISIONING_SETTING_LABELS[key] ?? "On";
}

/** The editable fields of one item (shared by the existing-item and add forms). */
function itemFields(
  kind: TableKind,
  p: Record<string, unknown>,
  isNew: boolean,
): string {
  switch (kind) {
    case "env":
      return `<label>Value <input name="value" class="form-input" autocomplete="off" value="${escapeHtml(str(p.value))}"/></label>
        <label><input type="checkbox" name="secret" value="1"${isNew || p.secret === true ? " checked" : ""} /> Secret</label>`;
    case "tool":
      return `<label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
    case "plugin":
      return `<label>Version <input name="version" class="form-input" value="${escapeHtml(str(p.version))}" placeholder="latest" /></label>
        <label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
    case "marketplace":
      return `<label>Source <input name="source" class="form-input" value="${escapeHtml(str(p.source))}" placeholder="owner/repo" /></label>
        <label>Ref <input name="ref" class="form-input" value="${escapeHtml(str(p.ref))}" placeholder="default branch" /></label>`;
    case "repo":
    case "member":
      return "";
    case "phaseMethodology":
      return `<label>Reviewers (comma-separated, optional @model suffix) <input name="subagentType" class="form-input" value="${escapeHtml(str(p.subagentType))}" placeholder="base:code-reviewer,extra:deploy-reviewer@opus" /></label>`;
    case "cron":
      return `<label>Schedule <input name="schedule" class="form-input" value="${escapeHtml(str(p.schedule))}" placeholder="0 9 * * 1-5" /></label>
        <label>Prompt <textarea name="prompt" class="form-input" rows="2">${escapeHtml(str(p.prompt))}</textarea></label>
        <label>Channel <input name="channel" class="form-input" value="${escapeHtml(str(p.channel))}" /></label>
        <label>User <input name="user" class="form-input" value="${escapeHtml(str(p.user))}" /></label>
        <label>Pre-check <input name="preCheck" class="form-input" value="${escapeHtml(str(p.preCheck))}" /></label>
        <label><input type="checkbox" name="silent" value="1"${p.silent === true ? " checked" : ""} /> Silent</label>
        <label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
  }
}

const lines = (v: unknown): string =>
  Array.isArray(v) ? v.map(str).join("\n") : "";

function selectOf(name: string, values: readonly string[], current: string) {
  return `<select name="${name}" class="form-input">${values
    .map(
      (v) =>
        `<option value="${v}"${v === current ? " selected" : ""}>${v}</option>`,
    )
    .join("")}</select>`;
}

const MCP_SHARED_NOTICE =
  "Header credentials are shared: every agent in this account that uses this template gets the same credential. Values are write-only: they are never shown or prefilled, and the saved state lists names only.";

/**
 * CFGUX-10.4: the card's body for an MCP server item. Header credentials are
 * write-only: the textarea is never prefilled; the saved names are listed
 * (values never) and posted back as `keepCredential`, so leaving the field
 * blank keeps the stored values and any text replaces the whole set.
 */
function mcpServerFields(p: Record<string, unknown>, isNew: boolean): string {
  const transport = str(p.transport) || "http";
  const names =
    p.credentials && typeof p.credentials === "object"
      ? Object.keys(p.credentials as Record<string, unknown>)
      : [];
  const saved =
    names.length > 0
      ? `<div class="help-text" data-saved-credentials>Saved credentials (values hidden): ${names.map((n) => `<code>${escapeHtml(n)}</code>`).join(", ")}</div>${names
          .map(
            (n) =>
              `<input type="hidden" name="keepCredential" value="${escapeHtml(n)}" />`,
          )
          .join("")}`
      : "";
  const target =
    transport === "stdio"
      ? `<label>Command <input name="command" class="form-input" value="${escapeHtml(str(p.command))}" placeholder="npx" /></label>
        <label>Args (one per line) <textarea name="args" class="form-input mono" rows="2">${escapeHtml(lines(p.args))}</textarea></label>`
      : `<label>URL <input name="url" class="form-input" value="${escapeHtml(str(p.url))}" placeholder="https://mcp.example.com/mcp" /></label>`;
  const credHelp = isNew
    ? "NAME=value per line (headers for http, env for stdio)"
    : "Leave blank to keep the saved credentials; any text replaces the whole set";
  return `<input type="hidden" name="transport" value="${transport}" />
        <span class="badge badge-gray">${transport}</span>
        ${target}
        <label>Tool allowlist (one per line; blank = all tools) <textarea name="toolAllowlist" class="form-input mono" rows="2">${escapeHtml(lines(p.toolAllowlist))}</textarea></label>
        <label>Auth ${selectOf("authType", ["none", "header", "oauth"], str(p.authType) || "none")}</label>
        ${saved}
        <label>Header credentials (${escapeHtml(credHelp)}) <textarea name="credentials" class="form-input mono" rows="2" autocomplete="off" placeholder="NAME=value"></textarea></label>
        <label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
}

const ROUTE_SHARED_NOTICE =
  "An account secret is shared: every agent in this account that uses this template gets the same credential, unless each agent supplies its own. The broker injects it into the agent's outbound calls, so the agent never sees it. The value is write-only: it is never shown or prefilled, and a saved route only names its secret.";

/**
 * CFGUX-10.6: the fields of a credential route item. The credential is a
 * secret. A route saved with a value of its own posts a `keepCredential` flag,
 * so saving it unchanged keeps that value; it is never rendered.
 */
function credentialRouteFields(
  p: Record<string, unknown>,
  isNew: boolean,
  secretNames?: readonly string[],
  googleServiceAccounts = false,
): string {
  const policy =
    p.policy && typeof p.policy === "object"
      ? (p.policy as Record<string, unknown>)
      : {};
  const methods = Array.isArray(policy.methods)
    ? policy.methods.map(str).join(",")
    : "GET";
  const paths = Array.isArray(policy.paths) ? lines(policy.paths) : "/**";
  const saved = !isNew && p.credentialValue !== undefined;
  const savedNote = saved
    ? `<div class="help-text" data-saved-credential>The credential is stored on this route (value hidden). Move it to a secret: choose one of the secret options.</div><input type="hidden" name="keepCredential" value="1" />`
    : "";
  const kind = str(p.kind) || "http";
  const kindOptions = CREDENTIAL_ROUTE_KINDS.map(
    (k) => `<option value="${k}"${k === kind ? " selected" : ""}>${k}</option>`,
  ).join("");
  const scopes = Array.isArray(p.scopes) ? p.scopes.map(str).join(", ") : "";
  return `<label>Kind <select name="routeKind" class="form-input" data-route-kind>${kindOptions}</select></label>
        <label>Upstream URL <input name="upstream" class="form-input mono" value="${escapeHtml(str(p.upstream))}" placeholder="https://api.example.com" /></label>
        <div data-npm-only style="display:grid;gap:6px">
          <label>Package scopes (comma separated) <input name="scopes" class="form-input mono" value="${escapeHtml(scopes)}" placeholder="@example-scope" /></label>
          <label>Public registry <input name="publicUpstream" class="form-input mono" value="${escapeHtml(str(p.publicUpstream) || NPM_PUBLIC_REGISTRY_URL)}" /></label>
          <div class="help-text">${escapeHtml(`${NPM_BROKER_NOTE} The upstream URL is the private registry.`)}</div>
        </div>
        <label data-not-npm>Methods (comma separated, or *) <input name="methods" class="form-input mono" value="${escapeHtml(methods)}" placeholder="GET,POST" /></label>
        <label data-not-npm>Paths (one per line) <textarea name="paths" class="form-input mono" rows="2" placeholder="/v1/**">${escapeHtml(paths)}</textarea></label>
        ${savedNote}
        ${routeSecretFields(p, saved, secretNames, googleServiceAccounts)}
        <label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
}

/**
 * Which secret a route sends. Keeping a stored value is offered only for a
 * route that carries one. Without the secret store only a secret each agent
 * supplies can be named.
 */
function routeSecretFields(
  p: Record<string, unknown>,
  saved: boolean,
  accountNames?: readonly string[],
  googleServiceAccounts = false,
): string {
  const [ref] = templateSecretRefs("credentialRoute", p);
  const google = templateGoogleServiceAccount(p);
  // A saved one stays selected even when the source is now off.
  const offerGoogle = googleServiceAccounts || google !== null;
  const mode =
    google !== null
      ? "google"
      : ref
        ? ref.scope === "shared"
          ? "existing"
          : "agent"
        : saved
          ? "keep"
          : accountNames
            ? "new"
            : "agent";
  const option = (value: string, label: string, selected: string) =>
    `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(label)}</option>`;
  const modes = [
    ...(saved
      ? [option("keep", "keep the value stored on this route", mode)]
      : []),
    ...(accountNames
      ? [
          option("new", "new account secret", mode),
          option("existing", "existing account secret", mode),
        ]
      : []),
    option("agent", "each agent supplies its own", mode),
    ...(offerGoogle
      ? [option("google", "Google service account (no key)", mode)]
      : []),
  ].join("");
  const current = ref?.scope === "shared" ? ref.name : "";
  const names =
    accountNames && current && !accountNames.includes(current)
      ? [...accountNames, current]
      : (accountNames ?? []);
  const accountFields = accountNames
    ? `<label>Existing account secret <select name="existingSecret" class="form-input">${[
        option("", "choose a secret", current),
        ...names.map((n) => option(n, n, current)),
      ].join("")}</select></label>`
    : "";
  const valueField = accountNames
    ? `<label>Value of a new account secret (write-only) <input type="password" name="credentialValue" class="form-input mono" autocomplete="new-password" /></label>`
    : "";
  return `<label>Secret <select name="secretMode" class="form-input">${modes}</select></label>
        ${accountFields}
        <label>Secret name (new, or each agent's own) <input name="secretName" class="form-input mono" value="${escapeHtml(ref?.scope === "agent" ? ref.name : "")}" /></label>
        ${valueField}
        ${offerGoogle ? `<label data-not-npm>Google service account, from the operator's allowlist (http routes to googleapis.com) ${googleServiceAccountInput(google ?? "")}</label>` : ""}`;
}

/** Kinds edited through the generic row, edit form and add form. */
type TableKind = Exclude<
  AgentTemplateItemKind,
  "setting" | "mcpServer" | "credentialRoute"
>;

const SMALL_BTN = 'style="font-size:11px;padding:3px 8px"';
const SUB_HEADING =
  'style="font-size:12px;font-weight:600;color:var(--vos-text-muted);text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px"';
const NOTE =
  'style="font-size:12px;color:var(--vos-text-muted);margin:0 0 12px"';
const FIELD_HELP =
  "font-size:12px;color:var(--vos-text-muted);margin:4px 0 12px";

const enabledBadge = (enabled: unknown): string =>
  enabled === false
    ? `<span class="badge badge-gray">disabled</span>`
    : `<span class="badge badge-green">enabled</span>`;

interface TableCardSpec {
  id: string;
  title: string;
  /** Column headings, the agent page's without its runtime-only columns. */
  columns: string[];
  empty: string;
}

function tableHtml(spec: TableCardSpec, rows: string): string {
  const cols = spec.columns.length + 1;
  return `<div class="data-table-wrapper"><table class="data-table">
          <thead><tr>${spec.columns.map((c) => `<th>${c}</th>`).join("")}<th></th></tr></thead>
          <tbody>${rows || `<tr><td colspan="${cols}" class="empty-state">${spec.empty}</td></tr>`}</tbody>
        </table></div>`;
}

function itemKeyFields(kind: string, key: string): string {
  return `<input type="hidden" name="kind" value="${escapeHtml(kind)}" /><input type="hidden" name="key" value="${escapeHtml(key)}" />`;
}

function removeForm(
  o: TemplatesPageOpts,
  kind: string,
  key: string,
  label = "Remove",
): string {
  return `<form method="POST" action="${BASE}/items/delete" class="template-remove" style="display:inline">${scopeFields(o)}${itemKeyFields(kind, key)}<button type="submit" class="btn btn-danger" ${SMALL_BTN}>${label}</button></form>`;
}

function editForm(
  o: TemplatesPageOpts,
  kind: string,
  key: string,
  fields: string,
): string {
  return `<details class="template-edit" style="margin-top:6px"><summary style="cursor:pointer;font-size:11px;color:var(--vos-text-muted)">Edit</summary>
        <form method="POST" action="${BASE}/items" class="template-item" data-kind="${escapeHtml(kind)}" data-key="${escapeHtml(key)}" style="display:grid;gap:6px;margin-top:6px;min-width:280px">
          ${scopeFields(o)}${itemKeyFields(kind, key)}
          ${fields}
          <div><button type="submit" class="btn btn-primary" ${SMALL_BTN}>Save</button></div>
        </form></details>`;
}

function rowHtml(
  kind: string,
  key: string,
  cells: string[],
  actions: string,
): string {
  return `<tr class="template-row" data-kind="${escapeHtml(kind)}" data-key="${escapeHtml(key)}">${cells.map((c) => `<td class="mono" style="max-width:320px;overflow-wrap:anywhere">${c}</td>`).join("")}<td>${actions}</td></tr>`;
}

/** A row of the template itself: Edit (when it has fields) and Remove. */
function templateRow(
  o: TemplatesPageOpts,
  i: TemplateItemRow,
  cells: string[],
  fields: string,
): string {
  return rowHtml(
    i.kind,
    i.key,
    cells,
    `${removeForm(o, i.kind, i.key)}${fields ? editForm(o, i.kind, i.key, fields) : ""}`,
  );
}

const TABLE_CARDS: Record<
  TableKind,
  TableCardSpec & { key: string; ph: string; add: string }
> = {
  member: {
    id: "template-member",
    title: "Members",
    columns: ["Email"],
    empty: "No members yet.",
    key: "Email",
    ph: "person@example.com",
    add: "Add member",
  },
  cron: {
    id: "template-cron",
    title: "Cron Jobs",
    columns: ["Schedule", "Prompt", "Pre-check", "Target", "Status"],
    empty: "No custom crons yet.",
    key: "Name",
    ph: "daily-digest",
    add: "Add cron",
  },
  env: {
    id: "template-env",
    title: "Env Vars",
    columns: ["Key", "Value"],
    empty: "No env vars set.",
    key: "Key",
    ph: "MY_SETTING",
    add: "Add env",
  },
  repo: {
    id: "template-repo",
    title: "Repos",
    columns: ["Repo"],
    empty: "No repos configured.",
    key: "Repo",
    ph: "org/repo",
    add: "Add repo",
  },
  tool: {
    id: "template-tool",
    title: "Tools",
    columns: ["Pattern", "Status"],
    empty: "No tools configured.",
    key: "Pattern",
    ph: "Bash(git:*)",
    add: "Add tool",
  },
  plugin: {
    id: "template-plugin",
    title: `Plugins${renderHelpTip("plugins", "plugins")}`,
    columns: ["Package", "Version", "Status"],
    empty: "No plugins installed.",
    key: "Package",
    ph: "plugin@marketplace",
    add: "Add plugin",
  },
  marketplace: {
    id: "template-marketplace",
    title: "Marketplaces",
    columns: ["Name", "Source", "Ref"],
    empty: "No marketplaces.",
    key: "Name",
    ph: "example-plugins",
    add: "Add marketplace",
  },
  phaseMethodology: {
    id: "template-phaseMethodology",
    title: "Phase methodology",
    columns: ["Phase", "Reviewers"],
    empty: "No phase methodology set.",
    key: "Phase",
    ph: "review",
    add: "Add phase methodology",
  },
};

/** The cells of a row; `label` is the row's key with its badges. */
function rowCells(
  kind: TableKind,
  key: string,
  p: Record<string, unknown>,
  badges: string,
): string[] {
  const label = `${escapeHtml(key)}${badges}`;
  const text = (v: unknown, empty: string) => escapeHtml(str(v) || empty);
  switch (kind) {
    case "env":
      return [
        `${escapeHtml(key)}${p.secret === true ? ' <span title="Secret">🔒</span>' : ""}${badges}`,
        "••••••••",
      ];
    case "tool":
      return [label, enabledBadge(p.enabled)];
    case "plugin":
      return [label, text(p.version, "latest"), enabledBadge(p.enabled)];
    case "marketplace":
      return [label, text(p.source, "—"), text(p.ref, "default")];
    case "repo":
    case "member":
      return [label];
    case "phaseMethodology":
      return [label, text(p.subagentType, "—")];
    case "cron":
      return [
        text(p.schedule, "—"),
        `${escapeHtml(`${key}: ${str(p.prompt)}`)}${badges}`,
        text(p.preCheck, "—"),
        escapeHtml(str(p.channel) || str(p.user) || "—"),
        enabledBadge(p.enabled),
      ];
  }
}

const BUILTIN_KINDS: readonly string[] = ["cron", "tool", "plugin"];

interface BuiltinRow {
  key: string;
  payload: Record<string, unknown>;
}

/** The specialist defaults of one kind, as the merge sees them (layer 0). */
function builtinRows(o: TemplatesPageOpts, kind: string): BuiltinRow[] {
  if (!o.builtinDefaults || !BUILTIN_KINDS.includes(kind)) return [];
  return specialtyDefaultLayer(o.builtinDefaults)
    .items.filter((i) => i.kind === kind)
    .map((i) => ({ key: i.key, payload: i.payload }));
}

/** The default named by `override` ("kind:key"), else undefined. */
function overrideTarget(
  o: TemplatesPageOpts,
  kind: string,
): BuiltinRow | undefined {
  const raw = o.override ?? "";
  const at = raw.indexOf(":");
  if (at < 0 || raw.slice(0, at) !== kind) return undefined;
  const key = raw.slice(at + 1);
  return builtinRows(o, kind).find((r) => r.key === key);
}

/** The page's URL for this account and type on a tab. */
function pageHref(
  o: TemplatesPageOpts,
  section: AgentSection,
  extra: Record<string, string> = {},
): string {
  const qs = new URLSearchParams({
    ...(o.accountId !== "" ? { accountId: o.accountId } : {}),
    specialty: o.specialty,
    section,
    ...extra,
  });
  return escapeHtml(`${BASE}?${qs}`);
}

/**
 * One row per key, as on an agent: a default the template sets too shows as
 * the template's row, marked as replacing the default.
 */
function tableRows(
  o: TemplatesPageOpts,
  kind: TableKind,
  cardId: string,
): string {
  const items = o.items.filter((i) => i.kind === kind);
  const defaults = builtinRows(o, kind);
  const defaultRows = defaults
    .filter((d) => !items.some((i) => i.key === d.key))
    .map((d) =>
      rowHtml(
        kind,
        d.key,
        rowCells(
          kind,
          d.key,
          d.payload,
          sourceValueBadge("data-source", "built-in"),
        ),
        `<a class="btn btn-secondary" ${SMALL_BTN} href="${pageHref(o, activeSection(o), { override: `${kind}:${d.key}` })}#${cardId}">Override</a>`,
      ),
    );
  const itemRows = items.map((i) => {
    const replaces = defaults.some((d) => d.key === i.key)
      ? ` <span class="help-text" data-replaces-default>replaces the default</span>`
      : "";
    return templateRow(
      o,
      i,
      rowCells(
        kind,
        i.key,
        i.payload,
        `${sourceValueBadge("data-source", "template")}${managedByBadge(i)}${replaces}`,
      ),
      itemFields(kind, i.payload, false),
    );
  });
  return [...defaultRows, ...itemRows].join("");
}

function keyField(kind: TableKind, value = ""): string {
  const { key, ph } = TABLE_CARDS[kind];
  if (kind === "phaseMethodology") {
    const phases = AGENT_PHASES.map(
      (p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`,
    ).join("");
    return `<label>${key} <select name="key" class="form-input" required>${phases}</select></label>`;
  }
  return `<label>${key} <input name="key" class="form-input" required placeholder="${escapeHtml(ph)}"${value ? ` value="${escapeHtml(value)}"` : ""} /></label>`;
}

function addForm(o: TemplatesPageOpts, kind: TableKind): string {
  const target = overrideTarget(o, kind);
  return `<form method="POST" action="${BASE}/items" class="template-add" style="display:grid;gap:6px;margin-bottom:16px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="${kind}" />
        ${keyField(kind, target?.key)}
        ${itemFields(kind, target?.payload ?? {}, true)}
        <div><button type="submit" class="btn btn-primary">${TABLE_CARDS[kind].add}</button></div>
      </form>`;
}

/** Column help beside a table, the same tips as the agent page's. */
function columnHelp(
  cols: readonly { label: string; id: string; tipLabel: string }[],
): string {
  return `<div class="table-col-help" style="font-size:12px;color:var(--vos-text-muted);margin:0 0 6px">Columns: ${cols.map((c) => `${c.label}${renderHelpTip(c.id, c.tipLabel)}`).join(" · ")}</div>`;
}

function tableCard(o: TemplatesPageOpts, kind: TableKind, note = ""): string {
  const card = TABLE_CARDS[kind];
  return `<div class="card" id="${card.id}">
      <div class="card-title">${card.title}</div>
      ${note}
      ${addForm(o, kind)}
      ${tableHtml(card, tableRows(o, kind, card.id))}
    </div>`;
}

const noteHtml = (text: string): string => `<p ${NOTE}>${text}</p>`;

function peopleCard(o: TemplatesPageOpts): string {
  const card = TABLE_CARDS.member;
  return `<div class="card" id="${card.id}">
      <div class="card-title">People${renderHelpTip("owner-identities", "owner and identities")}</div>
      ${noteHtml("The owner and identities belong to each agent. Members are added at creation; Sync only adds a member missing from the agent that it has not applied before, and never removes one.")}
      <div ${SUB_HEADING}>${card.title}</div>
      <div class="alert alert-warning" id="template-member-warning" style="margin:8px 0">Members can configure the agent: anyone listed here can change its settings and access. Only add people you trust with that.</div>
      ${addForm(o, "member")}
      ${tableHtml(card, tableRows(o, "member", card.id))}
    </div>`;
}

function cronCard(o: TemplatesPageOpts): string {
  const card = TABLE_CARDS.cron;
  return `<div class="card" id="${card.id}">
      <div class="card-title">${card.title}${renderHelpTip("cron-system-vs-custom", "system and custom crons")}</div>
      <div ${SUB_HEADING}>System</div>
      ${noteHtml("System crons are set by the platform on every agent and cannot be templated.")}
      <div ${SUB_HEADING}>Custom</div>
      ${addForm(o, "cron")}
      ${columnHelp([
        { label: "Schedule", id: "cron-schedule", tipLabel: "cron schedule" },
        { label: "Pre-check", id: "cron-precheck", tipLabel: "cron pre-check" },
        { label: "Target", id: "cron-target", tipLabel: "cron target" },
      ])}
      ${tableHtml(card, tableRows(o, "cron", card.id))}
    </div>`;
}

const settingItem = (
  o: TemplatesPageOpts,
  key: string,
): TemplateItemRow | undefined =>
  o.items.find((i) => i.kind === "setting" && i.key === key);

/** Default or Template, for a setting, with the Helm badge when seeded. */
function settingBadge(o: TemplatesPageOpts, key: string): string {
  const item = settingItem(o, key);
  return `${sourceValueBadge("data-source", item ? "template" : "built-in")}${item ? managedByBadge(item) : ""}`;
}

/** "Use default" drops the setting from the template; shown only when set. */
function useDefaultForm(o: TemplatesPageOpts, key: string): string {
  return settingItem(o, key)
    ? removeForm(o, "setting", key, "Use default")
    : "";
}

const INTEGER_LIMITS: Record<string, string> = {
  minConfidence: ' min="0" max="100"',
  maxFindings: ' min="1"',
  cleanupAfterDays: ' min="0"',
  reviewRetentionDays: ' min="0" max="3650"',
};

/**
 * One setting as a row: the agent page's control and label holding the
 * template's value, else the default. Saving it sets it in the template.
 */
function settingRow(o: TemplatesPageOpts, key: string, help = ""): string {
  const field = getTemplateField(key);
  const item = settingItem(o, key);
  const value = item ? item.payload.value : templateFieldDefault(key);
  const id = `setting-${key}`;
  const label = escapeHtml(settingLabel(key));
  const control =
    field?.type === "integer"
      ? `<label class="form-label" for="${id}" style="margin-bottom:0">${label}</label>
        <input type="number" step="1"${INTEGER_LIMITS[key] ?? ""} id="${id}" name="value" class="form-input" style="max-width:120px" value="${escapeHtml(valueText(value))}" />`
      : // The hidden "false" comes after the checkbox, so FormData.get sees
        // "true" first when checked and an unchecked box still submits "off".
        `<input type="checkbox" id="${id}" name="value" value="true"${value === true ? " checked" : ""} />
        <input type="hidden" name="value" value="false" />
        <label class="form-label" for="${id}" style="margin-bottom:0">${label}</label>`;
  return `<div class="template-setting" data-setting="${key}">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
        <form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="${key}" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          ${scopeFields(o)}${itemKeyFields("setting", key)}
          ${control}${settingBadge(o, key)}
          <button type="submit" class="btn btn-primary" ${SMALL_BTN}>Save</button>
        </form>${useDefaultForm(o, key)}
      </div>
      ${help}
    </div>`;
}

const APPLIED_NOTE =
  "Applied at creation; Sync updates agents that still hold the last applied value.";

function githubCard(o: TemplatesPageOpts): string {
  return `<div class="card" id="template-github-app-permissions">
      <div class="card-title">GitHub</div>
      ${noteHtml("Permissions requested when a GitHub App is created for an agent. The app itself is connected on each agent.")}
      ${TEMPLATE_PROVISIONING_SETTING_KEYS.map((k) => settingRow(o, k)).join("")}
    </div>`;
}

function slackCard(o: TemplatesPageOpts): string {
  return `<div class="card" id="template-setting-restrict-slack">
      <div class="card-title">Slack</div>
      ${noteHtml("Applied at creation; agents can apply it manually. The Slack app is connected on each agent.")}
      ${settingRow(o, "restrictSlackToMembers", renderInlineHelp("restrict-slack-to-members", FIELD_HELP))}
    </div>`;
}

/** The Agent Policy settings, in the agent page's order, with their help. */
const POLICY_ROWS: readonly [TemplateSettingKey, InlineHelpId][] = [
  ["autoPostReviews", "policy-auto-post-reviews"],
  ["allowSelfReview", "policy-allow-self-review"],
  ["cleanupMergedWorktrees", "policy-cleanup-merged-worktrees"],
  ["reviewOnRequest", "policy-review-on-request"],
  ["minConfidence", "policy-min-confidence"],
  ["maxFindings", "policy-max-findings"],
  ["cleanupAfterDays", "policy-cleanup-after-days"],
  ["reviewRetentionDays", "policy-review-retention-days"],
];

function policyCard(o: TemplatesPageOpts): string {
  return `<div class="card" id="template-setting-policy">
      <div class="card-title">Agent Policy${renderHelpTip("agent-policy", "agent policy")}</div>
      ${noteHtml(APPLIED_NOTE)}
      ${POLICY_ROWS.map(([key, help]) => settingRow(o, key, renderInlineHelp(help, FIELD_HELP))).join("")}
    </div>`;
}

/**
 * CFGUX-10.1: one author allowlist: its logins as rows and the whole list as
 * one editor (one login per line, the same rule as an agent's allowlists).
 * Saving it empty removes the item.
 */
function allowlistCard(
  o: TemplatesPageOpts,
  key: "reviewAuthorAllowlist" | "patchAuthorAllowlist",
  title: string,
  help: InlineHelpId,
): string {
  const value = settingItem(o, key)?.payload.value;
  const logins = Array.isArray(value) ? value.map(str) : [];
  const id = `template-${key}`;
  const rows = logins
    .map((l) => `<tr><td class="mono">${escapeHtml(l)}</td></tr>`)
    .join("");
  return `<div class="card" id="template-setting-${key}">
      <div class="card-title">${title}${settingBadge(o, key)}</div>
      ${renderInlineHelp(help, "font-size:12px;color:var(--vos-text-muted);margin:0 0 12px")}
      <form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="${key}" style="display:grid;gap:6px;max-width:480px;margin-bottom:16px">
        ${scopeFields(o)}${itemKeyFields("setting", key)}
        <label class="form-label" for="${id}">${escapeHtml(settingLabel(key))} (one GitHub login per line; leave empty to remove it from the template)</label>
        <textarea id="${id}" name="value" class="form-input mono" rows="4" placeholder="octocat">${escapeHtml(logins.join("\n"))}</textarea>
        <div><button type="submit" class="btn btn-primary">Save ${escapeHtml(settingLabel(key).toLowerCase())}</button></div>
      </form>
      <div class="data-table-wrapper"><table class="data-table">
          <thead><tr><th>GitHub login</th></tr></thead>
          <tbody>${rows || `<tr><td class="empty-state">No author allowlist entries configured.</td></tr>`}</tbody>
        </table></div>
    </div>`;
}

/**
 * A route or server item that names secrets, shown read-only: these forms have
 * no secret fields, so saving through them would drop the reference. Edit it
 * through the API.
 */
function secretItemNote(i: TemplateItemRow, editable = false): string {
  const refs = templateSecretRefs(i.kind, i.payload)
    .map(
      (ref) =>
        `<code>${escapeHtml(ref.name)}</code> (${ref.scope === "shared" ? "shared account secret" : "each agent supplies its own"})`,
    )
    .join(", ");
  return `<div class="help-text" data-secret-item>Uses ${refs}.${editable ? "" : " Edit it through the API."}</div>`;
}

const usesSecrets = (i: TemplateItemRow): boolean =>
  templateSecretRefs(i.kind, i.payload).length > 0;

const MCP_TABLE: TableCardSpec = {
  id: "template-mcpServer",
  title: "MCP Servers",
  columns: [
    "Name",
    "Transport",
    "Command / URL",
    "Args",
    "Allowlist",
    "Credentials",
    "State",
  ],
  empty: "No MCP servers.",
};

/**
 * CFGUX-10.4: the MCP servers editor. The built-in Slack entry is a row of
 * the same table with its own form. Saved header credentials show names only.
 */
function mcpServersCard(o: TemplatesPageOpts): string {
  const servers = o.items.filter((i) => i.kind === "mcpServer");
  const rows = servers
    .map((i) => {
      const p = i.payload;
      const builtin = str(p.transport) === "builtin";
      const secret = usesSecrets(i);
      const names =
        p.credentials && typeof p.credentials === "object"
          ? Object.keys(p.credentials)
          : [];
      const list = (v: unknown) =>
        escapeHtml(Array.isArray(v) ? v.map(str).join(", ") : "") || "—";
      return templateRow(
        o,
        i,
        [
          `${escapeHtml(i.key)}${sourceValueBadge("data-source", "template")}${managedByBadge(i)}`,
          escapeHtml(str(p.transport)),
          escapeHtml(str(p.command) || str(p.url) || "—"),
          list(p.args),
          list(p.toolAllowlist),
          secret ? secretItemNote(i) : list(names),
          enabledBadge(p.enabled),
        ],
        secret
          ? ""
          : builtin
            ? slackEntryFields(p, true)
            : mcpServerFields(p, false),
      );
    })
    .join("");
  const add = (transport: "stdio" | "http") =>
    `<form method="POST" action="${BASE}/items" class="template-add" data-transport="${transport}" style="display:grid;gap:6px;margin-top:12px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="mcpServer" />
        <label>Name <input name="key" class="form-input" required placeholder="docs" /></label>
        ${mcpServerFields({ transport, enabled: true }, true)}
        <div><button type="submit" class="btn btn-primary">Add ${transport} server</button></div>
      </form>`;
  const slack = servers.some((i) => i.key === SLACK_BUILTIN_NAME)
    ? ""
    : `<form method="POST" action="${BASE}/items" class="template-add" data-transport="builtin" style="display:grid;gap:6px;margin-top:12px;max-width:480px">
        ${scopeFields(o)}${itemKeyFields("mcpServer", SLACK_BUILTIN_NAME)}
        ${slackEntryFields({}, false)}
        <div><button type="submit" class="btn btn-primary">Add Slack entry</button></div>
      </form>`;
  return `<div class="card" id="${MCP_TABLE.id}">
      <div class="card-title">${MCP_TABLE.title}</div>
      <div class="alert alert-warning" id="template-mcp-credential-notice" style="margin:8px 0">${escapeHtml(MCP_SHARED_NOTICE)}</div>
      ${noteHtml("OAuth servers are created unconnected: each agent connects its own.")}
      ${tableHtml(MCP_TABLE, rows)}
      ${add("http")}${add("stdio")}
      <div id="template-mcp-slack">
        <p class="help-text" id="template-mcp-slack-note">${escapeHtml(SLACK_NOTE)}</p>
        ${slack}
      </div>
    </div>`;
}

const ROUTE_TABLE: TableCardSpec = {
  id: "template-credentialRoute",
  title: "Credential routes",
  columns: ["Name", "Kind", "Upstream", "Source", "Credential"],
  empty: "No credential routes.",
};

/** CFGUX-10.6: the credential routes editor; values are write-only. */
function credentialRoutesCard(o: TemplatesPageOpts): string {
  const rows = o.items
    .filter((i) => i.kind === "credentialRoute")
    .map((i) => {
      const p = i.payload;
      const secret = usesSecrets(i);
      const stored = p.credentialValue !== undefined;
      const npm = p.kind === "npm";
      const npmNote = npm
        ? `<div class="help-text">${escapeHtml(`Scopes ${Array.isArray(p.scopes) ? p.scopes.map(str).join(", ") : ""}; everything else from ${str(p.publicUpstream)}.`)}</div>`
        : "";
      // Without the secret store the form cannot name an account secret.
      const editable = !secret || o.accountSecretNames !== undefined;
      return templateRow(
        o,
        i,
        [
          `${escapeHtml(i.key)}${sourceValueBadge("data-source", "template")}${managedByBadge(i)}${p.enabled === false ? ` ${enabledBadge(false)}` : ""}`,
          escapeHtml(str(p.kind)),
          `${escapeHtml(str(p.upstream))}${npmNote}`,
          escapeHtml(str(p.credentialSource) || "literal"),
          secret
            ? secretItemNote(i, editable)
            : templateGoogleServiceAccount(p) !== null
              ? "tokens minted by the platform"
              : stored
                ? "available"
                : "missing",
        ],
        editable
          ? credentialRouteFields(
              p,
              false,
              o.accountSecretNames,
              o.googleServiceAccounts,
            )
          : "",
      );
    })
    .join("");
  return `<div class="card" id="${ROUTE_TABLE.id}">
      <div class="card-title">${ROUTE_TABLE.title}</div>
      <div class="alert alert-warning" id="template-route-credential-notice" style="margin:8px 0">${escapeHtml(ROUTE_SHARED_NOTICE)}</div>
      ${tableHtml(ROUTE_TABLE, rows)}
      ${NPM_FORM_STYLE}
      <form method="POST" action="${BASE}/items" class="template-add" style="display:grid;gap:6px;margin-top:12px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="credentialRoute" />
        <label>Name <input name="key" class="form-input" required placeholder="widgets-api" /></label>
        ${credentialRouteFields({ kind: "http", enabled: true }, true, o.accountSecretNames, o.googleServiceAccounts)}
        <div><button type="submit" class="btn btn-primary">Add credential route</button></div>
      </form>
    </div>`;
}

const SLACK_NOTE =
  "The built-in Slack entry works once the agent has its own Slack connection (its bot token). Without one the runtime skips the entry with a log line: the agent still starts and no Slack tool is offered. Channel ids belong to the shared Slack workspace, so the same ids apply to every agent that follows this template.";

/** CFGUX-10.4: the structured fields of the built-in Slack entry. */
function slackEntryFields(p: Record<string, unknown>, saved: boolean): string {
  const settings =
    p.settings && typeof p.settings === "object"
      ? (p.settings as Record<string, unknown>)
      : {};
  const allowed = new Set(
    saved && Array.isArray(p.toolAllowlist)
      ? p.toolAllowlist.map(str)
      : SLACK_BUILTIN_TOOLS,
  );
  const tools = SLACK_BUILTIN_TOOLS.map(
    (t) =>
      `<label style="display:block"><input type="checkbox" name="toolAllowlist" value="${t}"${allowed.has(t) ? " checked" : ""} /> <span class="mono">${t}</span></label>`,
  ).join("");
  const rate = settings.rateLimitPerMin;
  return `<input type="hidden" name="transport" value="builtin" />
        <label>Allowed channel ids (one per line; blank = any) <textarea name="allowChannels" class="form-input mono" rows="2">${escapeHtml(lines(settings.allowChannels))}</textarea></label>
        <label>Denied channel ids (one per line) <textarea name="denyChannels" class="form-input mono" rows="2">${escapeHtml(lines(settings.denyChannels))}</textarea></label>
        <label><input type="checkbox" name="allowBroadcast" value="1"${settings.allowBroadcast === true ? " checked" : ""} /> Allow broadcast mentions</label>
        <label>Rate limit per minute (blank = default) <input name="rateLimitPerMin" type="number" min="1" step="1" class="form-input" value="${typeof rate === "number" ? rate : ""}" /></label>
        <fieldset style="border:0;padding:0;margin:0"><legend class="help-text">Tools (at least one required)</legend>${tools}</fieldset>
        <label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
}

/**
 * CFGUX-8.5: the agent image select: the account's images plus the platform
 * default (which stores no image).
 */
function imageCard(o: TemplatesPageOpts): string {
  if (!o.accountImages) return "";
  const current = str(settingItem(o, "imageId")?.payload.value);
  const known = new Set(o.accountImages.map((i) => i.id));
  const opts = o.accountImages
    .filter((i) => i.selectable || i.id === current)
    .map(
      (i) =>
        `<option value="${escapeHtml(i.id)}"${i.id === current ? " selected" : ""}>${escapeHtml(i.label)}</option>`,
    )
    .join("");
  const deleted =
    current !== "" && !known.has(current)
      ? `<option value="${escapeHtml(current)}" selected>Deleted image (${escapeHtml(current)})</option>`
      : "";
  return `<div class="card" id="template-setting-image">
      <div class="card-title">Agent image${renderHelpTip("agent-image", "agent image")}${settingBadge(o, "imageId")}</div>
      ${noteHtml(APPLIED_NOTE)}
      <form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="imageId" style="display:grid;gap:6px;max-width:480px">
        ${scopeFields(o)}${itemKeyFields("setting", "imageId")}
        <label class="form-label" for="template-image">Image</label>
        <select id="template-image" name="value" class="form-input"><option value=""${current === "" ? " selected" : ""}>Platform default</option>${opts}${deleted}</select>
        <div><button type="submit" class="btn btn-primary">Save image</button></div>
      </form>
    </div>`;
}

/**
 * CFGUX-8.6: the services editor: the same compose-style text as the agent
 * Services card. Saving it empty removes the item; the text is checked against
 * the account allowlist on save.
 */
function servicesCard(o: TemplatesPageOpts): string {
  const current = str(settingItem(o, "services")?.payload.value);
  return `<div class="card" id="template-setting-services">
      <div class="card-title">Services${renderHelpTip("agent-services", "Services")}${settingBadge(o, "services")}</div>
      ${noteHtml(APPLIED_NOTE)}
      <form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="services" style="display:grid;gap:6px;max-width:640px">
        ${scopeFields(o)}${itemKeyFields("setting", "services")}
        <label class="form-label" for="template-services">Services</label>
        <textarea id="template-services" name="value" class="form-input mono" rows="10" placeholder="services:&#10;  db:&#10;    image: postgres:16">${escapeHtml(current)}</textarea>
        <p class="help-text">Leave empty to remove. Images are pinned to the account's approved digests when an agent is created or synced.</p>
        <div><button type="submit" class="btn btn-primary">Save services</button></div>
      </form>
    </div>`;
}

/**
 * The model sign-in method on the Connections section. A template carries the
 * method only; each agent supplies the value. Saving "Not set" removes it.
 */
function modelSignInCard(o: TemplatesPageOpts): string {
  const current = str(settingItem(o, "modelSignIn")?.payload.value);
  const options = MODEL_SIGN_IN_METHODS.map(
    (m) =>
      `<option value="${m.id}"${m.id === current ? " selected" : ""}>${escapeHtml(m.label)}</option>`,
  ).join("");
  return `<div class="card" id="template-setting-model-sign-in">
      <div class="card-title">${escapeHtml(settingLabel("modelSignIn"))}${settingBadge(o, "modelSignIn")}</div>
      ${noteHtml(APPLIED_NOTE)}
      <form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="modelSignIn" style="display:grid;gap:6px;max-width:480px">
        ${scopeFields(o)}${itemKeyFields("setting", "modelSignIn")}
        <label class="form-label" for="template-model-sign-in">Sign-in method</label>
        <select id="template-model-sign-in" name="value" class="form-input"><option value=""${current === "" ? " selected" : ""}>Not set</option>${options}</select>
        <p class="help-text">Only the method: each agent supplies its own value or has an account secret chosen.</p>
        <div><button type="submit" class="btn btn-primary">Save sign-in method</button></div>
      </form>
    </div>`;
}

/** The cards of each tab, in the agent page's order. */
const TEMPLATE_SECTIONS: Record<
  AgentSection,
  (o: TemplatesPageOpts) => string[]
> = {
  general: (o) => [peopleCard(o)],
  automation: (o) => [cronCard(o)],
  connections: (o) => [
    modelSignInCard(o),
    githubCard(o),
    slackCard(o),
    mcpServersCard(o),
    credentialRoutesCard(o),
  ],
  environment: (o) => [
    tableCard(o, "env"),
    servicesCard(o),
    tableCard(
      o,
      "repo",
      noteHtml(
        "Added at creation; Sync only adds a repo missing from the agent that it has not applied before, and never removes one.",
      ),
    ),
    imageCard(o),
  ],
  tools: (o) => [
    tableCard(
      o,
      "tool",
      columnHelp([
        { label: "Pattern", id: "tools-pattern", tipLabel: "tool pattern" },
      ]),
    ),
    tableCard(o, "plugin"),
    tableCard(
      o,
      "marketplace",
      columnHelp([
        { label: "Ref", id: "marketplace-ref", tipLabel: "marketplace ref" },
      ]),
    ),
  ],
  policy: (o) => [
    policyCard(o),
    allowlistCard(
      o,
      "reviewAuthorAllowlist",
      "Author allowlist (review)",
      "review-author-allowlist",
    ),
    allowlistCard(
      o,
      "patchAuthorAllowlist",
      "Author allowlist (patch)",
      "patch-author-allowlist",
    ),
    tableCard(o, "phaseMethodology", noteHtml("Reviewers per phase.")),
  ],
};

/** Parses a `section` query/form value; undefined when it names no section. */
export function parseTemplateSection(v: unknown): AgentSection | undefined {
  return AGENT_SECTIONS.find((s) => s === v);
}

/** The agent page's tabs, as links that keep the account and type. */
function tabsHtml(o: TemplatesPageOpts): string {
  const active = activeSection(o);
  return `<nav class="template-tabs" aria-label="Template sections" style="display:flex;gap:8px;flex-wrap:wrap;margin:16px 0">${AGENT_SECTIONS.map(
    (s) =>
      `<a class="btn ${s === active ? "btn-primary" : "btn-secondary"}" href="${pageHref(o, s)}"${s === active ? ' aria-current="page"' : ""}>${escapeHtml(AGENT_SECTION_LABELS[s])}</a>`,
  ).join("")}</nav>`;
}

function sectionHtml(o: TemplatesPageOpts): string {
  const active = activeSection(o);
  return `<section id="template-section-${active}" aria-label="${escapeHtml(AGENT_SECTION_LABELS[active])}">
${TEMPLATE_SECTIONS[active](o).join("\n")}
</section>`;
}

/**
 * CFGUX-8.2: the collapsed "Not in templates, and why" note, built from the
 * coverage manifest: excluded entries only, grouped by agent tab, each with
 * its reason. Empty string when nothing is excluded.
 */
export function renderNotInTemplatesNote(
  manifest: readonly TemplateCoverageEntry[] = AGENT_TEMPLATE_COVERAGE,
): string {
  const groups = [...AGENT_SECTIONS, "none" as const]
    .map((tab) => ({
      tab,
      entries: manifest.filter((e) => e.status === "excluded" && e.tab === tab),
    }))
    .filter((g) => g.entries.length > 0);
  if (groups.length === 0) return "";
  const body = groups
    .map((g) => {
      const label =
        g.tab === "none" ? "Not on a tab" : AGENT_SECTION_LABELS[g.tab];
      const items = g.entries
        .map(
          (e) =>
            `<li><code>${escapeHtml(e.name)}</code>: ${escapeHtml(e.reason ?? "")}</li>`,
        )
        .join("");
      return `<h3 data-tab="${g.tab}" style="font-size:14px;margin:12px 0 4px">${escapeHtml(label)}</h3><ul class="help-text">${items}</ul>`;
    })
    .join("");
  return `<details class="card" id="template-not-included"><summary class="card-title" style="cursor:pointer">Not in templates, and why</summary>${body}</details>`;
}

export function renderTemplatesPage(o: TemplatesPageOpts): string {
  const error = o.error
    ? `<div class="alert alert-error">${escapeHtml(o.error)}</div>`
    : "";
  const notice = o.notice
    ? `<div class="alert alert-success">${escapeHtml(o.notice)}</div>`
    : "";
  const del = o.templateExists
    ? `<form method="POST" action="${BASE}/delete" style="margin:8px 0">${scopeFields(o)}<button type="submit" class="btn btn-danger">Delete this template</button></form>`
    : `<p class="help-text">No template exists for this agent type yet. Adding an item creates it.</p>`;
  return renderAdminPage({
    title: "Templates — Settings — Shipwright Admin",
    body: renderSettingsLayout({
      userName: o.userEmail,
      title: "Agent templates",
      nav:
        o.nav ?? buildSettingsNav({ githubEnterprise: true, templates: true }),
      active: BASE,
      isAdmin: o.isAdmin ?? false,
      isOwner: true,
      body: `${error}${notice}
    <div class="card">
      <p class="help-text">Default env vars, tools, plugins, crons, plugin marketplaces and agent settings for agents of one type. Rows marked Default come with the type; saving a row here makes it Template. Secret values are masked after saving; leave <code>***</code> to keep the stored value.</p>
      <p class="help-text">Items marked "from Helm values"${renderHelpTip("badge-from-helm-values", "from Helm values")} are set by the deployment.</p>
      ${scopePicker(o)}
      ${del}
    </div>
    ${tabsHtml(o)}
    ${sectionHtml(o)}
    ${renderNotInTemplatesNote()}`,
    }),
  });
}
