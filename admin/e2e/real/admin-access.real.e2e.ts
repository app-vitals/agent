/**
 * admin/e2e/real/admin-access.real.e2e.ts
 *
 * Real-service e2e, self-serve OFF (matches production) and ON: the platform
 * admin (on the allowlist, in no account) sees agents from both accounts,
 * every platform Settings item including All accounts, and can open the agent
 * creation form. The pages account owners can now use (registries, images,
 * allowed services, audit events) stay open to the admin for every account.
 */

import { expect, test } from "@playwright/test";
import { expectRetiredUrlsRedirect, expectSixTabs } from "./agent-tabs.ts";
import { ACCOUNTS, AGENTS, AUDIT_EVENTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

test.describe.configure({ mode: "serial" });

const SETTINGS_ITEMS = [
  "/admin/settings/github-enterprise",
  "/admin/settings/templates",
  "/admin/settings/slack-config-token",
  "/admin/accounts",
  // Owner-usable pages: the admin keeps them, across every account.
  "/admin/settings/registries",
  "/admin/settings/images",
  "/admin/settings/allowed-services",
  "/admin/audit-events",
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

      test("the admin navigates all six tabs, including the platform routes", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.admin);
        await expectSixTabs(page, harness.adminUrl, AGENTS.alpha.id, {
          "Access & identity": ["Members"],
        });
        await page.goto(
          `${harness.adminUrl}/admin/agents/${AGENTS.alpha.id}/environment`,
        );
        await expect(page.getByText("Platform-managed routes")).toBeVisible();
        await expectRetiredUrlsRedirect(
          page,
          harness.adminUrl,
          AGENTS.alpha.id,
        );
      });

      test("the admin sees the owner email and platform identity rows", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.admin);
        const res = await page.goto(
          `${harness.adminUrl}/admin/agents/${AGENTS.alpha.id}/access`,
        );
        expect(res?.status()).toBe(200);
        for (const label of [
          "Owner email",
          "Anthropic identity name",
          "Service account ID",
          "Federation rule ID",
        ]) {
          await expect(page.getByText(label)).toBeVisible();
        }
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

      test("the admin sees every account's audit events and can pick an account", async ({
        page,
        context,
      }) => {
        await harness.signIn(context, EMAILS.admin);
        const base = harness.adminUrl;
        await page.goto(`${base}/admin/audit-events`);
        await expect(page.getByText(AUDIT_EVENTS.own.action)).toBeVisible();
        await expect(page.getByText(AUDIT_EVENTS.other.action)).toBeVisible();

        const api = await context.request.get(`${base}/audit-events`);
        expect(api.status()).toBe(200);
        const { events } = (await api.json()) as {
          events: { action: string }[];
        };
        const actions = events.map((e) => e.action);
        expect(actions).toContain(AUDIT_EVENTS.own.action);
        expect(actions).toContain(AUDIT_EVENTS.other.action);

        // The admin's account filter still narrows the list.
        const filtered = await context.request.get(
          `${base}/audit-events?accountId=${ACCOUNTS.two.id}`,
        );
        const rows = (
          (await filtered.json()) as { events: { action: string }[] }
        ).events;
        expect(rows.map((e) => e.action)).toEqual([AUDIT_EVENTS.other.action]);
      });

      test("the admin reads any account's registries and images", async ({
        context,
      }) => {
        await harness.signIn(context, EMAILS.admin);
        for (const account of Object.values(ACCOUNTS)) {
          for (const kind of ["registries", "images"]) {
            const res = await context.request.get(
              `${harness.adminUrl}/accounts/${account.id}/${kind}`,
            );
            expect(res.status(), `${account.id} ${kind}`).toBe(200);
          }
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
