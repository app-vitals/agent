/**
 * admin/src/audit-settings-diff.ts
 * Builds the audit `changes` detail (before and after) for an agent update.
 * Only non-secret settings are diffed; the repo list and the reviewer
 * allowlists are recorded as counts, never as entries. The detail guard
 * (audit-detail.ts) is the second line of defence.
 */

import type { Context } from "hono";
import type { AuditChangedPair, AuditDetail } from "./audit-detail.ts";
import { auditDetail } from "./audit-middleware.ts";

/** The fields of an agent row an audit diff reads; all optional. */
export interface AuditAgentSettings {
  selfHosted?: boolean;
  specialty?: string;
  restrictSlackToMembers?: boolean;
  autoPostReviews?: boolean;
  allowSelfReview?: boolean;
  minConfidence?: number;
  maxFindings?: number;
  cleanupMergedWorktrees?: boolean;
  cleanupAfterDays?: number;
  reviewOnRequest?: boolean;
  reviewRetentionDays?: number;
  publicRepoFetch?: boolean | null;
  repos?: string[];
  reviewAuthorAllowlist?: string[];
  patchAuthorAllowlist?: string[];
}

const SCALAR_FIELDS = [
  "selfHosted",
  "specialty",
  "restrictSlackToMembers",
  "autoPostReviews",
  "allowSelfReview",
  "minConfidence",
  "maxFindings",
  "cleanupMergedWorktrees",
  "cleanupAfterDays",
  "reviewOnRequest",
  "reviewRetentionDays",
  "publicRepoFetch",
] as const;

const COUNT_FIELDS = [
  ["repos", "repoCount"],
  ["reviewAuthorAllowlist", "reviewAuthorAllowlistCount"],
  ["patchAuthorAllowlist", "patchAuthorAllowlistCount"],
] as const;

/** Changed fields only, with before and after; undefined when nothing changed. */
export function diffAgentSettings(
  before: AuditAgentSettings | null | undefined,
  after: AuditAgentSettings | null | undefined,
): AuditDetail | undefined {
  if (!before || !after) return undefined;
  const changes: Record<string, AuditChangedPair> = {};
  for (const f of SCALAR_FIELDS) {
    const b = before[f];
    const a = after[f];
    if (b !== undefined && a !== undefined && b !== a) {
      changes[f] = { before: b, after: a };
    }
  }
  for (const [f, name] of COUNT_FIELDS) {
    const b = before[f]?.length;
    const a = after[f]?.length;
    if (b !== undefined && a !== undefined && b !== a) {
      changes[name] = { before: b, after: a };
    }
  }
  const keys: string[] = Object.keys(changes).filter(
    (k) => !COUNT_NAMES.has(k),
  );
  for (const [f] of COUNT_FIELDS) {
    const b = before[f];
    const a = after[f];
    if (b && a && !sameList(b, a)) keys.push(f);
  }
  if (Object.keys(changes).length === 0 && keys.length === 0) return undefined;
  return {
    ...(keys.length > 0 ? { keys } : {}),
    ...(Object.keys(changes).length > 0 ? { changes } : {}),
  };
}

const COUNT_NAMES = new Set<string>(COUNT_FIELDS.map(([, n]) => n));

/** Order-insensitive equality of two string lists. */
function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

/** Stage the diff on the pending audit event; never throws. */
export function auditSettingsChange(
  c: Context,
  before: AuditAgentSettings | null | undefined,
  after: AuditAgentSettings | null | undefined,
  extra?: AuditDetail,
): void {
  try {
    const diff = diffAgentSettings(before, after);
    if (diff || extra) {
      // The caller's own key list (e.g. the submitted body fields) wins.
      auditDetail(c, { ...(diff ?? {}), ...(extra ?? {}) });
    }
  } catch {
    // never affect the handler
  }
}

/** Read the pre-update row for a diff; a failure yields undefined. */
export async function readBeforeSettings(
  read: () => Promise<AuditAgentSettings | null | undefined>,
): Promise<AuditAgentSettings | undefined> {
  try {
    return (await read()) ?? undefined;
  } catch {
    return undefined;
  }
}
