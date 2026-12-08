/**
 * scripts/check-coverage-min.unit.test.ts
 *
 * Unit tests for check-coverage-min.ts: lcov merge by file and line, and the
 * minimum-line-coverage gate over a temporary coverage directory.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  checkCoverageMin,
  LAYERS,
  mergeLcov,
  parseLcov,
} from "./check-coverage-min.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "covmin-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeLayer(layer: string, lcov: string): void {
  mkdirSync(join(dir, layer), { recursive: true });
  writeFileSync(join(dir, layer, "lcov.info"), lcov);
}
function rec(file: string, lines: Array<[number, number]>): string {
  const da = lines.map(([n, h]) => `DA:${n},${h}`).join("\n");
  return `TN:\nSF:${file}\n${da}\nLF:${lines.length}\nLH:${lines.filter(([, h]) => h > 0).length}\nend_of_record\n`;
}

describe("parseLcov / mergeLcov", () => {
  test("parses DA records per file", () => {
    const m = parseLcov(
      rec("a.ts", [
        [1, 1],
        [2, 0],
      ]),
    );
    expect(m.get("a.ts")?.get(1)).toBe(1);
    expect(m.get("a.ts")?.get(2)).toBe(0);
  });

  test("a line counts covered when any layer hits it", () => {
    const merged = mergeLcov([
      parseLcov(
        rec("a.ts", [
          [1, 1],
          [2, 0],
          [3, 0],
        ]),
      ),
      parseLcov(
        rec("a.ts", [
          [1, 0],
          [2, 4],
          [3, 0],
        ]),
      ),
      parseLcov(rec("b.ts", [[1, 0]])),
    ]);
    expect(merged).toEqual({ found: 4, hit: 2 });
  });
});

describe("checkCoverageMin", () => {
  const all = () => {
    writeLayer(
      "unit",
      rec("a.ts", [
        [1, 1],
        [2, 0],
      ]),
    );
    writeLayer(
      "integration",
      rec("a.ts", [
        [1, 0],
        [2, 1],
      ]),
    );
    writeLayer(
      "smoke",
      rec("b.ts", [
        [1, 0],
        [2, 1],
      ]),
    );
  };

  test("passes at or above the minimum", () => {
    all();
    const r = checkCoverageMin(dir, 75);
    expect(r.ok).toBe(true);
    expect(r.pct).toBe(75);
  });

  test("fails below the minimum", () => {
    all();
    const r = checkCoverageMin(dir, 80);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("below");
  });

  test("fails when a layer report is missing", () => {
    writeLayer("unit", rec("a.ts", [[1, 1]]));
    const r = checkCoverageMin(dir, 0);
    expect(r.ok).toBe(false);
    for (const l of LAYERS.filter((l) => l !== "unit"))
      expect(r.errors.join()).toContain(l);
  });

  test("fails when there are no instrumented lines", () => {
    for (const l of LAYERS) writeLayer(l, "");
    expect(checkCoverageMin(dir, 0).ok).toBe(false);
  });
});
