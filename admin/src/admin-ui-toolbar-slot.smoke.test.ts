/**
 * admin/src/admin-ui-toolbar-slot.smoke.test.ts
 * An extension's toolbarSlot resolver supplies per-request navbar HTML that an
 * extension page rendering renderAdminToolbar() picks up; no resolver leaves
 * the navbar unchanged.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  mountRouteContributions,
  resolveAdminExtensions,
  type ToolbarSlotResolver,
} from "./admin-extension.ts";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { renderAdminToolbar } from "./admin-ui-styles.ts";

async function page(toolbarSlot?: ToolbarSlotResolver) {
  const root = new Hono();
  root.route(
    "/",
    createAdminUIApp(makeMockDeps(toolbarSlot ? { toolbarSlot } : {})),
  );
  const ext = new Hono();
  ext.get("/", (c) => c.html(renderAdminToolbar("a@x.com", "/admin/agents")));
  mountRouteContributions(root, [{ path: "/admin/ext-page", app: ext }]);
  const cookie = `admin_session=${await makeSessionCookie()}`;
  const res = await root.request("/admin/ext-page", { headers: { cookie } });
  expect(res.status).toBe(200);
  return res.text();
}

describe("admin navbar toolbarSlot", () => {
  it("renders extension slot html per request", async () => {
    const html = await page(
      async (req) => `<select data-who="${req.email}"></select>`,
    );
    expect(html).toContain('<div class="vos-toolbar-slot"><select data-who=');
  });
  it("leaves the navbar unchanged without a resolver", async () => {
    expect(await page()).not.toContain("vos-toolbar-slot");
  });
  it("a throwing resolver renders nothing and keeps the page", async () => {
    const html = await page(() => {
      throw new Error("boom");
    });
    expect(html).toContain("Sign out");
    expect(html).not.toContain("vos-toolbar-slot");
  });
});

describe("resolveAdminExtensions toolbarSlot", () => {
  const ctx = {} as never;
  it("is absent when no extension supplies one", () => {
    expect(resolveAdminExtensions([{}], ctx).toolbarSlot).toBeUndefined();
  });
  it("concatenates slots in order and skips failing ones", async () => {
    const r = resolveAdminExtensions(
      [
        { toolbarSlot: () => () => "<a></a>" },
        {
          toolbarSlot: () => () => {
            throw new Error("x");
          },
        },
        { toolbarSlot: () => async () => "<b></b>" },
      ],
      ctx,
    );
    expect(await r.toolbarSlot?.({ email: "e", isAdmin: true })).toBe(
      "<a></a><b></b>",
    );
  });
});
