/**
 * admin/src/admin-ui-settings-layout.ts
 * Shared settings page layout (SGL-1.1): toolbar + left sidebar nav + content
 * pane. Returns body markup — callers wrap it with renderAdminPage.
 * Styles live in baseStyles() between the "Settings layout" markers.
 */

import type { SettingsNavContribution } from "./admin-extension.ts";
import { escapeHtml, renderAdminToolbar } from "./admin-ui-styles.ts";
import type { ViewerRole } from "./caller-scope.ts";
import { type PageHelp, renderPageHelpTip } from "./page-help.ts";

export interface SettingsNavItem {
  label: string;
  path: string;
  /** Visible to platform admins only. */
  adminOnly?: boolean;
  /** Visible to platform admins and account owners, hidden from members. */
  ownerOnly?: boolean;
}

export interface SettingsNavSection {
  label: string;
  items: SettingsNavItem[];
}

export interface SettingsNav {
  sections: SettingsNavSection[];
  /** Page-level help for Settings, shown at the top of the sidebar. */
  help?: PageHelp;
}

export interface RenderSettingsLayoutOptions {
  userName: string;
  /** Raw title; rendered as the escaped H1 of the content pane. */
  title: string;
  nav: SettingsNav;
  /** Path of the active nav item. */
  active: string;
  /** Pre-rendered content markup (caller-owned, not escaped). */
  body: string;
  /** Toolbar active path; defaults to `active`. */
  toolbarPath?: string;
  /** Show adminOnly items. Default false. */
  isAdmin?: boolean;
  /** Show ownerOnly items (admins always see them). Default false. */
  isOwner?: boolean;
}

/** Whether an item is visible to a viewer with the given role. */
export function isSettingsItemVisible(
  item: SettingsNavItem,
  role: ViewerRole | null,
): boolean {
  if (role === "admin") return true;
  if (item.adminOnly) return false;
  if (item.ownerOnly) return role === "owner";
  return true;
}

export function renderSettingsLayout(
  opts: RenderSettingsLayoutOptions,
): string {
  const role: ViewerRole = opts.isAdmin
    ? "admin"
    : opts.isOwner
      ? "owner"
      : "member";
  const sections = opts.nav.sections
    .map((s) => ({
      label: s.label,
      items: s.items.filter((i) => isSettingsItemVisible(i, role)),
    }))
    .filter((s) => s.items.length > 0);

  const link = (i: SettingsNavItem): string => {
    const current = i.path === opts.active;
    return `<a class="settings-nav-link" href="${escapeHtml(i.path)}"${current ? ' aria-current="page"' : ""}>${escapeHtml(i.label)}</a>`;
  };
  const sectionsHtml = sections
    .map(
      (s) =>
        `<div class="settings-nav-section"><div class="settings-nav-label">${escapeHtml(s.label)}</div>${s.items.map(link).join("")}</div>`,
    )
    .join("");

  const activeLabel =
    sections.flatMap((s) => s.items).find((i) => i.path === opts.active)
      ?.label ?? opts.title;

  const helpTip = renderPageHelpTip(opts.nav.help, "settings", "Settings");
  const helpHtml = helpTip
    ? `<div class="settings-nav-help" data-page-help="settings">About Settings ${helpTip}</div>`
    : "";

  return `${renderAdminToolbar(opts.userName, opts.toolbarPath ?? opts.active)}
<div class="vos-page vos-page-wide vos-page-settings">
  <div class="settings-layout">
    <nav class="settings-sidebar" aria-label="Settings">${helpHtml}${sectionsHtml}</nav>
    <details class="settings-nav-mobile"><summary>${escapeHtml(activeLabel)}</summary>${sectionsHtml}</details>
    <main class="settings-content">
      <h1>${escapeHtml(opts.title)}</h1>
      ${opts.body}
    </main>
  </div>
</div>`;
}

/**
 * Appends contributed items into the section with the matching label (an
 * unknown section is appended at the end). Pure: the input nav is not mutated.
 */
