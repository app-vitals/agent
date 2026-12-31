/**
 * admin/e2e/real/template-members-mcp-routes.real.e2e.ts
 *
 * Real-service e2e: author allowlists, default members, MCP servers (a header
 * credential, an OAuth server and the built-in Slack entry) and custom
 * credential routes on the template, end to end in a browser. The owner of
 * Account One sets them on the template page, creates an agent and reads them
 * with Template labels (the OAuth server not connected, with a Connect
 * button). The owner then edits one route and deletes one MCP server on the
 * agent, rotates the shared credentials in the template, and confirms through
 * the agent's runtime token that the rotation reached the untouched rows only,
 * that no page ever contained a credential value, and that Sync with template
 * leaves the edited row and the deleted row alone.
 *
 * Validation, masking and the reconcile rules are covered by the unit,
 * integration and smoke tests; this spec only walks the journey. The
 * agent-creation form makes a self-hosted agent, which still shows members,
 * allowlists, MCP servers and credential routes.
 */

import { expect, type Locator, type Page, test } from "@playwright/test";
import { ACCOUNTS, EMAILS } from "./constants.ts";
import { RealHarness } from "./fixture.ts";

const harness = new RealHarness({
  selfServe: false,
  adminPort: 3536,
  chatPort: 3537,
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
const AGENT_NAME = "Template Members Agent";
const REVIEW_LOGIN = "review-octocat";
const PATCH_LOGIN = "patch-octocat";
const MEMBER_EMAIL = EMAILS.member1;

const HEADER_SECRET = "sentinel-header-secret-a1";
const HEADER_ROTATED = "sentinel-header-secret-a2";
const WIDGETS_SECRET = "sentinel-route-secret-b1";
const WIDGETS_ROTATED = "sentinel-route-secret-b2";
const GADGETS_SECRET = "sentinel-route-secret-c1";
const SECRETS = [
  HEADER_SECRET,
  HEADER_ROTATED,
  WIDGETS_SECRET,
  WIDGETS_ROTATED,
  GADGETS_SECRET,
];

const WIDGETS_URL = "https://widgets.example.com";
const GADGETS_URL = "https://gadgets.example.com";
const GADGETS_OWN_URL = "https://gadgets-own.example.com";
const GADGETS_NEW_URL = "https://gadgets-new.example.com";

const templatePage = (section = "connections") =>
  `${harness.adminUrl}/admin/settings/templates?accountId=${ACCOUNTS.one.id}&specialty=${TYPE}&section=${section}`;

let agentUrl = "";
let agentId = "";
let runtimeToken = "";

/** The HTML of every page visited, searched for credential values at the end. */
const seenHtml: string[] = [];

async function record(page: Page): Promise<void> {
  seenHtml.push(await page.content());
}

async function addMcpServer(
  page: Page,
  name: string,
  fields: { url: string; authType?: string; credentials?: string },
) {
  await page.goto(templatePage());
  const add = page.locator(
    '#template-mcpServer form.template-add[data-transport="http"]',
  );
  await add.locator('input[name="key"]').fill(name);
  await add.locator('input[name="url"]').fill(fields.url);
  if (fields.authType) {
    await add.locator('select[name="authType"]').selectOption(fields.authType);
  }
  if (fields.credentials) {
    await add.locator('textarea[name="credentials"]').fill(fields.credentials);
  }
  await add.getByRole("button", { name: "Add http server" }).click();
  await expect(
    page.locator(`#template-mcpServer tr.template-row[data-key="${name}"]`),
  ).toBeVisible();
}

/** Adds a route whose value is a new account secret, named `secretName`. */
async function addRoute(
  page: Page,
  name: string,
  upstream: string,
  secretName: string,
  value: string,
) {
  await page.goto(templatePage());
  const add = page.locator("#template-credentialRoute form.template-add");
  await add.locator('input[name="key"]').fill(name);
  await add.locator('input[name="upstream"]').fill(upstream);
  await add.locator('select[name="secretMode"]').selectOption("new");
  await add.locator('input[name="secretName"]').fill(secretName);
  await add.locator('input[name="credentialValue"]').fill(value);
  await add.getByRole("button", { name: "Add credential route" }).click();
  await expect(
    page.locator(
      `#template-credentialRoute tr.template-row[data-key="${name}"]`,
    ),
  ).toBeVisible();
}

const mcpRow = (page: Page, name: string) =>
  page.locator(`tr[data-mcp-server="${name}"]`);
const routeRow = (page: Page, name: string) =>
  page.locator(`tr[data-credential-route="${name}"]`);

/** The agent's runtime-token view of the resolved routes, by name. */
async function resolvedRoutes(page: Page): Promise<Record<string, string>> {
  const res = await page.request.get(
    `${harness.adminUrl}/agents/${agentId}/credential-routes/resolved`,
    { headers: { Authorization: `Bearer ${runtimeToken}` } },
  );
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    routes: Array<{ name: string; credential: { value: string } }>;
  };
  return Object.fromEntries(
    body.routes.map((r) => [r.name, r.credential.value]),
  );
}

async function resolvedHeaders(
  page: Page,
  name: string,
): Promise<Record<string, string> | undefined> {
  const res = await page.request.get(
    `${harness.adminUrl}/agents/${agentId}/mcp-servers/resolved`,
    { headers: { Authorization: `Bearer ${runtimeToken}` } },
  );
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    servers: Array<{ name: string; credentials: Record<string, string> }>;
  };
  return body.servers.find((s) => s.name === name)?.credentials;
}

