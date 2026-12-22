/**
 * admin/e2e/mcp-oauth-connect.e2e.ts
 * Admin UI — add an MCP server by URL and connect it (mcp-oauth 1.3)
 *
 * OAuth happy path against a fake authorization server mounted in the test
 * server: add URL -> probe -> Connect (Advanced: client ID + secret) -> provider
 * -> callback -> the list shows connected, the authorizer and the identity
 * label. Also covers the header (masked token) and open (plain save) branches.
 *
 * Spawns admin/e2e/test-server.ts on its own port; server rows are in memory,
 * so tests run serially against one server.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { sign } from "hono/jwt";

const PORT = 3500;
const BASE_URL = `http://localhost:${PORT}`;
const SESSION_SECRET = "e2e-admin-test-secret-32chars!!!";
const AGENT_ID = "agent-e2e-1";

const __dirname = dirname(fileURLToPath(import.meta.url));

test.describe.configure({ mode: "serial" });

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
  serverProcess = spawn("bun", ["run", resolve(__dirname, "test-server.ts")], {
    env: {
      ...process.env,
      ADMIN_E2E_PORT: String(PORT),
      ADMIN_E2E_SESSION_SECRET: SESSION_SECRET,
    },
    stdio: "pipe",
    cwd: resolve(__dirname, "../.."),
  });
  serverProcess.stderr?.on("data", (d: Buffer) => {
    if (d.toString().trim())
      console.error("[admin-e2e-mcp-oauth-server]", d.toString().trim());
  });
  await waitForServer(`${BASE_URL}/health`, 15_000);
});

test.afterAll(() => {
  serverProcess?.kill("SIGTERM");
  serverProcess = null;
});

const SECRET = "e2e-client-secret-456";
const TOKEN = "e2e-pasted-token-789";
const EXTENSIONS = `${BASE_URL}/admin/agents/${AGENT_ID}/integrations`;
const table = (page: Page) => page.locator("#mcp-servers-table");

async function loadExtensions(page: Page, context: BrowserContext) {
  const nowSec = Math.floor(Date.now() / 1000);
  const token = await sign(
    {
      userId: "google-sub-e2e",
      email: "admin@example.com",
      isAdmin: true,
      iat: nowSec,
      exp: nowSec + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );
  await context.addCookies([
    {
      name: "admin_session",
      value: token,
      domain: "localhost",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.goto(EXTENSIONS);
}

async function probe(page: Page, name: string, url: string) {
  const form = page
    .getByRole("group", { name: "Connect with OAuth" })
    .locator("form");
  await form.locator('input[name="name"]').fill(name);
  await form.locator('input[name="url"]').fill(url);
  await form.getByRole("button", { name: "Check server" }).click();
}

test("OAuth: probe, Connect, callback, list shows connected as the authorizer", async ({
  page,
  context,
}) => {
  await loadExtensions(page, context);
  await probe(page, "oauth-docs", "https://mcp.example.test/oauth-mcp");

  const step = page.locator('#mcp-probe-step[data-probe="oauth"]');
  await expect(step).toBeVisible();
  // The fake provider has no automatic registration, so Advanced opens itself.
  await expect(step.locator("details[data-advanced]")).toHaveAttribute(
    "open",
    "",
  );
  // The exact callback URL to register at the provider.
  await expect(step.locator("[data-callback-url]")).toHaveValue(
    new RegExp(
      `^${BASE_URL}/admin/agents/${AGENT_ID}/mcp-servers/[^/]+/oauth/callback$`,
    ),
  );
  await step.locator('input[name="clientId"]').fill("e2e-client");
  const secret = step.locator('input[name="clientSecret"]');
  await expect(secret).toHaveAttribute("type", "password");
  await secret.fill(SECRET);
  await step.locator('input[name="identityLabel"]').fill("docs-bot");
  await step.getByRole("button", { name: "Connect" }).click();

  // Provider approves, redirects to the callback, which returns to the list.
  await page.waitForURL(/\/integrations\?success=mcp_connected$/);
  await expect(page.locator(".alert-success")).toContainText("connected");
  const row = table(page).locator('tr[data-mcp-server="oauth-docs"]');
  await expect(row.locator('[data-oauth-status="connected"]')).toContainText(
    "connected",
  );
  await expect(row).toContainText("authorized by admin@example.com");
  await expect(row).toContainText("connected as docs-bot");

  const html = await page.content();
  expect(html).not.toContain(SECRET);
  expect(html).not.toContain("e2e-access-token");
  expect(page.url()).not.toContain(SECRET);
});

test("header branch: masked token field, token never rendered", async ({
  page,
  context,
}) => {
  await loadExtensions(page, context);
  await probe(page, "header-docs", "https://mcp.example.test/header-mcp");

  const step = page.locator('#mcp-probe-step[data-probe="header"]');
  await expect(step.locator('input[name="headerToken"]')).toHaveAttribute(
    "type",
    "password",
  );
  await step.locator('input[name="headerToken"]').fill(TOKEN);
  await step.getByRole("button", { name: "Save server" }).click();
  await page.waitForURL(EXTENSIONS);

  const row = table(page).locator('tr[data-mcp-server="header-docs"]');
  await expect(row).toContainText("Authorization: ***");
  expect(await page.content()).not.toContain(TOKEN);
});

test("open branch: plain save", async ({ page, context }) => {
  await loadExtensions(page, context);
  await probe(page, "open-docs", "https://mcp.example.test/open-mcp");

  const step = page.locator('#mcp-probe-step[data-probe="none"]');
  await expect(step.locator('input[type="password"]')).toHaveCount(0);
  await step.getByRole("button", { name: "Save server" }).click();
  await page.waitForURL(EXTENSIONS);
  await expect(
    table(page).locator('tr[data-mcp-server="open-docs"]'),
  ).toContainText("https://mcp.example.test/open-mcp");
});
