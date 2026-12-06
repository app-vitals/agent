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

  test("flags exports with return types, type parameters and function expressions", () => {
    const hits = lint(
      "shapes.ts",
      [
        "export function a(o: { x: number }): number { return o.x; }",
        "export function b<T>(o: { x: T }) { return o; }",
        "export async function c<T>(o: { x: T }): Promise<T> { return o.x; }",
        "export const d = (o: { x: number }): number => o.x;",
        "export const e = async <T,>(o: { x: T }): Promise<T> => o.x;",
        "export const f = function (o: { x: number }) { return o; };",
        "export const g = async function (o: { x: number }): Promise<number> { return o.x; };",
      ].join("\n"),
    );
    expect(hits).toHaveLength(7);
  });

  test("flags default-exported functions", () => {
    expect(
      lint(
        "default-fn.ts",
        "export default function (o: { x: number }): number { return o.x; }",
      ),
    ).toHaveLength(1);
    expect(
      lint("default-arrow.ts", "export default (o: { x: number }) => o;"),
    ).toHaveLength(1);
  });

  test("flags every inline-typed parameter", () => {
    const hits = lint(
      "multi.ts",
      "export function a(o: { x: number }, p: { y: number }) { return [o, p]; }",
    );
    expect(hits).toHaveLength(2);
  });

  test("ignores object types nested inside other types", () => {
    const hits = lint(
      "nested.ts",
      [
        "export function a(o: Array<{ x: number }>) { return o; }",
        "export const b = (o: Promise<{ x: number }>) => o;",
        "export function c(cb: (o: { x: number }) => void) { return cb; }",
      ].join("\n"),
    );
    expect(hits).toHaveLength(0);
  });

  test("ignores functions nested inside exported functions", () => {
    const hits = lint(
      "inner.ts",
      [
        "export interface Opts { x: number }",
        "export function a(o: Opts) { const f = (p: { x: number }) => p; return f(o); }",
      ].join("\n"),
    );
    expect(hits).toHaveLength(0);
  });

  test("ignores internal functions", () => {
    const hits = lint(
      "internal.ts",
      [
        "function a(opts: { x: number }) { return opts; }",
        "const b = (opts: { x: number }) => opts;",
        "function c<T>(opts: { x: T }): T { return opts.x; }",
        "export { a, b, c };",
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

  test("flags inline object types on exported interface properties", () => {
    const hits = lint(
      "iface-props.ts",
      [
        "export interface A { a: { x: number }; b?: { y: string }; c: number }",
        "export interface B extends A { readonly d: { z: boolean } }",
      ].join("\n"),
    );
    expect(hits).toHaveLength(3);
  });

  test("flags inline object types on exported type alias properties", () => {
    const hits = lint(
      "alias-props.ts",
      [
        "export type A = { a: { x: number }; b: string };",
        "export type B = { c?: { y: number } };",
      ].join("\n"),
    );
    expect(hits).toHaveLength(2);
  });

  test("ignores named property types", () => {
    const hits = lint(
      "named-props.ts",
      [
        "export interface Inner { x: number }",
        "export interface A { a: Inner; b: Inner[]; c: Inner | null }",
        "export type B = { a: Inner };",
      ].join("\n"),
    );
    expect(hits).toHaveLength(0);
  });

  test("ignores non-exported types with inline property types", () => {
    const hits = lint(
      "internal-props.ts",
      [
        "interface A { a: { x: number } }",
        "type B = { a: { x: number } };",
        "export type { A, B };",
      ].join("\n"),
    );
    expect(hits).toHaveLength(0);
  });

  test("ignores object types nested in other property types", () => {
    const hits = lint(
      "nested-props.ts",
      [
        "export interface A {",
        "  a: Array<{ x: number }>;",
        "  b: { x: number }[];",
        "  c: (o: { x: number }) => void;",
        "  d: { x: number } | null;",
        "  e: Promise<{ x: number }>;",
        "  f: Record<string, { x: number }>;",
        "}",
        "export type B = { a: Array<{ x: number }>; b: ({ x: number } | undefined) };",
      ].join("\n"),
    );
    expect(hits).toHaveLength(0);
  });

  test("ignores top-level exported object type aliases without inline properties", () => {
    const hits = lint(
      "alias-plain.ts",
      "export type A = { a: number; b: string };",
    );
    expect(hits).toHaveLength(0);
  });
});
