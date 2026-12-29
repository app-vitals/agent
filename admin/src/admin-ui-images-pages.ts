/**
 * admin/src/admin-ui-images-pages.ts
 * Render functions for the account registries and images admin pages and the
 * agent image selector card (AENV-1.5). Pure string -> string; routes live in
 * admin-ui-images.ts.
 *
 * A registry credential is write-only: the form accepts it, and the page only
 * ever shows `hasCredential` ("stored" / "none"). Nothing here takes a
 * credential as input to render.
 */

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
import { sourceValueBadge } from "./agent-source-label.ts";

export const ADMIN_REGISTRIES_PATH: string = "/admin/settings/registries";
export const ADMIN_IMAGES_PATH: string = "/admin/settings/images";

/** Registry as returned by GET /accounts/{id}/registries. */
export interface RegistryRow {
  id: string;
  name: string;
  host: string;
  repositoryPrefix: string | null;
  hasCredential: boolean;
}

/** Image as returned by GET /accounts/{id}/images. */
export interface ImageRow {
  id: string;
  registryId: string;
  repository: string;
  tag: string;
  digest: string | null;
  resolvedAt: string | null;
  scanStatus: string;
  platformBaseVersion: string | null;
}

interface PageOpts {
  userEmail: string;
  isAdmin?: boolean;
  nav?: SettingsNav;
  /** The account being managed (picked in the navbar). */
  accountId: string;
  accountName?: string;
  error?: string;
  notice?: string;
}

export interface RegistriesPageOpts extends PageOpts {
  registries: RegistryRow[];
}

export interface ImagesPageOpts extends PageOpts {
  images: ImageRow[];
  registries: RegistryRow[];
  /** Latest platform release version; absent disables the drift flag. */
  latestVersion?: string;
}

const parseVersion = (v: string): number[] | null => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

/**
 * True when `base` is an older release than `latest`. Unreadable or missing
 * versions are never flagged: drift needs two known versions.
 */
export function isBaseVersionBehind(
  base: string | null | undefined,
  latest: string | null | undefined,
): boolean {
  if (!base || !latest) return false;
  const a = parseVersion(base);
  const b = parseVersion(latest);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if ((a[i] as number) !== (b[i] as number)) {
      return (a[i] as number) < (b[i] as number);
    }
  }
  return false;
}

const SCAN_LABELS: Record<string, string> = { not_scanned: "not scanned" };
const scanLabel = (s: string): string => SCAN_LABELS[s] ?? s.replace(/_/g, " ");

function flash(o: PageOpts): string {
  return `${o.error ? `<div class="alert alert-error" role="alert">${escapeHtml(o.error)}</div>` : ""}${o.notice ? `<div class="alert alert-success" role="status">${escapeHtml(o.notice)}</div>` : ""}`;
}

const hiddenAccount = (o: PageOpts) =>
  `<input type="hidden" name="accountId" value="${escapeHtml(o.accountId)}" />`;

const accountLine = (o: PageOpts) =>
  `<p class="help-text">Account <strong>${escapeHtml(o.accountName ?? o.accountId)}</strong></p>`;

function layout(
  o: PageOpts,
  title: string,
  active: string,
  body: string,
): string {
  return renderAdminPage({
    title: `${title} — Settings — Shipwright Admin`,
    body: renderSettingsLayout({
      userName: o.userEmail,
      title,
      nav: o.nav ?? buildSettingsNav({ images: true }),
      active,
      isAdmin: o.isAdmin ?? false,
      isOwner: true,
      body: `${flash(o)}${accountLine(o)}${body}`,
    }),
  });
}

/** Per-row set/replace, clear and delete forms. Never takes the credential. */
function registryActionForms(o: PageOpts, r: RegistryRow): string {
  const id = encodeURIComponent(r.id);
  const clear = r.hasCredential
    ? `<form method="POST" action="${ADMIN_REGISTRIES_PATH}/${id}/credential/clear" style="display:inline">${hiddenAccount(o)}<button type="submit" class="btn btn-secondary">Clear credential</button></form> `
    : "";
  return `<form method="POST" action="${ADMIN_REGISTRIES_PATH}/${id}/credential" style="display:inline">${hiddenAccount(o)}<input name="credential" type="password" class="form-input" autocomplete="new-password" placeholder="${r.hasCredential ? "New credential" : "Pull credential"}" aria-label="Pull credential for ${escapeHtml(r.name)}" required /> <button type="submit" class="btn btn-secondary">${r.hasCredential ? "Replace credential" : "Set credential"}</button></form> ${clear}<form method="POST" action="${ADMIN_REGISTRIES_PATH}/${id}/delete" style="display:inline">${hiddenAccount(o)}<button type="submit" class="btn btn-secondary">Delete</button></form>`;
}

