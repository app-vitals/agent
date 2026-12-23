/**
 * admin/e2e/real/template-sections.real.e2e.ts
 *
 * Real-service e2e: the template page's collapsible sections open from the URL
 * hash in a browser. The fragment never reaches the server, so only a browser
 * can prove it: loading the page with an anchor opens the section that holds
 * it, and a later hash change opens another one.
 *
 * Chromium opens the <details> around a card by itself when a fragment
 * navigation targets that card, so the card-anchor checks pass without the
 * page's hash opener script. The section-id anchor on load and a hashchange
 * event with no fragment navigation are opened only by that script, so those
 * checks fail if it breaks.
 *
 * It also walks the page's own journey: it loads collapsed, a save reopens the
 * section of the card that was saved with the notice, and Expand all / Collapse
 * all open and close every section.
 *
 * Section markup and summary lines are covered by the unit and smoke tests.
 */

import { expect, type Page, test } from "@playwright/test";
import { ACCOUNTS, EMAILS } from "./constants.ts";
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

const templatePage = () =>
  `${harness.adminUrl}/admin/settings/templates?accountId=${ACCOUNTS.one.id}&specialty=specialist`;

const section = (page: Page, name: string) =>
  page.locator(`#template-section-${name}`);

test.describe("template sections: the URL hash opens a section", () => {
  test("a card anchor opens its section on load and on hash change", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);

    // #template-env is the env card inside the Environment section.
    await page.goto(`${templatePage()}#template-env`);
    await expect(section(page, "environment")).toHaveAttribute("open", "");
    await expect(page.locator("#template-env")).toBeVisible();
    await expect(section(page, "policy")).not.toHaveAttribute("open", /.*/);
    await expect(section(page, "automation")).not.toHaveAttribute("open", /.*/);

    // #template-setting-policy is the policy card inside the Policy section.
    await page.evaluate(() => {
      location.hash = "#template-setting-policy";
    });
    await expect(section(page, "policy")).toHaveAttribute("open", "");
    await expect(page.locator("#template-setting-policy")).toBeVisible();
  });

  test("the opener script opens a section by its own id and on hashchange", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);

    // The browser does not open a <details> that is itself the target.
    await page.goto(`${templatePage()}#template-section-environment`);
    await expect(section(page, "environment")).toHaveAttribute("open", "");
    await expect(page.locator("#template-env")).toBeVisible();
    await expect(section(page, "policy")).not.toHaveAttribute("open", /.*/);

    // Change the hash without a fragment navigation, then fire hashchange, so
    // only the script's hashchange listener can open the Policy section.
    await page.evaluate(() => {
      history.replaceState(null, "", "#template-setting-policy");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await expect(section(page, "policy")).toHaveAttribute("open", "");
    await expect(page.locator("#template-setting-policy")).toBeVisible();
  });
});

const allSections = (page: Page) => page.locator("details.template-section");

test.describe("template sections: collapse, save and expand", () => {
  test("loads collapsed, a save reopens its section with the notice, Expand all and Collapse all", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(templatePage());

    const total = await allSections(page).count();
    expect(total).toBeGreaterThan(1);
    await expect(page.locator("details.template-section[open]")).toHaveCount(0);

    // Save an env var from the Environment section.
    await section(page, "environment").locator("summary").click();
    const add = page.locator("#template-env form.template-add");
    await add.locator('input[name="key"]').fill("SECTIONS_E2E_KEY");
    await add.locator('input[name="value"]').fill("sections-e2e-value");
    await add.getByRole("button", { name: "Add" }).click();

    // The redirect shows the notice and only the saved card's section open.
    await expect(page.locator(".alert-success")).toHaveText("Saved.");
    await expect(page).toHaveURL(/section=environment/);
    await expect(section(page, "environment")).toHaveAttribute("open", "");
    await expect(
      page.locator(
        '#template-env form.template-item[data-key="SECTIONS_E2E_KEY"]',
      ),
    ).toBeVisible();
    await expect(page.locator("details.template-section[open]")).toHaveCount(1);

    await page.getByRole("button", { name: "Expand all" }).click();
    await expect(page.locator("details.template-section[open]")).toHaveCount(
      total,
    );

    await page.getByRole("button", { name: "Collapse all" }).click();
    await expect(page.locator("details.template-section[open]")).toHaveCount(0);
  });
});
