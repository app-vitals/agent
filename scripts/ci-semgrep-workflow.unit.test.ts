import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const raw = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(raw) as any;
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
type Step = Record<string, any>;

const step = (name: string): Step => {
  const found = wf.jobs.gates.steps.find((s: Step) => s.name === name);
  expect(found).toBeDefined();
  return found;
};

describe("Semgrep SAST CI wiring", () => {
  test("runs in the gates job, which the required CI gate needs", () => {
    expect(wf.jobs["ci-gate"].needs).toContain("gates");
    step("Install Semgrep");
    step("Semgrep SAST scan");
  });

  test("installs a pinned, hash-verified Semgrep", () => {
    const dir = join(root, ".github/tools/semgrep");
    expect(readFileSync(join(dir, "requirements.in"), "utf8").trim()).toBe(
      "semgrep==1.190.0",
    );
    const lock = readFileSync(join(dir, "requirements.txt"), "utf8");
    expect(lock).toContain("semgrep==1.190.0");
    expect(lock).toContain("--hash=sha256:");
    const { run } = step("Install Semgrep");
    expect(run).toContain("--require-hashes");
    expect(run).toContain("-r .github/tools/semgrep/requirements.txt");
  });

  test("scans with the public default ruleset", () => {
    const { run } = step("Semgrep SAST scan");
    const scans = run
      .split("\n")
      .filter((line: string) => line.includes('"$semgrep" scan'));
    expect(scans).toHaveLength(2);
    for (const line of scans) expect(line).toContain("--config p/default");
  });

  test("checks ignore comments in the SARIF report right after the scan", () => {
    const lines = step("Semgrep SAST scan")
      .run.split("\n")
      .map((line: string) => line.trim());
    const scan = lines.findIndex((l: string) => l.includes("--sarif-output="));
    expect(lines[scan + 1]).toBe(
      'bun scripts/check-semgrep-ignores.ts "$out/semgrep.sarif"',
    );
    const { steps } = wf.jobs.gates;
    const bun = steps.findIndex((s: Step) =>
      s.uses?.startsWith("oven-sh/setup-bun@"),
    );
    expect(bun).toBeGreaterThanOrEqual(0);
    expect(bun).toBeLessThan(steps.indexOf(step("Semgrep SAST scan")));
  });

  test("gates a PR only on high-severity findings it adds", () => {
    const { run, env } = step("Semgrep SAST scan");
    expect(env.PR_HEAD_SHA).toBe("${{ github.event.pull_request.head.sha }}");
    expect(run).toContain(`base="$(git rev-parse 'HEAD^1')"`);
    expect(run).toContain('--baseline-commit "$base"');
    expect(run).toContain('IN("ERROR", "HIGH", "CRITICAL")');
    expect(run).toContain("exit 1");
  });

  test("does not gate a push", () => {
    const { run } = step("Semgrep SAST scan");
    const [always, prOnly] = run.split('if [ -n "$PR_HEAD_SHA" ]; then');
    expect(prOnly).toBeDefined();
    expect(always).toContain("--sarif-output=");
    expect(always).not.toContain("--baseline-commit");
    expect(always).not.toContain("exit 1");
    expect(always).not.toContain("--error");
  });

  test("keeps expressions out of shell text", () => {
    expect(step("Install Semgrep").run).not.toContain("${{");
    expect(step("Semgrep SAST scan").run).not.toContain("${{");
  });

  test("uploads the SARIF report even when the scan fails", () => {
    const upload = step("Upload Semgrep SARIF");
    expect(step("Semgrep SAST scan").id).toBe("semgrep");
    expect(upload.if).toBe("always() && steps.semgrep.outcome != 'skipped'");
    expect(upload.uses).toStartWith("actions/upload-artifact@");
    expect(upload.with.name).toBe("semgrep-sarif");
    expect(upload.with.path).toBe("${{ runner.temp }}/semgrep/semgrep.sarif");
  });
});
