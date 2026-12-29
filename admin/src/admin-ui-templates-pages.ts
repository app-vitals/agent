/**
 * admin/src/admin-ui-templates-pages.ts
 * Render function for the Settings > Templates editor (ATP-2.3).
 * Pure string -> string; routes live in admin-ui-templates.ts.
 *
 * Secret env values arrive already masked ("***") from the template service;
 * the page only ever echoes what it is given, and posting the mask back keeps
 * the stored secret.
 */

import { MODEL_SIGN_IN_METHODS } from "./model-sign-in.ts";
import { renderHelpTip } from "./admin-ui-help-catalogue.ts";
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
import {
  AGENT_TEMPLATE_COVERAGE,
  type TemplateCoverageEntry,
} from "./agent-template-coverage.ts";
import { getTemplateField } from "./agent-template-fields.ts";
import {
  type AgentTemplateItemKind,
  isTemplateProvisioningSettingKey,
  isTemplateSettingKey,
  TEMPLATE_PROVISIONING_SETTING_KEYS,
} from "./agent-template-items.ts";
import {
  type SpecialtyDefaultSet,
  specialtyDefaultLayer,
} from "./agent-template-merge.ts";
import { templateSecretRefs } from "./agent-template-secrets.ts";
import {
  SLACK_BUILTIN_NAME,
  SLACK_BUILTIN_TOOLS,
} from "./mcp-builtin-slack.ts";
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
  /** The account being edited (specialty "" = all agent types). */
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
   * The selected agent type's specialist defaults, shown as read-only
   * "Built-in" rows (crons, tools, plugins). Absent with no type selected.
   */
  builtinDefaults?: SpecialtyDefaultSet;
  /**
   * "kind:key" of a Built-in row whose Override was clicked: that card's add
   * form is prefilled from the default. Ignored unless it names a default.
   */
  override?: string;
  error?: string;
  notice?: string;
  /**
   * The section to render open (collapsed otherwise): the one a save landed
   * in, or the one whose card just failed to save.
   */
  openSection?: AgentSection;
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
      <input type="hidden" name="accountId" value="${escapeHtml(o.accountId)}" />
      <div class="template-account"><span class="help-text">Account</span> <strong>${escapeHtml(o.accountOptions.find((a) => a.value === o.accountId)?.label ?? o.accountId)}</strong></div>
      <label>Agent type <select name="specialty" class="form-input">${options(o.specialtyOptions, o.specialty)}</select></label>
      <button type="submit" class="btn btn-secondary">Open template</button>
    </form>`;
}

function scopeFields(o: TemplatesPageOpts): string {
  return `<input type="hidden" name="accountId" value="${escapeHtml(o.accountId)}" /><input type="hidden" name="specialty" value="${escapeHtml(o.specialty)}" />`;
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
  kind: TemplateItemRow["kind"],
  p: Record<string, unknown>,
  key = "",
  freeValue = false,
  labelOverride?: string,
): string {
  switch (kind) {
    case "env":
      return `<label>Value <input name="value" class="form-input" autocomplete="off" value="${escapeHtml(str(p.value))}"/></label>
        <label><input type="checkbox" name="secret" value="1"${p.secret === true ? " checked" : ""} /> Secret</label>`;
    case "tool":
      return `<label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
    case "plugin":
      return `<label>Version <input name="version" class="form-input" value="${escapeHtml(str(p.version))}" placeholder="latest" /></label>
        <label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
    case "marketplace":
      return `<label>Source <input name="source" class="form-input" value="${escapeHtml(str(p.source))}" placeholder="owner/repo" /></label>
        <label>Ref <input name="ref" class="form-input" value="${escapeHtml(str(p.ref))}" placeholder="default branch" /></label>`;
    case "setting": {
      const fieldId = escapeHtml(`setting-${key || "new"}`);
      // The add form of the policy card takes any of its fields: a plain
      // value ("true"/"false" or a whole number), parsed by the field's type.
      if (freeValue) {
        return `<label>Value <input name="value" class="form-input" autocomplete="off" placeholder="true, false or a whole number" value="${escapeHtml(valueText(p.value))}" /></label>`;
      }
      if (getTemplateField(key)?.type === "integer") {
        return `<div style="display:flex;align-items:center;gap:6px">
        <label class="form-label" for="${fieldId}" style="margin-bottom:0">${escapeHtml(settingLabel(key))}</label>
        <input type="number" step="1" id="${fieldId}" name="value" class="form-input" value="${escapeHtml(valueText(p.value))}" />
      </div>`;
      }
      // Same checkbox and label as the agent page's Slack card; the hidden
      // "false" (after the checkbox, so FormData.get sees "true" first when
      // checked) lets an unchecked box submit "off".
      return `<div style="display:flex;align-items:center;gap:6px">
        <input type="checkbox" id="${escapeHtml(`setting-${key || "new"}`)}" name="value" value="true"${p.value === true ? " checked" : ""} />
        <input type="hidden" name="value" value="false" />
        <label class="form-label" id="${escapeHtml(`setting-${key || "new"}-label`)}" for="${escapeHtml(`setting-${key || "new"}`)}" style="margin-bottom:0">${escapeHtml(labelOverride ?? settingLabel(key))}</label>
      </div>`;
    }
    case "repo":
    case "member":
      return "";
    case "credentialRoute":
      return credentialRouteFields(p, key === "");
    case "mcpServer":
      return mcpServerFields(p, key === "");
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
  "The credential is shared: every agent in this account that uses this template gets the same credential. The broker injects it into the agent's outbound calls, so the agent never sees it. The value is write-only: it is never shown or prefilled, and a saved route only says a credential is stored.";

/**
 * CFGUX-10.6: the fields of a credential route item. The literal is
 * write-only: the input is never prefilled; a saved route posts a
 * `keepCredential` flag so a blank field keeps the stored value and any
 * text replaces it.
 */
function credentialRouteFields(
  p: Record<string, unknown>,
  isNew: boolean,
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
    ? `<div class="help-text" data-saved-credential>A credential is saved (value hidden).</div><input type="hidden" name="keepCredential" value="1" />`
    : "";
  const credHelp = saved
    ? "Leave blank to keep the saved credential; any text replaces it"
    : "write-only";
  return `<label>Kind ${selectOf("routeKind", ["http", "git", "gh"], str(p.kind) || "http")}</label>
        <label>Upstream URL <input name="upstream" class="form-input mono" value="${escapeHtml(str(p.upstream))}" placeholder="https://api.example.com" /></label>
        <label>Methods (comma separated, or *) <input name="methods" class="form-input mono" value="${escapeHtml(methods)}" placeholder="GET,POST" /></label>
        <label>Paths (one per line) <textarea name="paths" class="form-input mono" rows="2" placeholder="/v1/**">${escapeHtml(paths)}</textarea></label>
        ${savedNote}
        <label>Credential (${escapeHtml(credHelp)}) <input type="password" name="credentialValue" class="form-input mono" autocomplete="new-password" placeholder="secret" /></label>
        <label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>`;
}

const KIND_COPY = {
  env: { title: "Environment variables", key: "Name", ph: "MY_SETTING" },
  tool: { title: "Tools", key: "Tool pattern", ph: "Bash(git *)" },
  plugin: { title: "Plugins", key: "Plugin", ph: "shipwright@shipwright" },
  cron: { title: "Crons", key: "Name", ph: "daily-digest" },
  marketplace: { title: "Marketplaces", key: "Name", ph: "example-plugins" },
  repo: {
    title:
      "Repos (added at creation; Sync only adds a repo missing from the agent that it has not applied before, and never removes one)",
    key: "Repo",
    ph: "org/repo",
  },
  member: {
    title:
      "Default members (added at creation; Sync only adds a member missing from the agent that it has not applied before, and never removes one)",
    key: "Email",
    ph: "person@example.com",
  },
  mcpServer: {
    title:
      "MCP servers (credentials are encrypted and never shown; OAuth servers are created unconnected)",
    key: "Name",
    ph: "docs",
  },
  credentialRoute: {
    title:
      "Credential routes (the shared literal is encrypted and never shown)",
    key: "Name",
    ph: "widgets-api",
  },
  phaseMethodology: {
    title: "Phase methodology (reviewers per phase)",
    key: "Phase",
    ph: "review",
  },
} as const;

/**
 * The `setting` kind is split into one card per setting group, each placed
 * under the agent section that owns it: keys read at GitHub App creation,
 * the Slack restriction (Connections) and review-on-request (Policy).
 */
type SettingGroup =
  | "github-app"
  | "restrict-slack"
  | "review-on-request"
  | "policy-settings"
  | "image"
  | "services"
  | "model-sign-in"
  | "allowlists";

/** The policy fields the Policy section's settings card edits (CFGUX-8.3). */
const POLICY_SETTING_KEYS: string[] = [
  "autoPostReviews",
  "allowSelfReview",
  "cleanupMergedWorktrees",
  "minConfidence",
  "maxFindings",
  "cleanupAfterDays",
  "reviewRetentionDays",
];

const SETTING_CARDS: Record<
  SettingGroup,
  { id: string; title: string; key: string; ph: string; keys?: string[] }
> = {
  "github-app": {
    id: "template-github-app-permissions",
    title:
      "GitHub App permissions (used when a GitHub App is created for an agent)",
    key: "Setting",
    ph: "githubAppWorkflows",
    keys: [...TEMPLATE_PROVISIONING_SETTING_KEYS],
  },
  "restrict-slack": {
    id: "template-setting-restrict-slack",
    title: "Slack access (applied at creation; agents can apply it manually)",
    key: "Setting",
    ph: "restrictSlackToMembers",
    keys: ["restrictSlackToMembers"],
  },
  "review-on-request": {
    id: "template-setting-review-on-request",
    title:
      "Review on request (applied at creation; agents can apply it manually)",
    key: "Setting",
    ph: "reviewOnRequest",
    keys: ["reviewOnRequest"],
  },
  image: {
    id: "template-setting-image",
    title:
      "Agent image (applied at creation; Sync updates agents that still hold the last applied image)",
    key: "Setting",
    ph: "imageId",
    keys: ["imageId"],
  },
  services: {
    id: "template-setting-services",
    title:
      "Services (compose-style; every image must be on the account's allowed services; Sync updates agents that still hold the last applied services)",
    key: "Setting",
    ph: "services",
    keys: ["services"],
  },
  "model-sign-in": {
    id: "template-setting-model-sign-in",
    title:
      "Model sign-in (applied at creation; Sync updates agents that still hold the last applied method)",
    key: "Setting",
    ph: "modelSignIn",
    keys: ["modelSignIn"],
  },
  allowlists: {
    id: "template-setting-allowlists",
    title:
      "Author allowlists (applied at creation; Sync updates agents that still hold the last applied list)",
    key: "Setting",
    ph: "reviewAuthorAllowlist",
    keys: ["reviewAuthorAllowlist", "patchAuthorAllowlist"],
  },
  "policy-settings": {
    id: "template-setting-policy",
    title:
      "Review and cleanup policy (applied at creation; Sync updates agents that still hold the last applied value)",
    key: "Setting",
    ph: "autoPostReviews",
    keys: POLICY_SETTING_KEYS,
  },
};

const SETTING_NOTES: Partial<Record<SettingGroup, string>> = {
  "restrict-slack": `<p class="help-text">On/off setting only: <code>restrictSlackToMembers</code>.</p>`,
  "review-on-request": `<p class="help-text">On/off setting only: <code>reviewOnRequest</code> (when on, anyone with write access can trigger a review by requesting the agent as reviewer, including for non-allowlisted authors).</p>`,
  "policy-settings": `<p class="help-text">Review and cleanup policy: on/off settings (<code>autoPostReviews</code>, <code>allowSelfReview</code>, <code>cleanupMergedWorktrees</code>) and whole numbers (<code>minConfidence</code> 0-100, <code>maxFindings</code> at least 1, <code>cleanupAfterDays</code> at least 0, <code>reviewRetentionDays</code> 0-3650). The same limits apply as on an agent.</p>`,
};

function keyField(
  kind: TemplateItemRow["kind"],
  copy: { key: string; ph: string },
  value = "",
  group?: SettingGroup,
): string {
  if (group === "github-app") {
    const options = TEMPLATE_PROVISIONING_SETTING_KEYS.map(
      (k) =>
        `<option value="${escapeHtml(k)}" data-label="${escapeHtml(settingLabel(k))}">${escapeHtml(k)}</option>`,
    ).join("");
    return `<label>${copy.key} <select name="key" class="form-input" data-setting-label-target="setting-new-label" required>${options}</select></label>`;
  }
  if (group === "policy-settings") {
    const options = POLICY_SETTING_KEYS.map(
      (k) => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`,
    ).join("");
    return `<label>${copy.key} <select name="key" class="form-input" required>${options}</select></label>`;
  }
  if (kind === "phaseMethodology") {
    const options = AGENT_PHASES.map(
      (p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`,
    ).join("");
    return `<label>${copy.key} <select name="key" class="form-input" required>${options}</select></label>`;
  }
  return `<label>${copy.key} <input name="key" class="form-input" required placeholder="${escapeHtml(copy.ph)}"${value ? ` value="${escapeHtml(value)}"` : ""} /></label>`;
}

/** Warnings shown on the card of a kind that is not a setting group. */
const KIND_NOTES: Partial<Record<TemplateItemRow["kind"], string>> = {
  member: `<div class="alert alert-warning" id="template-member-warning" style="margin:8px 0">Members can configure the agent: anyone listed here can change its settings and access. Only add people you trust with that.</div>`,
};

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

function builtinSummary(kind: string, p: Record<string, unknown>): string {
  if (kind === "cron") {
    return `<code>${escapeHtml(str(p.schedule))}</code> ${escapeHtml(str(p.prompt))}`;
  }
  if (kind === "plugin") {
    return p.version ? `version ${escapeHtml(str(p.version))}` : "latest";
  }
  return "";
}

/**
 * Read-only default rows (no edit or delete). A default an account item of
 * the same kind and key already overrides stays visible, marked
 * "Overridden", without an Override control.
 */
function builtinRowsHtml(
  o: TemplatesPageOpts,
  kind: string,
  cardId: string,
): string {
  return builtinRows(o, kind)
    .map((r) => {
      const overridden = o.items.some(
        (i) => i.kind === kind && i.key === r.key,
      );
      const qs = new URLSearchParams({
        ...(o.accountId !== "" ? { accountId: o.accountId } : {}),
        specialty: o.specialty,
        override: `${kind}:${r.key}`,
      });
      const action = overridden
        ? `<span class="badge">Overridden</span>`
        : `<a class="btn btn-secondary" style="font-size:12px;padding:4px 10px" href="${escapeHtml(`${BASE}?${qs}`)}#${cardId}">Override</a>`;
      return `<div class="template-builtin" data-kind="${kind}" data-key="${escapeHtml(r.key)}" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--vos-border)">
        <strong>${escapeHtml(r.key)}</strong> <span class="badge badge-template">Built-in</span>
        <span class="help-text">${builtinSummary(kind, r.payload)}</span>${action}
      </div>`;
    })
    .join("");
}

function kindCard(
  o: TemplatesPageOpts,
  kind: TemplateItemRow["kind"],
  group?: SettingGroup,
): string {
  const setting = group ? SETTING_CARDS[group] : undefined;
  const copy = setting ?? KIND_COPY[kind as Exclude<typeof kind, "setting">];
  const cardId = setting ? setting.id : `template-${kind}`;
  const inGroup = (key: string): boolean => {
    if (!group) return true;
    if (group === "github-app") return isTemplateProvisioningSettingKey(key);
    return SETTING_CARDS[group].keys?.includes(key) ?? false;
  };
  const rows = o.items
    .filter((i) => i.kind === kind && inGroup(i.key))
    .map(
      (
        i,
      ) => `<form method="POST" action="${BASE}/items" class="template-item" data-kind="${kind}" data-key="${escapeHtml(i.key)}" style="display:grid;gap:6px;padding:8px 0;border-bottom:1px solid var(--vos-border)">
        ${scopeFields(o)}<input type="hidden" name="kind" value="${kind}" /><input type="hidden" name="key" value="${escapeHtml(i.key)}" />
        <strong>${escapeHtml(i.key)}${managedByBadge(i)}</strong>
        ${itemFields(kind, i.payload, i.key)}
        <div style="display:flex;gap:8px"><button type="submit" class="btn btn-primary" style="font-size:12px;padding:4px 10px">Save</button>
        <button type="submit" formaction="${BASE}/items/delete" class="btn btn-danger" style="font-size:12px;padding:4px 10px">Remove</button></div>
      </form>`,
    )
    .join("");
  const builtin = builtinRowsHtml(o, kind, cardId);
  const target = overrideTarget(o, kind);
  const settingNote = group
    ? (SETTING_NOTES[group] ?? "")
    : (KIND_NOTES[kind] ?? "");
  const empty =
    rows || builtin ? "" : `<p class="help-text empty-state">None yet.</p>`;
  return `<div class="card" id="${cardId}">
      <div class="card-title">${copy.title}</div>
      ${settingNote}${builtin}${rows}${empty}
      <form method="POST" action="${BASE}/items" class="template-add" style="display:grid;gap:6px;margin-top:12px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="${kind}" />
        ${keyField(kind, copy, target?.key, group)}
        ${itemFields(kind, target?.payload ?? {}, "", group === "policy-settings", group === "github-app" ? settingLabel(TEMPLATE_PROVISIONING_SETTING_KEYS[0]) : undefined)}
        <div><button type="submit" class="btn btn-primary">Add ${kind}</button></div>
      </form>
    </div>`;
}

/**
 * A route or server item that names secrets, shown read-only: these forms have
 * no secret fields, so saving through them would drop the reference. Edit it
 * through the API.
 */
function secretItemRow(o: TemplatesPageOpts, i: TemplateItemRow): string {
  const refs = templateSecretRefs(i.kind, i.payload)
    .map(
      (ref) =>
        `<code>${escapeHtml(ref.name)}</code> (${ref.scope === "shared" ? "shared account secret" : "each agent supplies its own"})`,
    )
    .join(", ");
  return `<form method="POST" action="${BASE}/items/delete" class="template-item" data-kind="${escapeHtml(i.kind)}" data-key="${escapeHtml(i.key)}" style="display:grid;gap:6px;padding:8px 0;border-bottom:1px solid var(--vos-border)">
        ${scopeFields(o)}<input type="hidden" name="kind" value="${escapeHtml(i.kind)}" /><input type="hidden" name="key" value="${escapeHtml(i.key)}" />
        <strong>${escapeHtml(i.key)}${managedByBadge(i)}</strong>
        <div class="help-text" data-secret-item>Uses ${refs}. Edit it through the API.</div>
        <div><button type="submit" class="btn btn-danger" style="font-size:12px;padding:4px 10px">Remove</button></div>
      </form>`;
}

/**
 * CFGUX-10.4: the MCP servers editor (stdio and http servers; the built-in
 * Slack entry has its own card). Saved header credentials show names only.
 */
function mcpServersCard(o: TemplatesPageOpts): string {
  const rows = o.items
    .filter(
      (i) => i.kind === "mcpServer" && str(i.payload.transport) !== "builtin",
    )
    .map((i) =>
      templateSecretRefs(i.kind, i.payload).length > 0
        ? secretItemRow(o, i)
        : `<form method="POST" action="${BASE}/items" class="template-item" data-kind="mcpServer" data-key="${escapeHtml(i.key)}" style="display:grid;gap:6px;padding:8px 0;border-bottom:1px solid var(--vos-border)">
        ${scopeFields(o)}<input type="hidden" name="kind" value="mcpServer" /><input type="hidden" name="key" value="${escapeHtml(i.key)}" />
        <strong>${escapeHtml(i.key)}${managedByBadge(i)}</strong>
        ${mcpServerFields(i.payload, false)}
        <div style="display:flex;gap:8px"><button type="submit" class="btn btn-primary" style="font-size:12px;padding:4px 10px">Save</button>
        <button type="submit" formaction="${BASE}/items/delete" class="btn btn-danger" style="font-size:12px;padding:4px 10px">Remove</button></div>
      </form>`,
    )
    .join("");
  const add = (transport: "stdio" | "http") =>
    `<form method="POST" action="${BASE}/items" class="template-add" data-transport="${transport}" style="display:grid;gap:6px;margin-top:12px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="mcpServer" />
        <label>Name <input name="key" class="form-input" required placeholder="docs" /></label>
        ${mcpServerFields({ transport, enabled: true }, true)}
        <div><button type="submit" class="btn btn-primary">Add ${transport} server</button></div>
      </form>`;
  return `<div class="card" id="template-mcpServer">
      <div class="card-title">${KIND_COPY.mcpServer.title}</div>
      <div class="alert alert-warning" id="template-mcp-credential-notice" style="margin:8px 0">${escapeHtml(MCP_SHARED_NOTICE)}</div>
      ${rows || `<p class="help-text empty-state">None yet.</p>`}
      ${add("stdio")}${add("http")}
    </div>`;
}

/** CFGUX-10.6: the credential routes editor; the literal is write-only. */
function credentialRoutesCard(o: TemplatesPageOpts): string {
  const rows = o.items
    .filter((i) => i.kind === "credentialRoute")
    .map((i) =>
      templateSecretRefs(i.kind, i.payload).length > 0
        ? secretItemRow(o, i)
        : `<form method="POST" action="${BASE}/items" class="template-item" data-kind="credentialRoute" data-key="${escapeHtml(i.key)}" style="display:grid;gap:6px;padding:8px 0;border-bottom:1px solid var(--vos-border)">
        ${scopeFields(o)}<input type="hidden" name="kind" value="credentialRoute" /><input type="hidden" name="key" value="${escapeHtml(i.key)}" />
        <strong>${escapeHtml(i.key)}${managedByBadge(i)}</strong>
        ${credentialRouteFields(i.payload, false)}
        <div style="display:flex;gap:8px"><button type="submit" class="btn btn-primary" style="font-size:12px;padding:4px 10px">Save</button>
        <button type="submit" formaction="${BASE}/items/delete" class="btn btn-danger" style="font-size:12px;padding:4px 10px">Remove</button></div>
      </form>`,
    )
    .join("");
  return `<div class="card" id="template-credentialRoute">
      <div class="card-title">${KIND_COPY.credentialRoute.title}</div>
      <div class="alert alert-warning" id="template-route-credential-notice" style="margin:8px 0">${escapeHtml(ROUTE_SHARED_NOTICE)}</div>
      ${rows || `<p class="help-text empty-state">None yet.</p>`}
      <form method="POST" action="${BASE}/items" class="template-add" style="display:grid;gap:6px;margin-top:12px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="credentialRoute" />
        <label>Name <input name="key" class="form-input" required placeholder="${KIND_COPY.credentialRoute.ph}" /></label>
        ${credentialRouteFields({ kind: "http", enabled: true }, true)}
        <div><button type="submit" class="btn btn-primary">Add credential route</button></div>
      </form>
    </div>`;
}

const SLACK_NOTE =
  "The built-in Slack entry works once the agent has its own Slack connection (its bot token). Without one the runtime skips the entry with a log line: the agent still starts and no Slack tool is offered. Channel ids belong to the shared Slack workspace, so the same ids apply to every agent that follows this template.";

/** CFGUX-10.4: the built-in Slack entry as its own small form. */
function slackCard(o: TemplatesPageOpts): string {
  const item = o.items.find(
    (i) => i.kind === "mcpServer" && i.key === SLACK_BUILTIN_NAME,
  );
  const p = item?.payload ?? {};
  const settings =
    p.settings && typeof p.settings === "object"
      ? (p.settings as Record<string, unknown>)
      : {};
  const allowed = new Set(
    item && Array.isArray(p.toolAllowlist)
      ? p.toolAllowlist.map(str)
      : SLACK_BUILTIN_TOOLS,
  );
  const tools = SLACK_BUILTIN_TOOLS.map(
    (t) =>
      `<label style="display:block"><input type="checkbox" name="toolAllowlist" value="${t}"${allowed.has(t) ? " checked" : ""} /> <span class="mono">${t}</span></label>`,
  ).join("");
  const rate = settings.rateLimitPerMin;
  return `<div class="card" id="template-mcp-slack">
      <div class="card-title">Built-in Slack MCP entry</div>
      <p class="help-text" id="template-mcp-slack-note">${escapeHtml(SLACK_NOTE)}</p>
      <form method="POST" action="${BASE}/items" class="template-item" data-kind="mcpServer" data-key="${SLACK_BUILTIN_NAME}" style="display:grid;gap:6px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="mcpServer" /><input type="hidden" name="key" value="${SLACK_BUILTIN_NAME}" /><input type="hidden" name="transport" value="builtin" />
        <label>Allowed channel ids (one per line; blank = any) <textarea name="allowChannels" class="form-input mono" rows="2">${escapeHtml(lines(settings.allowChannels))}</textarea></label>
        <label>Denied channel ids (one per line) <textarea name="denyChannels" class="form-input mono" rows="2">${escapeHtml(lines(settings.denyChannels))}</textarea></label>
        <label><input type="checkbox" name="allowBroadcast" value="1"${settings.allowBroadcast === true ? " checked" : ""} /> Allow broadcast mentions</label>
        <label>Rate limit per minute (blank = default) <input name="rateLimitPerMin" type="number" min="1" step="1" class="form-input" value="${typeof rate === "number" ? rate : ""}" /></label>
        <fieldset style="border:0;padding:0;margin:0"><legend class="help-text">Tools (at least one required)</legend>${tools}</fieldset>
        <label><input type="checkbox" name="enabled" value="1"${checked(p.enabled)} /> Enabled</label>
        <div style="display:flex;gap:8px"><button type="submit" class="btn btn-primary" style="font-size:12px;padding:4px 10px">${item ? "Save" : "Add"} Slack entry</button>${
          item
            ? `<button type="submit" formaction="${BASE}/items/delete" class="btn btn-danger" style="font-size:12px;padding:4px 10px">Remove</button>`
            : ""
        }</div>
      </form>
    </div>`;
}

/**
 * CFGUX-8.5: the agent image select on the Environment & repos card: the
 * account's images plus the platform default (which stores no image).
 */
function imageCard(o: TemplatesPageOpts): string {
  if (!o.accountImages) return "";
  const card = SETTING_CARDS.image;
  const current = str(
    o.items.find((i) => i.kind === "setting" && i.key === "imageId")?.payload
      .value,
  );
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
  return `<div class="card" id="${card.id}">
      <div class="card-title">${card.title}</div>
      <form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="imageId" style="display:grid;gap:6px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="setting" /><input type="hidden" name="key" value="imageId" />
        <label class="form-label" for="template-image">Image</label>
        <select id="template-image" name="value" class="form-input"><option value=""${current === "" ? " selected" : ""}>Platform default</option>${opts}${deleted}</select>
        <div><button type="submit" class="btn btn-primary">Save image</button></div>
      </form>
    </div>`;
}

/**
 * CFGUX-8.6: the services editor on the Environment & repos card: the same
 * compose-style text as the agent Services card. Saving it empty removes the
 * item; the text is checked against the account allowlist on save.
 */
function servicesCard(o: TemplatesPageOpts): string {
  const card = SETTING_CARDS.services;
  const current = str(
    o.items.find((i) => i.kind === "setting" && i.key === "services")?.payload
      .value,
  );
  return `<div class="card" id="${card.id}">
      <div class="card-title">${card.title}</div>
      <form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="services" style="display:grid;gap:6px;max-width:640px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="setting" /><input type="hidden" name="key" value="services" />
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
  const card = SETTING_CARDS["model-sign-in"];
  const current = str(
    o.items.find((i) => i.kind === "setting" && i.key === "modelSignIn")
      ?.payload.value,
  );
  const options = MODEL_SIGN_IN_METHODS.map(
    (m) =>
      `<option value="${m.id}"${m.id === current ? " selected" : ""}>${escapeHtml(m.label)}</option>`,
  ).join("");
  return `<div class="card" id="${card.id}">
      <div class="card-title">${card.title}</div>
      <form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="modelSignIn" style="display:grid;gap:6px;max-width:480px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="setting" /><input type="hidden" name="key" value="modelSignIn" />
        <label class="form-label" for="template-model-sign-in">${escapeHtml(settingLabel("modelSignIn"))}</label>
        <select id="template-model-sign-in" name="value" class="form-input"><option value=""${current === "" ? " selected" : ""}>Not set</option>${options}</select>
        <p class="help-text">Only the method: each agent supplies its own value or has an account secret chosen.</p>
        <div><button type="submit" class="btn btn-primary">Save sign-in method</button></div>
      </form>
    </div>`;
}

/**
 * CFGUX-10.1: the author allowlist editors on the Policy section:
 * one login per line, the same rule as an agent's allowlists (an invalid login
 * is a 422 on save). Saving a list empty removes the item.
 */
function allowlistCard(o: TemplatesPageOpts): string {
  const card = SETTING_CARDS.allowlists;
  const forms = (card.keys ?? [])
    .map((key) => {
      const value = o.items.find((i) => i.kind === "setting" && i.key === key)
        ?.payload.value;
      const text = Array.isArray(value) ? value.map(str).join("\n") : "";
      const id = `template-${key}`;
      return `<form method="POST" action="${BASE}/items" class="template-item" data-kind="setting" data-key="${key}" style="display:grid;gap:6px;max-width:480px;margin-bottom:12px">
        ${scopeFields(o)}<input type="hidden" name="kind" value="setting" /><input type="hidden" name="key" value="${key}" />
        <label class="form-label" for="${id}">${escapeHtml(settingLabel(key))} (one GitHub login per line)</label>
        <textarea id="${id}" name="value" class="form-input mono" rows="4" placeholder="octocat">${escapeHtml(text)}</textarea>
        <div><button type="submit" class="btn btn-primary">Save ${escapeHtml(settingLabel(key).toLowerCase())}</button></div>
      </form>`;
    })
    .join("");
  return `<div class="card" id="${card.id}">
      <div class="card-title">${card.title}</div>
      <p class="help-text">Leave a list empty to remove it from the template.</p>
      ${forms}
    </div>`;
}

interface TemplateCardSpec {
  kind: TemplateItemRow["kind"];
  group?: SettingGroup;
}

/** Cards under each agent section, in the agent page's tab order. */
const TEMPLATE_SECTIONS: {
  section: AgentSection;
  cards: TemplateCardSpec[];
}[] = [
  { section: "general", cards: [{ kind: "member" }] },
  { section: "automation", cards: [{ kind: "cron" }] },
  {
    section: "connections",
    cards: [
      { kind: "setting", group: "model-sign-in" },
      { kind: "setting", group: "github-app" },
      { kind: "setting", group: "restrict-slack" },
      { kind: "mcpServer" },
      { kind: "credentialRoute" },
    ],
  },
  {
    section: "environment",
    cards: [
      { kind: "env" },
      { kind: "repo" },
      { kind: "setting", group: "image" },
      { kind: "setting", group: "services" },
    ],
  },
  {
    section: "tools",
    cards: [{ kind: "tool" }, { kind: "plugin" }, { kind: "marketplace" }],
  },
  {
    section: "policy",
    cards: [
      { kind: "setting", group: "review-on-request" },
      { kind: "setting", group: "policy-settings" },
      { kind: "phaseMethodology" },
      { kind: "setting", group: "allowlists" },
    ],
  },
];

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

/** Parses a `section` query/form value; undefined when it names no section. */
export function parseTemplateSection(v: unknown): AgentSection | undefined {
  return AGENT_SECTIONS.find((s) => s === v);
}

/**
 * The one-line summary of a section's items, without the section title:
 * counts per kind plus "set" for single-value settings; "empty" when the
 * section holds nothing.
 */
export function summarizeTemplateSection(
  section: AgentSection,
  items: readonly TemplateItemRow[],
): string {
  const count = (kind: TemplateItemRow["kind"]): number =>
    items.filter((i) => i.kind === kind).length;
  const settings = items.filter((i) => i.kind === "setting");
  const hasSetting = (...keys: string[]): boolean =>
    settings.some((i) => keys.includes(i.key));
  const settingCount = (pred: (key: string) => boolean): number =>
    settings.filter((i) => pred(i.key)).length;
  const parts: string[] = [];
  const addCount = (n: number, one: string, many?: string) => {
    if (n > 0) parts.push(plural(n, one, many));
  };
  const addSet = (on: boolean, label: string) => {
    if (on) parts.push(`${label} set`);
  };
  switch (section) {
    case "general":
      addCount(count("member"), "member");
      break;
    case "automation":
      addCount(count("cron"), "cron");
      break;
    case "connections":
      addSet(hasSetting("modelSignIn"), "sign-in method");
      addCount(
        settingCount(isTemplateProvisioningSettingKey),
        "GitHub App permission",
      );
      addSet(hasSetting("restrictSlackToMembers"), "Slack restriction");
      addCount(count("mcpServer"), "MCP server");
      addCount(count("credentialRoute"), "credential route");
      break;
    case "environment":
      addCount(count("env"), "env var");
      addCount(count("repo"), "repo");
      addSet(hasSetting("imageId"), "image");
      addSet(hasSetting("services"), "services");
      break;
    case "tools":
      addCount(count("tool"), "tool");
      addCount(count("plugin"), "plugin");
      addCount(count("marketplace"), "marketplace");
      break;
    case "policy":
      addSet(hasSetting("reviewOnRequest"), "review on request");
      addCount(
        settingCount((k) => POLICY_SETTING_KEYS.includes(k)),
        "policy setting",
      );
      addCount(
        count("phaseMethodology"),
        "phase methodology",
        "phase methodologies",
      );
      addCount(
        settingCount(
          (k) => SETTING_CARDS.allowlists.keys?.includes(k) ?? false,
        ),
        "author allowlist",
      );
      break;
    default:
      break;
  }
  return parts.length > 0 ? parts.join(", ") : "empty";
}

/** True when `section` renders open: it is the page's open section. */
export function isTemplateSectionOpen(
  section: AgentSection,
  o: Pick<TemplatesPageOpts, "openSection">,
): boolean {
  return o.openSection === section;
}

/**
 * Opens the section named by the URL hash (the id of the section or of a
 * card inside it) and wires the Expand all / Collapse all buttons. Without
 * JavaScript the sections open by hand and the buttons stay hidden.
 */
const SECTIONS_SCRIPT = `<script>
(function () {
  var all = function () { return document.querySelectorAll("details.template-section"); };
  var openHash = function () {
    var id = decodeURIComponent(location.hash.slice(1));
    var el = id ? document.getElementById(id) : null;
    var d = el && el.closest ? el.closest("details.template-section") : null;
    if (d) { d.open = true; el.scrollIntoView(); }
  };
  document.querySelectorAll("[data-template-sections]").forEach(function (b) {
    b.hidden = false;
    b.addEventListener("click", function () {
      var open = b.getAttribute("data-template-sections") === "expand";
      all().forEach(function (d) { d.open = open; });
    });
  });
  document.querySelectorAll("select[data-setting-label-target]").forEach(function (s) {
    var t = document.getElementById(s.getAttribute("data-setting-label-target"));
    s.addEventListener("change", function () {
      var o = s.options[s.selectedIndex];
      if (t && o) t.textContent = o.getAttribute("data-label") || "On";
    });
  });
  window.addEventListener("hashchange", openHash);
  openHash();
})();
</script>`;

function cardHtml(o: TemplatesPageOpts, c: TemplateCardSpec): string {
  return c.group === "image"
    ? imageCard(o)
    : c.group === "services"
      ? servicesCard(o)
      : c.group === "model-sign-in"
        ? modelSignInCard(o)
        : c.group === "allowlists"
          ? allowlistCard(o)
          : c.kind === "mcpServer"
            ? `${mcpServersCard(o)}\n${slackCard(o)}`
            : c.kind === "credentialRoute"
              ? credentialRoutesCard(o)
              : kindCard(o, c.kind, c.group);
}

function sectionsHtml(o: TemplatesPageOpts): string {
  return TEMPLATE_SECTIONS.map((s) => {
    const label = AGENT_SECTION_LABELS[s.section];
    // Every card form carries its section, so the save redirect (or the
    // error re-render) can reopen it.
    const cards = s.cards
      .map((c) =>
        cardHtml(o, c).replace(
          /(<form method="POST"[^>]*>)/g,
          `$1<input type="hidden" name="section" value="${s.section}" />`,
        ),
      )
      .join("\n");
    return `<details id="template-section-${s.section}" class="settings-section template-section"${isTemplateSectionOpen(s.section, o) ? " open" : ""}>
<summary class="settings-section-title" style="cursor:pointer"><span>${escapeHtml(label)}</span> <span class="help-text template-section-summary">${escapeHtml(summarizeTemplateSection(s.section, o.items))}</span></summary>
${cards}
</details>`;
  }).join("\n");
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
    : `<p class="help-text">No template exists for this scope yet. Adding an item creates it.</p>`;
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
      <p class="help-text">Default env vars, tools, plugins, crons, plugin marketplaces and agent settings for new agents in a scope. Secret values are masked after saving; leave <code>***</code> to keep the stored value.</p>
      <p class="help-text">Items marked "from Helm values"${renderHelpTip("badge-from-helm-values", "from Helm values")} are set by the deployment.</p>
      ${scopePicker(o)}
      <div style="display:flex;gap:8px;margin:8px 0">
        <button type="button" class="btn btn-secondary" data-template-sections="expand" hidden>Expand all</button>
        <button type="button" class="btn btn-secondary" data-template-sections="collapse" hidden>Collapse all</button>
      </div>
      ${del}
    </div>
    ${sectionsHtml(o)}
    ${renderNotInTemplatesNote()}
    ${SECTIONS_SCRIPT}`,
    }),
  });
}
