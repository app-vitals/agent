/**
 * admin/src/mcp-builtin-migration.integration.test.ts
 * Migration test for 20261207000000_add_mcp_builtin_settings: two nullable
 * columns are added to AgentMcpServer, existing rows keep their data and read
 * back null, and a built-in row can store settings with no credential.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "pg";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const MIGRATIONS_DIR = new URL("../prisma/migrations/", import.meta.url);
const MIGRATION = "20261207000000_add_mcp_builtin_settings";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const migrationSql = (dir: string): string =>
  readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS_DIR), "utf8");

describeOrSkip("add MCP built-in settings migration", () => {
  const schema = `mcp_builtin_${process.pid}_${Date.now()}`;
  let client: Client;

  beforeEach(async () => {
    client = new Client({ connectionString: TEST_DB as string });
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    for (const dir of ALL_MIGRATIONS.slice(
      0,
      ALL_MIGRATIONS.indexOf(MIGRATION),
    )) {
      await client.query(migrationSql(dir));
    }
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  it("is additive: existing rows survive with null builtin and settings", async () => {
    await client.query(
      `INSERT INTO "Agent" ("id","name","updatedAt") VALUES ('a1','A',now())`,
    );
    await client.query(
      `INSERT INTO "AgentMcpServer" ("id","agentId","name","transport","command","updatedAt")
       VALUES ('m1','a1','files','stdio','mcp-files',now())`,
    );
    await client.query(migrationSql(MIGRATION));
    const { rows } = await client.query(
      `SELECT "name","transport","command","builtin","settings" FROM "AgentMcpServer"`,
    );
    expect(rows).toEqual([
      {
        name: "files",
        transport: "stdio",
        command: "mcp-files",
        builtin: null,
        settings: null,
      },
    ]);
  });

  it("stores a built-in row with JSON settings and no credential", async () => {
    await client.query(migrationSql(MIGRATION));
    await client.query(
      `INSERT INTO "Agent" ("id","name","updatedAt") VALUES ('a1','A',now())`,
    );
    await client.query(
      `INSERT INTO "AgentMcpServer" ("id","agentId","name","transport","builtin","settings","updatedAt")
       VALUES ('m1','a1','slack','builtin','slack','{"allowChannels":["C012"]}',now())`,
    );
    const { rows } = await client.query(
      `SELECT "credentialsEncrypted","settings" FROM "AgentMcpServer"`,
    );
    expect(rows[0].credentialsEncrypted).toBeNull();
    expect(rows[0].settings).toEqual({ allowChannels: ["C012"] });
  });
});
