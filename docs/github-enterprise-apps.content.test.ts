/**
 * docs/github-enterprise-apps.content.test.ts
 *
 * Content-layer test: docs/github-enterprise-apps.md must list every
 * capability id exported by admin/src/github-apps-capabilities.ts.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GITHUB_CAPABILITY_IDS } from "@app-vitals/agent-admin/github-apps-capabilities";

const DOC = readFileSync(
  join(import.meta.dir, "github-enterprise-apps.md"),
  "utf-8",
);

describe("docs/github-enterprise-apps.md", () => {
  it.each(Object.values(GITHUB_CAPABILITY_IDS))(
    "lists capability id %s",
    (id) => {
      expect(DOC).toContain(`\`${id}\``);
    },
  );

  it("names the three agent page tabs in the placement map", () => {
    for (const tab of ["General", "Access", "Configuration"]) {
      expect(DOC).toContain(`| ${tab} |`);
    }
  });
});
