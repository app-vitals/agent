/**
 * admin/src/admin-ui-preferences-pages.ts
 * Render function for Settings > Preferences (per-user display timezone).
 * Pure string -> string; routes live in admin-ui-preferences.ts.
 */

import { renderAdminPage } from "./admin-ui-layout.ts";
import {
  SETTINGS_PREFERENCES_PATH as BASE,
  buildSettingsNav,
  renderSettingsLayout,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";
import { escapeHtml } from "./admin-ui-styles.ts";

export interface PreferencesPageOpts {
  userEmail: string;
  isAdmin?: boolean;
  isOwner?: boolean;
  nav?: SettingsNav;
  /** Saved zone, or null when the browser timezone is used. */
  savedTimezone: string | null;
  /** The zone in effect for this request. */
  effectiveTimezone: string;
  /** Whether the viewer has a member profile to save onto. */
  canSave: boolean;
  /** IANA zone names for the picker. */
  zones: readonly string[];
  error?: string;
  notice?: string;
}

/** The IANA zones the runtime knows, always including UTC. */
export function supportedTimezones(): string[] {
  const zones = Intl.supportedValuesOf("timeZone");
  return zones.includes("UTC") ? zones : ["UTC", ...zones];
}

export function renderPreferencesPage(o: PreferencesPageOpts): string {
  const error = o.error
    ? `<div class="alert alert-error">${escapeHtml(o.error)}</div>`
    : "";
  const notice = o.notice
    ? `<div class="alert alert-success">${escapeHtml(o.notice)}</div>`
    : "";
  const options = [
    `<option value=""${o.savedTimezone === null ? " selected" : ""}>Use browser timezone</option>`,
    ...o.zones.map(
      (z) =>
        `<option value="${escapeHtml(z)}"${z === o.savedTimezone ? " selected" : ""}>${escapeHtml(z)}</option>`,
    ),
  ].join("");
  const form = o.canSave
    ? `<form method="POST" action="${BASE}/save" style="display:flex;gap:8px;align-items:end;flex-wrap:wrap">
        <label>Timezone <select name="timezone" class="form-input">${options}</select></label>
        <button type="submit" class="btn btn-primary">Save</button>
      </form>
      <form method="POST" action="${BASE}/clear" style="margin-top:8px">
        <button type="submit" class="btn btn-secondary">Use browser timezone</button>
      </form>`
    : `<p class="help-text">Your sign-in has no member profile, so a timezone cannot be saved. The browser timezone is used.</p>`;
  return renderAdminPage({
    title: "Preferences — Settings — Shipwright Admin",
    body: renderSettingsLayout({
      userName: o.userEmail,
      title: "Preferences",
      nav: o.nav ?? buildSettingsNav({ preferences: true }),
      active: BASE,
      isAdmin: o.isAdmin ?? false,
      isOwner: o.isOwner ?? false,
      body: `${error}${notice}
    <div class="card">
      <div class="card-title">Display timezone</div>
      <p class="help-text">Dates and times in the admin UI use this timezone. Leave it unset to follow your browser. Currently showing: ${escapeHtml(o.effectiveTimezone)}.</p>
      ${form}
    </div>`,
    }),
  });
}
