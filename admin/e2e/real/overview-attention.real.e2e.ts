/**
 * admin/e2e/real/overview-attention.real.e2e.ts
 *
 * Real-service e2e: the Overview "Configured" card flags what needs attention
 * and each flagged row leads to the tab that fixes it. One agent has an OAuth
 * MCP server nobody has connected (seeded through the template) and no value
 * for the required env var; the other is the seeded in-cluster agent, whose
 * env row clears once the var is set. A third seeded agent has reported a
 * rejected GitHub login.
 *
 * Row wording and status rules are covered by the unit and smoke tests; this
 * spec only walks the journey in a browser.
 */

import { expect, type Page, test } from "@playwright/test";
import { ACCOUNTS, AGENTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: false,
  adminPort: 3544,
  chatPort: 3545,
});

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  await harness.start();
});
test.afterAll(async () => {
  await harness.stop();
});

const REQUIRED_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
const AGENT_NAME = "Attention Agent";

const templatePage = () =>
  `${harness.adminUrl}/admin/settings/templates?accountId=${ACCOUNTS.one.id}&specialty=specialist&section=connections`;

const row = (page: Page, label: string) =>
  page.locator(`#configured li[data-row="${label}"]`);
const currentTab = (page: Page) =>
  page.locator('nav.settings-sidebar a[aria-current="page"]');

let agentUrl = "";

test.describe("overview: attention rows lead to the tab that fixes them", () => {
  test("a new self-hosted agent flags an unconnected OAuth server only", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);

    // The template seeds an OAuth server nobody has connected.
    await page.goto(templatePage());
    const add = page.locator(
      '#template-mcpServer form.template-add[data-transport="http"]',
    );
    await add.locator('input[name="key"]').fill("oauth-docs");
    await add.locator('input[name="url"]').fill("https://docs.example.com/mcp");
    await add.locator('select[name="authType"]').selectOption("oauth");
    await add.getByRole("button", { name: "Add http server" }).click();
    await expect(
      page.locator(
        '#template-mcpServer tr.template-row[data-key="oauth-docs"]',
      ),
    ).toBeVisible();

    await page.goto(`${harness.adminUrl}/admin/agents/new`);
    await page
      .locator('[data-form-section="overview"] input[name="name"]')
      .fill(AGENT_NAME);
    await page
      .locator('[data-form-section="environment"] [name="repos"]')
      .fill("e2e-org/own-repo");
    await page
      .locator('form[action="/admin/agents"] button[type="submit"]')
      .click();
    await page.waitForURL(/\/admin\/agents\/[^/?]+(\?.*)?$/);
    agentUrl = `${harness.adminUrl}/admin/agents/${new URL(page.url()).pathname.split("/")[3]}`;

    const card = page.locator("#configured");
    await expect(card).toContainText("need attention");
    await expect(row(page, "MCP servers")).toHaveAttribute(
      "data-status",
      "attention",
    );
    await expect(row(page, "MCP servers")).toContainText("to authorize");
    // Self-hosted: the host handles model sign-in, so nothing is asked for.
    await expect(row(page, "Environment variables")).toHaveAttribute(
      "data-status",
      "ok",
    );
    // A healthy row is not flagged.
    await expect(row(page, "Repos")).toHaveAttribute("data-status", "ok");
  });

  test("a reported rejected GitHub login leads to the GitHub card", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner2);
    const gammaUrl = `${harness.adminUrl}/admin/agents/${AGENTS.gamma.id}`;
    await page.goto(gammaUrl);
    await expect(row(page, "GitHub login")).toContainText("was rejected");
    await row(page, "GitHub login").getByRole("link", { name: "Fix" }).click();
    await expect(page).toHaveURL(`${gammaUrl}/connections#github-connection`);
    await expect(page.locator("#github-connection")).toBeVisible();
  });

  test("the MCP servers row leads to the server's Connect action", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentUrl);
    await row(page, "MCP servers").getByRole("link", { name: "Fix" }).click();
    await expect(page).toHaveURL(`${agentUrl}/connections`);
    await expect(currentTab(page)).toHaveText("Connections");
    const server = page.locator('tr[data-mcp-server="oauth-docs"]');
    await expect(
      server.locator('[data-oauth-status="not_connected"]'),
    ).toBeVisible();
    await expect(
      server.locator("summary", { hasText: /^Connect$/ }),
    ).toBeVisible();
  });

  test("the env row leads to Environment & repos; saving the sign-in clears it", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    const alphaUrl = `${harness.adminUrl}/admin/agents/${AGENTS.alpha.id}`;

    await page.goto(alphaUrl);
    await expect(row(page, "Environment variables")).toHaveAttribute(
      "data-status",
      "attention",
    );
    await row(page, "Environment variables")
      .getByRole("link", { name: "Fix" })
      .click();
    await expect(page).toHaveURL(`${alphaUrl}/environment`);
    await expect(currentTab(page)).toHaveText("Environment & repos");

    // The name is a sign-in value, not a variable: the warning says so.
    const warning = page
      .locator("#env-vars")
      .locator(".alert-warning", { hasText: "Missing required" });
    await expect(warning).toContainText(REQUIRED_ENV);
    await expect(warning).toContainText("Set it with Model sign-in");

    await page.goto(`${alphaUrl}/connections`);
    const signIn = page.locator("#model-sign-in-form");
    await signIn
      .locator('select[name="modelSignIn"]')
      .selectOption("claude_subscription");
    await signIn
      .locator(
        'fieldset[data-sign-in-fields="claude_subscription"] input[name="modelSignInValue"]',
      )
      .fill("sk-ant-oat-placeholder");
    await signIn.getByRole("button", { name: "Save sign-in" }).click();
    await expect(page.locator("[data-sign-in-status]")).not.toContainText(
      "Not set up",
    );

    await page.goto(`${alphaUrl}/environment`);
    await expect(warning).toHaveCount(0);

    await page.goto(alphaUrl);
    // Sign-in is not a variable, so the row has none to report on.
    await expect(row(page, "Environment variables")).toHaveAttribute(
      "data-status",
      "neutral",
    );
  });
});
