/**
 * admin/e2e/real/template-fields.real.e2e.ts
 *
 * Real-service e2e: the template fields beyond env/tools/plugins, end to end in
 * a browser. The owner of Account One sets policy values, a repo, an image and
 * services on the template page, creates an agent and reads those values with
 * Template labels on the Policy and Environment & repos tabs. The owner then
 * changes one policy field on the agent and a different one in the template,
 * opens Sync with template (a no-write preview: the customized field is left
 * alone, the other is applied, a new template repo is added), applies it, and
 * sees the labels update.
 *
 * Page structure, copy and the individual field rules are covered by the smoke
 * and integration tests; this spec only walks the journey. The agent-creation
 * form makes a self-hosted agent (no env card), which still shows repos, image
 * and services, so no in-cluster agent is needed.
 */

import { expect, type Page, test } from "@playwright/test";
import { ACCOUNTS, EMAILS, FAKE_DIGEST, IMAGES } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: false,
  adminPort: 3534,
  chatPort: 3535,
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
const AGENT_NAME = "Template Fields Agent";
const TEMPLATE_REPO = "e2e-org/template-repo";
const LATER_TEMPLATE_REPO = "e2e-org/later-template-repo";
const OWN_REPO = "e2e-org/own-repo";
const SERVICES_TEXT = "services:\n  db:\n    image: postgres:16\n";

const templatePage = () =>
  `${harness.adminUrl}/admin/settings/templates?accountId=${ACCOUNTS.one.id}&specialty=${TYPE}`;

let agentUrl = "";

/** Adds one policy field on the template page's Review and cleanup card. */
async function addPolicy(page: Page, key: string, value: string) {
  await page.goto(templatePage());
  await page.getByRole("button", { name: "Expand all" }).click();
  const add = page.locator("#template-setting-policy form.template-add");
  await add.locator('select[name="key"]').selectOption(key);
  await add.locator('input[name="value"]').fill(value);
  await add.getByRole("button", { name: "Add setting" }).click();
  await expect(
    page.locator(
      `#template-setting-policy form.template-item[data-key="${key}"] input[name="value"]`,
    ),
  ).toHaveValue(value);
}

async function addTemplateRepo(page: Page, repo: string) {
  await page.goto(templatePage());
  await page.getByRole("button", { name: "Expand all" }).click();
  const add = page.locator("#template-repo form.template-add");
  await add.locator('input[name="key"]').fill(repo);
  await add.getByRole("button", { name: "Add repo" }).click();
  await expect(
    page.locator(`#template-repo form.template-item[data-key="${repo}"]`),
  ).toBeVisible();
}

const policyBadge = (page: Page, field: string, source: string) =>
  page.locator(
    `[data-policy-source="${source}"][data-policy-field="${field}"]`,
  );
const repoBadge = (page: Page, repo: string, source: string) =>
  page.locator(`[data-repo-source="${source}"][data-repo="${repo}"]`);

