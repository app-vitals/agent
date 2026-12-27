/**
 * admin/src/migrate-github-pat-runtime-credential.unit.test.ts
 * Argument parsing, planning and output of the one-shot GitHub PAT migration.
 */

import { describe, expect, it } from "bun:test";
import {
  formatGitHubPatMigrationReport,
  type GitHubPatAgentState,
  GitHubPatMigrationUsageError,
  gitHubPatMigrationExitCode,
  parseGitHubPatMigrationArgs,
  planGitHubPatMigration,
  runGitHubPatMigrationCli,
} from "./migrate-github-pat-runtime-credential.ts";

const PAT = "ghp-fake-widget-value";
const OTHER = "ghp-fake-gadget-value";

const agent = (
  agentId: string,
  over: Partial<GitHubPatAgentState> = {},
): GitHubPatAgentState => ({
  agentId,
  envPat: PAT,
  recordPat: null,
  blockers: [],
  ...over,
});

describe("parseGitHubPatMigrationArgs", () => {
  const mode = (...argv: string[]) => {
    const a = parseGitHubPatMigrationArgs(argv);
    return [a.mode, a.write];
  };

  it("is a dry run by default", () => {
    expect(mode()).toEqual(["dry-run", false]);
  });

  it("reads each mode; destructive ones write only with --apply", () => {
    expect(mode("--apply")).toEqual(["apply", true]);
    expect(mode("--verify")).toEqual(["verify", false]);
    expect(mode("--delete-env")).toEqual(["delete-env", false]);
    expect(mode("--delete-env", "--apply")).toEqual(["delete-env", true]);
    expect(mode("--rollback")).toEqual(["rollback", false]);
    expect(mode("--rollback", "--apply")).toEqual(["rollback", true]);
  });

  it("selects one agent", () => {
    expect(parseGitHubPatMigrationArgs(["--agent", "a1"]).agentId).toBe("a1");
  });

  it("refuses conflicting or unknown options without echoing them", () => {
    for (const argv of [
      ["--verify", "--apply"],
      ["--delete-env", "--rollback"],
      ["--verify", "--delete-env"],
      ["--runtime-reads-record", "--agent", "a1"],
      ["--delete-env", "--runtime-reads-record"],
      ["--agent", ""],
      [PAT],
      [`--${PAT}`],
    ]) {
      let caught: unknown;
      try {
        parseGitHubPatMigrationArgs(argv);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GitHubPatMigrationUsageError);
      expect((caught as Error).message).not.toContain(PAT);
    }
  });
});

describe("planGitHubPatMigration", () => {
  const plan = (states: GitHubPatAgentState[], runtimeReadsRecord = false) =>
    planGitHubPatMigration(states, { runtimeReadsRecord });

  it("sorts agents by what their two stores hold", () => {
    const p = plan([
      agent("copy"),
      agent("same", { recordPat: PAT }),
      agent("differs", { recordPat: OTHER }),
      agent("record", { envPat: null, recordPat: PAT }),
    ]);
    expect(p.toCopy).toEqual(["copy"]);
    expect(p.inRecord).toEqual(["same"]);
    expect(p.differs).toEqual(["differs"]);
    expect(p.recordOnly).toEqual(["record"]);
    expect(p.toDelete).toEqual(["same"]);
    expect(p.toRestore).toEqual(["differs", "record", "same"]);
  });

  it("refuses an agent without a brokered gh or git route", () => {
    const blockers: GitHubPatAgentState["blockers"] = [
      "no_brokered_github_route",
    ];
    const p = plan(
      [agent("a", { blockers }), agent("b", { blockers, recordPat: PAT })],
      true,
    );
    expect(p.refused).toEqual(["a", "b"]);
    expect(p.toCopy).toEqual([]);
    expect(p.toDelete).toEqual([]);
  });

  it("copies but keeps the env copy while the runtime version is unconfirmed", () => {
    const blockers: GitHubPatAgentState["blockers"] = [
      "runtime_version_unconfirmed",
    ];
    const states = [
      agent("new", { blockers }),
      agent("done", { blockers, recordPat: PAT }),
    ];
    expect(plan(states).toCopy).toEqual(["new"]);
    expect(plan(states).toDelete).toEqual([]);
    expect(plan(states).keptEnv).toEqual(["done"]);
    expect(plan(states, true).toDelete).toEqual(["done"]);
    expect(plan(states, true).keptEnv).toEqual([]);
  });

  it("never deletes the env copy of a runtime too old to read the record", () => {
    const p = plan(
      [agent("old", { blockers: ["runtime_too_old"], recordPat: PAT })],
      true,
    );
    expect(p.toDelete).toEqual([]);
    expect(p.keptEnv).toEqual(["old"]);
  });
});

describe("report", () => {
  const states = [
    agent("copy"),
    agent("same", { recordPat: PAT }),
    agent("differs", { recordPat: OTHER }),
    agent("unrouted", { blockers: ["no_brokered_github_route"] }),
    agent("record", { envPat: null, recordPat: OTHER }),
  ];
  const report = (mode: "dry-run" | "verify", list = states) => ({
    mode,
    write: false,
    plan: planGitHubPatMigration(list, { runtimeReadsRecord: false }),
    undecryptable: [],
    written: [],
    failedAgents: [],
  });

  it("names agents and counts, never a value", () => {
    for (const mode of ["dry-run", "verify"] as const) {
      const text = formatGitHubPatMigrationReport(report(mode));
      expect(text).toContain("unrouted");
      expect(text).toContain("differs");
      expect(text).not.toContain(PAT);
      expect(text).not.toContain(OTHER);
    }
  });

  it("verify fails while an env value is not in the record", () => {
    expect(gitHubPatMigrationExitCode(report("dry-run"))).toBe(0);
    expect(gitHubPatMigrationExitCode(report("verify"))).toBe(1);
    expect(
      gitHubPatMigrationExitCode(
        report("verify", [agent("same", { recordPat: PAT })]),
      ),
    ).toBe(0);
  });
});

describe("runGitHubPatMigrationCli", () => {
  const run = async (argv: string[], deps: Record<string, unknown> = {}) => {
    const out: string[] = [];
    const code = await runGitHubPatMigrationCli(argv, {
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(l),
      keyHex: "0".repeat(63).concat("1"),
      ...deps,
    });
    return { code, text: out.join("\n") };
  };

  it("prints usage for --help", async () => {
    const { code, text } = await run(["--help"]);
    expect(code).toBe(0);
    expect(text).toContain("--delete-env");
    expect(text).toContain("--rollback");
  });

  it("refuses a write without a valid encryption key", async () => {
    const { code, text } = await run(["--apply"], { keyHex: "nope" });
    expect(code).toBe(2);
    expect(text).toContain("SHIPWRIGHT_ENCRYPTION_KEY");
    expect(text).not.toContain("nope");
  });

  it("never prints the message of an unexpected error", async () => {
    const db = {
      agentEnv: {
        findMany: async () => {
          throw new Error(`driver echoed ${PAT}`);
        },
      },
      agentRuntimeCredential: { findMany: async () => [] },
    };
    const { code, text } = await run([], { db });
    expect(code).toBe(3);
    expect(text).not.toContain(PAT);
  });
});
