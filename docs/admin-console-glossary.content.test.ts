/**
 * docs/admin-console-glossary.content.test.ts
 *
 * Content-layer test for docs/admin-console-glossary.md: every anchor in
 * HELP_CATALOGUE must have an `<h4 id>` section in the doc. One-directional on
 * purpose: the doc carries extra sections (the badge-* terms, marketplaces)
 * that have no catalogue entry.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HELP_CATALOGUE } from "@app-vitals/agent-admin/admin-ui-help-catalogue";

const doc = readFileSync(
  join(import.meta.dir, "admin-console-glossary.md"),
  "utf-8",
);

/** Ids of every `<h4 id="...">` section in the markdown. */
export function h4Ids(markdown: string): Set<string> {
  return new Set(
    [...markdown.matchAll(/<h4\s+id="([^"]+)"/g)].map((m) => m[1] as string),
  );
}

/** Catalogue anchors with no matching section. */
export function missingAnchors(markdown: string, anchors: string[]): string[] {
  const ids = h4Ids(markdown);
  return anchors.filter((a) => !ids.has(a));
}

describe("docs/admin-console-glossary.md", () => {
  it("has an <h4 id> section for every HELP_CATALOGUE anchor", () => {
    const anchors = Object.values(HELP_CATALOGUE).map((e) => e.anchor);
    expect(missingAnchors(doc, anchors)).toEqual([]);
  });

  it("reports a catalogue anchor that has no section", () => {
    expect(missingAnchors(doc, ["no-such-anchor"])).toEqual(["no-such-anchor"]);
  });

  it("allows extra sections that have no catalogue entry", () => {
    const anchors = new Set(Object.values(HELP_CATALOGUE).map((e) => e.anchor));
    const extra = [...h4Ids(doc)].filter((id) => !anchors.has(id));
    expect(extra).toContain("badge-template");
    expect(missingAnchors(doc, [...anchors])).toEqual([]);
  });

  it("keeps all 36 platform sections", () => {
    expect(h4Ids(doc).size).toBe(36);
  });
});
