/**
 * runtime/mcp-proxy-log-forward.ts
 *
 * Which of the proxy child's stderr lines the supervisor forwards to the
 * runtime log. Allowlist only: a line is forwarded when it is exactly one of
 * the proxy's fixed-format messages, rebuilt from known-safe parts (backend
 * name, HTTP status), or an `mcp_proxy_call` audit record rebuilt from its
 * validated backend/tool/outcome fields. Everything else (stack traces,
 * upstream error text, anything that could carry a credential or header) is
 * dropped.
 */

import type { ForwardedStderrLine } from "./hardened-child-supervisor.ts";

/** Same shape as `isValidBackendName` in mcp-proxy.ts, bounded. */
const NAME = "[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*";

const BACKEND_OPERATIONS = [
  "failed to connect",
  "failed to list tools",
  "exposes zero tools",
  "returned 401; re-resolving",
  "re-resolve failed",
  "connector refused or failed",
] as const;

const BACKEND_LINE = new RegExp(
  `^mcp-proxy: backend "(${NAME})" (${BACKEND_OPERATIONS.map(escapeRegExp).join("|")})$`,
);

/** Fixed messages forwarded verbatim (after the `mcp-proxy: ` prefix). */
const FIXED_MESSAGES = new Set([
  "registry change listener threw",
  "registry fetch failed; keeping current registry",
  "registry response is not JSON; keeping current",
  "registry response is malformed; keeping current",
  "backend registry list failed; keeping current backends",
  "onToolListChanged threw",
  "onStatusChange threw",
  "status report failed",
]);

/** Name-only warnings; the name must match NAME or the line is dropped. */
const SLACK_SKIPPED = new RegExp(
  `^mcp-proxy: built-in Slack entry "(${NAME})" skipped: no bot token$`,
);
const DUPLICATE_BACKEND = new RegExp(
  `^mcp-proxy: duplicate backend "(${NAME})"; using the first$`,
);

const REGISTRY_STATUS =
  /^mcp-proxy: registry fetch returned (\d{3}); keeping current registry$/;

/**
 * Reasons on the child's `[mcp-proxy] exiting: <reason>` line that are fixed
 * text. Each maps the raw reason to what is logged; any other reason is
 * withheld, since an arbitrary error message may echo request details.
 */
const EXIT_REASONS: ReadonlyArray<[RegExp, (m: RegExpExecArray) => string]> = [
  [/^mcp-proxy: handoff is not valid JSON$/, (m) => m[0]],
  [/^mcp-proxy: handoff must be an object$/, (m) => m[0]],
  [
    /^mcp-proxy: handoff\.(apiUrl|agentId|apiKey|slackBotToken) must be a non-empty string$/,
    (m) => m[0],
  ],
  [/^mcp-proxy: no handoff on stdin$/, (m) => m[0]],
  [/^prctl\(PR_SET_DUMPABLE, 0\) returned -?\d{1,6}$/, (m) => m[0]],
  [
    /^failed to make process non-dumpable(?::|$)/,
    () => "failed to make process non-dumpable",
  ],
  [
    /^mcp-proxy: refusing to bind non-loopback host /,
    () => "mcp-proxy: refusing to bind non-loopback host",
  ],
];

const EXIT_PREFIX = "[mcp-proxy] exiting: ";

/** MCP tool names: the spec's charset, bounded. */
const TOOL = /^[A-Za-z0-9_.-]{1,128}$/;
const BACKEND = new RegExp(`^${NAME}$`);
const OUTCOMES = new Set(["ok", "error", "denied"]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The `mcp_proxy_call` audit record rebuilt from validated fields, or null
 * when the line is not one. A tool or backend name outside the safe shape is
 * replaced by a marker so the record is kept without echoing the text.
 */
function rebuildAuditLine(line: string): string | null {
  if (!line.startsWith('{"event":"mcp_proxy_call"')) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const v = value as Record<string, unknown>;
  if (v.event !== "mcp_proxy_call") return null;
  if (typeof v.outcome !== "string" || !OUTCOMES.has(v.outcome)) return null;
  const backend =
    v.backend === null
      ? null
      : typeof v.backend === "string" && BACKEND.test(v.backend)
        ? v.backend
        : "<invalid>";
  const tool =
    typeof v.tool === "string" && TOOL.test(v.tool) ? v.tool : "<invalid>";
  return JSON.stringify({
    event: "mcp_proxy_call",
    backend,
    tool,
    outcome: v.outcome,
  });
}

/**
 * The log line for one proxy stderr line, or null to drop it. Audit records
 * are exempt from the supervisor's rate limit so the audit trail is complete.
 */
export function filterProxyLogLine(
  line: string,
): string | ForwardedStderrLine | null {
  const audit = rebuildAuditLine(line);
  if (audit !== null) return { line: audit, rateLimited: false };

  const op = BACKEND_LINE.exec(line);
  if (op) return `[mcp-proxy] backend "${op[1]}" ${op[2]}`;

  const slack = SLACK_SKIPPED.exec(line);
  if (slack) {
    return `[mcp-proxy] built-in Slack entry "${slack[1]}" skipped: no bot token`;
  }
  const dup = DUPLICATE_BACKEND.exec(line);
  if (dup) return `[mcp-proxy] duplicate backend "${dup[1]}"; using the first`;

  if (line.startsWith("mcp-proxy: ")) {
    const rest = line.slice("mcp-proxy: ".length);
    if (FIXED_MESSAGES.has(rest)) return `[mcp-proxy] ${rest}`;
  }
  const status = REGISTRY_STATUS.exec(line);
  if (status) {
    return `[mcp-proxy] registry fetch returned ${status[1]}; keeping current registry`;
  }

  if (line.startsWith(EXIT_PREFIX)) {
    const reason = line.slice(EXIT_PREFIX.length);
    for (const [re, render] of EXIT_REASONS) {
      const m = re.exec(reason);
      if (m) return `${EXIT_PREFIX}${render(m)}`;
    }
    return "[mcp-proxy] exiting (reason withheld)";
  }
  return null;
}
