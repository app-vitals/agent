import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const raw = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(raw) as any;
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
type Step = Record<string, any>;

describe("ci integration job", () => {
  const job = wf.jobs.integration;
  const steps: Step[] = job.steps;
  const runs = steps.map((s) => String(s.run ?? ""));

  test("runs the integration layer through test:integration:env with coverage flags", () => {
    const step = steps.find((s) =>
      String(s.run ?? "").includes("test:integration:env"),
    );
    expect(step).toBeDefined();
    expect(step?.run).toContain(
      "bun run test:integration:env --coverage --coverage-reporter=lcov --coverage-dir=coverage/integration",
    );
    expect(step?.env.DATABASE_URL).toBeString();
  });

  test("does not call test:integration directly", () => {
    for (const r of runs) expect(r).not.toMatch(/test:integration(?!:env)/);
  });

  test("database setup lives in the script, not the workflow", () => {
    for (const r of runs) {
      expect(r).not.toContain("prisma migrate");
      expect(r).not.toContain("createdb");
    }
    expect(job.env?.DATABASE_URL_SHIPWRIGHT_CHAT).toBeUndefined();
    expect(job.env?.DATABASE_URL_ADMIN_TEST).toBeUndefined();
  });
});
