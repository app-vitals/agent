/**
 * admin/e2e/real/template-sync.real.e2e.ts
 *
 * Real-service e2e: the template journey in a browser. An account owner adds
 * template items on the grouped template page, overrides a Built-in row,
 * previews and applies Sync with template on a following agent and on a
 * detached agent, and reads the Built-in, Template and Custom labels on the
 * agent tabs. A Custom row and a deliberate deletion survive the sync, and
 * Reset to template, Stop following and Follow again still work.
 *
 * Page structure and copy are covered by the smoke tests; this spec only walks
 * the user journey, as the owner of Account One on its seeded agents (the
 * agent-creation form makes self-hosted agents, which have no env card).
 */

import { expect, type Page, test } from "@playwright/test";
import { ACCOUNTS, AGENTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: false,
  adminPort: 3532,
  chatPort: 3533,
});

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  await harness.start();
});
test.afterAll(async () => {
  await harness.stop();
});

const TYPE = "specialist";
const KEPT_KEY = "TPL_KEPT";
const DELETED_KEY = "TPL_DELETED";
const NEW_KEY = "TPL_NEW";
const CUSTOM_KEY = "MY_CUSTOM";

const templatePage = () =>
  `${harness.adminUrl}/admin/settings/templates?accountId=${ACCOUNTS.one.id}&specialty=${TYPE}`;

/** Seeded agents of Account One: alpha follows its template, beta is detached. */
const ids: Record<"following" | "detached", string> = {
  following: AGENTS.alpha.id,
  detached: AGENTS.beta.id,
};

/** The row (table row) of a key in an agent tab. */
const row = (page: Page, key: string) =>
  page.locator("tr", { hasText: key }).first();

async function addTemplateEnv(page: Page, key: string, value: string) {
  await page.goto(templatePage());
  const add = page.locator("#template-env form.template-add");
  await add.locator('input[name="key"]').fill(key);
  await add.locator('input[name="value"]').fill(value);
  await add.getByRole("button", { name: "Add env" }).click();
  await expect(
    page.locator(`#template-env form.template-item[data-key="${key}"]`),
  ).toBeVisible();
}

const agentTab = (id: string, tab = "") =>
  `${harness.adminUrl}/admin/agents/${id}${tab}`;

/**
 * Opens Sync with template and checks the preview. A following agent already
 * received the template change, so it has nothing to add; a detached agent has
 * the key pending, and the preview must not write it. Then applies the sync.
 */
async function syncAgent(
  page: Page,
  id: string,
  pendingKey: string,
  pending: boolean,
) {
  await page.goto(agentTab(id));
  await page.getByRole("link", { name: "Sync with template" }).click();
  await expect(page).toHaveURL(new RegExp(`/agents/${id}/template/sync$`));
  const toAdd = page
    .locator('#template-sync-preview tr[data-kind="env"] td')
    .nth(1);
  await expect(toAdd).toBeVisible();
  if (pending) {
    await expect(toAdd).not.toHaveText("0");
    await page.goto(agentTab(id, "/environment"));
    await expect(page.locator("tr", { hasText: pendingKey })).toHaveCount(0);
    await page.goto(`${agentTab(id)}/template/sync`);
  } else {
    await expect(toAdd).toHaveText("0");
  }
  await page.getByRole("button", { name: "Confirm sync" }).click();
  await page.waitForURL(/template_synced/);
}

const sourceOf = (page: Page, key: string, source: string) =>
  row(page, key).locator(`[data-source="${source}"]`);

