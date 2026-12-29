/**
 * admin/src/admin-ui-extension-card-placements.smoke.test.ts
 * Smoke test: a fake extension providing one card per placement renders each
 * card on its own agent section tab (the deprecated "configuration" alias on
 * Environment & repos, header on Overview), via app.request(). In-memory doubles.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import type {
  AgentDetailCardPlacement,
  AgentDetailCardSlot,
} from "./admin-extension.ts";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";

let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

const PLACEMENTS: AgentDetailCardPlacement[] = [
  "header",
  "environment",
  "integrations",
  "access",
  "policy",
  "configuration",
];
// Placements whose render() ran, so a test can tell "not rendered" apart from
// "rendered but not shown".
const rendered: AgentDetailCardPlacement[] = [];
const slots: AgentDetailCardSlot[] = PLACEMENTS.map((placement) => ({
  name: `fake-${placement}`,
  placement,
  render: async () => {
    rendered.push(placement);
    return `<div id="fake-card-${placement}">${placement}</div>`;
  },
}));

const page = async (
  path: string,
  init: { method?: string; body?: string; contentType?: string } = {},
): Promise<string> => {
  const app = createAdminUIApp(makeMockDeps({ agentDetailCards: slots }));
  const res = await app.request(`/admin/agents/${AGENT_ID}${path}`, {
    method: init.method ?? "GET",
    ...(init.body !== undefined ? { body: init.body } : {}),
    headers: {
      cookie: `admin_session=${cookie.replace(/^admin_session=/, "")}`,
      ...(init.contentType ? { "Content-Type": init.contentType } : {}),
    },
  });
  expect(res.status).toBe(200);
  return res.text();
};

const present = (html: string) =>
  PLACEMENTS.filter((p) => html.includes(`id="fake-card-${p}"`));

describe("extension card placements", () => {
  it("Overview renders only the header card", async () => {
    expect(present(await page(""))).toEqual(["header"]);
  });

  it("Environment & repos renders environment and the deprecated configuration alias, in that order", async () => {
    const html = await page("/environment");
    expect(present(html)).toEqual(["environment", "configuration"]);
    expect(html.indexOf("fake-card-environment")).toBeLessThan(
      html.indexOf("fake-card-configuration"),
    );
  });

  for (const [tab, placement] of [
    ["connections", "access"],
    ["tools", "integrations"],
    ["policy", "policy"],
  ] as const) {
    it(`${tab} renders only the ${placement} card`, async () => {
      expect(present(await page(`/${tab}`))).toEqual([placement]);
    });
  }

  it("token-created page (POST /tokens) renders only the header card", async () => {
    rendered.length = 0;
    const html = await page("/tokens", {
      method: "POST",
      body: new URLSearchParams({ label: "placements" }).toString(),
      contentType: "application/x-www-form-urlencoded",
    });
    // Sanity: this is the token-created page, not a redirect target.
    expect(html).toContain("sw_raw123456");
    expect(present(html)).toEqual(["header"]);
    // Cards for other placements are never rendered, not just hidden.
    expect(rendered).toEqual(["header"]);
  });
});
