/**
 * admin/e2e/mcp-servers-section.e2e.ts
 * Admin UI — MCP Servers card on the agent Integrations section (mcp-proxy 1.2)
 *
 * Happy path: add a stdio and an http server, see both listed with credential
 * names masked and no credential value anywhere in the page.
 *
 * Spawns admin/e2e/test-server.ts on its own port; the server's MCP server
 * rows are in memory, so tests run serially against one server.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { sign } from "hono/jwt";

const PORT = 3499;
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
      console.error("[admin-e2e-mcp-servers-server]", d.toString().trim());
  });
  await waitForServer(`${BASE_URL}/health`, 15_000);
});

test.afterAll(() => {
  serverProcess?.kill("SIGTERM");
  serverProcess = null;
});

const SECRET = "e2e-secret-value-123";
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
  await page.goto(`${BASE_URL}/admin/agents/${AGENT_ID}/integrations`);
}

test("adds a stdio and an http server and lists them with masked credentials", async ({
  page,
  context,
}) => {
  await loadExtensions(page, context);
  await expect(table(page)).toContainText("No MCP servers.");

  const stdio = page
    .getByRole("group", { name: "Command (stdio)" })
    .locator("form");
  await stdio.locator('input[name="name"]').fill("docs");
  await stdio.locator('input[name="command"]').fill("npx");
  await stdio.locator('textarea[name="args"]').fill("-y\ndocs-server");
  await stdio.locator('textarea[name="credentials"]').fill(`API_KEY=${SECRET}`);
  await stdio.getByRole("button", { name: "Add stdio server" }).click();
  await page.waitForURL(`${BASE_URL}/admin/agents/${AGENT_ID}/integrations`);

  const http = page
    .getByRole("group", { name: "HTTP server with token" })
    .locator("form");
  await http.locator('input[name="name"]').fill("remote");
  await http.locator('input[name="url"]').fill("https://mcp.example.com/mcp");
  await http
    .locator('textarea[name="credentials"]')
    .fill(`Authorization=Bearer ${SECRET}`);
  await http.getByRole("button", { name: "Add http server" }).click();
  await page.waitForURL(`${BASE_URL}/admin/agents/${AGENT_ID}/integrations`);

  const docs = table(page).locator('tr[data-mcp-server="docs"]');
  await expect(docs).toContainText("stdio");
  await expect(docs).toContainText("npx");
  await expect(docs).toContainText("API_KEY: ***");
  const remote = table(page).locator('tr[data-mcp-server="remote"]');
  await expect(remote).toContainText("https://mcp.example.com/mcp");
  await expect(remote).toContainText("Authorization: ***");

  // Credential values are write-only: they never reach the page.
  expect(await page.content()).not.toContain(SECRET);
});

test("loads reported tools, selects some, and saves them as the allowlist", async ({
  page,
  context,
}) => {
  await loadExtensions(page, context);

  // A server with no reported status: the picker explains instead of listing.
  const stdio = page
    .getByRole("group", { name: "Command (stdio)" })
    .locator("form");
  await stdio.getByRole("button", { name: "Load tools" }).click();
  await expect(stdio.locator("[data-tool-picker-empty]")).toContainText(
    "Status must report first",
  );

  // Add a server that the test server reports tools for.
  const http = page
    .getByRole("group", { name: "HTTP server with token" })
    .locator("form");
  await http.locator('input[name="name"]').fill("reported");
  await http.locator('input[name="url"]').fill("https://reported.example/mcp");
  await http.getByRole("button", { name: "Add http server" }).click();
  await page.waitForURL(`${BASE_URL}/admin/agents/${AGENT_ID}/integrations`);

  const row = table(page).locator('tr[data-mcp-server="reported"]');
  await row.getByText("Edit", { exact: true }).click();
  const edit = row.locator("form.edit-mcp-server-form");
  await edit.getByRole("button", { name: "Load tools" }).click();

  // Nothing is selected by default.
  const options = edit.locator("[data-tool-option]");
  await expect(options).toHaveCount(3);
  for (let i = 0; i < 3; i++) {
    await expect(options.nth(i)).not.toBeChecked();
  }

  await edit.locator('[data-tool-option][value="search_docs"]').check();
  await edit.locator('[data-tool-option][value="get_page"]').check();
  await edit.getByRole("button", { name: "Use selected tools" }).click();
  await expect(edit.locator('textarea[name="toolAllowlist"]')).toHaveValue(
    "search_docs\nget_page",
  );

  await edit.getByRole("button", { name: "Save" }).click();
  await page.waitForURL(`${BASE_URL}/admin/agents/${AGENT_ID}/integrations`);
  const saved = table(page).locator('tr[data-mcp-server="reported"]');
  await expect(saved).toContainText("search_docs, get_page");
  await expect(saved).not.toContainText("delete_page, ");
});
