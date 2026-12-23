/**
 * admin/src/audit-events.ts
 * AuditEventReader: filtered, newest-first, cursor-paginated reads of
 * AdminAuditEvent. Read-only; never writes an audit event itself.
 *
 * Order is (createdAt desc, id desc). The cursor is an opaque base64url
 * token carrying the last row's (createdAt, id); the next page is every row
 * strictly after it in that order, so pages stay stable while new events
 * arrive at the head.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import { BadRequestError } from "./errors.ts";

export const AUDIT_EVENTS_DEFAULT_LIMIT: number = 50;
export const AUDIT_EVENTS_MAX_LIMIT: number = 200;

export interface AuditEventRecord {
  id: string;
  createdAt: Date;
  actorKind: string;
  actorName: string;
  actorEmail: string | null;
  actorScope: string;
  action: string;
  targetType: string;
  targetId: string | null;
  agentId: string | null;
  accountId: string | null;
  outcome: string;
  statusCode: number;
  ip: string;
  forwardedFor: string | null;
  userAgent: string;
  requestId: string;
  detail: unknown;
}

export interface ListAuditEventsOptions {
  agentId?: string;
  accountId?: string;
  actorName?: string;
  action?: string;
  outcome?: string;
  /** Inclusive lower bound on createdAt. */
  from?: Date;
  /** Exclusive upper bound on createdAt. */
  to?: Date;
  /** Page size; clamped to [1, AUDIT_EVENTS_MAX_LIMIT]. */
  limit?: number;
  cursor?: string;
}

export interface AuditEventPage {
  events: AuditEventRecord[];
  nextCursor: string | null;
}

export interface AuditEventsPrisma {
  adminAuditEvent: Pick<PrismaClient["adminAuditEvent"], "findMany">;
}

export function encodeAuditCursor(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ t: createdAt.toISOString(), i: id }),
  ).toString("base64url");
}

function decodeAuditCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString());
    const createdAt = new Date(parsed?.t);
    if (
      typeof parsed?.i === "string" &&
      parsed.i.length > 0 &&
      !Number.isNaN(createdAt.getTime())
    ) {
      return { createdAt, id: parsed.i };
    }
  } catch {
    // fall through
  }
  throw new BadRequestError("invalid cursor");
}

export class AuditEventReader {
  constructor(private readonly prisma: AuditEventsPrisma) {}

  async list(opts: ListAuditEventsOptions = {}): Promise<AuditEventPage> {
    const limit = Math.min(
      Math.max(Math.trunc(opts.limit ?? AUDIT_EVENTS_DEFAULT_LIMIT), 1),
      AUDIT_EVENTS_MAX_LIMIT,
    );
    const and: Array<Record<string, unknown>> = [];
    if (opts.agentId) and.push({ agentId: opts.agentId });
    if (opts.accountId) and.push({ accountId: opts.accountId });
    if (opts.actorName) and.push({ actorName: opts.actorName });
    if (opts.action) and.push({ action: opts.action });
    if (opts.outcome) and.push({ outcome: opts.outcome });
    if (opts.from) and.push({ createdAt: { gte: opts.from } });
    if (opts.to) and.push({ createdAt: { lt: opts.to } });
    if (opts.cursor) {
      const c = decodeAuditCursor(opts.cursor);
      and.push({
        OR: [
          { createdAt: { lt: c.createdAt } },
          { createdAt: c.createdAt, id: { lt: c.id } },
        ],
      });
    }
    const rows = (await this.prisma.adminAuditEvent.findMany({
      where: and.length > 0 ? { AND: and } : {},
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    })) as AuditEventRecord[];
    const events = rows.slice(0, limit);
    const last = events[events.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? encodeAuditCursor(last.createdAt, last.id)
        : null;
    return { events, nextCursor };
  }
}
