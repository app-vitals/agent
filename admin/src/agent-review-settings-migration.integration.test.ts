/**
 * admin/src/agent-review-settings-migration.integration.test.ts
 * Migration test for 20261210000200_add_agent_review_settings: Agent gains
 * reviewOnRequest (default true) and reviewRetentionDays (default 30), and
 * agents that exist before the migration are left at those defaults.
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
const TARGET = "20261210000200_add_agent_review_settings";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

function migrationSql(dir: string): string {
  return readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");
}

interface ReviewSettingsRow {
  id: string;
  reviewOnRequest: boolean;
  reviewRetentionDays: number;
}

describeOrSkip("agent review settings migration", () => {
  const schema = `agent_review_settings_${process.pid}_${Date.now()}`;
  let client: Client;

  beforeEach(async () => {
    client = new Client({ connectionString: TEST_DB as string });
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    for (const dir of ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(TARGET))) {
      await client.query(migrationSql(dir));
    }
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  it("leaves agents that existed before the migration at the defaults", async () => {
    await client.query(
      `INSERT INTO "Account" ("id","name","updatedAt") VALUES ('acct1','Acct',now())`,
    );
    await client.query(
      `INSERT INTO "Agent" ("id","name","accountId","updatedAt") VALUES ('a1','a1','acct1',now())`,
    );
    await client.query(migrationSql(TARGET));

    const { rows } = await client.query<ReviewSettingsRow>(
      `SELECT "id","reviewOnRequest","reviewRetentionDays" FROM "Agent" WHERE "id" = 'a1'`,
    );
    expect(rows).toEqual([
      { id: "a1", reviewOnRequest: true, reviewRetentionDays: 30 },
    ]);
  });

  it("gives new agents the defaults and stores explicit values", async () => {
    await client.query(migrationSql(TARGET));
    await client.query(
      `INSERT INTO "Account" ("id","name","updatedAt") VALUES ('acct1','Acct',now())`,
    );
    await client.query(
      `INSERT INTO "Agent" ("id","name","accountId","updatedAt") VALUES ('a1','a1','acct1',now())`,
    );
    await client.query(
      `INSERT INTO "Agent" ("id","name","accountId","updatedAt","reviewOnRequest","reviewRetentionDays")
       VALUES ('a2','a2','acct1',now(),false,0)`,
    );

    const { rows } = await client.query<ReviewSettingsRow>(
      `SELECT "id","reviewOnRequest","reviewRetentionDays" FROM "Agent" ORDER BY "id"`,
    );
    expect(rows).toEqual([
      { id: "a1", reviewOnRequest: true, reviewRetentionDays: 30 },
      { id: "a2", reviewOnRequest: false, reviewRetentionDays: 0 },
    ]);
  });
});
