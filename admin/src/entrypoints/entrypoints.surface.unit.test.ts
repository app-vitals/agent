import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXPECTED_SURFACE } from "./expected-surface.ts";

const EXPORT_LIST = /export\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"[^"]+";/g;

function exportedNames(entrypoint: string): string[] {
  const source = readFileSync(
    join(import.meta.dir, `${entrypoint}.ts`),
    "utf8",
  );
  const names: string[] = [];
  for (const match of source.matchAll(EXPORT_LIST)) {
    for (const part of (match[1] ?? "").split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.trim();
      if (name) names.push(name);
    }
  }
  return names.sort();
}

describe("admin entrypoint surface", () => {
  for (const [entrypoint, expected] of Object.entries(EXPECTED_SURFACE)) {
    test(`./${entrypoint} exports exactly the expected names`, () => {
      expect(exportedNames(entrypoint)).toEqual([...expected].sort());
    });
  }

  test("no export name is published by more than one entrypoint", () => {
    const all = Object.values(EXPECTED_SURFACE).flat();
    expect(all.filter((n, i) => all.indexOf(n) !== i)).toEqual([]);
  });

  test("package.json maps each entrypoint subpath", () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dir, "../../package.json"), "utf8"),
    );
    for (const entrypoint of Object.keys(EXPECTED_SURFACE)) {
      expect(pkg.exports[`./${entrypoint}`]).toBe(
        `./src/entrypoints/${entrypoint}.ts`,
      );
    }
  });

  test("package.json exports is exactly the curated list: no wildcard, no file-level subpath", () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dir, "../../package.json"), "utf8"),
    );
    expect(Object.keys(pkg.exports).sort()).toEqual(
      [
        ".",
        ...Object.keys(EXPECTED_SURFACE).map((e) => `./${e}`),
        "./prisma/client/*",
        "./prisma/schema/*",
        "./prisma/migrations/*",
        "./openapi.json",
        "./openapi.platform.json",
        "./prisma.config",
        "./package.json",
        "./brand-tokens.json",
        "./theme-tokens.json",
      ].sort(),
    );
    expect(pkg.exports["./*"]).toBeUndefined();
  });
});
