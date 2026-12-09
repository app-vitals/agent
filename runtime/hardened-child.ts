/**
 * runtime/hardened-child.ts
 *
 * The child side shared by the runtime's credential-holding helper processes
 * (the MCP proxy, mcp-proxy-child.ts, and the credential broker,
 * credential-broker-child.ts). In order, the child:
 *
 *  1. makes itself non-dumpable, so a same-uid sibling (Claude) cannot read
 *     its /proc/<pid>/environ, fd or memory, and reports `locked`;
 *  2. reads the handoff (admin URL, agent id, runtime key, ...) from stdin:
 *     secrets never travel in env or argv;
 *  3. starts its service and reports `ready` with its loopback port;
 *  4. re-fetches its configuration on every `refresh` line (sent by the
 *     runtime's config sync), acknowledging with `refreshed`;
 *  5. closes everything and returns when stdin closes (the runtime is gone).
 *
 * The line protocol is in mcp-proxy-protocol.ts; the supervisor side is
 * hardened-child-supervisor.ts. Also home of the loopback bind guard.
 */

import {
  type ChildEvent,
  REFRESH_COMMAND,
  readLines,
} from "./mcp-proxy-protocol.ts";

/** A started service, as the child main loop sees it. */
export interface RunningHardenedService {
  readonly port: number;
  /** Re-fetches the configuration and settles once the service has synced. */
  refresh(): Promise<void>;
  /** Handles any other stdin line (a service-specific command). */
  command?(line: string): void | Promise<void>;
  close(): Promise<void>;
}

export interface HardenedChildDeps<H> {
  /** Makes this process non-dumpable; throws when it cannot. */
  harden(): void;
  stdin: ReadableStream<Uint8Array>;
  emit(event: ChildEvent): void;
  /** Parses the first stdin line; error messages never contain the input. */
  parseHandoff(line: string): H;
  start(handoff: H): Promise<RunningHardenedService>;
  /** Prefix of the error thrown when stdin closes before the handoff. */
  label: string;
}

/** Runs the child protocol; resolves when stdin closes. */
export async function runHardenedChild<H>(
  deps: HardenedChildDeps<H>,
): Promise<void> {
  // Before stdin is read: the credential must only arrive once nothing
  // same-uid can read this process.
  deps.harden();
  deps.emit({ type: "locked" });

  const lines = readLines(deps.stdin);
  const first = await lines.next();
  if (first.done) throw new Error(`${deps.label}: no handoff on stdin`);
  const service = await deps.start(deps.parseHandoff(first.value));
  deps.emit({ type: "ready", port: service.port });

  try {
    for await (const line of lines) {
      if (line !== REFRESH_COMMAND) {
        await service.command?.(line);
        continue;
      }
      await service.refresh();
      deps.emit({ type: "refreshed" });
    }
  } finally {
    await service.close();
  }
}

// ─── Loopback guard ───────────────────────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Returns `host` when it is a loopback address and throws otherwise. These
 * listeners hold credentials, so they must never be reachable off-box.
 */
export function assertLoopbackHost(host: string, label = "mcp-proxy"): string {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `${label}: refusing to bind non-loopback host ${JSON.stringify(host)}`,
    );
  }
  return host;
}

/**
 * The Host header values a loopback listener on `port` answers to; anything
 * else is refused (DNS-rebinding protection).
 */
export function loopbackHostHeaders(host: string, port: number): string[] {
  return [`${host}:${port}`, `localhost:${port}`, `[::1]:${port}`];
}
