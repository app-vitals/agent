/**
 * runtime/mcp-proxy-lockdown.ts
 *
 * `bun --preload` script for stdio MCP backends spawned by the proxy. It runs
 * inside the backend process before the backend's own code and marks the
 * process non-dumpable (prctl PR_SET_DUMPABLE = 0), so /proc/<pid>/environ
 * (which holds the backend's credentials) is root-owned and a same-uid
 * sibling gets EACCES.
 *
 * It then checks the result itself: on Linux, as a non-root user, a
 * non-dumpable process owns no /proc/self/environ. If the call fails or the
 * check does not hold, it prints the marker line to stderr
 * and exits with a fixed exit code so the connector can report a
 * clear error instead of running the backend exposed.
 */

import { statSync } from "node:fs";
import { makeProcessNonDumpable } from "./process-hardening.ts";

// Kept in sync with mcp-proxy-connectors.ts (not imported: that pulls the SDK
// into every backend process).
const LOCKDOWN_FAILED_MARKER = "MCP_PROXY_LOCKDOWN_FAILED";
const LOCKDOWN_FAILED_EXIT_CODE = 78;

function lockdown(): void {
  makeProcessNonDumpable();
  if (process.platform !== "linux") return;
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) return; // root reads everything anyway
  if (statSync("/proc/self/environ").uid === uid) {
    throw new Error("process is still dumpable after prctl");
  }
}

try {
  lockdown();
} catch {
  // No detail: it could not contain credentials, but the marker is enough.
  process.stderr.write(`${LOCKDOWN_FAILED_MARKER}\n`);
  process.exit(LOCKDOWN_FAILED_EXIT_CODE);
}