test.describe("template page, sync and labels", () => {
  test("Stop following detaches the second agent before any template item exists", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentTab(ids.detached));
    await page.getByRole("button", { name: "Stop following template" }).click();
    await expect(
      page.getByText("Detached from template", { exact: true }),
    ).toBeVisible();
  });

  test("adds template items on the grouped page, in tab order", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(templatePage());
    await expect(page.locator("h2.settings-section-title")).toHaveText([
      "Automation",
      "Environment & repos",
      "Integrations",
      "Access & identity",
      "Policy",
    ]);
    await addTemplateEnv(page, KEPT_KEY, "kept-value");
    await addTemplateEnv(page, DELETED_KEY, "deleted-value");
  });

  for (const which of ["following", "detached"] as const) {
    test(`first sync on the ${which} agent adds Built-in and Template rows`, async ({
      page,
      context,
    }) => {
      await harness.signIn(context, EMAILS.owner1);
      const id = ids[which];
      await syncAgent(page, id, KEPT_KEY, which === "detached");

      await page.goto(agentTab(id, "/environment"));
      await expect(sourceOf(page, KEPT_KEY, "template")).toBeVisible();
      await page.goto(agentTab(id, "/integrations"));
      await expect(sourceOf(page, "Bash", "built-in")).toBeVisible();
    });
  }

  test("a Custom row and a deliberate deletion on the following agent", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentTab(ids.following, "/environment"));
    const add = page.locator('form[action$="/envs"]');
    await add.locator('input[name="key"]').fill(CUSTOM_KEY);
    await add.locator('input[name="value"]').fill("mine");
    await add.getByRole("button", { name: "Add" }).click();
    await expect(sourceOf(page, CUSTOM_KEY, "custom")).toBeVisible();

    await row(page, DELETED_KEY)
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect(page.locator("tr", { hasText: DELETED_KEY })).toHaveCount(0);
  });

  test("overrides a Built-in row and adds another item on the template page", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(templatePage());
    const builtin = page.locator(
      '#template-tool .template-builtin[data-key="Bash"]',
    );
    await expect(builtin).toContainText("Built-in");
    await builtin.getByRole("link", { name: "Override" }).click();
    const add = page.locator("#template-tool form.template-add");
    await expect(add.locator('input[name="key"]')).toHaveValue("Bash");
    await add.getByRole("button", { name: "Add tool" }).click();
    await expect(
      page.locator('#template-tool .template-builtin[data-key="Bash"]'),
    ).toContainText("Overridden");
    await expect(
      page.locator('#template-tool form.template-item[data-key="Bash"]'),
    ).toBeVisible();

    await addTemplateEnv(page, NEW_KEY, "new-value");
  });

  for (const which of ["following", "detached"] as const) {
    test(`second sync on the ${which} agent applies the new item and the override`, async ({
      page,
      context,
    }) => {
      await harness.signIn(context, EMAILS.owner1);
      const id = ids[which];
      await syncAgent(page, id, NEW_KEY, which === "detached");

      await page.goto(agentTab(id, "/environment"));
      await expect(sourceOf(page, NEW_KEY, "template")).toBeVisible();
      await page.goto(agentTab(id, "/integrations"));
      await expect(sourceOf(page, "Bash", "template")).toBeVisible();
    });
  }

  test("the Custom row and the deletion are left alone after sync", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentTab(ids.following, "/environment"));
    await expect(sourceOf(page, CUSTOM_KEY, "custom")).toBeVisible();
    await expect(page.locator("tr", { hasText: DELETED_KEY })).toHaveCount(0);
    // The next preview counts the deleted row as customized, left alone.
    await page.goto(`${agentTab(ids.following)}/template/sync`);
    await expect(
      page.locator('#template-sync-preview tr[data-kind="env"]'),
    ).toHaveAttribute("data-left-alone", "1");
  });

  test("the detached agent stays detached after sync", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentTab(ids.detached));
    await expect(
      page.getByText("Detached from template", { exact: true }),
    ).toBeVisible();
  });

  test("Reset to template restores a template row the agent deleted", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentTab(ids.following, "/environment"));
    await row(page, KEPT_KEY)
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect(page.locator("tr", { hasText: KEPT_KEY })).toHaveCount(0);

    await page.goto(agentTab(ids.following));
    await page.getByRole("link", { name: "Reset to template" }).click();
    await page.getByRole("button", { name: "Reset to template" }).click();
    await page.waitForURL(new RegExp(`/admin/agents/${ids.following}`));

    await page.goto(agentTab(ids.following, "/environment"));
    await expect(sourceOf(page, KEPT_KEY, "template")).toBeVisible();
  });

  test("Stop following, then Follow again", async ({ page, context }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentTab(ids.following));
    await expect(
      page.getByText("Following template", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Stop following template" }).click();
    await expect(
      page.getByText("Detached from template", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Follow template again" }).click();
    await expect(
      page.getByText("Following template", { exact: true }),
    ).toBeVisible();
  });
});
