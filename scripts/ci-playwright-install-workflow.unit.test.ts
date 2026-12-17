import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const raw = read(".github/workflows/ci.yml");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(raw) as any;
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
type Step = Record<string, any>;

const SCRIPT = "scripts/ci-install-playwright.sh";

describe("ci playwright install workflow", () => {
  const steps: Step[] = Object.values(wf.jobs as Record<string, Step>)
    .flatMap((job) => (job.steps ?? []) as Step[])
    .filter((s) => typeof s.run === "string" && s.run.includes(SCRIPT));

  test("both Playwright install steps call the shared script", () => {
    expect(steps).toHaveLength(2);
    const runs = steps.map((s) => s.run.trim());
    // Root install: no directory argument.
    expect(runs).toContain(SCRIPT);
    // Admin install: runs from admin/ so the browser revision matches admin.
    expect(runs).toContain(`${SCRIPT} admin`);
  });

  test("ci.yml has no inline playwright install left", () => {
    expect(raw).not.toContain("playwright install");
  });

  test("the script is executable and strict-mode", () => {
    const script = read(SCRIPT);
    expect(script.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(script).toContain("set -euo pipefail");
    expect(statSync(join(root, SCRIPT)).mode & 0o111).not.toBe(0);
  });

  test("the script drops packages.microsoft.com apt sources and retries 3 times", () => {
    const script = read(SCRIPT);
    expect(script).toContain("packages\\.microsoft\\.com");
    expect(script).toContain("sudo rm -f");
    expect(script).toMatch(/MAX_ATTEMPTS=3\b/);
    expect(script).toContain(
      "bunx playwright install --with-deps chromium-headless-shell",
    );
  });
});