export function mergeSettingsNavItems(
  nav: SettingsNav,
  items: SettingsNavContribution[],
): SettingsNav {
  const sections: SettingsNavSection[] = nav.sections.map((s) => ({
    label: s.label,
    items: [...s.items],
  }));
  for (const { section, ...item } of items) {
    let target = sections.find((s) => s.label === section);
    if (!target) {
      target = { label: section, items: [] };
      sections.push(target);
    }
    target.items.push(item);
  }
  return { ...nav, sections };
}

export const SETTINGS_GHE_PATH: string = "/admin/settings/github-enterprise";
export const SETTINGS_ACCOUNT_PATH: string = "/admin/account";
export const SETTINGS_ACCOUNTS_PATH: string = "/admin/accounts";
export const SETTINGS_TEMPLATES_PATH: string = "/admin/settings/templates";
export const SETTINGS_SECRETS_PATH: string = "/admin/settings/secrets";
export const SETTINGS_REGISTRIES_PATH: string = "/admin/settings/registries";
export const SETTINGS_IMAGES_PATH: string = "/admin/settings/images";
export const SETTINGS_AUDIT_EVENTS_PATH: string = "/admin/audit-events";
export const SETTINGS_PREFERENCES_PATH: string = "/admin/settings/preferences";
export const SETTINGS_ALLOWED_SERVICES_PATH: string =
  "/admin/settings/allowed-services";
export const SETTINGS_SLACK_CONFIG_TOKEN_PATH: string =
  "/admin/settings/slack-config-token";

export interface BuildSettingsNavOptions {
  /** Include the GitHub Enterprise item (its routes are registered). */
  githubEnterprise?: boolean;
  /** Include the Account item and, admin-only, All accounts (SGL-2.3). */
  accounts?: boolean;
  /** Include the Templates item (its routes are registered). */
  templates?: boolean;
  /** Include the account Secrets item (its routes are registered). */
  secrets?: boolean;
  /** Include the admin-only Registries and Images items (routes registered). */
  images?: boolean;
  /** Include the owner-visible Audit events item (its route is registered). */
  auditEvents?: boolean;
  /** Include the admin-only Allowed services item (its routes are registered). */
  allowedServices?: boolean;
  /** Include the Slack config token item (its routes are registered). */
  slackConfigToken?: boolean;
  /** Include the Preferences item (per-user timezone), visible to every role. */
  preferences?: boolean;
  /** Extension-contributed items (SGL-2.1). */
  extraItems?: readonly SettingsNavContribution[];
  /** Page-level help for Settings (page-help.ts); absent shows none. */
  help?: PageHelp;
}

/** Canonical order of the built-in sidebar sections; others follow. */
const SETTINGS_SECTION_ORDER: readonly string[] = [
  "Personal",
  "Account",
  "Platform",
];

/**
 * Base settings nav, grouped by audience: Personal (Preferences), Account
 * (Account, Templates, Secrets, Registries, Images, Allowed services, GitHub
 * Enterprise, Slack config token, Audit events; owners and platform admins)
 * and Platform (All accounts; platform admins only), plus extension items
 * merged into the section they name. Empty sections are dropped; built-in
 * sections keep their order even when only an extension fills them.
 */
