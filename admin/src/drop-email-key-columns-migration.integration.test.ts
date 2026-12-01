/**
 * admin/src/drop-email-key-columns-migration.integration.test.ts
 * Migration test for 20261130000000_drop_email_key_columns (ACM-5.1): the
 * email key columns on AgentMember, ChatThreadWatch, PushSubscription and
 * UserNotificationPrefs are dropped and uniques re-keyed on memberId.
 *
 * Replays the real migration files inside a throwaway Postgres schema:
 *   - guard:  any NULL memberId row aborts the migration, changing nothing.
 *   - seeded: fully-stamped rows survive; email columns are gone; the new
 *             uniques / primary key are enforced.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "pg";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATIONS_DIR = new URL("../prisma/migrations/", import.meta.url);
const DROP = "20261130000000_drop_email_key_columns";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

function migrationSql(dir: string): string {
  return readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");
}

describeOrSkip("drop_email_key_columns migration (ACM-5.1)", () => {
  const schema = `drop_email_keys_${process.pid}_${Date.now()}`;
  let client: Client;

  const columns = async (table: string): Promise<string[]> =>
    (
      await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2`,
        [schema, table],
      )
    ).rows.map((r) => r.column_name);

  const seed = async (memberId: string | null): Promise<void> => {
    await client.query(
      `INSERT INTO "Agent" ("id","name","updatedAt") VALUES ('a1','a1',now())`,
    );
    await client.query(
      `INSERT INTO "AgentMember" ("id","agentId","email","memberId")
       VALUES ('am1','a1','x@acme.com',$1)`,
      [memberId],
    );
    await client.query(
      `INSERT INTO "ChatThreadWatch" ("id","userEmail","threadId","agentId","memberId","updatedAt")
       VALUES ('w1','x@acme.com','t1','a1',$1,now())`,
      [memberId],
    );
    await client.query(
      `INSERT INTO "PushSubscription" ("id","userEmail","endpoint","p256dh","auth","memberId","updatedAt")
       VALUES ('p1','x@acme.com','https://push/1','k','a',$1,now())`,
      [memberId],
    );
    await client.query(
      `INSERT INTO "UserNotificationPrefs" ("userEmail","memberId","updatedAt")
       VALUES ('x@acme.com',$1,now())`,
      [memberId],
    );
  };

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

  it("is the last migration in apply order", () => {
    expect(ALL_MIGRATIONS.at(-1)).toBe(DROP);
  });

  it("aborts, changing nothing, while any row has a NULL memberId", async () => {
    await seed(null);
    await expect(client.query(migrationSql(DROP))).rejects.toThrow(
      /ACM-5\.1 aborted.*Stamp each listed row with its AccountMember id, or delete it/,
    );
    expect(await columns("AgentMember")).toContain("email");
    expect(await columns("UserNotificationPrefs")).toContain("userEmail");
  });

  it("drops the email columns, keeps rows, and re-keys uniques on memberId", async () => {
    await seed("m1");
    await client.query(migrationSql(DROP));

    for (const [table, col] of [
      ["AgentMember", "email"],
      ["ChatThreadWatch", "userEmail"],
      ["PushSubscription", "userEmail"],
      ["UserNotificationPrefs", "userEmail"],
    ] as const) {
      expect(await columns(table)).not.toContain(col);
      expect(await columns(table)).toContain("memberId");
      const { rows } = await client.query(
        `SELECT count(*)::int AS n FROM "${table}"`,
      );
      expect(rows[0].n).toBe(1);
    }

    await expect(
      client.query(
        `INSERT INTO "AgentMember" ("id","agentId","memberId") VALUES ('am2','a1','m1')`,
      ),
    ).rejects.toThrow(/AgentMember_agentId_memberId_key/);
    await expect(
      client.query(
        `INSERT INTO "ChatThreadWatch" ("id","threadId","agentId","memberId","updatedAt")
         VALUES ('w2','t1','a1','m1',now())`,
      ),
    ).rejects.toThrow(/ChatThreadWatch_memberId_threadId_key/);
    await expect(
      client.query(
        `INSERT INTO "UserNotificationPrefs" ("memberId","updatedAt") VALUES ('m1',now())`,
      ),
    ).rejects.toThrow(/UserNotificationPrefs_pkey/);
    await expect(
      client.query(
        `INSERT INTO "AgentMember" ("id","agentId") VALUES ('am3','a1')`,
      ),
    ).rejects.toThrow(/null value/);
  });
});
