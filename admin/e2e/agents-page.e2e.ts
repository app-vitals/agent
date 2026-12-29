/**
 * admin/e2e/agents-page.e2e.ts
 * Admin UI — Agents Page E2E Tests (ADM-3.2)
 *
 * Tests the agent detail page at GET /admin/agents/:id, covering:
 * Sections (SGL-1.2): general = /:id, automation, connections, environment,
 * tools, policy; the retired /configuration, /extensions, /integrations and
 * /access paths redirect. Each check loads the section owning the element.
 *
 *   1.  Unauthenticated GET /admin/agents → redirects to /admin/login
 *   2.  Authenticated → page title contains agent name
 *   3.  Authenticated → h1 contains agent name
 *   4.  Authenticated → agent card shows agent name "Test Agent"
 *   5.  Env var key "SLACK_BOT_TOKEN" is visible
 *   6.  Env var value is masked (••••••••), raw secret not present in page
 *   7.  Cron job schedule "0 9 * * 1" is visible
 *   8.  Cron job prompt is visible
 *   9.  Token label "Production token" is visible
 *   10. Env var add form is present (action contains /envs)
 *   11. Add cron form is present (action contains /crons)
 *   12. Token form is present (action contains /tokens)
 *   13. Mobile viewport (375px) — no horizontal overflow
 *
 * Architecture:
 *   - Spawns admin/e2e/test-server.ts via Bun as a child process.
 *   - Uses hono/jwt sign() to mint valid session cookies directly.
 *   - No real DB or OAuth flow is initiated.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { sign } from "hono/jwt";

// ─── Constants ────────────────────────────────────────────────────────────────

const PORT = 3491;
const BASE_URL = `http://localhost:${PORT}`;
const SESSION_SECRET = "e2e-admin-test-secret-32chars!!!";
const SESSION_COOKIE = "admin_session";
const AGENT_ID = "agent-e2e-1";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Server lifecycle ─────────────────────────────────────────────────────────

let serverProcess: ChildProcess | null = null;

async function waitForServer(url: string, maxWaitMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // Not ready yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Server at ${url} did not start within ${maxWaitMs}ms`);
}

test.beforeAll(async () => {
  const serverScript = resolve(__dirname, "test-server.ts");

  serverProcess = spawn("bun", ["run", serverScript], {
    env: {
      ...process.env,
      ADMIN_E2E_PORT: String(PORT),
      ADMIN_E2E_SESSION_SECRET: SESSION_SECRET,
    },
    stdio: "pipe",
    cwd: resolve(__dirname, "../.."),
  });

  serverProcess.stderr?.on("data", (data: Buffer) => {
    const msg = data.toString();
    if (msg.trim()) console.error("[admin-e2e-agents-server]", msg.trim());
  });

  serverProcess.stdout?.on("data", (data: Buffer) => {
    const msg = data.toString();
    if (msg.trim()) console.log("[admin-e2e-agents-server]", msg.trim());
  });

  await waitForServer(`${BASE_URL}/health`, 15_000);
});

test.afterAll(() => {
  if (serverProcess) {
    serverProcess.kill("SIGTERM");
    serverProcess = null;
  }
});

// ─── Session cookie helper ────────────────────────────────────────────────────

async function mintSession(
  userId = "google-sub-e2e",
  email = "admin@example.com",
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  return sign(
    { userId, email, isAdmin: true, iat: nowSec, exp: nowSec + 3600 },
    SESSION_SECRET,
    "HS256",
  );
}

// ─── Helper: load agent detail page with auth ─────────────────────────────────

async function loadAgentDetailPage(
  page: Page,
  context: BrowserContext,
  section:
    | ""
    | "automation"
    | "connections"
    | "environment"
    | "tools"
    | "policy" = "",
): Promise<void> {
  const token = await mintSession();
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: token,
      domain: "localhost",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.goto(
    `${BASE_URL}/admin/agents/${AGENT_ID}${section ? `/${section}` : ""}`,
  );
}

// ─── 1. Unauthenticated redirect ──────────────────────────────────────────────

test.describe("GET /admin/agents — unauthenticated", () => {
  test("redirects to /admin/login when no session cookie", async ({ page }) => {
    await page.goto(`${BASE_URL}/admin/agents`);
    await expect(page).toHaveURL(/\/admin\/login/);
  });
});

// ─── 2–13. Authenticated tests ────────────────────────────────────────────────

test.describe("GET /admin/agents/:id — authenticated", () => {
  test("page title contains agent name", async ({ page, context }) => {
    await loadAgentDetailPage(page, context);
    await expect(page).toHaveTitle(/Test Agent/);
  });

  test("h1 contains agent name", async ({ page, context }) => {
    await loadAgentDetailPage(page, context);
    await expect(page.locator("h1")).toContainText("Test Agent");
  });

  test('agent name "Test Agent" is visible on the page', async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context);
    await expect(page.locator("body")).toContainText("Test Agent");
  });

  test('env var key "SLACK_BOT_TOKEN" is visible', async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context, "environment");
    await expect(page.locator("body")).toContainText("SLACK_BOT_TOKEN");
  });

  test("env var value is masked — shows •••••••• and not the raw secret", async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context, "environment");
    const body = await page.locator("body").textContent();
    expect(body).toContain("••••••••");
    expect(body).not.toContain("xoxb-secret-value");
  });

  test('cron job schedule "0 9 * * 1" is visible', async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context, "automation");
    await expect(page.locator("body")).toContainText("0 9 * * 1");
  });

  test("cron job prompt is visible", async ({ page, context }) => {
    await loadAgentDetailPage(page, context, "automation");
    await expect(page.locator("body")).toContainText("Send the weekly standup");
  });

  test('token label "Production token" is visible', async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context);
    await page.locator("#advanced > summary").click();
    await expect(page.getByText("Production token")).toBeVisible();
  });

  test("env var add form is present (action contains /envs)", async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context, "environment");
    const envForm = page.locator('form[action*="/envs"]').first();
    await expect(envForm).toBeAttached();
  });

  test("add cron form is present (action contains /crons)", async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context, "automation");
    const cronForm = page.locator('form[action*="/crons"]').first();
    await expect(cronForm).toBeAttached();
  });

  test("token form is present (action contains /tokens)", async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context);
    const tokenForm = page.locator('form[action*="/tokens"]').first();
    await expect(tokenForm).toBeAttached();
  });

  test("mobile viewport (375px) — page renders without horizontal overflow", async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await loadAgentDetailPage(page, context);

    const docScrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    const innerWidth = await page.evaluate(() => window.innerWidth);
    expect(docScrollWidth).toBeLessThanOrEqual(innerWidth + 1);
  });

  test("specialty name is visible on the detail page", async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context);
    await expect(page.locator("body")).toContainText("specialist");
  });

  // CFB-3.1: .data-table .btn must stay at its current ~36px height at mobile
  // widths — the mobile-wide .btn min-height:44px rule must not cascade
  // through to buttons inside a .data-table (e.g. the env-var "Delete"
  // button), or the tasks/PRs/env tables would become absurdly tall.
  test("at 375px, a .data-table .btn (env var Delete button) stays near its current ~36px height, not 44px", async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await loadAgentDetailPage(page, context, "environment");

    const deleteBtn = page
      .locator("#env-vars .data-table .btn", { hasText: "Delete" })
      .first();
    await expect(deleteBtn).toBeVisible();

    const height = await deleteBtn.evaluate(
      (el) => el.getBoundingClientRect().height,
    );
    expect(height).toBeLessThan(44);
    expect(height).toBeGreaterThan(0);
  });
});

// ─── Section sidebar navigation (SGL-1.2) ────────────────────────────────────

test.describe("agent section sidebar", () => {
  test("lists all six sections and marks Overview current on /:id", async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context);
    const nav = page.locator("nav.settings-sidebar");
    for (const label of [
      "Overview",
      "Automation",
      "Connections",
      "Environment & repos",
      "Tools & plugins",
      "Policy",
    ]) {
      await expect(nav.getByRole("link", { name: label })).toBeVisible();
    }
    await expect(nav.locator('a[aria-current="page"]')).toHaveText("Overview");
  });

  test("clicking a sidebar link navigates to that section", async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context);
    const nav = page.locator("nav.settings-sidebar");

    await nav.getByRole("link", { name: "Automation" }).click();
    await expect(page).toHaveURL(
      `${BASE_URL}/admin/agents/${AGENT_ID}/automation`,
    );
    await expect(page.locator("body")).toContainText("0 9 * * 1");

    await nav.getByRole("link", { name: "Tools & plugins" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/admin/agents/${AGENT_ID}/tools`);
    await expect(nav.locator('a[aria-current="page"]')).toHaveText(
      "Tools & plugins",
    );
  });
});

// ─── Six agent tabs and retired section URLs (config-ux 5.5) ─────────────────

const SIX_TABS = [
  { label: "Overview", path: "", card: "Danger Zone" },
  { label: "Automation", path: "/automation", card: "Cron Jobs" },
  { label: "Connections", path: "/connections", card: "Slack" },
  { label: "Environment & repos", path: "/environment", card: "Env Vars" },
  { label: "Tools & plugins", path: "/tools", card: "Tools" },
  { label: "Policy", path: "/policy", card: "Agent Policy" },
] as const;

test.describe("agent tabs and retired section URLs", () => {
  test("every tab is reachable from the sidebar, is marked current and shows its card", async ({
    page,
    context,
  }) => {
    await loadAgentDetailPage(page, context);
    const nav = page.locator("nav.settings-sidebar");
    for (const tab of SIX_TABS) {
      await nav.getByRole("link", { name: tab.label, exact: true }).click();
      await expect(page).toHaveURL(
        `${BASE_URL}/admin/agents/${AGENT_ID}${tab.path}`,
      );
      await expect(nav.locator('a[aria-current="page"]')).toHaveText(tab.label);
      const card =
        tab.card === "Danger Zone"
          ? page.getByText("Danger Zone").first()
          : page.locator(".card-title", { hasText: tab.card }).first();
      await expect(card).toBeVisible();
    }
  });

  for (const [retired, target, label] of [
    ["configuration", "environment", "Environment & repos"],
    ["extensions", "tools", "Tools & plugins"],
    ["integrations", "tools", "Tools & plugins"],
    ["access", "connections", "Connections"],
  ] as const) {
    test(`/${retired} lands on ${label} with its query preserved`, async ({
      page,
      context,
    }) => {
      await context.addCookies([
        {
          name: SESSION_COOKIE,
          value: await mintSession(),
          domain: "localhost",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      await page.goto(
        `${BASE_URL}/admin/agents/${AGENT_ID}/${retired}?success=services_saved`,
      );
      await expect(page).toHaveURL(
        `${BASE_URL}/admin/agents/${AGENT_ID}/${target}?success=services_saved`,
      );
      await expect(
        page.locator('nav.settings-sidebar a[aria-current="page"]'),
      ).toHaveText(label);
      await expect(page.locator("body")).toContainText("Services saved.");
    });
  }
});

// ─── New-specialty picker (ATS-4.1) ──────────────────────────────────────────

async function loadNewAgentPage(
  page: Page,
  context: BrowserContext,
): Promise<void> {
  const token = await mintSession();
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: token,
      domain: "localhost",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.goto(`${BASE_URL}/admin/agents/new`);
}

test.describe("GET /admin/agents/new — type picker", () => {
  test("a required select[name=type] is present", async ({ page, context }) => {
    await loadNewAgentPage(page, context);
    const typeSelect = page.locator('select[name="type"]');
    await expect(typeSelect).toBeAttached();
    await expect(typeSelect).toHaveAttribute("required", "");
  });

  test("the form is grouped into Overview, Connections, Environment & repos and Policy sections", async ({
    page,
    context,
  }) => {
    await loadNewAgentPage(page, context);
    await expect(page.locator(".form-section-title")).toHaveText([
      "Overview",
      "Connections",
      "Environment & repos",
      "Policy",
    ]);
    await expect(
      page.locator('[data-form-section="overview"] input[name="name"]'),
    ).toBeAttached();
    await expect(
      page.locator('[data-form-section="environment"] [name="repos"]'),
    ).toBeAttached();
    await expect(
      page.locator('[data-form-section="connections"] [name="memberEmails"]'),
    ).toBeAttached();
  });

  test('the select lists the configured default type "specialist"', async ({
    page,
    context,
  }) => {
    await loadNewAgentPage(page, context);
    const specialistOption = page.locator(
      'select[name="type"] option[value="specialist"]',
    );
    await expect(specialistOption).toBeAttached();
    await expect(specialistOption).toHaveText("Specialist Agent");
  });

  test("choosing a sign-in method shows and enables only its own fields", async ({
    page,
    context,
  }) => {
    await loadNewAgentPage(page, context);
    const all = page.locator("fieldset[data-sign-in-fields]");
    expect(await all.count()).toBeGreaterThan(1);
    await expect(all.filter({ visible: true })).toHaveCount(0);

    for (const method of ["gateway", "claude_api_key"]) {
      await page.selectOption('select[name="modelSignIn"]', method);
      const visible = all.filter({ visible: true });
      await expect(visible).toHaveCount(1);
      await expect(visible).toHaveAttribute("data-sign-in-fields", method);
      const enabled = page.locator(
        "fieldset[data-sign-in-fields]:not([disabled])",
      );
      await expect(enabled).toHaveCount(1);
      await expect(enabled).toHaveAttribute("data-sign-in-fields", method);
      await expect(
        visible.locator('input[name="modelSignInValue"]'),
      ).toBeEditable();
    }
  });

  test("changing the runtime drops a sign-in method of the other runtime", async ({
    page,
    context,
  }) => {
    await loadNewAgentPage(page, context);
    const select = page.locator('select[name="modelSignIn"]');
    const claude = select.locator('option[value="claude_api_key"]');
    const codex = select.locator('option[value="codex_api_key"]');
    await select.selectOption("claude_api_key");
    await expect(claude).toBeEnabled();

    await page.check('input[name="agentRuntime"][value="codex"]');
    await expect(select).toHaveValue("");
    await expect(
      page.locator("fieldset[data-sign-in-fields]").filter({ visible: true }),
    ).toHaveCount(0);
    await expect(
      page.locator("fieldset[data-sign-in-fields]:not([disabled])"),
    ).toHaveCount(0);
    await expect(claude).toBeDisabled();
    await expect(codex).toBeEnabled();
  });
});

test.describe("POST /admin/agents — create-with-type journey", () => {
  test("filling the form (incl. type) and submitting lands on the new agent's detail page showing its type", async ({
    page,
    context,
  }) => {
    await loadNewAgentPage(page, context);

    await page.fill('input[name="name"]', "My New Specialist Agent");
    await page.selectOption('select[name="type"]', "specialist");
    // Scoped to the new-agent form specifically — the page also has a
    // "Sign out" button[type="submit"] in the toolbar, and an unscoped
    // selector matches that one first (it's earlier in the DOM), which
    // logs the session out instead of submitting this form.
    await page.click('form[action="/admin/agents"] button[type="submit"]');

    await page.waitForURL(/\/admin\/agents\/[^/]+$/);
    await expect(page.locator("body")).toContainText("specialist");
  });
});

// ─── "+ New agent" button on the Agents list ─────────────────────────────────
// The platform admin always sees it; an account owner sees it while the
// account is below its agent limit and a limit notice (no button) at it.

// The owner fixtures add account services, which makes the create form ask
// the admin for an account, so they run on their own server.
const OWNERS_PORT = 3540;
const OWNERS_URL = `http://localhost:${OWNERS_PORT}`;
let ownersServer: ChildProcess | null = null;

async function loadAgentsList(
  page: Page,
  context: BrowserContext,
  who: { email: string; isAdmin: boolean },
): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const token = await sign(
    {
      userId: `sub-${who.email}`,
      email: who.email,
      isAdmin: who.isAdmin,
      iat: nowSec,
      exp: nowSec + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: token,
      domain: "localhost",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.goto(`${OWNERS_URL}/admin/agents`);
}

test.describe('GET /admin/agents — "+ New agent" button', () => {
  test.beforeAll(async () => {
    ownersServer = spawn("bun", ["run", resolve(__dirname, "test-server.ts")], {
      env: {
        ...process.env,
        ADMIN_E2E_PORT: String(OWNERS_PORT),
        ADMIN_E2E_SESSION_SECRET: SESSION_SECRET,
        ADMIN_E2E_OWNERS: "1",
      },
      stdio: "pipe",
      cwd: resolve(__dirname, "../.."),
    });
    await waitForServer(`${OWNERS_URL}/health`, 15_000);
  });

  test.afterAll(() => {
    ownersServer?.kill("SIGTERM");
    ownersServer = null;
  });

  const newAgent = (page: Page) =>
    page.getByRole("link", { name: "+ New agent" });

  test("the platform admin sees the button", async ({ page, context }) => {
    await loadAgentsList(page, context, {
      email: "admin@example.com",
      isAdmin: true,
    });
    await expect(newAgent(page)).toHaveAttribute("href", "/admin/agents/new");
    await expect(page.locator("#zero-quota-notice")).toHaveCount(0);
  });

  test("an owner below the agent limit sees the button", async ({
    page,
    context,
  }) => {
    await loadAgentsList(page, context, {
      email: "owner-below@example.com",
      isAdmin: false,
    });
    await expect(newAgent(page)).toHaveAttribute("href", "/admin/agents/new");
    await expect(page.locator("#zero-quota-notice")).toHaveCount(0);
  });

  test("an owner at the agent limit sees the limit notice and no button", async ({
    page,
    context,
  }) => {
    await loadAgentsList(page, context, {
      email: "owner-limit@example.com",
      isAdmin: false,
    });
    await expect(page.locator("#zero-quota-notice")).toContainText(
      "reached its agent limit",
    );
    await expect(newAgent(page)).toHaveCount(0);
  });
});
