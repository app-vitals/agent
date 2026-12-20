/**
 * lib/plugin-gen/provider-neutral.unit.test.ts
 *
 * The engine and its tests stay provider-neutral: no provider name appears in
 * any file under lib/plugin-gen except the per-provider target files in
 * targets/ (and their tests). This file is excluded because it holds the list.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const PROVIDER_NAMES = ["claude", "codex", "anthropic", "openai"];

const SELF = "provider-neutral.unit.test.ts";
/** Target definitions (and their tests) are where provider names belong. */
const EXCLUDED = /^targets\/(claude|codex)(\.[a-z]+)*\.ts$/;

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
}

describe("plugin-gen provider neutrality", () => {
  const files: string[] = [];
  walk(import.meta.dir, files);
  const scanned = files
    .map((f) =>
      relative(import.meta.dir, f)
        .split(sep)
        .join("/"),
    )
    .filter((f) => f !== SELF && !EXCLUDED.test(f));

  test("scans the engine sources", () => {
    expect(scanned).toContain("engine.ts");
    expect(scanned).toContain("generate.ts");
    expect(scanned).toContain("manifest.ts");
    expect(scanned).toContain("index.ts");
    expect(scanned).not.toContain("targets/claude.ts");
  });

  test("no engine file names a provider", () => {
    const hits: string[] = [];
    for (const rel of scanned) {
      const lines = readFileSync(join(import.meta.dir, rel), "utf8").split(
        "\n",
      );
      lines.forEach((line, i) => {
        for (const name of PROVIDER_NAMES) {
          if (line.toLowerCase().includes(name)) {
            hits.push(`${rel}:${i + 1}: ${name}`);
          }
        }
      });
    }
    expect(hits).toEqual([]);
  });
});