test.describe("template fields: set, create, customize, sync", () => {
  test("the owner approves a service image for the account", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    // The seeded registries are fake hosts; an allowed service needs docker.io.
    await page.goto(`${harness.adminUrl}/admin/settings/registries`);
    await page.fill("#reg-name", "template-hub");
    await page.fill("#reg-host", "docker.io");
    await page.getByRole("button", { name: "Add registry" }).click();
    await expect(page.locator("tr[data-registry-id]")).toContainText([
      "template-hub",
    ]);
    await page.goto(`${harness.adminUrl}/admin/settings/allowed-services`);
    await page.fill('input[name="ref"]', "postgres:16");
    await page.getByRole("button", { name: "Look up digest" }).click();
    await expect(page.locator("#allowed-service-preview")).toHaveAttribute(
      "data-digest",
      FAKE_DIGEST,
    );
    await page.getByRole("button", { name: "Approve this image" }).click();
    await expect(page.locator("#allowed-services-table")).toContainText(
      "postgres",
    );
  });

  test("sets policy values, a repo, an image and services on the template", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await addPolicy(page, "maxFindings", "9");
    await addPolicy(page, "minConfidence", "70");
    await addTemplateRepo(page, TEMPLATE_REPO);

    await page.goto(templatePage());
    await page.getByRole("button", { name: "Expand all" }).click();
    await page.locator("#template-image").selectOption(IMAGES.own.id);
    await page.getByRole("button", { name: "Save image" }).click();
    await expect(page.locator("#template-image")).toHaveValue(IMAGES.own.id);

    await page.locator("#template-services").fill(SERVICES_TEXT);
    await page.getByRole("button", { name: "Save services" }).click();
    await expect(page.locator("#template-services")).toHaveValue(
      /image: postgres:16/,
    );
  });

  test("a new agent shows the template values with Template labels", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(`${harness.adminUrl}/admin/agents/new`);
    await page
      .locator('[data-form-section="overview"] input[name="name"]')
      .fill(AGENT_NAME);
    await page
      .locator('[data-form-section="environment"] [name="repos"]')
      .fill(OWN_REPO);
    await page
      .locator('form[action="/admin/agents"] button[type="submit"]')
      .click();
    await page.waitForURL(/\/admin\/agents\/[^/?]+(\?.*)?$/);
    const id = new URL(page.url()).pathname.split("/")[3] as string;
    agentUrl = `${harness.adminUrl}/admin/agents/${id}`;

    await page.goto(`${agentUrl}/policy`);
    await expect(page.locator("#maxFindings")).toHaveValue("9");
    await expect(page.locator("#minConfidence")).toHaveValue("70");
    await expect(policyBadge(page, "maxFindings", "template")).toBeVisible();
    await expect(policyBadge(page, "minConfidence", "template")).toBeVisible();

    await page.goto(`${agentUrl}/environment`);
    await expect(repoBadge(page, TEMPLATE_REPO, "template")).toBeVisible();
    await expect(repoBadge(page, OWN_REPO, "custom")).toBeVisible();
    await expect(
      page.locator('#agent-image-card [data-image-source="template"]'),
    ).toBeVisible();
    await expect(page.locator("#agent-image")).toHaveValue(IMAGES.own.id);
    await expect(
      page.locator('#agent-services-card [data-services-source="template"]'),
    ).toBeVisible();
    await expect(
      page.locator('#agent-services-card textarea[name="services"]'),
    ).toHaveValue(/docker\.io\/postgres@sha256:/); // pinned to the approved digest
  });

  test("one field changed on the agent, a different one and a repo in the template", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(`${agentUrl}/policy`);
    const policy = page
      .locator(".card")
      .filter({ hasText: "Agent Policy" })
      .first();
    await policy.locator("#maxFindings").fill("12");
    await policy.getByRole("button", { name: "Save" }).click();
    await page.goto(`${agentUrl}/policy`);
    await expect(page.locator("#maxFindings")).toHaveValue("12");
    await expect(policyBadge(page, "maxFindings", "custom")).toBeVisible();
    await expect(policyBadge(page, "minConfidence", "template")).toBeVisible();

    await page.goto(templatePage());
    await page.getByRole("button", { name: "Expand all" }).click();
    const item = page.locator(
      '#template-setting-policy form.template-item[data-key="minConfidence"]',
    );
    await item.locator('input[name="value"]').fill("85");
    await item.getByRole("button", { name: "Save" }).click();
    await expect(
      page.locator(
        '#template-setting-policy form.template-item[data-key="minConfidence"] input[name="value"]',
      ),
    ).toHaveValue("85");
    await addTemplateRepo(page, LATER_TEMPLATE_REPO);
  });

  test("Sync with template previews without writing, then applies", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentUrl);
    await page.getByRole("link", { name: "Sync with template" }).click();
    await expect(page).toHaveURL(/\/template\/sync$/);

    const preview = page.locator("#template-sync-preview");
    await expect(
      preview.locator('[data-setting-action="leave"]'),
    ).toContainText("Max findings");
    await expect(
      preview.locator('[data-setting-action="apply"]'),
    ).toContainText("Min confidence (0-100)");
    await expect(
      preview.locator('[data-setting-action="apply"]'),
    ).toContainText("will become 85");
    await expect(
      preview.locator('#template-sync-repos [data-repo-action="add"]'),
    ).toContainText(LATER_TEMPLATE_REPO);

    // The preview wrote nothing.
    await page.goto(`${agentUrl}/policy`);
    await expect(page.locator("#minConfidence")).toHaveValue("70");
    await expect(policyBadge(page, "minConfidence", "template")).toBeVisible();

    await page.goto(`${agentUrl}/template/sync`);
    await page.getByRole("button", { name: "Confirm sync" }).click();
    await page.waitForURL(/template_synced/);
  });

  test("after the sync the labels and values reflect the template and the agent", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(`${agentUrl}/policy`);
    await expect(page.locator("#minConfidence")).toHaveValue("85");
    await expect(policyBadge(page, "minConfidence", "template")).toBeVisible();
    await expect(page.locator("#maxFindings")).toHaveValue("12");
    await expect(policyBadge(page, "maxFindings", "custom")).toBeVisible();

    await page.goto(`${agentUrl}/environment`);
    await expect(
      repoBadge(page, LATER_TEMPLATE_REPO, "template"),
    ).toBeVisible();
    await expect(repoBadge(page, TEMPLATE_REPO, "template")).toBeVisible();
    await expect(repoBadge(page, OWN_REPO, "custom")).toBeVisible();
    await expect(
      page.locator('#agent-image-card [data-image-source="template"]'),
    ).toBeVisible();
    await expect(
      page.locator('#agent-services-card [data-services-source="template"]'),
    ).toBeVisible();

    // Nothing left to sync for the applied field; the customized one stays.
    await page.goto(`${agentUrl}/template/sync`);
    await expect(
      page.locator('#template-sync-preview [data-setting-action="apply"]'),
    ).toHaveCount(0);
  });
});