export function buildSettingsNav(
  opts: BuildSettingsNavOptions = {},
): SettingsNav {
  const account: SettingsNavItem[] = [];
  if (opts.accounts) {
    account.push({
      label: "Account",
      path: SETTINGS_ACCOUNT_PATH,
      ownerOnly: true,
    });
  }
  if (opts.templates) {
    account.push({
      label: "Templates",
      path: SETTINGS_TEMPLATES_PATH,
      ownerOnly: true,
    });
  }
  if (opts.secrets) {
    account.push({
      label: "Secrets",
      path: SETTINGS_SECRETS_PATH,
      ownerOnly: true,
    });
  }
  if (opts.images) {
    account.push(
      { label: "Registries", path: SETTINGS_REGISTRIES_PATH, ownerOnly: true },
      { label: "Images", path: SETTINGS_IMAGES_PATH, ownerOnly: true },
    );
  }
  if (opts.allowedServices) {
    account.push({
      label: "Allowed services",
      path: SETTINGS_ALLOWED_SERVICES_PATH,
      ownerOnly: true,
    });
  }
  if (opts.githubEnterprise) {
    account.push({
      label: "GitHub Enterprise",
      path: SETTINGS_GHE_PATH,
      ownerOnly: true,
    });
  }
  if (opts.slackConfigToken) {
    // ownerOnly: account owners manage their own row.
    account.push({
      label: "Slack config token",
      path: SETTINGS_SLACK_CONFIG_TOKEN_PATH,
      ownerOnly: true,
    });
  }
  if (opts.auditEvents) {
    account.push({
      label: "Audit events",
      path: SETTINGS_AUDIT_EVENTS_PATH,
      ownerOnly: true,
    });
  }
  const sections: SettingsNavSection[] = [];
  if (opts.preferences) {
    sections.push({
      label: "Personal",
      items: [{ label: "Preferences", path: SETTINGS_PREFERENCES_PATH }],
    });
  }
  if (account.length > 0) sections.push({ label: "Account", items: account });
  if (opts.accounts) {
    sections.push({
      label: "Platform",
      items: [
        {
          label: "All accounts",
          path: SETTINGS_ACCOUNTS_PATH,
          adminOnly: true,
        },
      ],
    });
  }
  const base: SettingsNav = opts.help
    ? { sections, help: opts.help }
    : { sections };
  const merged = mergeSettingsNavItems(base, [...(opts.extraItems ?? [])]);
  const rank = (label: string): number => {
    const i = SETTINGS_SECTION_ORDER.indexOf(label);
    return i === -1 ? SETTINGS_SECTION_ORDER.length : i;
  };
  // Stable sort: built-in sections in canonical order, others keep order.
  return {
    ...merged,
    sections: [...merged.sections].sort(
      (x, y) => rank(x.label) - rank(y.label),
    ),
  };
}

/** The nav minus the Account item, for a viewer who has no account. */
export function withoutAccountItem(nav: SettingsNav): SettingsNav {
  return {
    ...nav,
    sections: nav.sections.map((sec) => ({
      ...sec,
      items: sec.items.filter((i) => i.path !== SETTINGS_ACCOUNT_PATH),
    })),
  };
}

/**
 * The nav as the viewer's role sees it: items the role may not see are
 * dropped (adminOnly / ownerOnly), the Account item is hidden from members,
 * and sections left empty are removed. A null role (no account) sees only
 * unflagged items.
 */
export function filterSettingsNavForRole(
  nav: SettingsNav,
  role: ViewerRole | null,
): SettingsNav {
  return {
    ...nav,
    sections: nav.sections
      .map((sec) => ({
        ...sec,
        items: sec.items.filter(
          (i) =>
            isSettingsItemVisible(i, role) &&
            !(role === "member" && i.path === SETTINGS_ACCOUNT_PATH),
        ),
      }))
      .filter((sec) => sec.items.length > 0),
  };
}

/** Request-context key under which the viewer-resolved nav is stored. */
// biome-ignore lint/plugin: literal type kept on purpose: hono's typed c.set/c.get key must stay the literal.
export const SETTINGS_NAV_CONTEXT_KEY = "settingsNav";

export interface GetSettingsNavOptions {
  get(key: string): unknown;
}

/**
 * The viewer-resolved settings nav for the current /admin/* request: every
 * platform item whose route is registered plus all extension-contributed
 * items, with the Account item omitted for a viewer without an account.
 * Lets extension adminUiRoutes handlers render renderSettingsLayout without
 * rebuilding a partial copy of the nav. Undefined outside the admin UI.
 */
export function getSettingsNav(
  c: GetSettingsNavOptions,
): SettingsNav | undefined {
  return c.get(SETTINGS_NAV_CONTEXT_KEY) as SettingsNav | undefined;
}

/** First nav item visible to the viewer, or undefined. */
export function firstVisibleSettingsItem(
  nav: SettingsNav,
  role: ViewerRole | null,
): SettingsNavItem | undefined {
  return nav.sections
    .flatMap((s) => s.items)
    .find((i) => isSettingsItemVisible(i, role));
}
