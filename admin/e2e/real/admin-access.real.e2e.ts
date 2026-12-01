/**
 * admin/e2e/real/admin-access.real.e2e.ts
 *
 * Real-service e2e, self-serve OFF (matches production) and ON: the platform
 * admin (on the allowlist, in no account) sees agents from both accounts,
 * every platform Settings item including Accounts, and can open the agent
 * creation form.
 */

import { expect, test } from "@playwright/test";
import { AGENTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

test.describe.configure({ mode: "serial" });

const SETTINGS_ITEMS = [
  "/admin/settings/github-enterprise",
  "/admin/settings/templates",
  "/admin/settings/slack-config-token",
  "/admin/accounts",
];

/** The self-serve setting must not change any of this. */
const MODES = [
  { selfServe: false, adminPort: 3518, chatPort: 3519 },
  { selfServe: true, adminPort: 3530, chatPort: 3531 },
];

for (const mode of MODES) {
  test.describe(`self-serve ${mode.selfServe ? "on" : "off"}`, () => {
    test.describe.configure({ mode: "serial" });
    const harness = new RealHarness(mode);

    test.beforeAll(async () => {
      test.setTimeout(240_000);
      await harness.start();
    });
    test.afterAll(async () => {
      await harness.stop();
    });

    test.describe("platform admin", () => {
      test("Agents list shows agents from both accounts", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.admin);
        await page.goto(`${harness.adminUrl}/admin/agents`);
        for (const agent of Object.values(AGENTS)) {
          await expect(page.getByText(agent.name).first()).toBeVisible();
        }
        const res = await context.request.get(`${harness.adminUrl}/agents`);
        const ids = ((await res.json()) as { id: string }[]).map((a) => a.id);
        expect(ids.sort()).toEqual(
          Object.values(AGENTS)
            .map((a) => a.id)
            .sort(),
        );
      });

      test("every platform Settings item is in the nav and opens", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.admin);
        const base = harness.adminUrl;
        const landing = await page.goto(`${base}/admin/settings`);
        expect(landing?.status()).toBe(200);
        await expect(page.locator("nav.settings-sidebar")).toBeVisible();
        for (const href of SETTINGS_ITEMS) {
          await expect(
            page.locator(`nav.settings-sidebar a[href^="${href}"]`),
            href,
          ).toHaveCount(1);
        }
        for (const path of SETTINGS_ITEMS) {
          const res = await page.goto(`${base}${path}`);
          expect(res?.status(), path).toBe(200);
        }
      });

      test("the admin can open the agent creation form", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.admin);
        await page.goto(`${harness.adminUrl}/admin/agents`);
        await expect(
          page.locator('a[href="/admin/agents/new"]').first(),
        ).toBeVisible();
        const form = await page.goto(`${harness.adminUrl}/admin/agents/new`);
        expect(form?.status()).toBe(200);
        await expect(page.locator("form").first()).toBeVisible();
      });
    });
  });
}
