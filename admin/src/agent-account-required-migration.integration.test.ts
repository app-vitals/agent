/**
 * admin/src/agent-account-required-migration.integration.test.ts
 * Migration test for 20261208000000_agent_account_required: Agent.accountId
 * becomes NOT NULL, and the migration fails closed while any agent has none.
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
const TARGET = "20261208000000_agent_account_required";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

function migrationSql(dir: string): string {
  return readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");
}

describeOrSkip("agent_account_required migration", () => {
  const schema = `agent_acct_req_${process.pid}_${Date.now()}`;
  let client: Client;

  const isNullable = async (): Promise<boolean> =>
    (
      await client.query<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'Agent' AND column_name = 'accountId'`,
        [schema],
      )
    ).rows[0]?.is_nullable === "YES";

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

  it("applies when no agent has a NULL accountId", async () => {
    await client.query(
      `INSERT INTO "Account" ("id","name","updatedAt") VALUES ('acct1','Acct',now())`,
    );
    await client.query(
      `INSERT INTO "Agent" ("id","name","accountId","updatedAt") VALUES ('a1','a1','acct1',now())`,
    );
    await client.query(migrationSql(TARGET));

    expect(await isNullable()).toBe(false);
    await expect(
      client.query(
        `INSERT INTO "Agent" ("id","name","updatedAt") VALUES ('a2','a2',now())`,
      ),
    ).rejects.toThrow(/accountId/);
  });

  it("fails closed with a clear error while any agent has a NULL accountId", async () => {
    await client.query(
      `INSERT INTO "Agent" ("id","name","updatedAt") VALUES ('a1','a1',now())`,
    );
    await expect(client.query(migrationSql(TARGET))).rejects.toThrow(
      /Cannot make Agent\.accountId required: 1 agent row\(s\) have a NULL accountId/,
    );
    expect(await isNullable()).toBe(true);
  });
});
