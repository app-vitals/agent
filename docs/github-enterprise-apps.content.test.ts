/**
 * docs/github-enterprise-apps.content.test.ts
 *
 * Content-layer test: docs/github-enterprise-apps.md must list every
 * capability id exported by admin/src/github-apps-capabilities.ts.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GITHUB_CAPABILITY_IDS } from "../admin/src/github-apps-capabilities.ts";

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

  it("names the Access & identity and Environment & repos tabs in the placement map", () => {
    for (const tab of ["Access & identity", "Environment & repos"]) {
      expect(DOC).toContain(`| ${tab} |`);
    }
  });

  it("does not claim GitHub installations on the Overview tab", () => {
    const row = DOC.split("\n").find((l) => l.startsWith("| Overview |"));
    expect(row ?? "").not.toMatch(/install|connect|Sync/i);
  });
});
