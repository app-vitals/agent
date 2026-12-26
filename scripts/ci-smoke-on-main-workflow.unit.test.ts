import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const raw = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(raw) as any;

const mainPush = { event_name: "push", ref: "refs/heads/main" };
const pullRequest = { event_name: "pull_request", ref: "refs/pull/1/merge" };

// The expression uses only operators and member access that mean the same in
// JavaScript, so it can be evaluated as written.
function smokeRuns(
  result: string,
  github: typeof mainPush,
  cancelled = false,
): boolean {
  const evaluate = new Function(
    "cancelled",
    "needs",
    "github",
    `return (${wf.jobs.smoke.if});`,
  );
  return evaluate(() => cancelled, { integration: { result } }, github);
}

describe("ci smoke job after an integration failure", () => {
  test("needs integration and overrides the implicit success()", () => {
    expect(wf.jobs.smoke.needs).toBe("integration");
    expect(wf.jobs.smoke.if).toContain("!cancelled()");
  });

  test.each([
    ["success", "main push", true, mainPush],
    ["success", "pull request", true, pullRequest],
    ["failure", "main push", true, mainPush],
    ["failure", "pull request", false, pullRequest],
    ["skipped", "main push", false, mainPush],
    ["skipped", "pull request", false, pullRequest],
  ])("integration %s on a %s: runs = %p", (result, _, runs, github) => {
    expect(smokeRuns(result, github)).toBe(runs);
  });

  test("does not run in a cancelled workflow", () => {
    expect(smokeRuns("success", mainPush, true)).toBe(false);
  });

  test("CI gate still requires integration and smoke", () => {
    expect(wf.jobs["ci-gate"].needs).toContain("integration");
    expect(wf.jobs["ci-gate"].needs).toContain("smoke");
  });

  test("coverage publisher still waits for smoke", () => {
    expect(wf.jobs.coverage.needs).toContain("smoke");
  });
});
