/**
 * admin/src/audit-recorder.ts
 * AuditRecorder: records one AdminAuditEvent. Logs a structured JSON line
 * FIRST, then inserts best-effort. An insert failure is logged and reported
 * but never thrown to, nor allowed to alter, the caller's result; only the
 * error class and code are logged/reported, never the message. `detail`
 * passes through the guard in audit-detail.ts, so value-bearing input (env
 * values, token strings) reaches neither the log nor the row.
 */

import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import type { PrismaClient } from "../prisma/client/client.ts";
import { sanitizeAuditDetail } from "./audit-detail.ts";
import { type Clock, SystemClock } from "./clock.ts";

export type AuditActorKind =
  | "admin"
  | "platform-read"
  | "platform-ops"
  | "agent"
  | "session"
  | "system"
  | "chat";
export type AuditOutcome = "success" | "denied" | "failed";

const MAX_FIELD = 512;

export interface AuditEventInput {
  actorKind: AuditActorKind;
  actorName: string;
  actorEmail?: string | null;
  actorScope: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  agentId?: string | null;
  accountId?: string | null;
  outcome: AuditOutcome;
  statusCode: number;
  ip: string;
  /** Unverified client-supplied chain. */
  forwardedFor?: string | null;
  userAgent: string;
  requestId: string;
  /** Typed detail; sanitized by sanitizeAuditDetail before log and insert. */
  detail?: unknown;
}

export interface AuditPrisma {
  adminAuditEvent: Pick<PrismaClient["adminAuditEvent"], "create">;
}

export interface AuditRecorderDeps {
  prisma: AuditPrisma;
  log?: (line: string) => void;
  logError?: (line: string) => void;
  reporter?: Pick<ErrorCapturingClient, "captureException">;
  clock?: Clock;
}

function cap(s: string): string {
  return s.length > MAX_FIELD ? s.slice(0, MAX_FIELD) : s;
}

function capOrNull(s: string | null | undefined): string | null {
  return s == null ? null : cap(s);
}

export class AuditRecorder {
  private readonly log: (line: string) => void;
  private readonly logError: (line: string) => void;
  private readonly clock: Clock;

  constructor(private readonly deps: AuditRecorderDeps) {
    this.log = deps.log ?? ((line) => console.log(line));
    this.logError = deps.logError ?? ((line) => console.error(line));
    this.clock = deps.clock ?? SystemClock();
  }

  /** Never throws. */
  async record(event: AuditEventInput): Promise<void> {
    let row: ReturnType<typeof buildRow>;
    try {
      row = buildRow(event, this.clock.now());
    } catch (err) {
      this.fail(err, event.requestId);
      return;
    }
    try {
      this.log(JSON.stringify({ event: "admin_audit", ...row }));
    } catch {
      // logging must never block the insert or the caller
    }
    try {
      await this.deps.prisma.adminAuditEvent.create({ data: row });
    } catch (err) {
      this.fail(err, row.requestId);
    }
  }

  private fail(err: unknown, requestId: unknown): void {
    const { errorClass, code } = describeError(err);
    try {
      this.logError(
        JSON.stringify({
          event: "admin_audit_insert_failed",
          requestId: typeof requestId === "string" ? cap(requestId) : null,
          errorClass,
          code,
        }),
      );
    } catch {
      // ignore
    }
    try {
      this.deps.reporter?.captureException(scrubbedError(errorClass, code));
    } catch {
      // ignore
    }
  }
}

const SAFE_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Error class and (Prisma) error code only. Prisma error messages embed the
 * invocation args, which include unscreened client-supplied fields
 * (userAgent, forwardedFor), so the message is never logged or reported.
 */
function describeError(err: unknown): {
  errorClass: string;
  code: string | null;
} {
  let errorClass = "unknown";
  let code: string | null = null;
  try {
    if (err instanceof Error) {
      const name = err.constructor?.name || err.name;
      if (typeof name === "string" && SAFE_TOKEN.test(name)) errorClass = name;
    }
    const c =
      err !== null && typeof err === "object"
        ? (err as { code?: unknown }).code
        : undefined;
    if (typeof c === "string" && SAFE_TOKEN.test(c)) code = c;
  } catch {
    // ignore
  }
  return { errorClass, code };
}

function scrubbedError(errorClass: string, code: string | null): Error {
  const e = new Error(
    `admin audit insert failed: ${errorClass}${code ? ` (${code})` : ""}`,
  );
  e.name = "AdminAuditInsertError";
  return e;
}

function buildRow(event: AuditEventInput, createdAt: Date) {
  return {
    createdAt,
    actorKind: event.actorKind,
    actorName: cap(event.actorName),
    actorEmail: capOrNull(event.actorEmail),
    actorScope: cap(event.actorScope),
    action: cap(event.action),
    targetType: cap(event.targetType),
    targetId: capOrNull(event.targetId),
    agentId: capOrNull(event.agentId),
    accountId: capOrNull(event.accountId),
    outcome: event.outcome,
    statusCode: event.statusCode,
    ip: cap(event.ip),
    forwardedFor: capOrNull(event.forwardedFor),
    userAgent: cap(event.userAgent),
    requestId: cap(event.requestId),
    detail: sanitizeAuditDetail(event.detail) as object,
  };
}
