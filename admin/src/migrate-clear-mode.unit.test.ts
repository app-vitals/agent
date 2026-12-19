/**
 * admin/src/migrate-clear-mode.unit.test.ts
 * The credential migration scripts stay usable after the env bundle fallback
 * is dropped: clear mode (--clear-bundle --apply, or --clear for the route
 * sources) still runs and deletes the leftover bundle copy the record holds.
 * A fake database stands in for Prisma; no value is ever asserted in output.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { runRouteMigrationCli } from "./migrate-credential-route-sources.ts";
import { runSlackMigrationCli } from "./migrate-slack-runtime-credentials.ts";
import { runTaskStoreAdminTokenMigrationCli } from "./migrate-task-store-admin-token-credential.ts";
import { runToolsTokenMigrationCli } from "./migrate-tools-token-credential.ts";
import { runVoiceMigrationCli } from "./migrate-voice-runtime-credentials.ts";
import { makeSecretTokenCrypto } from "./token-crypto.ts";

const KEY = `${"0".repeat(63)}1`;
const crypto = makeSecretTokenCrypto({ key: KEY, warn: () => {} });

interface Row {
  agentId: string;
  name: string;
}

/** A fake database holding one bundle copy and one record row per name. */
function fakeDb(names: readonly string[]) {
  const envRows = names.map((name) => ({
    agentId: "a1",
    key: name,
    value: crypto.encrypt("leftover-value"),
  }));
  const recordRows = names.map((name) => ({
    agentId: "a1",
    name,
    valueEncrypted: crypto.encrypt("leftover-value"),
  }));
  const deleted: string[] = [];
  const db = {
    agentEnv: {
      findMany: async () => envRows,
      deleteMany: async (args: { where: { key: { in: string[] } } }) => {
        deleted.push(...args.where.key.in);
        return { count: args.where.key.in.length };
      },
    },
    agentRuntimeCredential: {
      findMany: async (args?: { where?: { name?: { in: string[] } } }) =>
        recordRows
          .filter((r) => (args?.where?.name?.in ?? []).includes(r.name))
          .map((r): Row => ({ agentId: r.agentId, name: r.name }))
          .map((r) => ({
            ...r,
            valueEncrypted:
              recordRows.find((x) => x.name === r.name)?.valueEncrypted ?? "",
          })),
    },
    $transaction: async (fn: (tx: unknown) => Promise<void>) => fn(db),
  };
  return { db: db as unknown as PrismaClient, deleted };
}

type Cli = typeof runSlackMigrationCli;

const CASES: Array<[string, Cli, string[]]> = [
  ["slack", runSlackMigrationCli, ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]],
  ["voice", runVoiceMigrationCli, ["GROQ_API_KEY", "ELEVENLABS_API_KEY"]],
  [
    "task-store admin token",
    runTaskStoreAdminTokenMigrationCli,
    ["SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN"],
  ],
  [
    "tools token",
    runToolsTokenMigrationCli,
    ["SHIPWRIGHT_AGENT_TOOLS_API_KEY"],
  ],
];

describe("migration scripts: clear mode keeps working without the bundle fallback", () => {
  for (const [label, cli, names] of CASES) {
    it(`${label}: --clear-bundle previews, then --apply deletes the bundle copy`, async () => {
      const preview = fakeDb(names);
      const out: string[] = [];
      expect(
        await cli(["--clear-bundle"], {
          db: preview.db,
          keyHex: KEY,
          stdout: (l) => out.push(l),
          stderr: (l) => out.push(l),
        }),
      ).toBe(0);
      expect(preview.deleted).toEqual([]);

      const applied = fakeDb(names);
      expect(
        await cli(["--clear-bundle", "--apply"], {
          db: applied.db,
          keyHex: KEY,
          stdout: (l) => out.push(l),
          stderr: (l) => out.push(l),
        }),
      ).toBe(0);
      expect([...applied.deleted].sort()).toEqual([...names].sort());
      expect(out.join("\n")).not.toContain("leftover-value");
    });
  }

  it("route sources: --clear runs and exits cleanly with nothing to move", async () => {
    const db = {
      agentCredentialRoute: { findMany: async () => [] },
      agentEnv: { findMany: async () => [] },
    } as unknown as PrismaClient;
    const out: string[] = [];
    expect(
      await runRouteMigrationCli(["--clear", "--apply"], {
        db,
        keyHex: KEY,
        stdout: (l) => out.push(l),
        stderr: (l) => out.push(l),
      }),
    ).toBe(0);
  });
});
