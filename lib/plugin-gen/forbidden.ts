/**
 * lib/plugin-gen/forbidden.ts
 *
 * Forbidden-string check with a ratchet baseline. Each target may list literal
 * strings that must not appear in its generated output. A baseline file records
 * known violations as `{path, string, count}`; the check fails when an output
 * has more occurrences than its baseline allows (a new violation) and when it
 * has fewer (a stale baseline entry), so the baseline can only shrink.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type ForbiddenConfig, PluginGenError } from "./engine.ts";

export interface ForbiddenProblem {
  kind: "forbidden" | "baseline-stale";
  /** The output file at fault, or the baseline file for a stale entry. */
  path: string;
  message: string;
}

interface Occurrence {
  line: number;
}

/** A rendered output file to scan. */
export interface ForbiddenInput {
  path: string;
  content: string;
}

interface BaselineEntry {
  path: string;
  string: string;
  count: number;
}

function loadBaseline(root: string, rel: string): BaselineEntry[] {
  const full = resolve(root, rel);
  if (!existsSync(full)) return [];
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(full, "utf8"));
  } catch (err) {
    throw new PluginGenError(`${rel}: invalid JSON: ${(err as Error).message}`);
  }
  const list = (data as { violations?: unknown } | null)?.violations;
  if (!Array.isArray(list)) {
    throw new PluginGenError(`${rel}: expected {"violations": [...]}`);
  }
  return list.map((raw, i) => {
    const e = raw as Partial<BaselineEntry> | null;
    if (
      typeof e?.path !== "string" ||
      typeof e.string !== "string" ||
      !Number.isInteger(e.count) ||
      (e.count as number) < 1
    ) {
      throw new PluginGenError(
        `${rel}: violations[${i}] needs string path, string string and integer count >= 1`,
      );
    }
    return { path: e.path, string: e.string, count: e.count as number };
  });
}

function occurrences(content: string, needle: string): Occurrence[] {
  const out: Occurrence[] = [];
  content.split("\n").forEach((text, i) => {
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at === -1) break;
      out.push({ line: i + 1 });
      from = at + needle.length;
    }
  });
  return out;
}

/**
 * Scans `files` (all generated for one target) against `config`. Returns one
 * problem per occurrence of a string that exceeds its baseline allowance, and
 * one per baseline entry that lists more occurrences than remain.
 */
export function checkForbidden(
  root: string,
  files: readonly ForbiddenInput[],
  config: ForbiddenConfig,
): ForbiddenProblem[] {
  const baseline = config.baseline ? loadBaseline(root, config.baseline) : [];
  const allowed = new Map<string, number>();
  for (const e of baseline) allowed.set(`${e.path}\0${e.string}`, e.count);
  const found = new Map<string, number>();
  const problems: ForbiddenProblem[] = [];

  for (const file of files) {
    for (const needle of config.strings) {
      const hits = occurrences(file.content, needle);
      if (hits.length === 0) continue;
      const key = `${file.path}\0${needle}`;
      found.set(key, hits.length);
      const limit = allowed.get(key) ?? 0;
      if (hits.length <= limit) continue;
      for (const hit of hits) {
        problems.push({
          kind: "forbidden",
          path: file.path,
          message: `${file.path}:${hit.line}: forbidden string "${needle}" (${hits.length} found, baseline allows ${limit})`,
        });
      }
    }
  }

  for (const e of baseline) {
    const actual = found.get(`${e.path}\0${e.string}`) ?? 0;
    if (actual < e.count) {
      problems.push({
        kind: "baseline-stale",
        path: config.baseline as string,
        message: `${config.baseline}: baseline lists ${e.count} of "${e.string}" in ${e.path} but ${actual} remain; lower or remove the entry (the baseline can only shrink)`,
      });
    }
  }
  return problems;
}
