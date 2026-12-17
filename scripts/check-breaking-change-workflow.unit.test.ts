import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BREAK_CHECK_PACKAGE } from "./check-breaking-change-exports.ts";

const root = join(import.meta.dir, "..");
const raw = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(raw) as any;
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const gates: any[] = wf.jobs.gates.steps;
const step = gates.find((s) => s.name === "Breaking-change gate");

describe("breaking-change gate wiring", () => {
  test("is a step of the required gates job, which ci-gate needs", () => {
    expect(step).toBeDefined();
    expect(wf.jobs["ci-gate"].needs).toContain("gates");
    expect(step.run).toBe("bun run check:breaking-change");
  });
  test("receives secrets and SHAs only through env", () => {
    expect(step.env.SHIPWRIGHT_TASK_STORE_URL).toContain("secrets.");
    expect(step.env.SHIPWRIGHT_TASK_STORE_TOKEN).toContain("secrets.");
    expect(step.env.DOWNSTREAM_CONSUMERS_URL).toContain(
      "DOWNSTREAM_CONSUMERS_URL",
    );
    expect(step.env.DOWNSTREAM_CONSUMERS_KEY).toContain(
      "secrets.DOWNSTREAM_CONSUMERS_KEY",
    );
    expect(step.env.PR_NUMBER).toContain("pull_request.number");
    expect(step.env.PR_BASE_SHA).toContain("base.sha");
    expect(step.env.PR_HEAD_SHA).toContain("head.sha");
    expect(step.env.PR_TITLE).toBe("${{ github.event.pull_request.title }}");
    expect(step.env.PR_BODY).toBe("${{ github.event.pull_request.body }}");
    expect(step.run).not.toContain("${{");
  });
  test("has no override label and no `if` that bypasses it", () => {
    expect(step.if).toBeUndefined();
    expect(JSON.stringify(step)).not.toMatch(/label/i);
  });
  test("npm script and contract config exist", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.scripts["check:breaking-change"]).toBe(
      "bun scripts/check-breaking-change.ts",
    );
    const cfg = JSON.parse(
      readFileSync(join(root, ".shipwright/contract.json"), "utf8"),
    );
    expect(cfg.paths.length).toBeGreaterThan(0);
  });
  test("installs a pinned, checksum-verified oasdiff before the gate", () => {
    const i = gates.findIndex((s) => s.name === "Install oasdiff");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(gates.indexOf(step));
    const inst = gates[i];
    expect(inst.if).toBeUndefined();
    expect(inst.env.OASDIFF_VERSION).toBe("1.42.0");
    expect(inst.run).toContain(
      "oasdiff_$" + "{OASDIFF_VERSION}_linux_amd64.tar.gz",
    );
    expect(inst.run).toContain("checksums.txt");
    expect(inst.run).toContain("sha256sum --ignore-missing -c");
    expect(inst.run).not.toContain("${{");
  });
  test("installs squawk-cli at the pinned version before the gate", () => {
    const i = gates.findIndex((s) => s.name === "Install squawk");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(gates.indexOf(step));
    const inst = gates[i];
    expect(inst.if).toBeUndefined();
    expect(inst.run).toContain("bun install --frozen-lockfile");
    expect(inst.run).toContain(".github/tools/squawk");
    expect(inst.run).toContain("GITHUB_PATH");
    expect(inst.run).not.toContain("npm install");
    const pkg = JSON.parse(
      readFileSync(join(root, ".github/tools/squawk/package.json"), "utf8"),
    );
    expect(pkg.dependencies["squawk-cli"]).toBe("2.74.0");
    expect(inst.run).not.toContain("${{");
  });
  test("checkout has full history for merge-base", () => {
    expect(gates[0].with["fetch-depth"]).toBe(0);
  });
  test("contract config drops generated types but keeps the other paths", () => {
    const cfg = JSON.parse(
      readFileSync(join(root, ".shipwright/contract.json"), "utf8"),
    );
    expect(cfg.paths).not.toContain("lib/admin-types.ts");
    expect(cfg.paths).toEqual([
      "admin/prisma/schema",
      "admin/prisma/migrations",
      "admin/openapi.json",
      "admin/openapi.platform.json",
      "chat/openapi.json",
      "chat/prisma/schema.prisma",
      "chat/prisma/migrations",
      "lib",
      "runtime",
      "admin/src",
      "admin/package.json",
      "agent-types",
    ]);
  });
  test("installs an exactly pinned break-check, with Node >= 22.13, before the gate", () => {
    const i = gates.findIndex((s) => s.name === "Install break-check");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(gates.indexOf(step));
    const inst = gates[i];
    expect(inst.if).toBeUndefined();
    expect(inst.run).toContain(BREAK_CHECK_PACKAGE);
    expect(BREAK_CHECK_PACKAGE).toBe("@clerk/break-check@0.6.0");
    expect(inst.run).not.toContain("${{");
    const n = gates.findIndex((s) => s.name === "Set up Node for break-check");
    expect(n).toBeGreaterThanOrEqual(0);
    expect(n).toBeLessThan(i);
    expect(gates[n].uses).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/);
    expect(
      Number(String(gates[n].with["node-version"]).split(".")[0]),
    ).toBeGreaterThanOrEqual(22);
  });
  test("the gate writes a summary and uploads report.json and the log on success and failure", () => {
    expect(step.env.BREAKING_CHANGE_ARTIFACT_DIR).toContain("runner.temp");
    const up = gates.find(
      (s) => s.name === "Upload breaking-change gate report",
    );
    expect(up).toBeDefined();
    expect(gates.indexOf(up)).toBeGreaterThan(gates.indexOf(step));
    expect(up.if).toBe("always()");
    expect(up.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(up.with.path).toBe(step.env.BREAKING_CHANGE_ARTIFACT_DIR);
    expect(JSON.stringify(up)).not.toContain("secrets.");
    // The summary is written by the script from the always-set GITHUB_STEP_SUMMARY.
    const src = readFileSync(
      join(root, "scripts/check-breaking-change.ts"),
      "utf8",
    );
    expect(src).toContain("GITHUB_STEP_SUMMARY");
    expect(src).toContain("GATE_LOG_FILE");
  });
  test("no Anthropic key reaches the gate step", () => {
    expect(JSON.stringify(step.env)).not.toMatch(/ANTHROPIC|BREAK_CHECK/i);
  });
});
