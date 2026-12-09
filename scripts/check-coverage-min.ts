#!/usr/bin/env bun
/**
 * scripts/check-coverage-min.ts
 *
 * All-layer line-coverage minimum. Merges the unit, integration and smoke lcov
 * reports by file and line (a line is covered when any layer hits it), then
 * fails when merged line coverage is below `minLinePct` in
 * .shipwright/coverage.json, or when any layer report is missing.
 *
 * Usage: bun scripts/check-coverage-min.ts [coverageDir] [configPath]
 *   coverageDir  holds <layer>/lcov.info for every layer (default: coverage)
 *   configPath   JSON with `minLinePct` (default: .shipwright/coverage.json)
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const LAYERS: readonly string[] = ["unit", "integration", "smoke"];

/** file -> line -> hit count. */
export type LineMap = Map<string, Map<number, number>>;

export function parseLcov(text: string): LineMap {
  const files: LineMap = new Map();
  let lines: Map<number, number> | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const file = line.slice(3);
      lines = files.get(file) ?? new Map();
      files.set(file, lines);
    } else if (line.startsWith("DA:") && lines) {
      const [n, hits] = line.slice(3).split(",");
      const num = Number(n);
      const count = Number(hits);
      if (Number.isFinite(num) && Number.isFinite(count)) {
        lines.set(num, Math.max(lines.get(num) ?? 0, count));
      }
    } else if (line === "end_of_record") {
      lines = undefined;
    }
  }
  return files;
}

export function mergeLcov(layers: LineMap[]): { found: number; hit: number } {
  const merged: LineMap = new Map();
  for (const layer of layers) {
    for (const [file, lines] of layer) {
      const into = merged.get(file) ?? new Map<number, number>();
      merged.set(file, into);
      for (const [n, c] of lines) into.set(n, Math.max(into.get(n) ?? 0, c));
    }
  }
  let found = 0;
  let hit = 0;
  for (const lines of merged.values()) {
    for (const c of lines.values()) {
      found++;
      if (c > 0) hit++;
    }
  }
  return { found, hit };
}

export interface CheckResult {
  ok: boolean;
  pct: number;
  found: number;
  hit: number;
  errors: string[];
}

export function checkCoverageMin(
  coverageDir: string,
  minLinePct: number,
): CheckResult {
  const errors: string[] = [];
  const maps: LineMap[] = [];
  for (const layer of LAYERS) {
    const path = join(coverageDir, layer, "lcov.info");
    if (!existsSync(path)) {
      errors.push(`missing ${layer} lcov report: ${path}`);
      continue;
    }
    maps.push(parseLcov(readFileSync(path, "utf8")));
  }
  const { found, hit } = mergeLcov(maps);
  const pct = found === 0 ? 0 : (hit / found) * 100;
  if (errors.length === 0 && found === 0)
    errors.push("no instrumented lines in any layer report");
  if (errors.length === 0 && pct < minLinePct) {
    errors.push(
      `merged line coverage ${pct.toFixed(2)}% is below the minimum ${minLinePct}%`,
    );
  }
  return { ok: errors.length === 0, pct, found, hit, errors };
}

if (import.meta.main) {
  const coverageDir = process.argv[2] ?? "coverage";
  const configPath = process.argv[3] ?? ".shipwright/coverage.json";
  const min = JSON.parse(readFileSync(configPath, "utf8")).minLinePct;
  if (typeof min !== "number") {
    console.error(`::error::${configPath} has no numeric minLinePct`);
    process.exit(1);
  }
  const r = checkCoverageMin(coverageDir, min);
  console.log(
    `merged line coverage: ${r.pct.toFixed(2)}% (${r.hit}/${r.found}), minimum ${min}%`,
  );
  for (const e of r.errors) console.error(`::error::${e}`);
  process.exit(r.ok ? 0 : 1);
}
