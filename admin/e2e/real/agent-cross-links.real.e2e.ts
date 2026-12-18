/**
 * admin/e2e/real/agent-cross-links.real.e2e.ts
 *
 * Real-service e2e: role-aware cross-links from an agent's cards. An account
 * owner follows them to a settings page and to the template editor with the
 * matching section open; a member of the same agent sees none.
 *
 * Which links exist per card and their targets are covered by the unit and
 * smoke tests; this spec only follows them in a browser.
 */

import { expect, test } from "@playwright/test";
import { ACCOUNTS, AGENTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: false,
  adminPort: 3542,
  chatPort: 3543,
});

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  await harness.start();
});
test.afterAll(async () => {
  await harness.stop();
});

const agentUrl = () => `${harness.adminUrl}/admin/agents/${AGENTS.alpha.id}`;
const links = (page: import("@playwright/test").Page) =>
  page.locator("[data-setting-link] a");

test.describe("agent cross-links", () => {
  test("an owner follows the Slack card link to its settings page", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(`${agentUrl()}/access`);
    await page
      .locator('[data-setting-link="slack"] a')
      .getByText("Slack config token for this account")
      .click();
    await expect(page).toHaveURL(/\/admin\/settings\/slack-config-token\?/);
    await expect(page).toHaveURL(new RegExp(`accountId=${ACCOUNTS.one.id}`));
  });

  test("an owner follows the Env Vars link to the template with Environment open", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(`${agentUrl()}/environment`);
    await page
      .locator('[data-setting-link="envTemplate"] a')
      .getByText("Set for every agent of this type")
      .click();
    await expect(page).toHaveURL(/\/admin\/settings\/templates\?/);
    await expect(page).toHaveURL(new RegExp(`accountId=${ACCOUNTS.one.id}`));
    await expect(page.locator("#template-section-environment")).toHaveAttribute(
      "open",
      "",
    );
    await expect(page.locator("#template-env")).toBeVisible();
    await expect(page.locator("#template-section-policy")).not.toHaveAttribute(
      "open",
      /.*/,
    );
  });

  test("a member of the agent sees no cross-links on any tab", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.member1);
    for (const tab of ["", "/environment", "/integrations", "/access"]) {
      const res = await page.goto(`${agentUrl()}${tab}`);
      expect(res?.status(), tab).toBe(200);
      // The page rendered for this member before counting links.
      await expect(page.locator("nav.settings-sidebar")).toBeVisible();
      await expect(links(page), tab).toHaveCount(0);
    }
  });
});