export function renderRegistriesPage(o: RegistriesPageOpts): string {
  const rows = o.registries
    .map(
      (r) => `<tr data-registry-id="${escapeHtml(r.id)}">
        <td>${escapeHtml(r.name)}</td>
        <td class="mono">${escapeHtml(r.host)}</td>
        <td class="mono">${escapeHtml(r.repositoryPrefix ?? "")}</td>
        <td>${r.hasCredential ? `<span class="badge badge-green">stored</span>` : `<span class="badge badge-gray">none</span>`}</td>
        <td>${registryActionForms(o, r)}</td>
      </tr>`,
    )
    .join("");
  const table =
    o.registries.length === 0
      ? `<p class="help-text">No registries yet.</p>`
      : `<div class="data-table-wrapper"><table class="data-table"><thead><tr><th>Name</th><th>Host</th><th>Repository prefix</th><th>Credential</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  return layout(
    o,
    "Registries",
    ADMIN_REGISTRIES_PATH,
    `<div class="card"><div class="card-title">Registries${renderHelpTip("image-registries", "registries")}</div>${table}</div>
    <div class="card"><div class="card-title">Add a registry</div>
      <form method="POST" action="${ADMIN_REGISTRIES_PATH}">
        ${hiddenAccount(o)}
        <div class="form-group"><label class="form-label" for="reg-name">Name</label><input id="reg-name" name="name" class="form-input" required /></div>
        <div class="form-group"><label class="form-label" for="reg-host">Host</label><input id="reg-host" name="host" class="form-input" placeholder="registry.example.com" required /></div>
        <div class="form-group"><label class="form-label" for="reg-prefix">Repository prefix (optional)</label><input id="reg-prefix" name="repositoryPrefix" class="form-input" /></div>
        <div class="form-group"><label class="form-label" for="reg-credential">Pull credential (optional)</label><input id="reg-credential" name="credential" type="password" class="form-input" autocomplete="new-password" placeholder="user:secret" />
          <p class="help-text">Write-only. Stored encrypted and never shown again.</p></div>
        <button type="submit" class="btn btn-primary">Add registry</button>
      </form></div>`,
  );
}

/** The drift flag for an image row ("" when current or unknown). */
export function renderDriftFlag(
  base: string | null,
  latest: string | undefined,
): string {
  return isBaseVersionBehind(base, latest)
    ? ` <span class="badge badge-warning" data-drift="behind" title="Platform base version ${escapeHtml(base ?? "")} is behind the latest release ${escapeHtml(latest ?? "")}">behind latest</span>`
    : "";
}

export function renderImagesPage(o: ImagesPageOpts): string {
  const hostOf = (id: string) =>
    o.registries.find((r) => r.id === id)?.host ?? "";
  const rows = o.images
    .map(
      (i) => `<tr data-image-id="${escapeHtml(i.id)}">
        <td class="mono">${escapeHtml(hostOf(i.registryId))}/${escapeHtml(i.repository)}</td>
        <td class="mono">${escapeHtml(i.tag)}</td>
        <td class="mono">${i.digest ? escapeHtml(i.digest) : "unresolved"}</td>
        <td>${i.platformBaseVersion ? escapeHtml(i.platformBaseVersion) : "unknown"}${renderDriftFlag(i.platformBaseVersion, o.latestVersion)}</td>
        <td>${escapeHtml(scanLabel(i.scanStatus))}</td>
        <td>
          <form method="POST" action="${ADMIN_IMAGES_PATH}/${encodeURIComponent(i.id)}/re-resolve" style="display:inline">${hiddenAccount(o)}<button type="submit" class="btn btn-secondary">Re-resolve</button></form>
          <form method="POST" action="${ADMIN_IMAGES_PATH}/${encodeURIComponent(i.id)}/delete" style="display:inline">${hiddenAccount(o)}<button type="submit" class="btn btn-secondary">Delete</button></form>
        </td>
      </tr>`,
    )
    .join("");
  const table =
    o.images.length === 0
      ? `<p class="help-text">No images yet.</p>`
      : `<div class="data-table-wrapper"><table class="data-table"><thead><tr><th>Image</th><th>Tag</th><th>Digest</th><th>Base version</th><th>Scan</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  const regOptions = o.registries
    .map(
      (r) =>
        `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)} (${escapeHtml(r.host)})</option>`,
    )
    .join("");
  const addForm =
    o.registries.length === 0
      ? `<p class="help-text">Add a <a href="${ADMIN_REGISTRIES_PATH}">registry</a> first.</p>`
      : `<form method="POST" action="${ADMIN_IMAGES_PATH}">
        ${hiddenAccount(o)}
        <div class="form-group"><label class="form-label" for="img-registry">Registry</label><select id="img-registry" name="registryId" class="form-input">${regOptions}</select></div>
        <div class="form-group"><label class="form-label" for="img-repo">Repository</label><input id="img-repo" name="repository" class="form-input" placeholder="my-org/agent" required /></div>
        <div class="form-group"><label class="form-label" for="img-tag">Tag</label><input id="img-tag" name="tag" class="form-input" placeholder="1.2.3" required /></div>
        <button type="submit" class="btn btn-primary">Add image</button>
      </form>`;
  return layout(
    o,
    "Images",
    ADMIN_IMAGES_PATH,
    `<div class="card"><div class="card-title">Images${renderHelpTip("account-images", "images")}</div>${table}</div>
    <div class="card"><div class="card-title">Add an image</div>${addForm}</div>`,
  );
}

