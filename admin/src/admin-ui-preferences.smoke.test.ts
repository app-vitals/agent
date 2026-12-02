/**
 * admin/src/admin-ui-preferences.smoke.test.ts
 * Settings > Preferences: per-user timezone save/clear, and the per-request
 * resolution chain (user setting, tz cookie, deployment default) through the
 * full admin UI app.
 */

import { describe, expect, it } from "bun:test";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { InvalidTimezoneError, isValidIanaTimezone } from "./user-prefs.ts";

const EMAIL = "m@acme.com";

function setup(opts: { deployment?: string; member?: boolean } = {}) {
  const store = new Map<string, string | null>();
  const userPrefs = {
    getTimezone: async (id: string) => store.get(id) ?? null,
    upsertByMemberId: async (
      id: string,
      patch: { timezone?: string | null },
    ) => {
      if (patch.timezone != null && !isValidIanaTimezone(patch.timezone)) {
        throw new InvalidTimezoneError(patch.timezone);
      }
      store.set(id, patch.timezone ?? null);
      return null;
    },
  };
  const accountServices = {
    accounts: { getByMemberEmail: async () => ({ id: "a1", name: "Acme" }) },
    members: {
      getByEmail: async (e: string) =>
        e === EMAIL && opts.member !== false
          ? { id: "mem-1", role: "member", accountId: "a1" }
          : null,
    },
  } as never;
  const app = createAdminUIApp(
    makeMockDeps({
      userPrefs,
      accountServices,
      ...(opts.deployment ? { timezone: opts.deployment } : {}),
    }),
  );
  return { app, store };
}

const session = async () =>
  `admin_session=${await makeSessionCookie(undefined, "u2", EMAIL, false)}`;

async function get(
  app: ReturnType<typeof createAdminUIApp>,
  path: string,
  extraCookie = "",
) {
  return app.request(path, {
    headers: { cookie: `${await session()}${extraCookie}` },
  });
}

async function post(
  app: ReturnType<typeof createAdminUIApp>,
  path: string,
  fields: Record<string, string>,
) {
  return app.request(path, {
    method: "POST",
    body: new URLSearchParams(fields).toString(),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      cookie: await session(),
    },
    redirect: "manual",
  });
}

// The mock agent was created at 2024-01-01T00:00Z.
const LA_DATE = "12/31/2023";
const TOKYO_DATE = "1/1/2024";

describe("Settings > Preferences", () => {
  it("renders the picker with the browser option and a nav entry", async () => {
    const { app } = setup();
    const res = await get(app, "/admin/settings/preferences");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Use browser timezone");
    expect(body).toContain('<option value="Asia/Tokyo"');
    expect(body).toContain('href="/admin/settings/preferences"');
  });

  it("saves, shows, and clears the user timezone", async () => {
    const { app, store } = setup();
    const saved = await post(app, "/admin/settings/preferences/save", {
      timezone: "Asia/Tokyo",
    });
    expect(saved.status).toBe(302);
    expect(store.get("mem-1")).toBe("Asia/Tokyo");
    const page = await (await get(app, "/admin/settings/preferences")).text();
    expect(page).toContain('<option value="Asia/Tokyo" selected>');

    const cleared = await post(app, "/admin/settings/preferences/clear", {});
    expect(cleared.status).toBe(302);
    expect(store.get("mem-1")).toBeNull();
  });

  it("treats an empty selection as clear", async () => {
    const { app, store } = setup();
    store.set("mem-1", "Asia/Tokyo");
    await post(app, "/admin/settings/preferences/save", { timezone: "" });
    expect(store.get("mem-1")).toBeNull();
  });

  it("rejects an invalid timezone with 422 and saves nothing", async () => {
    const { app, store } = setup();
    const res = await post(app, "/admin/settings/preferences/save", {
      timezone: "Not/AZone",
    });
    expect(res.status).toBe(422);
    expect(store.has("mem-1")).toBe(false);
  });

  it("treats a save with an unreadable body as clear", async () => {
    const { app, store } = setup();
    store.set("mem-1", "Asia/Tokyo");
    const res = await app.request("/admin/settings/preferences/save", {
      method: "POST",
      body: "not-a-form",
      headers: {
        "Content-Type": "multipart/form-data",
        cookie: await session(),
      },
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(store.get("mem-1")).toBeNull();
  });

  it("403s a save from a viewer with no member profile", async () => {
    const { app } = setup({ member: false });
    const res = await post(app, "/admin/settings/preferences/save", {
      timezone: "UTC",
    });
    expect(res.status).toBe(403);
  });

  it("includes the browser cookie script on pages", async () => {
    const { app } = setup();
    const body = await (await get(app, "/admin/agents")).text();
    expect(body).toContain("resolvedOptions().timeZone");
  });
});

describe("per-request timezone resolution", () => {
  it("uses the deployment default with no setting and no cookie", async () => {
    const { app } = setup({ deployment: "America/Los_Angeles" });
    expect(await (await get(app, "/admin/agents")).text()).toContain(LA_DATE);
  });

  it("uses the browser cookie when nothing is saved", async () => {
    const { app } = setup();
    const body = await (
      await get(app, "/admin/agents", "; tz=Asia%2FTokyo")
    ).text();
    expect(body).toContain(TOKYO_DATE);
  });

  it("ignores an invalid cookie", async () => {
    const { app } = setup();
    const res = await get(app, "/admin/agents", "; tz=Bogus%2FZone");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(LA_DATE);
  });

  it("prefers the saved setting over the cookie", async () => {
    const { app, store } = setup();
    store.set("mem-1", "America/Los_Angeles");
    const body = await (
      await get(app, "/admin/agents", "; tz=Asia%2FTokyo")
    ).text();
    expect(body).toContain(LA_DATE);
  });
});
