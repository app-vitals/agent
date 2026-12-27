#!/usr/bin/env bun
/**
 * scripts/check-semgrep-ignores.ts
 *
 * Requires every Semgrep ignore comment that silences a finding to name the
 * rule and give a reason:
 *
 *   // nosemgrep: <rule-id> -- <reason>
 *
 * Semgrep's SARIF keeps ignored results, marked with an `inSource`
 * suppression. Only those are checked: the comment must sit on the line before
 * the match or on a line of the match. Fails closed on unreadable or malformed
 * input. Source lines are never printed.
 *
 * Usage: bun scripts/check-semgrep-ignores.ts <sarif> [repo-root]
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface IgnoreViolation {
  path: string;
  line: number;
  ruleId: string;
}

const EXPECTED_FORMAT: string = "nosemgrep: <rule-id> -- <reason>";

const COMMENT = /nosem(?:grep)?:\s*([^\s,]+(?:\s*,\s*[^\s,]+)*)\s+--(.*)$/i;
const COMMENT_CLOSER = /(?:\*\/\}?|-->)\s*$/;

function accepts(line: string, ruleId: string): boolean {
  const match = COMMENT.exec(line);
  if (!match) return false;
  const [, ids = "", reason = ""] = match;
  return (
    ids.split(",").some((id) => id.trim() === ruleId) &&
    reason.replace(COMMENT_CLOSER, "").trim() !== ""
  );
}

// biome-ignore lint/suspicious/noExplicitAny: SARIF is untyped input
function parseResults(text: string): any[] {
  try {
    // biome-ignore lint/suspicious/noExplicitAny: SARIF is untyped input
    const { runs } = JSON.parse(text) as any;
    if (Array.isArray(runs) && runs.every((r) => Array.isArray(r?.results))) {
      return runs.flatMap((r) => r.results);
    }
  } catch {
    // The parser message can quote the input, so it is not passed on.
  }
  throw new Error("malformed SARIF: expected a runs array with results");
}

/** Suppressed results whose ignore comment lacks the rule id or a reason. */
export function findIgnoreViolations(
  sarifText: string,
  readSource: (path: string) => string,
): IgnoreViolation[] {
  const violations: IgnoreViolation[] = [];
  for (const result of parseResults(sarifText)) {
    const suppressed = result?.suppressions?.some(
      (s: { kind?: string }) => s?.kind === "inSource",
    );
    if (!suppressed) continue;
    const location = result.locations?.[0]?.physicalLocation;
    const ruleId = result.ruleId;
    const path = location?.artifactLocation?.uri;
    const start = location?.region?.startLine;
    const end = location?.region?.endLine ?? start;
    if (
      typeof ruleId !== "string" ||
      typeof path !== "string" ||
      !Number.isInteger(start) ||
      !Number.isInteger(end)
    ) {
      throw new Error("malformed SARIF: suppressed result without a location");
    }
    let source: string;
    try {
      source = readSource(path);
    } catch {
      throw new Error(`cannot read source file ${path}`);
    }
    // Lines are 1-based: index start - 2 is the line before the match.
    const lines = source.split("\n").slice(Math.max(start - 2, 0), end);
    if (!lines.some((line) => accepts(line.trimEnd(), ruleId))) {
      violations.push({ path, line: start, ruleId });
    }
  }
  return violations;
}

if (import.meta.main) {
  const [sarifPath, root = "."] = process.argv.slice(2);
  if (!sarifPath) {
    console.error(
      "usage: bun scripts/check-semgrep-ignores.ts <sarif> [repo-root]",
    );
    process.exit(2);
  }
  let violations: IgnoreViolation[];
  try {
    violations = findIgnoreViolations(readFileSync(sarifPath, "utf8"), (path) =>
      readFileSync(resolve(root, path), "utf8"),
    );
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  if (violations.length > 0) {
    console.error(
      "::error::Semgrep ignore comments need a rule id and a reason",
    );
    for (const v of violations) {
      console.error(`${v.path}:${v.line} ${v.ruleId}`);
    }
    console.error(`expected, as a comment: ${EXPECTED_FORMAT}`);
    process.exit(1);
  }
  console.log("Semgrep ignore comments: ok");
}
