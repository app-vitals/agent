/**
 * scripts/check-semgrep-ignores.unit.test.ts
 *
 * Unit tests for check-semgrep-ignores.ts: which suppressed SARIF results are
 * accepted, fail-closed input handling, and the CLI output.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { findIgnoreViolations } from "./check-semgrep-ignores.ts";

const RULE = "javascript.lang.security.example-rule";

function result(startLine: number, endLine?: number, suppressed = true) {
  return {
    ruleId: RULE,
    ...(suppressed ? { suppressions: [{ kind: "inSource" }] } : {}),
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: "src/a.ts" },
          region: { startLine, endLine },
        },
      },
    ],
  };
}
const sarif = (...results: unknown[]) =>
  JSON.stringify({ runs: [{ results }] });
const check = (source: string, start = 2, end?: number) =>
  findIgnoreViolations(sarif(result(start, end)), () => source);
const violation = [{ path: "src/a.ts", line: 2, ruleId: RULE }];

describe("findIgnoreViolations", () => {
  test.each([
    ["line before", `// nosemgrep: ${RULE} -- input is constant\ncall();`],
    ["same line", `x();\ncall(); // nosemgrep: ${RULE} -- input is constant`],
    ["nosem, any case", `// NoSem: ${RULE} -- input is constant\ncall();`],
    ["id list", `# nosemgrep: other.rule, ${RULE} -- fine here\ncall();`],
    ["block comment", `/* nosemgrep: ${RULE} -- fine here */\ncall();`],
  ])("accepts a rule id and reason: %s", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  test("accepts a comment on a later line of the match", () => {
    const source = `x();\ncall(\n  a, // nosemgrep: ${RULE} -- fine\n);`;
    expect(check(source, 2, 4)).toEqual([]);
  });

  test.each([
    ["bare", "// nosemgrep"],
    ["no reason", `// nosemgrep: ${RULE}`],
    ["empty reason", `// nosemgrep: ${RULE} --   `],
    ["empty block reason", `/* nosemgrep: ${RULE} -- */`],
    ["no space before --", `// nosemgrep: ${RULE}-- reason`],
    ["other rule", "// nosemgrep: other.rule -- reason"],
    ["short rule id", "// nosemgrep: example-rule -- reason"],
    ["no comment", "const a = 1;"],
  ])("rejects: %s", (_name, comment) => {
    expect(check(`${comment}\ncall();`)).toEqual(violation);
  });

  test("ignores a comment outside the match and the line before it", () => {
    const ok = `// nosemgrep: ${RULE} -- reason`;
    expect(check(`${ok}\nx();\ncall();`, 3)).toHaveLength(1);
    expect(check(`x();\ncall();\n${ok}`)).toEqual(violation);
  });

  test("skips results that are not suppressed in source", () => {
    const text = sarif(result(2, undefined, false));
    expect(findIgnoreViolations(text, () => "")).toEqual([]);
  });

  test.each([
    ["not JSON", "{"],
    ["no runs array", "{}"],
    ["null", "null"],
    ["no results array", '{"runs":[{}]}'],
    [
      "no location",
      sarif({ ruleId: RULE, suppressions: [{ kind: "inSource" }] }),
    ],
  ])("throws on malformed SARIF: %s", (_name, text) => {
    expect(() => findIgnoreViolations(text, () => "")).toThrow("SARIF");
  });

  test("throws when a source file cannot be read", () => {
    expect(() =>
      findIgnoreViolations(sarif(result(2)), () => {
        throw new Error("ENOENT");
      }),
    ).toThrow("src/a.ts");
  });
});

describe("CLI", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "semgrep-ignores-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = () =>
    Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "check-semgrep-ignores.ts"),
      join(dir, "s.sarif"),
      dir,
    ]);

  test("reports path, line, rule and format but no source", () => {
    writeFileSync(join(dir, "s.sarif"), sarif(result(1)).replace("src/", ""));
    writeFileSync(join(dir, "a.ts"), "secretCall(); // nosemgrep\n");
    const r = run();
    const out = `${r.stdout}${r.stderr}`;
    expect(r.exitCode).toBe(1);
    expect(out).toContain(`a.ts:1 ${RULE}`);
    expect(out).toContain("nosemgrep: <rule-id> -- <reason>");
    expect(out).not.toContain("secretCall");
  });

  test("passes a clean report", () => {
    writeFileSync(join(dir, "s.sarif"), sarif());
    expect(run().exitCode).toBe(0);
  });

  test("fails when the report is missing", () => {
    expect(run().exitCode).not.toBe(0);
  });
});
