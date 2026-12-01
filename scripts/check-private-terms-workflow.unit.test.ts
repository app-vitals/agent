import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const raw = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(raw) as any;
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
type Step = Record<string, any>;

describe("private-terms CI wiring", () => {
  test("reruns on PR edits and never uses pull_request_target", () => {
    expect(wf.on.pull_request.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "edited",
    ]);
    expect(raw).not.toContain("pull_request_target");
  });

  test("runs in the gates job, which the required CI gate needs, via env only", () => {
    expect(wf.jobs["ci-gate"].needs).toContain("gates");
    expect(wf.jobs["ci-gate"].name).toBe("CI");
    const step = wf.jobs.gates.steps.find(
      (s: Step) => s.name === "Check private terms",
    );
    expect(step).toBeDefined();
    expect(step.env.PRIVATE_TERMS).toBe("${{ secrets.PRIVATE_TERMS }}");
    expect(step.env.PR_TITLE).toBe("${{ github.event.pull_request.title }}");
    expect(step.run).toContain("bun run check:private-terms");
    expect(step.run).not.toContain("${{");
    expect(raw).not.toMatch(/set -x|xtrace/);
  });

  test("the gates job reads full history", () => {
    const checkout = wf.jobs.gates.steps.find((s: Step) =>
      String(s.uses).startsWith("actions/checkout"),
    );
    expect(checkout.with["fetch-depth"]).toBe(0);
  });

  test("CLAUDE.md carries the writing guidance and the script is wired", () => {
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toContain(
      "before pushing",
    );
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.scripts["check:private-terms"]).toBe(
      "bun scripts/check-private-terms.ts",
    );
  });
});
