import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = Bun.YAML.parse(read(".github/workflows/image-scan.yml")) as any;
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
type Step = Record<string, any>;

describe("image scan workflow", () => {
  test("runs on a schedule and on manual dispatch", () => {
    expect(wf.on.schedule.length).toBe(1);
    expect(wf.on).toHaveProperty("workflow_dispatch");
  });

  test("scans every image the release workflow publishes", () => {
    const release = Bun.YAML.parse(
      read(".github/workflows/release.yml"),
    ) as any;
    const published = release.jobs["publish-image"].strategy.matrix.include
      .map((m: { image: string }) => `ghcr.io/app-vitals/${m.image}`)
      .sort();
    const scanned = (wf.jobs["image-scan"].env.IMAGES as string)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .sort();
    expect(scanned).toEqual(published);
  });

  test("uses least-privilege permissions and no new secrets or vars", () => {
    expect(wf.permissions).toEqual({ contents: "read", packages: "read" });
    const raw = read(".github/workflows/image-scan.yml");
    const refs = [...raw.matchAll(/\b(?:secrets|vars)\.(\w+)/g)].map(
      (m) => m[1],
    );
    expect(new Set(refs)).toEqual(new Set(["GITHUB_TOKEN"]));
  });

  test("pins Grype with a checksum and never fails on findings", () => {
    const env = wf.jobs["image-scan"].env;
    expect(env.GRYPE_SHA256).toMatch(/^[0-9a-f]{64}$/);
    const raw = read(".github/workflows/image-scan.yml");
    expect(raw).toContain("sha256sum -c");
    const runs = wf.jobs["image-scan"].steps
      .map((s: Step) => s.run ?? "")
      .join("\n");
    expect(runs).not.toContain("--fail-on");
  });

  test("uploads one report per image as image-scan-report, even on failure", () => {
    const upload = wf.jobs["image-scan"].steps.find(
      (s: Step) => s.name === "Upload reports",
    );
    expect(upload.if).toBe("always()");
    expect(upload.with.name).toBe("image-scan-report");
    expect(upload.with.path).toBe("image-scan-report/grype-*.json");
    expect(upload.uses).toMatch(/@[0-9a-f]{40}/);
  });
});