test.describe("template members, allowlists, MCP servers and credential routes", () => {
  test("sets allowlists and a member on the template", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(templatePage("policy"));
    await page.locator("#template-reviewAuthorAllowlist").fill(REVIEW_LOGIN);
    await page
      .getByRole("button", { name: "Save review author allowlist" })
      .click();
    await expect(page.locator("#template-reviewAuthorAllowlist")).toHaveValue(
      REVIEW_LOGIN,
    );
    await page.locator("#template-patchAuthorAllowlist").fill(PATCH_LOGIN);
    await page
      .getByRole("button", { name: "Save patch author allowlist" })
      .click();
    await expect(page.locator("#template-patchAuthorAllowlist")).toHaveValue(
      PATCH_LOGIN,
    );

    // Members sit on the Overview tab.
    await page.goto(templatePage("general"));
    const add = page.locator("#template-member form.template-add");
    await add.locator('input[name="key"]').fill(MEMBER_EMAIL);
    await add.getByRole("button", { name: "Add member" }).click();
    await expect(
      page.locator(
        `#template-member tr.template-row[data-key="${MEMBER_EMAIL}"]`,
      ),
    ).toBeVisible();
    await expect(page.locator("#template-member-warning")).toBeVisible();
  });

  test("sets MCP servers and the Slack entry on the template", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await addMcpServer(page, "docs", {
      url: "https://docs.example.com/mcp",
      authType: "header",
      credentials: `Authorization=${HEADER_SECRET}`,
    });
    await addMcpServer(page, "oauth-docs", {
      url: "https://oauth-docs.example.com/mcp",
      authType: "oauth",
    });
    await addMcpServer(page, "scratch", {
      url: "https://scratch.example.com/mcp",
    });

    await page.goto(templatePage());
    await page
      .locator("#template-mcp-slack form")
      .getByRole("button", { name: "Add Slack entry" })
      .click();
    // Saved, it is a row of the servers table and is no longer offered.
    await expect(
      page.locator('#template-mcpServer tr.template-row[data-key="slack"]'),
    ).toBeVisible();
    await expect(page.locator("#template-mcp-slack form")).toHaveCount(0);

    // The saved credential is listed by name only.
    await expect(
      page.locator('#template-mcpServer tr.template-row[data-key="docs"]'),
    ).toContainText("Authorization");
    await record(page);
  });

  test("sets credential routes with new secrets on the template", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await addRoute(page, "widgets", WIDGETS_URL, "WIDGETS_KEY", WIDGETS_SECRET);
    await addRoute(page, "gadgets", GADGETS_URL, "GADGETS_KEY", GADGETS_SECRET);
    await expect(
      page.locator(
        '#template-credentialRoute tr.template-row[data-key="widgets"]',
      ),
    ).toContainText("Uses WIDGETS_KEY (shared account secret)");
    await record(page);
  });

  test("a new agent shows every template row with Template labels", async ({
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
      .fill("e2e-org/own-repo");
    await page
      .locator('form[action="/admin/agents"] button[type="submit"]')
      .click();
    await page.waitForURL(/\/admin\/agents\/[^/?]+(\?.*)?$/);
    agentId = new URL(page.url()).pathname.split("/")[3] as string;
    agentUrl = `${harness.adminUrl}/admin/agents/${agentId}`;

    // Allowlists and members, as set.
    await page.goto(`${agentUrl}/policy`);
    await expect(page.getByText(REVIEW_LOGIN, { exact: true })).toBeVisible();
    await expect(page.getByText(PATCH_LOGIN, { exact: true })).toBeVisible();
    await expect(
      page.locator(
        '[data-policy-source="template"][data-policy-field="reviewAuthorAllowlist"]',
      ),
    ).toBeVisible();
    await expect(
      page.locator(
        '[data-policy-source="template"][data-policy-field="patchAuthorAllowlist"]',
      ),
    ).toBeVisible();
    await page.goto(agentUrl);
    await expect(
      page.locator(
        `[data-member-source="template"][data-member="${MEMBER_EMAIL}"]`,
      ),
    ).toBeVisible();

    // MCP servers: Template labels, OAuth not connected with Connect.
    await page.goto(`${agentUrl}/connections`);
    for (const name of ["docs", "oauth-docs", "scratch", "slack"]) {
      await expect(
        mcpRow(page, name).locator('[data-source="template"]'),
      ).toBeVisible();
    }
    await expect(
      mcpRow(page, "oauth-docs").locator('[data-oauth-status="not_connected"]'),
    ).toBeVisible();
    await expect(
      mcpRow(page, "oauth-docs").locator("summary", { hasText: /^Connect$/ }),
    ).toBeVisible();
    await expect(
      mcpRow(page, "docs").locator("[data-oauth-status]"),
    ).toHaveCount(0);
    await record(page);

    // Credential routes.
    await page.goto(`${agentUrl}/connections`);
    for (const name of ["widgets", "gadgets"]) {
      await expect(
        routeRow(page, name).locator('[data-source="template"]'),
      ).toBeVisible();
    }
    await record(page);
  });

  test("the agent's runtime token reads the shared credentials", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentUrl);
    // An in-cluster agent's tokens sit under Advanced; a self-hosted one's do not.
    const advanced = page.locator("#advanced > summary");
    if ((await advanced.count()) > 0) await advanced.click();
    await page.locator('input[name="label"]').first().fill("e2e-runtime");
    await page.getByRole("button", { name: "Create Token" }).click();
    runtimeToken = (
      await page.locator(".alert-success code").first().innerText()
    ).trim();
    expect(runtimeToken.length).toBeGreaterThan(10);

    expect(await resolvedRoutes(page)).toMatchObject({
      widgets: WIDGETS_SECRET,
      gadgets: GADGETS_SECRET,
    });
    expect(await resolvedHeaders(page, "docs")).toEqual({
      Authorization: HEADER_SECRET,
    });
  });

  test("one route is edited and one MCP server deleted on the agent", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(`${agentUrl}/connections`);
    const gadgets = routeRow(page, "gadgets");
    await gadgets.locator("summary", { hasText: "Edit" }).click();
    await gadgets.locator('input[name="upstream"]').fill(GADGETS_OWN_URL);
    await gadgets
      .locator("form.edit-credential-route-form")
      .getByRole("button", { name: "Save" })
      .click();
    await page.goto(`${agentUrl}/connections`);
    await expect(
      routeRow(page, "gadgets").locator('[data-source="custom"]'),
    ).toBeVisible();
    await expect(
      routeRow(page, "widgets").locator('[data-source="template"]'),
    ).toBeVisible();

    await page.goto(`${agentUrl}/connections`);
    await mcpRow(page, "scratch")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    // Deleting a template row keeps a disabled Agent tombstone.
    await expect(
      mcpRow(page, "scratch").locator('[data-source="custom"]'),
    ).toBeVisible();
    await expect(mcpRow(page, "scratch")).toContainText("disabled");
  });

  test("the add forms suggest names from the name field and keep edited ones", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(`${agentUrl}/connections`);
    const route = page.locator("#add-credential-route-form");
    const field = (name: string) => route.locator(`input[name="${name}"]`);
    await field("name").fill("my-reports");
    await expect(field("urlEnvVar")).toHaveValue("MY_REPORTS_URL");
    await expect(field("tokenEnvVar")).toHaveValue("MY_REPORTS_TOKEN");
    await expect(field("secretName")).toHaveValue("MY_REPORTS_TOKEN");

    // An edited name stays; the others keep following the route name.
    await field("tokenEnvVar").fill("REPORTS_KEY");
    await field("name").fill("9 lives");
    await expect(field("urlEnvVar")).toHaveValue("_9_LIVES_URL");
    await expect(field("secretName")).toHaveValue("_9_LIVES_TOKEN");
    await expect(field("tokenEnvVar")).toHaveValue("REPORTS_KEY");

    // The MCP server form suggests its secret name the same way.
    const mcp = page.locator("#add-mcp-http-form");
    await mcp.locator('input[name="name"]').fill("team-docs");
    await expect(mcp.locator('input[name="secretName"]')).toHaveValue(
      "TEAM_DOCS_TOKEN",
    );
  });

  test("rotating the shared credentials in the template reaches untouched rows only", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(templatePage());
    const docs = page.locator(
      '#template-mcpServer tr.template-row[data-key="docs"]',
    );
    await docs.locator("summary", { hasText: "Edit" }).click();
    await docs
      .locator('textarea[name="credentials"]')
      .fill(`Authorization=${HEADER_ROTATED}`);
    await docs.getByRole("button", { name: "Save", exact: true }).click();
    // A route value is not rotated in place: the item moves to a new secret.
    // The route edited on the agent gets a new upstream in the template, which
    // must not reach it. Its item keeps naming the secret that row uses.
    const editRoute = async (
      name: string,
      edit: (row: Locator) => Promise<void>,
    ) => {
      await page.goto(templatePage());
      const row = page.locator(
        `#template-credentialRoute tr.template-row[data-key="${name}"]`,
      );
      await row.locator("summary", { hasText: "Edit" }).click();
      await edit(row);
      await row.getByRole("button", { name: "Save", exact: true }).click();
      await expect(row).toBeVisible();
    };
    await editRoute("widgets", async (row) => {
      await row.locator('select[name="secretMode"]').selectOption("new");
      await row.locator('input[name="secretName"]').fill("WIDGETS_KEY_2");
      await row.locator('input[name="credentialValue"]').fill(WIDGETS_ROTATED);
    });
    await editRoute("gadgets", async (row) => {
      await row.locator('input[name="upstream"]').fill(GADGETS_NEW_URL);
    });
    await record(page);

    // The rotated values reached the untouched rows; the edited route kept
    // its own.
    const routes = await resolvedRoutes(page);
    expect(routes.widgets).toBe(WIDGETS_ROTATED);
    expect(routes.gadgets).toBe(GADGETS_SECRET);
    expect(await resolvedHeaders(page, "docs")).toEqual({
      Authorization: HEADER_ROTATED,
    });
  });

  test("Sync with template leaves the edited row and the deleted row alone", async ({
    page,
    context,
  }) => {
    await harness.signIn(context, EMAILS.owner1);
    await page.goto(agentUrl);
    await page.getByRole("link", { name: "Sync with template" }).click();
    await expect(page).toHaveURL(/\/template\/sync$/);
    await expect(
      page.locator('#template-sync-preview tr[data-kind="mcpServer"]'),
    ).toHaveAttribute("data-left-alone", "1");
    await expect(
      page.locator('#template-sync-preview tr[data-kind="credentialRoute"]'),
    ).toHaveAttribute("data-left-alone", "1");
    await record(page);
    await page.getByRole("button", { name: "Confirm sync" }).click();
    await page.waitForURL(/template_synced/);

    await page.goto(`${agentUrl}/connections`);
    await expect(
      mcpRow(page, "scratch").locator('[data-source="custom"]'),
    ).toBeVisible();
    await expect(mcpRow(page, "scratch")).toContainText("disabled");
    await expect(
      mcpRow(page, "docs").locator('[data-source="template"]'),
    ).toBeVisible();
    await expect(
      mcpRow(page, "oauth-docs").locator('[data-oauth-status="not_connected"]'),
    ).toBeVisible();
    await record(page);

    await page.goto(`${agentUrl}/connections`);
    await expect(
      routeRow(page, "gadgets").locator('[data-source="custom"]'),
    ).toContainText("Agent");
    await expect(routeRow(page, "gadgets")).toContainText(GADGETS_OWN_URL);
    await expect(
      routeRow(page, "widgets").locator('[data-source="template"]'),
    ).toBeVisible();
    await record(page);

    const routes = await resolvedRoutes(page);
    expect(routes.widgets).toBe(WIDGETS_ROTATED);
    expect(routes.gadgets).toBe(GADGETS_SECRET);
    expect(await resolvedHeaders(page, "docs")).toEqual({
      Authorization: HEADER_ROTATED,
    });
    expect(await resolvedHeaders(page, "scratch")).toBeUndefined();
  });

  test("no page ever contained a credential value", async () => {
    expect(seenHtml.length).toBeGreaterThan(5);
    for (const html of seenHtml) {
      for (const secret of SECRETS) {
        expect(html).not.toContain(secret);
      }
    }
  });
});
