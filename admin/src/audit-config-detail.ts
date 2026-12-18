/**
 * admin/src/audit-config-detail.ts
 * Staging helpers for the configuration audit actions (plugins, marketplaces,
 * tools, MCP servers, crons, templates). Detail carries field NAMES, record
 * names and ids, and before/after only for allowlisted scalars. Never a
 * marketplace source, prompt, credential, header, client secret or token: the
 * helpers take names and flags, and callers pass values only so their presence
 * is known.
 */

import type { Context } from "hono";
import type { AuditChangedPair, AuditDetail } from "./audit-detail.ts";
import {
  type AuditTargetOverride,
  auditDetail,
  auditTarget,
} from "./audit-middleware.ts";

/** Names of the fields of `input` that are present (not undefined). */
export function presentKeys(input: object | null | undefined): string[] {
  if (!input) return [];
  return Object.entries(input)
    .filter(([, v]) => v !== undefined)
    .map(([k]) => k);
}

/** Before/after pair for one allowlisted scalar, or undefined when equal or unknown. */
export function scalarChange(
  before: unknown,
  after: unknown,
): AuditChangedPair | undefined {
  const ok = (v: unknown): v is string | number | boolean | null =>
    v === null ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "boolean";
  if (!ok(before) || !ok(after) || before === after) return undefined;
  return { before, after };
}

/** `changes` for the named fields whose before and after scalars differ. */
export function changesFor(
  names: readonly string[],
  beforeRow: object | null | undefined,
  afterRow: object | null | undefined,
): Record<string, AuditChangedPair> | undefined {
  if (!beforeRow || !afterRow) return undefined;
  const before = beforeRow as Record<string, unknown>;
  const after = afterRow as Record<string, unknown>;
  const out: Record<string, AuditChangedPair> = {};
  for (const n of names) {
    const pair = scalarChange(before[n], after[n]);
    if (pair) out[n] = pair;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Names, ids and allowlisted scalars a config handler stages. */
export interface ConfigAuditDetail {
  keys?: string[];
  ids?: Array<string | undefined>;
  label?: string | null;
  changed?: Record<string, string | number | boolean | null>;
  changes?: Record<string, AuditChangedPair>;
  /** CFGUX-10.5: names of rotated shared credentials; never values. */
  rotated?: string[];
}

/** Stage detail (dropping empty fields) and optionally the target of a create. */
export function stageConfigAudit(
  c: Context,
  detail: ConfigAuditDetail,
  target?: AuditTargetOverride,
): void {
  const out: AuditDetail = {};
  if (detail.keys?.length) out.keys = detail.keys;
  const ids = (detail.ids ?? []).filter((i): i is string => !!i);
  if (ids.length) out.ids = ids;
  if (detail.label) out.label = detail.label;
  if (detail.changed && Object.keys(detail.changed).length > 0) {
    out.changed = detail.changed;
  }
  if (detail.changes && Object.keys(detail.changes).length > 0) {
    out.changes = detail.changes;
  }
  if (detail.rotated?.length) out.rotated = detail.rotated;
  if (Object.keys(out).length > 0) auditDetail(c, out);
  if (target) auditTarget(c, target);
}

/** Run a best-effort pre-read for a before/after; a failure yields undefined. */
export async function safeRead<T>(
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}
