/**
 * docs/security-policy.content.test.ts
 *
 * Content-layer test for the root SECURITY.md, which docs-links.content.test.ts
 * does not cover: the sections reviewers and scanners rely on must exist and
 * every relative link must resolve.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const POLICY = readFileSync(join(ROOT, "SECURITY.md"), "utf-8");

/** Body of one `## heading` section, or "" when the heading is absent. */
function section(heading: string): string {
  const body = POLICY.split(`\n## ${heading}\n`)[1] ?? "";
  return body.split("\n## ")[0] ?? "";
}

describe("SECURITY.md", () => {
  it.each(["Security model", "Not vulnerabilities"])(
    "has a %s section",
    (heading) => {
      expect(section(heading).trim()).not.toBe("");
    },
  );

  it("points non-vulnerabilities at the suppressions file", () => {
    expect(section("Not vulnerabilities")).toContain(
      ".shipwright/suppressions.yml",
    );
  });

  it("keeps broker policy bypasses in scope", () => {
    const entry =
      section("Not vulnerabilities")
        .split("\n")
        .find((line) => line.includes("brokered credential")) ?? "";
    expect(entry).toContain("policy allows");
    for (const control of [
      "repo scope",
      "read-only marketplace scope",
      "method and path rules",
      "org selection",
    ]) {
      expect(entry).toContain(control);
    }
  });

  it("keeps persisting injected instructions through cron jobs in scope", () => {
    const entry =
      section("Not vulnerabilities")
        .split("\n")
        .find((line) => line.includes("cron jobs")) ?? "";
    expect(entry).toContain("persist injected instructions is in scope");
  });

  it("has only resolvable relative links", () => {
    const missing = [...POLICY.matchAll(/\]\(([^)\s]+)\)/g)]
      .map((m) => m[1] ?? "")
      .filter((link) => !/^[a-z][a-z0-9+.-]*:/i.test(link))
      .filter((link) => !existsSync(join(ROOT, link.split("#")[0] ?? "")));
    expect(missing).toEqual([]);
  });
});
