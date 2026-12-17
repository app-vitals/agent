/**
 * admin/src/secret-crypto-report.unit.test.ts
 * Pure parts of the secret crypto report CLI: argument parsing, report
 * formatting and the exit code. No database.
 */

import { describe, expect, it } from "bun:test";
import {
  emptyCounts,
  formatSecretReport,
  parseSecretReportArgs,
  reportExitCode,
  runSecretCryptoReportCli,
  SECRET_REPORT_USAGE,
  type SecretCryptoReport,
  SecretReportUsageError,
} from "./secret-crypto-report.ts";

function report(
  over: Partial<SecretCryptoReport["stores"][number]["counts"]> = {},
  undecryptable: { rowId: string; agentId: string | null }[] = [],
): SecretCryptoReport {
  return {
    stores: [
      {
        model: "AgentEnv",
        column: "value",
        counts: { ...emptyCounts(), decryptable: 2, ...over },
        undecryptable,
      },
    ],
    applied: 0,
    failedBatches: [],
  };
}

describe("parseSecretReportArgs", () => {
  it("defaults to a dry run", () => {
    expect(parseSecretReportArgs([])).toEqual({ apply: false, help: false });
  });
  it("parses --apply and --help", () => {
    expect(parseSecretReportArgs(["--apply"]).apply).toBe(true);
    expect(parseSecretReportArgs(["--help"]).help).toBe(true);
    expect(parseSecretReportArgs(["-h"]).help).toBe(true);
  });
  it("rejects unknown options and positionals without echoing them", () => {
    for (const bad of [["--nope"], ["extra"], ["--apply=SECRETVALUE"]]) {
      try {
        parseSecretReportArgs(bad);
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(SecretReportUsageError);
        expect((e as Error).message).not.toContain("SECRETVALUE");
      }
    }
  });
});

describe("formatSecretReport", () => {
  it("prints counts per store and class", () => {
    const text = formatSecretReport(report({ plaintext: 3 }), { apply: false });
    expect(text).toContain("DRY RUN");
    expect(text).toContain(
      "AgentEnv.value: empty 0, decryptable 2, undecryptable 0, plaintext 3",
    );
    expect(text).toContain("ATTENTION");
  });
  it("lists undecryptable rows by row id and agent id only", () => {
    const text = formatSecretReport(
      report({ undecryptable: 1 }, [
        { rowId: "row-1", agentId: "agent-1" },
        { rowId: "row-2", agentId: null },
      ]),
      { apply: false },
    );
    expect(text).toContain("undecryptable row row-1, agent agent-1");
    expect(text).toContain("undecryptable row row-2, agent (none)");
  });
  it("says OK when clean and reports apply results", () => {
    const clean = formatSecretReport(report(), { apply: false });
    expect(clean).toContain("OK:");
    const applied = formatSecretReport(
      {
        ...report(),
        applied: 4,
        failedBatches: [
          { model: "AgentEnv", column: "value", labels: ["AgentEnv.value#a"] },
        ],
      },
      { apply: true },
    );
    expect(applied).toContain("re-encrypted: 4");
    expect(applied).toContain("FAILED batch");
    expect(applied).toContain("AgentEnv.value#a");
    expect(applied).toContain("ATTENTION");
  });
});

describe("reportExitCode", () => {
  it("is 0 only when nothing needs attention", () => {
    expect(reportExitCode(report())).toBe(0);
    expect(reportExitCode(report({ empty: 5 }))).toBe(0);
    expect(reportExitCode(report({ plaintext: 1 }))).toBe(1);
    expect(reportExitCode(report({ undecryptable: 1 }))).toBe(1);
    expect(
      reportExitCode({
        ...report(),
        failedBatches: [{ model: "m", column: "c", labels: [] }],
      }),
    ).toBe(1);
  });
});

describe("runSecretCryptoReportCli without a database", () => {
  it("prints help and exits 0", async () => {
    const lines: string[] = [];
    const code = await runSecretCryptoReportCli(["--help"], {
      stdout: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    expect(lines.join("\n")).toBe(SECRET_REPORT_USAGE);
  });
  it("refuses --apply without a valid key before touching a database", async () => {
    for (const keyHex of [undefined, "", "abc", "z".repeat(64)]) {
      const errs: string[] = [];
      const code = await runSecretCryptoReportCli(["--apply"], {
        keyHex,
        stderr: (l) => errs.push(l),
      });
      expect(code).toBe(2);
      expect(errs.join("\n")).toContain("REFUSED");
    }
  });
  it("exits 2 on a usage error", async () => {
    const errs: string[] = [];
    const code = await runSecretCryptoReportCli(["--bogus"], {
      stderr: (l) => errs.push(l),
    });
    expect(code).toBe(2);
  });
});
