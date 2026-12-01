/**
 * admin/src/admin-ui-preferences.ts
 * GET/POST /admin/settings/preferences: the signed-in user's own display
 * timezone. Visible to every role; keyed by the viewer's AccountMember id.
 */

import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AccountMemberService } from "./account-members.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  renderPreferencesPage,
  supportedTimezones,
} from "./admin-ui-preferences-pages.ts";
import {
  SETTINGS_PREFERENCES_PATH as BASE,
  type SettingsNav,
} from "./admin-ui-settings-layout.ts";
import { InvalidTimezoneError, type UserPrefsService } from "./user-prefs.ts";

export interface AdminPreferencesRouteDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  userPrefs: Pick<UserPrefsService, "getTimezone" | "upsertByMemberId">;
  members: Pick<AccountMemberService, "getByEmail">;
  settingsNav?: SettingsNav;
  /** Zone in effect for the request (set by the per-request resolver). */
  effectiveTimezone: (c: Context<AdminUIEnv>) => string;
  html: (content: string, opts?: { status?: number }) => Response;
}

const NOTICES: Record<string, string> = {
  saved: "Timezone saved.",
  cleared: "Timezone cleared; your browser timezone is used.",
};

export function registerAdminPreferencesRoutes(
  app: Hono<AdminUIEnv>,
  deps: AdminPreferencesRouteDeps,
): void {
  const member = (email: string) =>
    deps.members.getByEmail(email).catch(() => null);

  app.get(BASE, deps.requireAuth, async (c) => {
    const me = await member(c.var.userEmail);
    const saved = me ? await deps.userPrefs.getTimezone(me.id) : null;
    const key = c.req.query("notice");
    return deps.html(
      renderPreferencesPage({
        userEmail: c.var.userEmail,
        isAdmin: c.var.isAdmin === true,
        isOwner: me?.role === "owner",
        ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
        savedTimezone: saved,
        effectiveTimezone: deps.effectiveTimezone(c),
        canSave: me !== null,
        zones: supportedTimezones(),
        ...(key && NOTICES[key] ? { notice: NOTICES[key] } : {}),
      }),
    );
  });

  async function save(
    c: Context<AdminUIEnv>,
    timezone: string | null,
    notice: string,
  ): Promise<Response> {
    const me = await member(c.var.userEmail);
    if (!me) return new Response("Forbidden", { status: 403 });
    try {
      await deps.userPrefs.upsertByMemberId(me.id, { timezone });
    } catch (err) {
      if (!(err instanceof InvalidTimezoneError)) throw err;
      return deps.html(
        renderPreferencesPage({
          userEmail: c.var.userEmail,
          isAdmin: c.var.isAdmin === true,
          isOwner: me.role === "owner",
          ...(deps.settingsNav ? { nav: deps.settingsNav } : {}),
          savedTimezone: await deps.userPrefs.getTimezone(me.id),
          effectiveTimezone: deps.effectiveTimezone(c),
          canSave: true,
          zones: supportedTimezones(),
          error: "That is not a valid timezone.",
        }),
        { status: 422 },
      );
    }
    return c.redirect(`${BASE}?notice=${notice}`, 302);
  }

  app.post(`${BASE}/save`, deps.requireAuth, async (c) => {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      form = new FormData();
    }
    const tz = (form.get("timezone")?.toString() ?? "").trim();
    // An empty selection means "use the browser timezone".
    return tz === "" ? save(c, null, "cleared") : save(c, tz, "saved");
  });

  app.post(`${BASE}/clear`, deps.requireAuth, (c) => save(c, null, "cleared"));
}
