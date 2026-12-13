// Integration test for `bun run test:integration:env` (scripts/test-integration-env.ts)
// against a real Postgres server: a failing run must exit non-zero, leave no
// per-run databases behind and never print the connection string. Needs
// DATABASE_URL (a server where databases can be created); skipped without it.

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

    // A path filter that matches no test file makes `bun test` fail after the
    // databases are created and migrated.
    const proc = Bun.spawn(
      ["bun", SCRIPT, "no-such-file-for-integration-env.integration.test.ts"],
      {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, DATABASE_URL: url },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(code).not.toBe(0);
    const leaked = [...(await runDatabases(url))].filter((n) => !before.has(n));
    expect(leaked).toEqual([]);
    expect(`${out}${err}`).not.toContain(url);
    expect(`${out}${err}`).not.toMatch(/postgres(?:ql)?:\/\//i);
  }, 180_000);
});
