import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

const ADMIN_DIR = join(import.meta.dir, "..");
/** Targets produced by `prisma generate`; never committed, so not checkable here. */
const GENERATED_PREFIXES = ["./prisma/client/"];

describe("admin package.json exports", () => {
  const exportsMap = pkg.exports as Record<string, string>;

  test("has no catch-all wildcard", () => {
    expect(Object.keys(exportsMap)).not.toContain("./*");
  });

  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (GENERATED_PREFIXES.some((p) => target.startsWith(p))) continue;
    test(`${subpath} -> ${target} exists`, () => {
      if (!target.includes("*")) {
        expect(existsSync(join(ADMIN_DIR, target))).toBe(true);
        return;
      }
      // Wildcard: the directory before the `*` must exist and hold a match.
      const [pre, post] = target.split("*") as [string, string];
      const slash = pre.lastIndexOf("/");
      const dir = join(ADMIN_DIR, pre.slice(0, slash));
      const prefix = pre.slice(slash + 1);
      expect(existsSync(dir)).toBe(true);
      const matches = readdirSync(dir).filter(
        (f) => f.startsWith(prefix) && f.endsWith(post),
      );
      expect(matches.length).toBeGreaterThan(0);
    });
  }
});
