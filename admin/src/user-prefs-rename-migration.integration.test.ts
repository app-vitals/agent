/**
 * admin/src/user-prefs-rename-migration.integration.test.ts
 * Migration test for 20261201000000_rename_user_notification_prefs_to_user_prefs:
 * the table is renamed in place (rows and memberId preserved) and a nullable
 * timezone column is added.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "pg";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATIONS_DIR = new URL("../prisma/migrations/", import.meta.url);
const RENAME = "20261201000000_rename_user_notification_prefs_to_user_prefs";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const migrationSql = (dir: string): string =>
  readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");

describeOrSkip("rename UserNotificationPrefs to UserPrefs migration", () => {
  const schema = `user_prefs_rename_${process.pid}_${Date.now()}`;
  let client: Client;

  beforeEach(async () => {
    client = new Client({ connectionString: TEST_DB as string });
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    for (const dir of ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(RENAME))) {
      await client.query(migrationSql(dir));
    }
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  it("renames in place, preserving rows, and adds a nullable timezone", async () => {
    await client.query(
      `INSERT INTO "UserNotificationPrefs" ("memberId","reminderHourLocal","updatedAt")
       VALUES ('m1',7,now()),('m2',9,now())`,
    );
    await client.query(migrationSql(RENAME));

    const old = await client.query(
      `SELECT to_regclass('"UserNotificationPrefs"') AS t`,
    );
    expect(old.rows[0].t).toBeNull();
    const { rows } = await client.query(
      `SELECT "memberId","reminderHourLocal","timezone" FROM "UserPrefs" ORDER BY "memberId"`,
    );
    expect(rows).toEqual([
      { memberId: "m1", reminderHourLocal: 7, timezone: null },
      { memberId: "m2", reminderHourLocal: 9, timezone: null },
    ]);
    await expect(
      client.query(
        `INSERT INTO "UserPrefs" ("memberId","updatedAt") VALUES ('m1',now())`,
      ),
    ).rejects.toThrow(/UserPrefs_pkey/);
  });
});
