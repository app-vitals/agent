/**
 * runtime/credential-broker-sentry.ts
 *
 * Reports failed broker decisions to Sentry so a policy gap is visible
 * without reading pod logs. Input is the redacted audit line only (the JSON
 * string the broker already writes), never the request: no header, query,
 * body or credential can reach an event. Events are grouped by route, method,
 * path pattern (ids collapsed) and decision. Denied requests on a git route
 * (`kind: "git"` on the line) leave the path pattern out, because it names the
 * repo and each repo would open its own issue; the pattern stays as a tag, of
 * the request that was sent. Repeats of a group inside a window are counted
 * and attached to the next event instead of re-sent. Allowed requests are
 * never reported.
 */

import * as Sentry from "@sentry/bun";
import { ERROR_CODE_PATTERN } from "./credential-broker-error-code.ts";

export interface BrokerEventClient {
  captureMessage: (
    message: string,
    hint: {
      level: "warning" | "error";
      tags: Record<string, string>;
      fingerprint: string[];
    },
  ) => unknown;
}

interface BrokerAuditReporterOptions {
  client?: BrokerEventClient;
  now?: () => number;
  /** Repeats of one group inside this window are counted, not sent. */
  windowMs?: number;
  /** Most groups tracked at once; the oldest is dropped past this. */
  maxGroups?: number;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_GROUPS = 500;
const REPORTED_DECISIONS: ReadonlySet<string> = new Set([
  "denied",
  "unavailable",
  "error",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID = /^[0-9a-f]{7,}$/i;
const NUMERIC = /^\d+$/;

/** Collapses ids in a path to `:id`, so one policy gap is one group. */
export function pathPattern(path: string): string {
  const bare = path.split(/[?#]/, 1)[0] ?? "";
  return bare
    .split("/")
    .map((seg) =>
      NUMERIC.test(seg) || UUID.test(seg) || HEX_ID.test(seg) ? ":id" : seg,
    )
    .join("/");
}

interface ParsedLine {
  scope: string;
  method: string;
  path: string;
  decision: string;
  status: number;
  push: boolean;
  /** The matched route is a git route. */
  git: boolean;
  /** Failed signed pushes only; one of the broker's fixed reasons. */
  reason: string;
  /** Failed upstream calls only (a tag, never the fingerprint). */
  errorCode: string;
  /** Sanitized caller context (tags only, never the fingerprint). */
  agentRun: string;
  ua: string;
}

const PUSH_REASONS: ReadonlySet<string> = new Set([
  "busy",
  "timeout",
  "worker-crash",
  "rejected",
  "auth",
  "other",
]);
/** Expected failure causes: reported as warnings, not errors. */
const WARNING_PUSH_REASONS: ReadonlySet<string> = new Set(["busy", "rejected"]);

function str(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

const AGENT_RUN_TAG = /^[A-Za-z0-9_-]+$/;
const UA_TAG = /^[a-z0-9._-]+$/;

/** A tag value only when it is a short string of the allowed charset. */
function tagValue(value: unknown, pattern: RegExp, max: number): string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    pattern.test(value)
    ? value
    : "";
}

/** The reportable fields of an audit line, or null when it is not reportable. */
function parseReportable(line: string): ParsedLine | null {
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const decision = str(raw.decision, 32);
  const failedPush = raw.outcome === "failed";
  if (!REPORTED_DECISIONS.has(decision) && !failedPush) return null;
  const isSocket = raw.event === "credential-broker.gh-socket";
  if (!isSocket && raw.event !== "credential-broker.request") return null;
  const scope = isSocket ? str(raw.host, 255) : str(raw.route, 64);
  return {
    scope:
      scope || (isSocket ? "gh-socket" : failedPush ? "signed-push" : "none"),
    method: str(raw.method, 16),
    path: str(raw.path, 512),
    decision:
      failedPush && !REPORTED_DECISIONS.has(decision)
        ? "signed-push-failed"
        : decision,
    status: typeof raw.status === "number" ? raw.status : 0,
    push: failedPush,
    git: raw.kind === "git",
    reason: failedPush
      ? PUSH_REASONS.has(str(raw.reason, 32))
        ? str(raw.reason, 32)
        : "other"
      : "",
    errorCode: tagValue(raw.errorCode, ERROR_CODE_PATTERN, 64),
    agentRun: tagValue(raw.agent_run, AGENT_RUN_TAG, 64),
    ua: tagValue(raw.ua, UA_TAG, 32),
  };
}

/**
 * Returns a function to call with each audit line (a JSON string). It never
 * throws and sends nothing for lines that are not denied/unavailable/error or
 * a failed signed push.
 */
export function createBrokerAuditReporter(
  options: BrokerAuditReporterOptions = {},
): (line: string) => void {
  const client = options.client ?? (Sentry as unknown as BrokerEventClient);
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const maxGroups = options.maxGroups ?? DEFAULT_MAX_GROUPS;
  const groups = new Map<string, { sentAt: number; suppressed: number }>();

  return (line) => {
    try {
      const entry = parseReportable(line);
      if (!entry) return;
      const pattern = pathPattern(entry.path);
      // A denied git path names the repo, so it must not split the group.
      const groupPattern =
        entry.git && entry.decision === "denied" ? [] : [pattern];
      const group = [
        entry.scope,
        entry.method,
        ...groupPattern,
        entry.decision,
        ...(entry.push ? [entry.reason] : []),
      ];
      const key = group.join(" ");
      const t = now();
      const seen = groups.get(key);
      if (seen && t - seen.sentAt < windowMs) {
        seen.suppressed += 1;
        return;
      }
      const suppressed = seen?.suppressed ?? 0;
      groups.delete(key);
      if (groups.size >= maxGroups) {
        const oldest = groups.keys().next().value;
        if (oldest !== undefined) groups.delete(oldest);
      }
      groups.set(key, { sentAt: t, suppressed: 0 });
      client.captureMessage(
        [
          `credential broker ${entry.decision}:`,
          entry.method,
          entry.scope,
          ...groupPattern,
        ].join(" "),
        {
          level:
            entry.decision === "denied" ||
            (entry.push && WARNING_PUSH_REASONS.has(entry.reason))
              ? "warning"
              : "error",
          fingerprint: ["credential-broker", ...group],
          tags: {
            route: entry.scope,
            method: entry.method,
            path_pattern: pattern,
            decision: entry.decision,
            status: String(entry.status),
            ...(entry.push ? { reason: entry.reason } : {}),
            ...(entry.errorCode ? { error_code: entry.errorCode } : {}),
            ...(entry.agentRun ? { agent_run: entry.agentRun } : {}),
            ...(entry.ua ? { ua: entry.ua } : {}),
            ...(suppressed > 0
              ? { repeats_since_last: String(suppressed) }
              : {}),
          },
        },
      );
    } catch {
      // Reporting must never break the call.
    }
  };
}
