/**
 * admin/e2e/real/agents-real.real.e2e.ts
 *
 * Real-service e2e: the actual admin app + chat service on temporary Postgres
 * databases, seeded roles, signed in with a minted admin_session cookie.
 * Runs with self-serve off and on.
 *
 *   1. A request with no session is refused (redirect to /admin/login).
 *   2. A seeded member signs in and the Agents page lists only the agents they
 *      are on, from real data; agents in other scopes are absent.
 *   3. The platform admin sees the whole fleet.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { AGENTS, EMAILS, SESSION_COOKIE } from "./constants.ts";
import { mintSessionCookie } from "./session.ts";

const MODES = [
  { name: "self-serve off", selfServe: false, adminPort: 3510, chatPort: 3511 },
  { name: "self-serve on", selfServe: true, adminPort: 3512, chatPort: 3513 },
] as const;

for (const mode of MODES) {
  test.describe(`real services, ${mode.name}`, () => {
    test.describe.configure({ mode: "serial" });
    const harness = { adminUrl: `http://localhost:${mode.adminPort}` };
    let proc: ChildProcess | null = null;

    // The harness is a bun process (it imports the Prisma client and the real
    // apps); Playwright's node runner only spawns it, like the fake-server specs.
    test.beforeAll(async () => {
      test.setTimeout(240_000);
      proc = spawn(
        "bun",
        ["run", resolve(dirname(fileURLToPath(import.meta.url)), "harness.ts")],
        {
          env: {
            ...process.env,
            ADMIN_E2E_SELF_SERVE: mode.selfServe ? "on" : "off",
            ADMIN_E2E_PORT: String(mode.adminPort),
            ADMIN_E2E_CHAT_PORT: String(mode.chatPort),
          },
          stdio: "pipe",
        },
      );
      let ready: () => void = () => {};
      let failed: (e: Error) => void = () => {};
      const up = new Promise<void>((res, rej) => {
        ready = res;
        failed = rej;
      });
      proc.stdout?.on("data", (d: Buffer) => {
        const msg = d.toString();
        console.log("[real-harness]", msg.trim());
        if (msg.includes("real harness up")) ready();
      });
      proc.stderr?.on("data", (d: Buffer) =>
        console.error("[real-harness]", d.toString().trim()),
      );
      proc.on("exit", (code) => failed(new Error(`harness exited ${code}`)));
      await up;
    });
    test.afterAll(async () => {
      if (!proc) return;
      const p = proc;
      proc = null;
      const exited = new Promise<void>((r) => p.once("exit", () => r()));
      p.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
    });

    async function signIn(
      context: import("@playwright/test").BrowserContext,
      email: string,
    ) {
      await context.addCookies([
        {
          name: SESSION_COOKIE,
          value: await mintSessionCookie(email),
          url: harness.adminUrl,
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
    }

    test("no session is refused", async ({ page }) => {
      await page.goto(`${harness.adminUrl}/admin/agents`);
      await expect(page).toHaveURL(/\/admin\/login/);
      await expect(page.getByText(AGENTS.alpha.name)).toHaveCount(0);
    });

    test("member loads the Agents page from real data", async ({
      page,
      context,
    }) => {
      await signIn(context, EMAILS.member1);
      await page.goto(`${harness.adminUrl}/admin/agents`);
      await expect(page).toHaveURL(/\/admin\/agents$/);
      await expect(page.getByText(AGENTS.alpha.name).first()).toBeVisible();
      await expect(page.getByText(AGENTS.beta.name)).toHaveCount(0);
      await expect(page.getByText(AGENTS.gamma.name)).toHaveCount(0);
    });

    test("platform admin sees every agent", async ({ page, context }) => {
      await signIn(context, EMAILS.admin);
      await page.goto(`${harness.adminUrl}/admin/agents`);
      for (const agent of Object.values(AGENTS)) {
        await expect(page.getByText(agent.name).first()).toBeVisible();
      }
    });
  });
}
