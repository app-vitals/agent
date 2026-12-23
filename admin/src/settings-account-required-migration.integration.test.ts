/**
 * admin/src/settings-account-required-migration.integration.test.ts
 * Migration tests for account-consistency-6.3: AgentTemplate, SlackConfigToken
 * and GitHubEnterpriseApp get a required accountId with per-account uniques,
 * and the partial unique indexes for NULL (deployment-wide) rows are dropped.
 *
 * Replays the real migration files inside a throwaway Postgres schema:
 *   - guard:  any NULL accountId row aborts the migration, changing nothing.
 *   - seeded: account rows survive; accountId is NOT NULL; the per-account
 *             uniques hold and different accounts each get their own row.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "pg";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATIONS_DIR = new URL("../prisma/migrations/", import.meta.url);
const TEMPLATE = "20261208000100_require_agent_template_account";
const SLACK = "20261208000200_require_slack_config_token_account";
const GITHUB = "20261208000300_require_github_enterprise_app_account";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

function migrationSql(dir: string): string {
  return readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");
}

/** Throwaway schema migrated up to (not including) `target`. */
function useSchemaBefore(target: string): {
  client: () => Client;
  nullable: (table: string) => Promise<boolean>;
  indexes: (table: string) => Promise<string[]>;
} {
  const schema = `acct_required_${process.pid}_${Date.now()}`;
  let client: Client;

  beforeEach(async () => {
    expect(ALL_MIGRATIONS).toContain(target);
    client = new Client({ connectionString: TEST_DB as string });
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    for (const dir of ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(target))) {
      await client.query(migrationSql(dir));
    }
    await client.query(
      `INSERT INTO "Account" ("id","name","updatedAt") VALUES ('acct-a','A',now()),('acct-b','B',now())`,
    );
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  return {
    client: () => client,
    nullable: async (table) =>
      (
        await client.query<{ is_nullable: string }>(
          `SELECT is_nullable FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = $2 AND column_name = 'accountId'`,
          [schema, table],
        )
      ).rows[0]?.is_nullable === "YES",
    indexes: async (table) =>
      (
        await client.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2`,
          [schema, table],
        )
      ).rows.map((r) => r.indexname),
  };
}

describeOrSkip("require AgentTemplate.accountId migration (6.3)", () => {
  const db = useSchemaBefore(TEMPLATE);
  const insert = (
    id: string,
    accountId: string | null,
    specialty: string | null,
  ) =>
    db
      .client()
      .query(
        `INSERT INTO "AgentTemplate" ("id","accountId","specialty","updatedAt") VALUES ($1,$2,$3,now())`,
        [id, accountId, specialty],
      );

  it("aborts, changing nothing, while any template has a NULL accountId", async () => {
    await insert("t-global", null, null);
    await expect(db.client().query(migrationSql(TEMPLATE))).rejects.toThrow(
      /aborted: 1 AgentTemplate row\(s\) have a NULL accountId/,
    );
    expect(await db.nullable("AgentTemplate")).toBe(true);
    expect(await db.indexes("AgentTemplate")).toContain(
      "AgentTemplate_global_any_key",
    );
  });

  it("requires accountId and keeps one template per (account, specialty)", async () => {
    await insert("t-a-any", "acct-a", null);
    await insert("t-a-spec", "acct-a", "specialist");
    await db.client().query(migrationSql(TEMPLATE));

    expect(await db.nullable("AgentTemplate")).toBe(false);
    const idx = await db.indexes("AgentTemplate");
    expect(idx).not.toContain("AgentTemplate_global_any_key");
    expect(idx).not.toContain("AgentTemplate_specialty_global_key");
    const { rows } = await db
      .client()
      .query(`SELECT count(*)::int AS n FROM "AgentTemplate"`);
    expect(rows[0].n).toBe(2);

    await expect(insert("t-null", null, null)).rejects.toThrow(/null value/);
    await expect(insert("t-a-any-2", "acct-a", null)).rejects.toThrow(
      /AgentTemplate_accountId_any_key/,
    );
    await expect(insert("t-a-spec-2", "acct-a", "specialist")).rejects.toThrow(
      /AgentTemplate_accountId_specialty_key/,
    );
    // Another account configures its own, independently.
    await insert("t-b-any", "acct-b", null);
    await insert("t-b-spec", "acct-b", "specialist");
  });
});

describeOrSkip("require SlackConfigToken.accountId migration (6.3)", () => {
  const db = useSchemaBefore(SLACK);
  const insert = (id: string, accountId: string | null) =>
    db
      .client()
      .query(
        `INSERT INTO "SlackConfigToken" ("id","accountId","refreshTokenEncrypted","updatedAt") VALUES ($1,$2,'enc',now())`,
        [id, accountId],
      );

  it("aborts, changing nothing, while any token has a NULL accountId", async () => {
    await insert("s-global", null);
    await expect(db.client().query(migrationSql(SLACK))).rejects.toThrow(
      /aborted: 1 SlackConfigToken row\(s\) have a NULL accountId/,
    );
    expect(await db.nullable("SlackConfigToken")).toBe(true);
    expect(await db.indexes("SlackConfigToken")).toContain(
      "SlackConfigToken_global_key",
    );
  });

  it("requires accountId and keeps one token per account", async () => {
    await insert("s-a", "acct-a");
    await db.client().query(migrationSql(SLACK));

    expect(await db.nullable("SlackConfigToken")).toBe(false);
    expect(await db.indexes("SlackConfigToken")).not.toContain(
      "SlackConfigToken_global_key",
    );
    await expect(insert("s-null", null)).rejects.toThrow(/null value/);
    await expect(insert("s-a-2", "acct-a")).rejects.toThrow(
      /SlackConfigToken_accountId_key/,
    );
    await insert("s-b", "acct-b");
  });
});

describeOrSkip("require GitHubEnterpriseApp.accountId migration (6.3)", () => {
  const db = useSchemaBefore(GITHUB);
  const insert = (id: string, accountId: string | null, role: string) =>
    db.client().query(
      `INSERT INTO "GitHubEnterpriseApp" ("id","accountId","role","appId","slug","privateKeyEncrypted","updatedAt")
         VALUES ($1,$2,$3,'1','app','enc',now())`,
      [id, accountId, role],
    );

  it("aborts, changing nothing, while any App has a NULL accountId", async () => {
    await insert("g-global", null, "lookup");
    await expect(db.client().query(migrationSql(GITHUB))).rejects.toThrow(
      /aborted: 1 GitHubEnterpriseApp row\(s\) have a NULL accountId/,
    );
    expect(await db.nullable("GitHubEnterpriseApp")).toBe(true);
    expect(await db.indexes("GitHubEnterpriseApp")).toContain(
      "GitHubEnterpriseApp_role_global_key",
    );
  });

  it("requires accountId and keeps one App per (account, role)", async () => {
    await insert("g-a-lookup", "acct-a", "lookup");
    await db.client().query(migrationSql(GITHUB));

    expect(await db.nullable("GitHubEnterpriseApp")).toBe(false);
    expect(await db.indexes("GitHubEnterpriseApp")).not.toContain(
      "GitHubEnterpriseApp_role_global_key",
    );
    await expect(insert("g-null", null, "lookup")).rejects.toThrow(
      /null value/,
    );
    await expect(insert("g-a-lookup-2", "acct-a", "lookup")).rejects.toThrow(
      /GitHubEnterpriseApp_accountId_role_key/,
    );
    await insert("g-a-installer", "acct-a", "installer");
    await insert("g-b-lookup", "acct-b", "lookup");
  });
});
