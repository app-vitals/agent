/**
 * admin/src/migrate-task-store-admin-token-credential.unit.test.ts
 * The task-store admin token migration wrapper and the generic --clear-bundle
 * mode of the shared migration: parsing, plan, report and the image build.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatSlackMigrationReport,
  parseSlackMigrationArgs,
  planSlackMigration,
  SlackMigrationUsageError,
  type ValuesByAgent,
} from "./migrate-slack-runtime-credentials.ts";
import { runTaskStoreAdminTokenMigrationCli } from "./migrate-task-store-admin-token-credential.ts";

const map = (o: Record<string, Record<string, string>>): ValuesByAgent =>
  new Map(Object.entries(o));
const NAME = "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN";

describe("--clear-bundle", () => {
  it("is a preview by default and writes only with --apply", () => {
    expect(parseSlackMigrationArgs(["--clear-bundle"])).toMatchObject({
      mode: "clear-bundle",
      write: false,
    });
    expect(
      parseSlackMigrationArgs(["--clear-bundle", "--apply"]),
    ).toMatchObject({ mode: "clear-bundle", write: true });
  });

  it("cannot be combined with --verify or --rollback", () => {
    for (const other of ["--verify", "--rollback"]) {
      expect(() => parseSlackMigrationArgs(["--clear-bundle", other])).toThrow(
        SlackMigrationUsageError,
      );
    }
  });

  it("plans to clear only bundle names the record already holds", () => {
    const plan = planSlackMigration({
      bundle: map({
        a1: { [NAME]: "tok-a" },
        a2: { [NAME]: "tok-b" },
      }),
      record: map({ a1: { [NAME]: "tok-a" } }),
      undecryptable: [],
    });
    expect([...(plan.toClear ?? [])]).toEqual([["a1", [NAME]]]);
  });

  it("reports counts and agent ids, never a value", () => {
    const plan = planSlackMigration({
      bundle: map({ a1: { [NAME]: "tok-secret" } }),
      record: map({ a1: { [NAME]: "tok-secret" } }),
      undecryptable: [],
    });
    const text = formatSlackMigrationReport({
      mode: "clear-bundle",
      write: false,
      plan,
      undecryptable: [],
      written: 0,
      failedAgents: [],
    });
    expect(text).toContain("CLEAR PREVIEW");
    expect(text).toContain("to clear: 1 bundle value(s) for 1 agent(s): a1");
    expect(text).not.toContain("tok-secret");
  });
});

describe("runTaskStoreAdminTokenMigrationCli (no database)", () => {
  it("prints its own usage for --help", async () => {
    const out: string[] = [];
    expect(
      await runTaskStoreAdminTokenMigrationCli(["--help"], {
        stdout: (l) => out.push(l),
      }),
    ).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("migrate-task-store-admin-token-credential");
    expect(text).toContain("--clear-bundle --apply");
    expect(text).not.toContain("migrate-slack-runtime-credentials");
  });

  it("refuses a write without a valid key before touching the database", async () => {
    const db = new Proxy(
      {},
      {
        get() {
          throw new Error("database must not be used");
        },
      },
    ) as never;
    for (const argv of [["--apply"], ["--clear-bundle", "--apply"]]) {
      expect(
        await runTaskStoreAdminTokenMigrationCli(argv, {
          db,
          keyHex: undefined,
          stderr: () => {},
        }),
      ).toBe(2);
    }
  });
});

describe("migration tool in the admin image", () => {
  it("the image build loads its --help", () => {
    const dockerfile = readFileSync(
      join(import.meta.dir, "..", "Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(
      "RUN bun admin/src/migrate-task-store-admin-token-credential.ts --help > /dev/null",
    );
  });
});
