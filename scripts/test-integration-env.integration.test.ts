// Integration test for `bun run test:integration:env` (scripts/test-integration-env.ts)
// against a real Postgres server: a failing run must exit non-zero, leave no
// per-run databases behind and never print the connection string; a SIGTERM
// mid-run must exit 143 and also leave none. Needs DATABASE_URL (a server
// where databases can be created); skipped without it.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { SQL } from "bun";

const adminUrl = process.env.DATABASE_URL;
const SCRIPT = join(import.meta.dir, "test-integration-env.ts");
const RUN_DB = /_(admin|chat)_[a-z0-9]+$/;

async function runDatabases(url: string): Promise<Set<string>> {
  const sql = new SQL(url);
  try {
    const rows: { datname: string }[] =
      await sql`SELECT datname FROM pg_database`;
    return new Set(rows.map((r) => r.datname).filter((n) => RUN_DB.test(n)));
  } finally {
    await sql.close();
  }
}

describe.skipIf(!adminUrl)("test:integration:env", () => {
  test("a failing run exits non-zero, drops its databases and prints no URL", async () => {
    const url = adminUrl as string;
    const before = await runDatabases(url);

    // The test-command override exits non-zero after the databases are
    // created and migrated, without re-running the integration suite.
    const proc = Bun.spawn(["bun", SCRIPT], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        DATABASE_URL: url,
        INTEGRATION_ENV_TEST_COMMAND: "exit 3",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(code).toBe(3);
    const leaked = [...(await runDatabases(url))].filter((n) => !before.has(n));
    expect(leaked).toEqual([]);
    expect(`${out}${err}`).not.toContain(url);
    expect(`${out}${err}`).not.toMatch(/postgres(?:ql)?:\/\//i);
  }, 180_000);

  test("SIGTERM mid-run exits 143 and drops its databases", async () => {
    const url = adminUrl as string;
    const before = await runDatabases(url);

    const proc = Bun.spawn(["bun", SCRIPT], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        DATABASE_URL: url,
        INTEGRATION_ENV_TEST_COMMAND: "sleep 60",
      },
      stdout: "ignore",
      stderr: "ignore",
    });

    // Wait until this run's admin and chat databases both exist.
    const deadline = Date.now() + 60_000;
    let fresh: string[] = [];
    while (Date.now() < deadline) {
      fresh = [...(await runDatabases(url))].filter((n) => !before.has(n));
      if (
        fresh.some((n) => n.includes("_admin_")) &&
        fresh.some((n) => n.includes("_chat_"))
      )
        break;
      await Bun.sleep(200);
    }
    expect(fresh.length).toBe(2);

    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(143);
    const leaked = [...(await runDatabases(url))].filter((n) => !before.has(n));
    expect(leaked).toEqual([]);
  }, 180_000);
});
