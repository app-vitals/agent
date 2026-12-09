/**
 * admin/src/drop-session-follow-migration.integration.test.ts
 * Migration test for 20261210000000_drop_session_follow (SFR-2.1 contract
 * step): applied on a database still holding follow rows, it drops the
 * follow/alert tables and the follow columns on UserPrefs, and keeps each
 * UserPrefs row with its timezone.
 *
 * The dropped table and column names are read from the migration itself, so
 * this test asserts the migration does what it says without restating them.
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
const DROPPED_COLUMNS = [...dropSql.matchAll(/DROP COLUMN "(\w+)"/g)].map(
  (m) => m[1] as string,
);

describe("drop session follow migration SQL", () => {
  it("drops two tables and three UserPrefs columns, never timezone", () => {
    expect(DROPPED_TABLES).toHaveLength(2);
    expect(DROPPED_COLUMNS).toHaveLength(3);
    expect(dropSql).toContain(`ALTER TABLE "UserPrefs" DROP COLUMN`);
    expect(DROPPED_COLUMNS).not.toContain("timezone");
  });

  it("is the newest migration", () => {
    expect(ALL_MIGRATIONS.at(-1)).toBe(DROP);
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
    for (const c of DROPPED_COLUMNS) expect(before).toContain(c);

    await client.query(dropSql);

    for (const t of DROPPED_TABLES) expect(await tableExists(t)).toBe(false);
    const after = await columnsOf("UserPrefs");
    for (const c of DROPPED_COLUMNS) expect(after).not.toContain(c);
    expect(after).toEqual(["createdAt", "memberId", "timezone", "updatedAt"]);
    const { rows } = await client.query(
      `SELECT "memberId","timezone" FROM "UserPrefs" ORDER BY "memberId"`,
    );
    expect(rows).toEqual([
      { memberId: "m1", timezone: "Europe/Paris" },
      { memberId: "m2", timezone: null },
    ]);
  });
});
