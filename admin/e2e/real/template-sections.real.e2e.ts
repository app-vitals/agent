/**
 * admin/e2e/real/template-sections.real.e2e.ts
 *
 * Real-service e2e: an account owner uses the template page's tabs. They are
 * the agent page's tabs, a save returns to the tab it was made on with the
 * row there, a row is edited in place and removed, a setting goes from
 * Default to Template and back, and no template for all agent types is
 * offered.
 *
 * Card markup is covered by the unit and smoke tests.
 */

import { expect, type Page, test } from "@playwright/test";
import { ACCOUNTS, AGENTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: false,
  adminPort: 3538,
  chatPort: 3539,
});

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  await harness.start();
});
test.afterAll(async () => {
  await harness.stop();
});

const templatePage = (section = "") =>
  `${harness.adminUrl}/admin/settings/templates?accountId=${ACCOUNTS.one.id}&specialty=specialist${section ? `&section=${section}` : ""}`;

const tabs = (page: Page) => page.locator("nav.template-tabs a");

test.describe("template page tabs", () => {
  test("has the agent page's tabs and opens Overview first", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(`${harness.adminUrl}/admin/agents/${AGENTS.alpha.id}`);
    const agentTabs = await page
      .locator(".settings-sidebar a.settings-nav-link")
      .allTextContents();
    expect(agentTabs.length).toBeGreaterThan(1);

    await page.goto(templatePage());
    await expect(tabs(page)).toHaveText(agentTabs);
    await expect(page.locator("#template-section-general")).toBeVisible();
    await expect(
      page.locator('select[name="specialty"] option[value=""]'),
    ).toHaveCount(0);

    await tabs(page).getByText("Policy", { exact: true }).click();
    await expect(page).toHaveURL(/section=policy/);
    await expect(page.locator("#template-section-policy")).toBeVisible();
    await expect(page.locator("#template-section-general")).toHaveCount(0);
  });

  test("a save returns to its tab; a row is edited in place and removed", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(templatePage("tools"));
    const add = page.locator("#template-marketplace form.template-add");
    await add.locator('input[name="key"]').fill("tabs-e2e");
    await add.locator('input[name="source"]').fill("example/plugins");
    await add.getByRole("button", { name: "Add marketplace" }).click();

    await expect(page.locator(".alert-success")).toHaveText("Saved.");
    await expect(page).toHaveURL(/section=tools/);
    const row = page.locator(
      '#template-marketplace tr.template-row[data-key="tabs-e2e"]',
    );
    await expect(row).toContainText("example/plugins");
    await expect(row.locator('[data-source="template"]')).toHaveText(
      "Template",
    );

    await row.locator("summary", { hasText: "Edit" }).click();
    await row.locator('input[name="ref"]').fill("v2");
    await row.getByRole("button", { name: "Save" }).click();
    await expect(row).toContainText("v2");

    await row.getByRole("button", { name: "Remove" }).click();
    await expect(page.locator(".alert-success")).toHaveText("Item removed.");
    await expect(row).toHaveCount(0);
  });

  test("a setting goes from Default to Template and back", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(templatePage("policy"));
    const row = page.locator('[data-setting="allowSelfReview"]');
    await expect(row.locator('[data-source="built-in"]')).toHaveText("Default");
    await row.locator('input[type="checkbox"]').check();
    await row.getByRole("button", { name: "Save" }).click();
    await expect(row.locator('[data-source="template"]')).toHaveText(
      "Template",
    );
    await expect(row.locator('input[type="checkbox"]')).toBeChecked();
    await row.getByRole("button", { name: "Use default" }).click();
    await expect(row.locator('[data-source="built-in"]')).toBeVisible();
    await expect(row.locator('input[type="checkbox"]')).not.toBeChecked();
  });
});
