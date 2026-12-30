import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(read(".github/workflows/ci.yml")) as any;
const job = wf.jobs["npm-route-real-cli"];
const run: string = job.steps.at(-1).run;

describe("ci npm route job", () => {
  test("runs the test with the image's npm and a pinned npm 11", () => {
    expect(job.strategy.matrix.npm).toEqual([
      "image",
      expect.stringMatching(/^11\.\d+\.\d+$/),
    ]);
    expect(run).toContain("runtime/npm-agent-config.integration.test.ts");
    expect(run).toContain("export NPM_TEST_CLI=");
    expect(run).toContain('export NPM_TEST_VERSION="$version"');
  });

  test("reads exactly one version from runtime/Dockerfile", () => {
    const command = /version="\$\((sed .* runtime\/Dockerfile)\)"/.exec(run);
    const { stdout } = Bun.spawnSync(["sh", "-c", command?.[1] ?? "false"], {
      cwd: root,
    });
    expect(stdout.toString()).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});
