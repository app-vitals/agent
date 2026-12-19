/**
 * admin/src/migrate-tools-token-credential.unit.test.ts
 * The tools token migration wrapper: usage, the plan for the tools token name
 * (copy, clear, rollback), a report without values, the write refusal and the
 * image build check.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatSlackMigrationReport,
  planSlackMigration,
  type ValuesByAgent,
} from "./migrate-slack-runtime-credentials.ts";
import {
  runToolsTokenMigrationCli,
  TOOLS_TOKEN_MIGRATION_USAGE,
} from "./migrate-tools-token-credential.ts";

const map = (o: Record<string, Record<string, string>>): ValuesByAgent =>
  new Map(Object.entries(o));
const NAME = "SHIPWRIGHT_AGENT_TOOLS_API_KEY";

describe("tools token migration plan", () => {
  it("copies a bundle-only token, keeps a newer record value, clears only held names", () => {
    const plan = planSlackMigration({
      bundle: map({
        a1: { [NAME]: "tools-a" },
        a2: { [NAME]: "tools-b-stale" },
      }),
      record: map({ a2: { [NAME]: "tools-b-minted" } }),
      undecryptable: [],
    });
    expect([...plan.toCopy]).toEqual([["a1", { [NAME]: "tools-a" }]]);
    expect(plan.differs).toEqual(["a2"]);
    expect([...(plan.toClear ?? [])]).toEqual([["a2", [NAME]]]);
    expect([...plan.toRestore]).toEqual([["a2", { [NAME]: "tools-b-minted" }]]);
  });

  it("reports counts and agent ids, never a value", () => {
    const plan = planSlackMigration({
      bundle: map({ a1: { [NAME]: "tools-secret-value" } }),
      record: map({}),
      undecryptable: [],
    });
    for (const mode of ["dry-run", "verify", "rollback"] as const) {
      const text = formatSlackMigrationReport({
        mode,
        write: false,
        plan,
        undecryptable: [],
        written: 0,
        failedAgents: [],
      });
      expect(text).not.toContain("tools-secret-value");
    }
  });
});

describe("runToolsTokenMigrationCli (no database)", () => {
  it("prints its own usage for --help", async () => {
    const out: string[] = [];
    expect(
      await runToolsTokenMigrationCli(["--help"], {
        stdout: (l) => out.push(l),
      }),
    ).toBe(0);
    const text = out.join("\n");
    expect(text).toBe(TOOLS_TOKEN_MIGRATION_USAGE);
    expect(text).toContain("migrate-tools-token-credential");
    expect(text).toContain("SHIPWRIGHT_AGENT_TOOLS_API_KEY");
    expect(text).toContain("--clear-bundle --apply");
    expect(text).toContain("--rollback --apply --confirm-image-rollback");
    expect(text).not.toContain("migrate-slack-runtime-credentials");
    expect(text).not.toContain("SLACK_BOT_TOKEN");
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
    for (const argv of [
      ["--apply"],
      ["--clear-bundle", "--apply"],
      ["--rollback", "--apply", "--confirm-image-rollback"],
    ]) {
      expect(
        await runToolsTokenMigrationCli(argv, {
          db,
          keyHex: undefined,
          stderr: () => {},
        }),
      ).toBe(2);
    }
  });
});

describe("tools token migration tool in the admin image", () => {
  it("the image build loads its --help", () => {
    const dockerfile = readFileSync(
      join(import.meta.dir, "..", "Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(
      "RUN bun admin/src/migrate-tools-token-credential.ts --help > /dev/null",
    );
  });
});
