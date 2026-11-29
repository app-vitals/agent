/**
 * admin/src/drop-cron-run-transcripts-migration.integration.test.ts
 * Migration test for 20261129000000_drop_cron_run_transcripts
 * (prompt-audit-removal 2.3): the cron-run transcript API is gone, so the
 * migration drops "AgentCronRunTranscript" and its audit table
 * "AgentTranscriptRead".
 *
 * Replays the real migration files, in order, inside a throwaway Postgres
 * schema (same pattern as agent-specialty-backfill.integration.test.ts):
 *
 *   - seeded: every migration up to the drop, then transcript + read rows,
 *     then the drop. Both tables are gone and the rest of the schema
 *     ("AgentCronRun" here) is untouched.
 *   - fresh:  every migration from an empty schema, ending with no transcript
 *     tables.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "pg";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATIONS_DIR = new URL("../prisma/migrations/", import.meta.url);
const DROP = "20261129000000_drop_cron_run_transcripts";
const TABLES = ["AgentCronRunTranscript", "AgentTranscriptRead"];

/** Migration directory names in apply order (Prisma sorts lexically). */
const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

function migrationSql(dir: string): string {
  return readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");
}

describeOrSkip("drop_cron_run_transcripts migration (2.3)", () => {
  const schema = `drop_transcripts_${process.pid}_${Date.now()}`;
  let client: Client;

  const tables = async (): Promise<string[]> =>
    (
      await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = $1`,
        [schema],
      )
    ).rows.map((r) => r.table_name);

  const apply = async (dirs: string[]): Promise<void> => {
    for (const dir of dirs) await client.query(migrationSql(dir));
  };

  beforeEach(async () => {
    client = new Client({ connectionString: TEST_DB as string });
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  it("orders the drop after the add migration", () => {
    expect(ALL_MIGRATIONS).toContain(DROP);
    expect(
      ALL_MIGRATIONS.indexOf("20261027000000_add_cron_run_transcripts"),
    ).toBeLessThan(ALL_MIGRATIONS.indexOf(DROP));
  });

  it("drops both tables over seeded transcript rows and leaves AgentCronRun intact", async () => {
    await apply(ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(DROP)));
    expect(await tables()).toEqual(expect.arrayContaining(TABLES));

    await client.query(
      `INSERT INTO "AgentCronRunTranscript"
         ("id","runId","agentId","cronId","sessionId","bytes","truncated","redactions","body")
       VALUES ('t1','run-1','agent-1','cron-1','sess-1',5,false,0,'hello'),
              ('t2','run-2','agent-1','cron-1',NULL,3,true,2,'abc')`,
    );
    await client.query(
      `INSERT INTO "AgentTranscriptRead" ("id","runId","agentId","reader","scopeKind")
       VALUES ('r1','run-1','agent-1','root','*')`,
    );
    const before = await tables();

    await client.query(migrationSql(DROP));

    const after = await tables();
    for (const t of TABLES) expect(after).not.toContain(t);
    expect(after).toContain("AgentCronRun");
    expect(after.sort()).toEqual(
      before.filter((t) => !TABLES.includes(t)).sort(),
    );
  });

  it("applies cleanly on a fresh database and ends with no transcript tables", async () => {
    await apply(ALL_MIGRATIONS);
    const after = await tables();
    expect(after).toContain("Agent");
    for (const t of TABLES) expect(after).not.toContain(t);
  });

  it("is idempotent when the tables are already gone", async () => {
    await expect(client.query(migrationSql(DROP))).resolves.toBeDefined();
    expect(await tables()).toEqual([]);
  });
});
