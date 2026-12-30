/**
 * runtime/mcp-proxy-child.ts
 *
 * The MCP proxy child process (entry: mcp-proxy-main.ts), started by the
 * runtime's McpProxySupervisor. In order:
 *
 *  1. makes itself non-dumpable, so a same-uid sibling (Claude) cannot read
 *     its /proc/<pid>/environ, fd or memory, and reports `locked`;
 *  2. reads the handoff (admin URL, agent id, runtime key) from stdin: the key
 *     never travels in env or argv;
 *  3. fetches its registry from the admin resolved endpoint, connects the
 *     backends, serves the proxy over streamable HTTP on 127.0.0.1 and reports
 *     `ready` with the port;
 *  4. re-fetches the registry on every `refresh` line (sent by the runtime's
 *     config sync), acknowledging with `refreshed`;
 *  4a. reports each backend's state and advertised tool names to admin
 *     (mcp-proxy-status-report.ts) on every change and after every refresh;
 *  5. closes everything and returns when stdin closes (the runtime is gone).
 *
 * The protocol is in mcp-proxy-protocol.ts. stdout carries protocol events
 * only; logs go to stderr.
 */

import type { AgentIdentity } from "@app-vitals/agent-lib/sentry";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  loopbackHostHeaders,
  type RunningHardenedService,
  runHardenedChild,
} from "./hardened-child.ts";
import {
  assertLoopbackHost,
  MCP_PROXY_DEFAULT_HOST,
  McpProxy,
} from "./mcp-proxy.ts";
import { AdminBackendRegistry } from "./mcp-proxy-admin-registry.ts";
import { createBackendConnector } from "./mcp-proxy-connectors.ts";
import {
  type ChildEvent,
  type ProxyHandoff,
  parseHandoff,
} from "./mcp-proxy-protocol.ts";
import { McpStatusReporter } from "./mcp-proxy-status-report.ts";

// ─── Child main loop ──────────────────────────────────────────────────────────

/** A started proxy, as the main loop sees it. */
export interface RunningProxy extends RunningHardenedService {}

interface ProxyChildDeps {
  /** Makes this process non-dumpable; throws when it cannot. */
  harden(): void;
  stdin: ReadableStream<Uint8Array>;
  emit(event: ChildEvent): void;
  start(handoff: ProxyHandoff): Promise<RunningProxy>;
  onIdentity?(identity: AgentIdentity): void;
}

/** Runs the child protocol; resolves when stdin closes. */
export function runProxyChild(deps: ProxyChildDeps): Promise<void> {
  return runHardenedChild({ ...deps, parseHandoff, label: "mcp-proxy" });
}

// ─── HTTP listener ────────────────────────────────────────────────────────────

/** Path Claude's MCP entry points at. */
export const MCP_PROXY_PATH: string = "/mcp";

/** Sessions kept at most; the least recently used is closed beyond this. */
const MAX_SESSIONS = 256;
/** Sessions idle longer than this are closed. */
const SESSION_IDLE_MS = 12 * 60 * 60_000;

interface Session {
  transport: WebStandardStreamableHTTPServerTransport;
  lastSeen: number;
}

export interface ProxyHttpServer {
  readonly port: number;
  stop(): Promise<void>;
}

