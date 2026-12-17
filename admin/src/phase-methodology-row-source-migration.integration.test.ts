/**
 * admin/src/phase-methodology-row-source-migration.integration.test.ts
 * Migration test for 20261210000100_add_phase_methodology_row_source: rows that
 * existed before the migration read back as rowSource "custom" and enabled,
 * and new rows get the same defaults.
 *
 * Replays the real migration files inside a throwaway Postgres schema.
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "pg";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATIONS_DIR = new URL("../prisma/migrations/", import.meta.url);
const TARGET = "20261210000100_add_phase_methodology_row_source";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

function migrationSql(dir: string): string {
  return readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");
}

describeOrSkip("add_phase_methodology_row_source migration", () => {
  const schema = `phase_row_src_${process.pid}_${Date.now()}`;
  let client: Client;

  const readRows = async () =>
    (
      await client.query<{ id: string; rowSource: string; enabled: boolean }>(
        `SELECT "id","rowSource","enabled" FROM "AgentPhaseMethodology" ORDER BY "id"`,
      )
    ).rows;

  beforeEach(async () => {
    client = new Client({ connectionString: TEST_DB as string });
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    for (const dir of ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(TARGET))) {
      await client.query(migrationSql(dir));
    }
    await client.query(
      `INSERT INTO "Account" ("id","name","updatedAt") VALUES ('acct1','Acct',now())`,
    );
    await client.query(
      `INSERT INTO "Agent" ("id","name","accountId","updatedAt") VALUES ('a1','a1','acct1',now())`,
    );
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  it("backfills existing rows as custom and enabled", async () => {
    await client.query(
      `INSERT INTO "AgentPhaseMethodology" ("id","agentId","phase","updatedAt") VALUES ('m1','a1','review',now())`,
    );
    await client.query(migrationSql(TARGET));

    expect(await readRows()).toEqual([
      { id: "m1", rowSource: "custom", enabled: true },
    ]);
  });

  it("applies the same defaults to rows inserted afterwards", async () => {
    await client.query(migrationSql(TARGET));
    await client.query(
      `INSERT INTO "AgentPhaseMethodology" ("id","agentId","phase","updatedAt") VALUES ('m2','a1','patch',now())`,
    );

    expect(await readRows()).toEqual([
      { id: "m2", rowSource: "custom", enabled: true },
    ]);
  });
});
