/**
 * admin/src/agent-template-coverage-docs.unit.test.ts
 *
 * Unit test: every `excluded` entry in the template coverage manifest
 * appears in docs/admin-service-templates.md with its reason.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_TEMPLATE_COVERAGE } from "./agent-template-coverage.ts";

const doc = readFileSync(
  join(import.meta.dir, "../../docs/admin-service-templates.md"),
  "utf-8",
);

/** Excluded manifest entries whose name and reason are not on one doc row. */
export function undocumentedExclusions(markdown: string): string[] {
  return AGENT_TEMPLATE_COVERAGE.filter((e) => e.status === "excluded")
    .filter((e) =>
      markdown
        .split("\n")
        .every(
          (line) =>
            !(
              line.includes(`\`${e.name}\``) && line.includes(e.reason ?? "\0")
            ),
        ),
    )
    .map((e) => e.name);
}

describe("docs/admin-service-templates.md template coverage", () => {
  it("lists every excluded manifest entry with its reason", () => {
    expect(undocumentedExclusions(doc)).toEqual([]);
  });

  it("reports an exclusion that is missing from the doc", () => {
    expect(undocumentedExclusions("")).toContain("id");
  });
});