function jsonRpcError(status: number, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

interface ServeProxyHttpOptions {
  host?: string;
  port?: number;
  now?: () => number;
}

/**
 * Serves `proxy` over MCP streamable HTTP at `http://{host}:{port}/mcp`, one
 * SDK server per session. The host must be loopback; requests whose Host
 * header is not this listener are refused (DNS-rebinding protection).
 */
export function serveProxyHttp(
  proxy: McpProxy,
  options: ServeProxyHttpOptions = {},
): ProxyHttpServer {
  const host = assertLoopbackHost(options.host ?? MCP_PROXY_DEFAULT_HOST);
  const now = options.now ?? Date.now;
  const sessions = new Map<string, Session>();
  let allowedHosts: string[] = [];

  const closeSession = (id: string) => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    void s.transport.close().catch(() => {});
  };

  const sweep = () => {
    const cutoff = now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) if (s.lastSeen < cutoff) closeSession(id);
    while (sessions.size > MAX_SESSIONS) {
      let oldest: string | null = null;
      let oldestSeen = Number.POSITIVE_INFINITY;
      for (const [id, s] of sessions) {
        if (s.lastSeen < oldestSeen) {
          oldest = id;
          oldestSeen = s.lastSeen;
        }
      }
      if (oldest === null) break;
      closeSession(oldest);
    }
  };

  const server = Bun.serve({
    hostname: host,
    port: options.port ?? 0,
    // Long tool calls and the server-to-client SSE stream must not be cut.
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== MCP_PROXY_PATH) {
        return new Response("not found", { status: 404 });
      }
      const sessionId = req.headers.get("mcp-session-id");
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (!session) return jsonRpcError(404, "Session not found");
        session.lastSeen = now();
        return session.transport.handleRequest(req);
      }
      if (req.method !== "POST") {
        return jsonRpcError(400, "Bad Request: no session");
      }
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
        enableDnsRebindingProtection: true,
        allowedHosts,
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, lastSeen: now() });
          sweep();
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      await proxy.createServer().connect(transport);
      const response = await transport.handleRequest(req);
      // Not an initialize request: no session was created, drop the server.
      if (!transport.sessionId) await transport.close().catch(() => {});
      return response;
    },
  });
  const port = server.port as number;
  allowedHosts = loopbackHostHeaders(host, port);
  const sweepTimer = setInterval(sweep, 10 * 60_000);
  sweepTimer.unref?.();

  return {
    port,
    async stop() {
      clearInterval(sweepTimer);
      for (const id of [...sessions.keys()]) closeSession(id);
      await server.stop(true);
    },
  };
}

// ─── Default wiring ───────────────────────────────────────────────────────────

interface StartProxyOptions {
  fetch?: typeof fetch;
  log?: (message: string) => void;
  /** Audit-line sink; defaults to stderr (stdout is the protocol channel). */
  write?: (line: string) => void;
  port?: number;
}

/**
 * Builds the real proxy: admin-backed registry, backend connector restricted
 * to the registered hosts, McpProxy, and the loopback HTTP listener.
 */
export async function startProxy(
  handoff: ProxyHandoff,
  options: StartProxyOptions = {},
): Promise<RunningProxy> {
  const log = options.log ?? ((m: string) => console.error(m));
  const write =
    options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const registry = new AdminBackendRegistry({
    apiUrl: handoff.apiUrl,
    agentId: handoff.agentId,
    apiKey: handoff.apiKey,
    slackBotToken: handoff.slackBotToken,
    fetch: options.fetch,
    log,
  });
  // Set below; the proxy only calls onStatusChange once it is syncing.
  let reporter: McpStatusReporter | undefined;
  const proxy = new McpProxy({
    registry,
    // Hosts follow the registry, so the connector is built per connect.
    connector: {
      connect: (config) =>
        createBackendConnector({
          allowedHosts: registry.allowedHosts(),
          fetch: options.fetch,
          log,
        }).connect(config),
    },
    write,
    log,
    onStatusChange: () => {
      void reporter?.report();
    },
  });
  reporter = new McpStatusReporter({
    apiUrl: handoff.apiUrl,
    agentId: handoff.agentId,
    apiKey: handoff.apiKey,
    snapshot: () => proxy.backendStatus(),
    fetch: options.fetch,
    log,
  });
  const statusReporter = reporter;
  await registry.refresh();
  await proxy.start();
  // Not awaited: a slow admin must not delay `ready`. Never rejects.
  void statusReporter.resend();
  const http = serveProxyHttp(proxy, { port: options.port });
  return {
    port: http.port,
    async refresh() {
      await registry.refresh();
      // Settles after any sync the change triggered.
      await proxy.sync();
      // After a config sync admin gets the current state, changed or not.
      void statusReporter.resend();
    },
    async close() {
      await http.stop();
      await proxy.close();
    },
  };
}