/** One image from GET /agents/{id}/images. */
export interface AgentImageOption {
  id: string;
  registryHost: string | null;
  repository: string;
  tag: string;
  digest: string | null;
  platformBaseVersion: string | null;
}

export interface AgentImageCardOpts {
  agentId: string;
  /** Currently assigned image id, or null. */
  imageId: string | null;
  images: AgentImageOption[];
  latestVersion?: string;
  /**
   * CFGUX-8.5: where the current value comes from. Omitted means no label
   * (agent templates are not available).
   */
  source?: AgentImageSource;
  /** CFGUX-13.2: links to Images and Registries, for viewers who can configure the account. */
  links?: readonly AgentSettingLink[];
}

/** Where the agent's image comes from; "built-in" is the platform default. */
export type AgentImageSource = "built-in" | "template" | "custom";

/**
 * Template when the agent still holds the image the template last applied,
 * built-in when it has no image and none was ever applied, custom otherwise.
 */
export function agentImageSource(
  imageId: string | null,
  templateApplied: unknown,
): AgentImageSource {
  const record =
    templateApplied &&
    typeof templateApplied === "object" &&
    !Array.isArray(templateApplied)
      ? (templateApplied as Record<string, unknown>)
      : {};
  if (imageId === null) {
    return record.imageId === undefined ? "built-in" : "custom";
  }
  return record.imageId === imageId ? "template" : "custom";
}

/** The image selector card on the agent settings page. */
export function renderAgentImageCard(o: AgentImageCardOpts): string {
  const label = (i: AgentImageOption) =>
    `${i.registryHost ?? ""}/${i.repository}:${i.tag}`;
  const selectable = o.images.filter(
    (i) => i.digest !== null || i.id === o.imageId,
  );
  const opts = selectable
    .map(
      (i) =>
        `<option value="${escapeHtml(i.id)}"${i.id === o.imageId ? " selected" : ""}>${escapeHtml(label(i))}</option>`,
    )
    .join("");
  const current = o.images.find((i) => i.id === o.imageId);
  const drift = current
    ? renderDriftFlag(current.platformBaseVersion, o.latestVersion)
    : "";
  const sourceBadge = o.source
    ? sourceValueBadge("data-image-source", o.source)
    : "";
  return `<div class="card" id="agent-image-card">
      <div class="card-title">Agent image${renderHelpTip("agent-image", "agent image")}${sourceBadge}</div>
      ${renderSettingLinks("image", o.links)}
      <form method="POST" action="/admin/agents/${encodeURIComponent(o.agentId)}/image">
        <div class="form-group"><label class="form-label" for="agent-image">Image</label>
          <select id="agent-image" name="imageId" class="form-input"><option value=""${o.imageId === null ? " selected" : ""}>Platform default</option>${opts}</select>${drift}</div>
        <button type="submit" class="btn btn-primary">Save image</button>
      </form>
    </div>`;
}
