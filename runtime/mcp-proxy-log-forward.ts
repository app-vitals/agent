/**
 * runtime/mcp-proxy-log-forward.ts
 *
 * Which of the proxy child's stderr lines the supervisor forwards to the
 * runtime log. Allowlist only: a line is forwarded when it is exactly one of
 * the proxy's four operational messages, rebuilt from the backend name alone.
 * Everything else (stack traces, upstream error text, anything that could
 * carry a credential or header) is dropped.
 */

const OPERATIONS = [
  "failed to connect",
  "failed to list tools",
  "exposes zero tools",
  "returned 401; re-resolving",
] as const;

const LINE = new RegExp(
  `^mcp-proxy: backend "([A-Za-z0-9_.-]{1,64})" (${OPERATIONS.join("|")})$`,
);

/** The `[mcp-proxy]` log line for a proxy operational message, else null. */
export function filterProxyLogLine(line: string): string | null {
  const m = LINE.exec(line);
  return m ? `[mcp-proxy] backend "${m[1]}" ${m[2]}` : null;
}
