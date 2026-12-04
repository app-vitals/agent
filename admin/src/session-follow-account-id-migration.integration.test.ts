/**
 * admin/src/session-follow-account-id-migration.integration.test.ts
 * Migration + backfill test for 20261203000000_add_account_id_to_session_follow_and_alert_state:
 * members and owners get their account, users with no account stay NULL,
 * existing unique constraints survive, and re-running is a no-op.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "pg";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATIONS_DIR = new URL("../prisma/migrations/", import.meta.url);
const TARGET =
  "20261203000000_add_account_id_to_session_follow_and_alert_state";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const migrationSql = (dir: string): string =>
  readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");

describeOrSkip("accountId on SessionFollow and SessionAlertState", () => {
  const schema = `session_acct_${process.pid}_${Date.now()}`;
  let client: Client;
  const notices: string[] = [];

  beforeEach(async () => {
    client = new Client({ connectionString: TEST_DB as string });
    client.on("notice", (n) => notices.push(n.message ?? ""));
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    for (const dir of ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(TARGET))) {
      await client.query(migrationSql(dir));
    }
    await client.query(
      `INSERT INTO "Account" ("id","name","updatedAt") VALUES ('acc1','Acme',now())`,
    );
    await client.query(
      `INSERT INTO "AccountMember" ("id","accountId","email","role")
       VALUES ('m1','acc1','owner@example.com','owner'),
              ('m2','acc1','member@example.com','member')`,
    );
    // Distinct shapes: owner, member (mixed-case email), no account.
    for (const email of [
      "owner@example.com",
      "Member@Example.com",
      "nobody@example.com",
    ]) {
      await client.query(
        `INSERT INTO "SessionFollow" ("id","userEmail","sessionSlug","updatedAt")
         VALUES ($1,$2,'s1',now())`,
        [`f-${email}`, email],
      );
      await client.query(
        `INSERT INTO "SessionAlertState" ("id","userEmail","sessionSlug","updatedAt")
         VALUES ($1,$2,'s1',now())`,
        [`a-${email}`, email],
      );
    }
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  const accounts = async (table: string) =>
    (
      await client.query(
        `SELECT "userEmail","accountId" FROM "${table}" ORDER BY "userEmail"`,
      )
    ).rows;

  it("backfills members and owners, leaves no-account users NULL, reports the count", async () => {
    await client.query(migrationSql(TARGET));
    const expected = [
      { userEmail: "Member@Example.com", accountId: "acc1" },
      { userEmail: "nobody@example.com", accountId: null },
      { userEmail: "owner@example.com", accountId: "acc1" },
    ];
    expect(await accounts("SessionFollow")).toEqual(expected);
    expect(await accounts("SessionAlertState")).toEqual(expected);
    expect(
      notices.some((m) =>
        m.includes("1 SessionFollow and 1 SessionAlertState rows left NULL"),
      ),
    ).toBe(true);
  });

  it("is idempotent and does not overwrite an existing accountId", async () => {
    await client.query(migrationSql(TARGET));
    await client.query(
      `UPDATE "SessionFollow" SET "accountId"='other' WHERE "userEmail"='owner@example.com'`,
    );
    await client.query(migrationSql(TARGET));
    const rows = await accounts("SessionFollow");
    expect(
      rows.find((r) => r.userEmail === "owner@example.com")?.accountId,
    ).toBe("other");
  });

  it("keeps the old unique constraint and adds the new one", async () => {
    await client.query(migrationSql(TARGET));
    await expect(
      client.query(
        `INSERT INTO "SessionFollow" ("id","userEmail","sessionSlug","updatedAt")
         VALUES ('dup','owner@example.com','s1',now())`,
      ),
    ).rejects.toThrow(/SessionFollow_userEmail_sessionSlug_key/);
    await client.query(`DROP INDEX "SessionFollow_userEmail_sessionSlug_key"`);
    await expect(
      client.query(
        `INSERT INTO "SessionFollow" ("id","userEmail","accountId","sessionSlug","updatedAt")
         VALUES ('dup','owner@example.com','acc1','s1',now())`,
      ),
    ).rejects.toThrow(/SessionFollow_userEmail_accountId_sessionSlug_key/);
  });
});
