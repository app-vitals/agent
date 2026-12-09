/**
 * admin/src/audit-membership-detail.ts
 * Stages audit detail for member and account changes: the member (email or
 * id), the role before and after, and allowlisted account field changes. The
 * detail guard (audit-detail.ts) is the second line of defence.
 */

import type { Context } from "hono";
import type { AuditChangedPair, AuditChangedScalar } from "./audit-detail.ts";
import { auditDetail, auditTarget } from "./audit-middleware.ts";

export interface AuditMemberChangeInput {
  /** Email or membership id of the member the event concerns. */
  member: string;
  /** Role held before; null when the member was not in the account. */
  before?: string | null;
  /** Role held after; null when the member was removed. */
  after?: string | null;
  /** Account id, for routes whose path carries none. */
  accountId?: string;
}

/** Stage the member and, when given, the role before and after; never throws. */
export function auditMemberChange(
  c: Context,
  input: AuditMemberChangeInput,
): void {
  try {
    auditTarget(c, {
      targetId: input.member,
      ...(input.accountId ? { accountId: input.accountId } : {}),
    });
    auditDetail(c, {
      member: input.member,
      ...(input.before !== undefined && input.after !== undefined
        ? { changes: { role: { before: input.before, after: input.after } } }
        : {}),
    });
  } catch {
    // never affect the handler
  }
}

/** Stage the account an event concerns when the route path has no id. */
export function auditAccountTarget(c: Context, accountId: string): void {
  try {
    auditTarget(c, { accountId, targetId: accountId });
  } catch {
    // never affect the handler
  }
}

/** Extra detail staged with an account change. */
export interface AuditAccountChangeExtra {
  /** Email of the member the change concerns (e.g. the owner of a new account). */
  member?: string;
}

/** Fields of an account row an audit diff reads. */
export type AuditAccountFields = object;

function scalar(v: unknown): AuditChangedScalar | undefined {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    return v;
  return undefined;
}

/**
 * Stage before and after for the named account fields that differ. A field
 * missing from `after` (not part of the change) is skipped.
 */
export function auditAccountChange(
  c: Context,
  before: AuditAccountFields | null | undefined,
  after: AuditAccountFields,
  fields: readonly string[],
  extra?: AuditAccountChangeExtra,
): void {
  try {
    const changes: Record<string, AuditChangedPair> = {};
    for (const f of fields) {
      const av = (after as Record<string, unknown>)[f];
      if (av === undefined) continue;
      const a = scalar(av);
      const b = before ? scalar((before as Record<string, unknown>)[f]) : null;
      if (a === undefined || b === undefined || a === b) continue;
      changes[f] = { before: b, after: a };
    }
    if (Object.keys(changes).length > 0 || extra?.member) {
      auditDetail(c, {
        ...(extra?.member ? { member: extra.member } : {}),
        ...(Object.keys(changes).length > 0 ? { changes } : {}),
      });
    }
  } catch {
    // never affect the handler
  }
}
