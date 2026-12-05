import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const biome = resolve(import.meta.dir, "../node_modules/.bin/biome");
const plugin = resolve(import.meta.dir, "named-option-types.grit");
const dir = mkdtempSync(join(tmpdir(), "biome-named-options-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(
  join(dir, "biome.json"),
  JSON.stringify({
    linter: { rules: { recommended: false } },
    plugins: [plugin],
  }),
);

function lint(name: string, source: string): string[] {
  const file = join(dir, name);
  writeFileSync(file, source);
  const res = Bun.spawnSync(
    [biome, "lint", "--colors=off", "--max-diagnostics=50", file],
    { cwd: dir },
  );
  const out = res.stdout.toString() + res.stderr.toString();
  return out.split("\n").filter((l) => l.includes("plugin ━"));
}

describe("named-option-types plugin", () => {
  test("flags an inline object type on exported functions", () => {
    const hits = lint(
      "exported.ts",
      [
        "export function a(opts: { x: number }) { return opts; }",
        "export const b = (opts: { x: number }) => opts;",
        "export async function c(n: string, opts: { x: number }) { return [n, opts]; }",
      ].join("\n"),
    );
    expect(hits).toHaveLength(3);
  });

  test("ignores internal functions", () => {
    const hits = lint(
      "internal.ts",
      [
        "function a(opts: { x: number }) { return opts; }",
        "const b = (opts: { x: number }) => opts;",
        "export { a, b };",
      ].join("\n"),
    );
    expect(hits).toHaveLength(0);
  });

  test("ignores named parameter types", () => {
    const hits = lint(
      "named.ts",
      [
        "export interface Opts { x: number }",
        "export function a(opts: Opts) { return opts; }",
        "export const b = (opts: Opts) => opts;",
      ].join("\n"),
    );
    expect(hits).toHaveLength(0);
  });
});
