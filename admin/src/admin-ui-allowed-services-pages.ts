/**
 * admin/src/admin-ui-allowed-services-pages.ts
 * Render functions for Settings > Allowed services (AENV-2.4) and the
 * per-agent services card. Pure string -> string; routes live in
 * admin-ui-allowed-services.ts.
 *
 * Adding is two steps: a pasted reference is looked up (digest shown), then
 * confirmed. A suggestion or an add-to-allowlist link only pre-fills the
 * reference field; nothing is approved until the confirm form is posted.
 */

import type { SuggestedService } from "./account-allowed-services.ts";
import { renderHelpTip } from "./admin-ui-help-catalogue.ts";
import { renderAdminPage } from "./admin-ui-layout.ts";
import {
  type AgentSettingLink,
  renderSettingLinks,
} from "./admin-ui-setting-link-render.ts";
import {
  buildSettingsNav,
  renderSettingsLayout,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";
import { escapeHtml } from "./admin-ui-styles.ts";
import { templateValuesEqual } from "./agent-template-fields.ts";
import { formatImageReference } from "./allowed-service-reference.ts";
import type {
  ServiceReadiness,
  ServiceReadinessState,
} from "./service-readiness.ts";

export const ADMIN_ALLOWED_SERVICES_PATH: string =
  "/admin/settings/allowed-services";

const BASE = ADMIN_ALLOWED_SERVICES_PATH;

export interface AllowedServiceRow {
  id: string;
  registryHost: string;
  repository: string;
  tag: string;
  digest: string;
  scanStatus: string;
  approvedBy: string | null;
}

export interface AllowedServiceRegistryOption {
  id: string;
  name: string;
  host: string;
}

export interface AllowedServiceAccountOption {
  value: string;
  label: string;
}

/** A looked-up reference awaiting confirmation. */
export interface AllowedServicePreview {
  registryId: string;
  registryHost: string;
  repository: string;
  tag: string;
  digest: string;
}

export interface AllowedServicesPageOpts {
  userEmail: string;
  isAdmin?: boolean;
  /** Settings sidebar nav; defaults to the base nav. */
  nav?: SettingsNav;
  accountOptions: AllowedServiceAccountOption[];
  /** The account being edited. */
  accountId: string;
  entries: AllowedServiceRow[];
  registries: AllowedServiceRegistryOption[];
  suggestions: readonly SuggestedService[];
  /** Value of the reference field (a suggestion or an add-to-allowlist link). */
  reference?: string;
  /** Set after a successful lookup: the digest to confirm. */
  preview?: AllowedServicePreview;
  error?: string;
  notice?: string;
}

/** Path of the add form, pre-filled with a reference. Approves nothing. */
export function allowedServicesAddPath(
  accountId: string | undefined,
  reference: string,
): string {
  const qs = new URLSearchParams({
    ...(accountId ? { account: accountId } : {}),
    ref: reference,
  });
  return `${BASE}?${qs}#add-allowed-service`;
}

const accountField = (accountId: string) =>
  `<input type="hidden" name="accountId" value="${escapeHtml(accountId)}" />`;

function suggestionLink(accountId: string, s: SuggestedService): string {
  const ref = formatImageReference({
    host: s.registryHost,
    repository: s.repository,
    tag: s.tag,
  });
  return `<a class="btn btn-secondary" data-suggestion="${escapeHtml(ref)}" style="font-size:12px;padding:3px 8px" href="${escapeHtml(allowedServicesAddPath(accountId, ref))}">${escapeHtml(s.name)} <span class="mono">${escapeHtml(ref)}</span></a>`;
}

function previewCard(o: AllowedServicesPageOpts): string {
  const p = o.preview;
  if (!p) return "";
  return `<div class="card" id="allowed-service-preview" data-digest="${escapeHtml(p.digest)}">
      <div class="card-title">Confirm</div>
      <p>Approve <span class="mono">${escapeHtml(`${p.registryHost}/${p.repository}:${p.tag}`)}</span> at this digest. Services run exactly this digest, even if the tag moves later.</p>
      <p>Digest <span class="mono">${escapeHtml(p.digest)}</span></p>
      <form method="POST" action="${BASE}/add" style="display:flex;gap:8px">
        ${accountField(o.accountId)}
        <input type="hidden" name="registryId" value="${escapeHtml(p.registryId)}" />
        <input type="hidden" name="repository" value="${escapeHtml(p.repository)}" />
        <input type="hidden" name="tag" value="${escapeHtml(p.tag)}" />
        <input type="hidden" name="digest" value="${escapeHtml(p.digest)}" />
        <button type="submit" class="btn btn-primary">Approve this image</button>
        <a class="btn btn-secondary" href="${escapeHtml(allowedServicesAddPath(o.accountId, formatImageReference({ host: p.registryHost, repository: p.repository, tag: p.tag })))}">Cancel</a>
      </form>
    </div>`;
}

function addCard(o: AllowedServicesPageOpts): string {
  return `<div class="card" id="add-allowed-service">
      <div class="card-title">Add an image${renderHelpTip("allowed-services", "Allowed services")}</div>
      <p class="help-text">Paste an image reference such as <span class="mono">postgres:16</span>. The digest it resolves to is shown for you to confirm before anything is approved.</p>
      <form method="GET" action="${BASE}" style="display:flex;gap:8px;flex-wrap:wrap">
        <input type="hidden" name="account" value="${escapeHtml(o.accountId)}" />
        <input type="hidden" name="lookup" value="1" />
        <input name="ref" type="text" class="form-input mono" required placeholder="postgres:16" value="${escapeHtml(o.reference ?? "")}" style="min-width:320px" />
        <button type="submit" class="btn btn-primary">Look up digest</button>
      </form>
      <div style="margin-top:12px"><span class="help-text">Suggestions (pre-fill only, nothing is approved):</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">${o.suggestions.map((s) => suggestionLink(o.accountId, s)).join("")}</div>
      </div>
    </div>
    ${previewCard(o)}`;
}

function entryRow(o: AllowedServicesPageOpts, e: AllowedServiceRow): string {
  return `<tr data-allowed-service="${escapeHtml(e.id)}">
      <td class="mono">${escapeHtml(e.registryHost)}</td>
      <td class="mono">${escapeHtml(e.repository)}</td>
      <td class="mono">${escapeHtml(e.tag)}</td>
      <td class="mono" title="${escapeHtml(e.digest)}">${escapeHtml(e.digest)}</td>
      <td>${escapeHtml(e.scanStatus)}</td>
      <td>${escapeHtml(e.approvedBy ?? "")}</td>
      <td><form method="POST" action="${BASE}/delete" style="display:inline" onsubmit="return confirm('Remove this image from the allowlist?')">
        ${accountField(o.accountId)}
        <input type="hidden" name="id" value="${escapeHtml(e.id)}" />
        <button type="submit" class="btn btn-danger" style="font-size:11px;padding:3px 8px">Remove</button>
      </form></td>
    </tr>`;
}

function entriesCard(o: AllowedServicesPageOpts): string {
  const rows =
    o.entries.map((e) => entryRow(o, e)).join("\n") ||
    `<tr><td colspan="7" class="empty-state">No images are approved yet.</td></tr>`;
  return `<div class="card" id="allowed-services-card">
      <div class="card-title">Approved images</div>
      <div class="data-table-wrapper">
        <table class="data-table" id="allowed-services-table">
          <thead><tr><th>Registry</th><th>Repository</th><th>Tag</th><th>Digest</th><th>Scan</th><th>Approved by</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>`;
}

export function renderAllowedServicesPage(o: AllowedServicesPageOpts): string {
  const error = o.error
    ? `<div class="alert alert-error">${escapeHtml(o.error)}</div>`
    : "";
  const notice = o.notice
    ? `<div class="alert alert-success">${escapeHtml(o.notice)}</div>`
    : "";
  const account =
    o.accountOptions.find((a) => a.value === o.accountId)?.label ?? o.accountId;
  const registries =
    o.registries.length === 0
      ? `<div class="alert alert-error" data-no-registries>This account has no registry yet. Add one through the accounts API before approving images.</div>`
      : "";
  return renderAdminPage({
    title: "Allowed services — Settings — Shipwright Admin",
    body: renderSettingsLayout({
      userName: o.userEmail,
      title: "Allowed services",
      nav: o.nav ?? buildSettingsNav({ allowedServices: true }),
      active: BASE,
      isAdmin: o.isAdmin ?? false,
      isOwner: true,
      body: `${error}${notice}
    <p class="help-text">Account <strong data-account>${escapeHtml(account)}</strong>. Agents can only run service images approved here.</p>
    ${registries}
    ${addCard(o)}
    ${entriesCard(o)}`,
    }),
  });
}

// ─── Per-agent services card ──────────────────────────────────────────────────

export interface AgentServicesCardOptions {
  /** The stored services as compose-style text (empty when none). */
  text: string;
  /** Rejection message from the last save; the stored text is unchanged. */
  error?: string;
  /** Image named by an image_not_allowlisted rejection. */
  rejectedImage?: string;
  /** Account to pre-select on the allowlist page. */
  accountId?: string | null;
  /**
   * Whether the viewer may configure the account (admin or its owner).
   * Defaults to true; false swaps "Add to allowlist" for an ask-an-owner
   * message.
   */
  canConfigureAccount?: boolean;
  /** Readiness of each configured service (AENV-3.4); empty or absent hides the list. */
  readiness?: readonly ServiceReadiness[];
  /** Confirmation shown after a reset (AENV-3.4). */
  resetNotice?: string;
  /** Failure shown after a reset (AENV-3.4). */
  resetError?: string;
  /** CFGUX-8.6: where the current services come from; omitted means no label. */
  source?: AgentServicesSource;
  /** CFGUX-13.2: link to the allowed services page, for viewers who can configure the account. */
  links?: readonly AgentSettingLink[];
}

/** The Template/Custom label of the agent's services. */
export type AgentServicesSource = "template" | "custom";

/**
 * Template when the agent still holds the services map the template last
 * applied, Custom otherwise (also with no services or no applied record).
 */
export function agentServicesSource(
  services: unknown,
  templateApplied: unknown,
): AgentServicesSource {
  const record =
    templateApplied &&
    typeof templateApplied === "object" &&
    !Array.isArray(templateApplied)
      ? (templateApplied as Record<string, unknown>)
      : {};
  return services !== null &&
    typeof services === "object" &&
    templateValuesEqual(services, record.services)
    ? "template"
    : "custom";
}

const READINESS_LABELS: Record<ServiceReadinessState, string> = {
  ready: "Ready",
  not_ready: "Not ready",
  missing: "Missing",
};

const READINESS_BADGES: Record<ServiceReadinessState, string> = {
  ready: "badge-green",
  not_ready: "badge-warning",
  missing: "badge-gray",
};

function readinessList(
  agentId: string,
  opts: AgentServicesCardOptions,
): string {
  const notices = `${
    opts.resetNotice
      ? `<div class="alert alert-success" data-services-reset-notice>${escapeHtml(opts.resetNotice)}</div>`
      : ""
  }${
    opts.resetError
      ? `<div class="alert alert-error" data-services-reset-error>${escapeHtml(opts.resetError)}</div>`
      : ""
  }`;
  if (!opts.readiness || opts.readiness.length === 0) return notices;
  const rows = opts.readiness
    .map(
      (r) => `<tr data-service-readiness="${escapeHtml(r.service)}">
          <td class="mono">${escapeHtml(r.service)}</td>
          <td><span class="badge ${READINESS_BADGES[r.state]}" data-state="${r.state}">${READINESS_LABELS[r.state]}</span></td>
          <td><form method="POST" action="/admin/agents/${escapeHtml(encodeURIComponent(agentId))}/services/${escapeHtml(encodeURIComponent(r.service))}/reset" onsubmit="return confirm('Restart this service? Its data is discarded.')"><button type="submit" class="btn btn-secondary" style="font-size:12px;padding:3px 8px">Reset</button></form></td>
        </tr>`,
    )
    .join("");
  return `${notices}<table class="data-table" id="agent-services-readiness"><thead><tr><th>Service</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** The services field of the agent Configuration section (admins only). */
export function renderAgentServicesCard(
  agentId: string,
  opts: AgentServicesCardOptions,
): string {
  const error = opts.error
    ? `<div class="alert alert-error" data-services-error>${escapeHtml(opts.error)}${
        opts.rejectedImage && opts.canConfigureAccount === false
          ? ` <span data-ask-owner-to-approve>Ask an account owner or admin to approve this image</span>`
          : opts.rejectedImage
            ? ` <a class="btn btn-secondary" data-add-to-allowlist="${escapeHtml(opts.rejectedImage)}" style="font-size:12px;padding:3px 8px" href="${escapeHtml(allowedServicesAddPath(opts.accountId ?? undefined, opts.rejectedImage))}">Add to allowlist</a>`
            : ""
      }</div>`
    : "";
  const sourceBadge = opts.source
    ? ` <span class="badge ${opts.source === "template" ? "badge-template" : "badge-custom"}" data-services-source="${opts.source}">${opts.source === "template" ? "Template" : "Custom"}</span>`
    : "";
  return `<div class="card" id="agent-services-card">
      <div class="card-title">Services${renderHelpTip("agent-services", "Services")}${sourceBadge}</div>
      ${renderSettingLinks("services", opts.links)}
      ${error}
      ${readinessList(agentId, opts)}
      <p class="help-text">Compose-style block of sidecar services (image, environment, ports, command, healthcheck, volumes). Every image must be on the account's allowed services; saved images are pinned to the approved digest. Leave empty to clear.</p>
      <form method="POST" action="/admin/agents/${escapeHtml(encodeURIComponent(agentId))}/services" style="display:flex;flex-direction:column;gap:8px">
        <textarea name="services" class="form-input mono" rows="10" placeholder="services:&#10;  db:&#10;    image: postgres:16">${escapeHtml(opts.text)}</textarea>
        <button type="submit" class="btn btn-primary" style="align-self:flex-start">Save services</button>
      </form>
    </div>`;
}

/** What the UI takes from a services save rejection (PATCH /agents/:id 422). */
export interface ParsedServicesRejection {
  error: string;
  /** Set when the rejection carries an add_to_allowlist action. */
  image?: string;
}

/**
 * Reads the structured ServicesRejection body: the add-to-allowlist action's
 * image, never prose. Anything unrecognized keeps the fallback message.
 */
export function parseServicesRejection(
  body: unknown,
  fallback: string,
): ParsedServicesRejection {
  if (typeof body !== "object" || body === null) return { error: fallback };
  const b = body as { error?: unknown; action?: unknown };
  const error = typeof b.error === "string" && b.error ? b.error : fallback;
  const a = b.action as { type?: unknown; image?: unknown } | null | undefined;
  if (
    a &&
    typeof a === "object" &&
    a.type === "add_to_allowlist" &&
    typeof a.image === "string" &&
    a.image
  ) {
    return { error, image: a.image };
  }
  return { error };
}
