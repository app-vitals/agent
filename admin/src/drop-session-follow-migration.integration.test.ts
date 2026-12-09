/**
 * admin/src/drop-session-follow-migration.integration.test.ts
 * Migration test for 20261210000000_drop_session_follow (SFR-2.1 contract
 * step): applied on a database still holding follow rows, it drops the
 * follow/alert tables and leaves UserPrefs untouched. The retired follow
 * columns stay for one release (rollout/rollback safety), so every UserPrefs
 * row keeps its timezone and its follow columns.
 *
 * The dropped table names are read from the migration itself, so this test
 * asserts the migration does what it says without restating them.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "pg";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATIONS_DIR = new URL("../prisma/migrations/", import.meta.url);
const DROP = "20261210000000_drop_session_follow";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const migrationSql = (dir: string): string =>
  readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");

const dropSql = migrationSql(DROP);
const DROPPED_TABLES = [...dropSql.matchAll(/DROP TABLE "(\w+)"/g)].map(
  (m) => m[1] as string,
);

describe("drop session follow migration SQL", () => {
  it("drops two tables and leaves UserPrefs alone", () => {
    expect(DROPPED_TABLES).toHaveLength(2);
    expect(dropSql).not.toMatch(/DROP COLUMN/);
    expect(dropSql).not.toMatch(/ALTER TABLE "UserPrefs"/);
  });

  it("is a known migration", () => {
    expect(ALL_MIGRATIONS).toContain(DROP);
  });
});

describeOrSkip("drop session follow migration", () => {
  const schema = `drop_session_follow_${process.pid}_${Date.now()}`;
  let client: Client;

  beforeEach(async () => {
    client = new Client({ connectionString: TEST_DB as string });
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    for (const dir of ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(DROP))) {
      await client.query(migrationSql(dir));
    }
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  const columnsOf = async (table: string): Promise<string[]> => {
    const { rows } = await client.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 ORDER BY column_name`,
      [schema, table],
    );
    return rows.map((r) => r.column_name as string);
  };

  const tableExists = async (table: string): Promise<boolean> => {
    const { rows } = await client.query(`SELECT to_regclass($1) AS t`, [
      `"${schema}"."${table}"`,
    ]);
    return rows[0].t !== null;
  };

  it("applies cleanly on a database holding follow rows", async () => {
    for (const t of DROPPED_TABLES) {
      expect(await tableExists(t)).toBe(true);
      await client.query(
        `INSERT INTO "${t}" ("id","userEmail","sessionSlug","updatedAt")
         VALUES ('r1','alice@example.com','s1',now()),
                ('r2','bob@example.com','s2',now())`,
      );
    }
    await client.query(
      `INSERT INTO "UserPrefs" ("memberId","timezone","updatedAt")
       VALUES ('m1','Europe/Paris',now()),('m2',NULL,now())`,
    );
    const before = await columnsOf("UserPrefs");

    await client.query(dropSql);

    for (const t of DROPPED_TABLES) expect(await tableExists(t)).toBe(false);
    expect(await columnsOf("UserPrefs")).toEqual(before);
    for (const c of [
      "autoFollowSessions",
      "reminderHourLocal",
      "autoFollowSince",
    ]) {
      expect(before).toContain(c);
    }
    const { rows } = await client.query(
      `SELECT "memberId","timezone" FROM "UserPrefs" ORDER BY "memberId"`,
    );
    expect(rows).toEqual([
      { memberId: "m1", timezone: "Europe/Paris" },
      { memberId: "m2", timezone: null },
    ]);
  });
});
