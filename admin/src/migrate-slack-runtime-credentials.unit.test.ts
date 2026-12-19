/**
 * admin/src/migrate-slack-runtime-credentials.unit.test.ts
 * Pure parts of the Slack token migration: argument parsing, the plan over
 * the two stores, the exit code and the report (counts and agent ids only).
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatSlackMigrationReport,
  parseSlackMigrationArgs,
  planSlackMigration,
  runSlackMigrationCli,
  type SlackMigrationReport,
  SlackMigrationUsageError,
  slackMigrationExitCode,
  type ValuesByAgent,
} from "./migrate-slack-runtime-credentials.ts";
import { runVoiceMigrationCli } from "./migrate-voice-runtime-credentials.ts";

const map = (o: Record<string, Record<string, string>>): ValuesByAgent =>
  new Map(Object.entries(o));

describe("parseSlackMigrationArgs", () => {
  it("defaults to a dry run", () => {
    expect(parseSlackMigrationArgs([])).toEqual({
      mode: "dry-run",
      write: false,
      agentId: undefined,
      help: false,
    });
  });

  it("reads --apply, --verify, --rollback, --rollback --apply and --agent", () => {
    expect(parseSlackMigrationArgs(["--apply"]).mode).toBe("apply");
    expect(parseSlackMigrationArgs(["--apply"]).write).toBe(true);
    expect(parseSlackMigrationArgs(["--verify"]).mode).toBe("verify");
    expect(parseSlackMigrationArgs(["--rollback"])).toMatchObject({
      mode: "rollback",
      write: false,
    });
    expect(
      parseSlackMigrationArgs([
        "--rollback",
        "--apply",
        "--confirm-image-rollback",
      ]),
    ).toMatchObject({
      mode: "rollback",
      write: true,
    });
    expect(parseSlackMigrationArgs(["--agent", "a1"]).agentId).toBe("a1");
  });

  it("rejects unknown options without echoing them, and --verify with a write mode", () => {
    try {
      parseSlackMigrationArgs(["--sprocket=xoxb-secret"]);
      throw new Error("expected a usage error");
    } catch (err) {
      expect(err).toBeInstanceOf(SlackMigrationUsageError);
      expect((err as Error).message).not.toContain("xoxb-secret");
    }
    expect(() => parseSlackMigrationArgs(["--verify", "--apply"])).toThrow(
      SlackMigrationUsageError,
    );
    // A rollback write needs the image-rollback confirmation; the flag is
    // valid only on a rollback write.
    expect(() => parseSlackMigrationArgs(["--rollback", "--apply"])).toThrow(
      SlackMigrationUsageError,
    );
    for (const argv of [
      ["--confirm-image-rollback"],
      ["--rollback", "--confirm-image-rollback"],
      ["--apply", "--confirm-image-rollback"],
    ]) {
      expect(() => parseSlackMigrationArgs(argv)).toThrow(
        SlackMigrationUsageError,
      );
    }
    expect(() => parseSlackMigrationArgs(["--verify", "--rollback"])).toThrow(
      SlackMigrationUsageError,
    );
  });
});

describe("planSlackMigration", () => {
  const plan = planSlackMigration({
    bundle: map({
      "agent-new": { SLACK_BOT_TOKEN: "b1", SLACK_APP_TOKEN: "a1" },
      "agent-half": { SLACK_BOT_TOKEN: "b2", SLACK_APP_TOKEN: "a2" },
      "agent-newer": { SLACK_BOT_TOKEN: "b3-old" },
      "agent-empty": { SLACK_BOT_TOKEN: "" },
    }),
    record: map({
      "agent-half": { SLACK_BOT_TOKEN: "b2" },
      "agent-newer": { SLACK_BOT_TOKEN: "b3-new" },
      "agent-record-only": { SLACK_APP_TOKEN: "a4" },
    }),
    undecryptable: [],
  });

  it("copies only bundle tokens the record lacks", () => {
    expect(Object.fromEntries(plan.toCopy)).toEqual({
      "agent-new": { SLACK_BOT_TOKEN: "b1", SLACK_APP_TOKEN: "a1" },
      "agent-half": { SLACK_APP_TOKEN: "a2" },
    });
  });

  it("counts matching tokens and never overwrites a differing (newer) record value", () => {
    expect(plan.same).toBe(1);
    expect(plan.differs).toEqual(["agent-newer"]);
    expect(plan.toCopy.has("agent-newer")).toBe(false);
  });

  it("restores every record row on rollback", () => {
    expect([...plan.toRestore.keys()].sort()).toEqual([
      "agent-half",
      "agent-newer",
      "agent-record-only",
    ]);
  });
});

function report(over: Partial<SlackMigrationReport>): SlackMigrationReport {
  return {
    mode: "dry-run",
    write: false,
    plan: {
      toCopy: map({ "agent-a": { SLACK_BOT_TOKEN: "xoxb-hidden-value" } }),
      same: 2,
      differs: ["agent-b"],
      toRestore: map({ "agent-c": { SLACK_APP_TOKEN: "xapp-hidden-value" } }),
    },
    undecryptable: [],
    written: 0,
    failedAgents: [],
    ...over,
  };
}

describe("formatSlackMigrationReport and the exit code", () => {
  it("prints counts and agent ids, never a value", () => {
    for (const r of [
      report({}),
      report({ mode: "apply", write: true, written: 1 }),
      report({ mode: "verify" }),
      report({ mode: "rollback" }),
      report({ mode: "rollback", write: true, written: 1 }),
      report({ failedAgents: ["agent-a"], undecryptable: ["agent-d"] }),
    ]) {
      const text = formatSlackMigrationReport(r);
      expect(text).not.toContain("hidden-value");
      expect(text).toMatch(/agent-/);
    }
    expect(formatSlackMigrationReport(report({}))).toContain(
      "to copy: 1 token(s) for 1 agent(s): agent-a",
    );
    expect(formatSlackMigrationReport(report({ mode: "rollback" }))).toContain(
      "to restore: 1 token(s) for 1 agent(s): agent-c",
    );
  });

  it("verify fails while tokens are missing; failures and unreadable rows always fail", () => {
    expect(slackMigrationExitCode(report({}))).toBe(0);
    expect(slackMigrationExitCode(report({ mode: "verify" }))).toBe(1);
    expect(
      slackMigrationExitCode(
        report({
          mode: "verify",
          plan: { ...report({}).plan, toCopy: new Map() },
        }),
      ),
    ).toBe(0);
    expect(slackMigrationExitCode(report({ failedAgents: ["agent-a"] }))).toBe(
      1,
    );
    expect(slackMigrationExitCode(report({ undecryptable: ["agent-a"] }))).toBe(
      1,
    );
  });
});

describe("runSlackMigrationCli (no database)", () => {
  it("prints usage for --help", async () => {
    const out: string[] = [];
    expect(
      await runSlackMigrationCli(["--help"], { stdout: (l) => out.push(l) }),
    ).toBe(0);
    expect(out.join("\n")).toContain(
      "--rollback --apply --confirm-image-rollback",
    );
    expect(out.join("\n")).toContain("Rollback order");
  });

  it("refuses --rollback --apply without the image-rollback confirmation, before touching the database", async () => {
    const errs: string[] = [];
    const db = new Proxy(
      {},
      {
        get() {
          throw new Error("database must not be used");
        },
      },
    ) as never;
    expect(
      await runSlackMigrationCli(["--rollback", "--apply"], {
        db,
        keyHex: "a".repeat(64),
        stderr: (l) => errs.push(l),
      }),
    ).toBe(2);
    expect(errs.join("\n")).toContain("--confirm-image-rollback");
  });

  it("refuses a write without a valid key, before touching the database", async () => {
    const errs: string[] = [];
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
      ["--rollback", "--apply", "--confirm-image-rollback"],
    ]) {
      expect(
        await runSlackMigrationCli(argv, {
          db,
          keyHex: undefined,
          stderr: (l) => errs.push(l),
        }),
      ).toBe(2);
    }
    expect(errs.join("\n")).toContain("REFUSED");
  });

  it("is a usage error (2) for an unknown option", async () => {
    const errs: string[] = [];
    expect(
      await runSlackMigrationCli(["--bogus"], { stderr: (l) => errs.push(l) }),
    ).toBe(2);
  });
});

describe("migration tool in the admin image", () => {
  it("the image build loads its --help", () => {
    const dockerfile = readFileSync(
      join(import.meta.dir, "..", "Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(
      "RUN bun admin/src/migrate-slack-runtime-credentials.ts --help > /dev/null",
    );
  });
});

describe("voice migration CLI", () => {
  it("prints its own usage for --help", async () => {
    const out: string[] = [];
    expect(
      await runVoiceMigrationCli(["--help"], { stdout: (l) => out.push(l) }),
    ).toBe(0);
    expect(out.join("\n")).toContain("GROQ_API_KEY");
    expect(out.join("\n")).toContain("--rollback --apply");
    expect(out.join("\n")).toContain("--clear-bundle --apply");
  });

  it("the image build loads its --help", () => {
    const dockerfile = readFileSync(
      join(import.meta.dir, "..", "Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(
      "RUN bun admin/src/migrate-voice-runtime-credentials.ts --help > /dev/null",
    );
  });
});
