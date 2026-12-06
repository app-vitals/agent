/**
 * runtime/mcp-proxy.ts
 *
 * MCP proxy core: aggregates several backend MCP servers behind one MCP
 * server. Each backend's tools are exposed as `{backend}__{tool}`, filtered by
 * the backend's allowlist; a tool outside the allowlist is neither listed nor
 * callable. Every call is audit-logged with backend, tool and outcome only —
 * never arguments, results or credentials. Tools only (no resources/prompts).
 *
 * The registry (where backend configs come from) and the connector (how a
 * backend client is opened) are injected, so this module has no admin, process
 * or network dependency of its own. It is transport-agnostic: `createServer()`
 * returns an SDK `Server` the caller connects to any transport. A listener
 * that binds a socket must pass its host through `assertLoopbackHost`.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

// ─── Names ────────────────────────────────────────────────────────────────────

/** Separator between the backend name and the backend's own tool name. */
export const TOOL_NAMESPACE_SEPARATOR = "__";

/**
 * Backend names are alphanumeric runs joined by single `-` or `_`, so a name
 * can never contain the separator nor end in `_` (which would make
 * `{backend}__{tool}` ambiguous).
 */
const BACKEND_NAME = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/;

export function isValidBackendName(name: string): boolean {
  return BACKEND_NAME.test(name);
}

export function namespacedToolName(backend: string, tool: string): string {
  return `${backend}${TOOL_NAMESPACE_SEPARATOR}${tool}`;
}

/**
 * Splits `{backend}__{tool}` at the first separator (backend names cannot
 * contain it, tool names may). Returns null when either part is missing.
 */
export function splitNamespacedToolName(
  name: string,
): { backend: string; tool: string } | null {
  const at = name.indexOf(TOOL_NAMESPACE_SEPARATOR);
  if (at <= 0) return null;
  const tool = name.slice(at + TOOL_NAMESPACE_SEPARATOR.length);
  if (tool === "") return null;
  return { backend: name.slice(0, at), tool };
}

// ─── Injected dependencies ────────────────────────────────────────────────────

export interface BackendConfig {
  /** Namespace for the backend's tools; see `isValidBackendName`. */
  readonly name: string;
  /** Disabled backends are neither connected nor listed. */
  readonly enabled: boolean;
  /** Backend tool names (un-namespaced) the proxy exposes. Empty = none. */
  readonly allowedTools: readonly string[];
  /** Connector-specific settings; may hold credentials, so never logged. */
  readonly settings?: Readonly<Record<string, unknown>>;
}

export interface BackendRegistry {
  list(): Promise<BackendConfig[]>;
  /**
   * Optional: asks the source of truth for fresh configs right now (e.g. new
   * oauth tokens) after a backend answered 401. Must not throw. Registries
   * without it get no 401 recovery.
   */
  reresolve?(): Promise<void>;
  /** Registers a change listener; returns an unsubscribe function. */
  onChange(cb: () => void): () => void;
}

export interface BackendClient {
  listTools(): Promise<Tool[]>;
  callTool(
    name: string,
    args: Record<string, unknown> | undefined,
  ): Promise<CallToolResult>;
  close(): Promise<void>;
}

/**
 * Thrown by a backend client when the remote answered 401. Fixed message: it
 * never carries a header, token or response text.
 */
export class BackendUnauthorizedError extends Error {
  constructor() {
    super("backend rejected the credentials (401)");
    this.name = "BackendUnauthorizedError";
  }
}

export interface BackendConnector {
  connect(config: BackendConfig): Promise<BackendClient>;
}

export type AuditOutcome = "ok" | "error" | "denied";

/** One audit record per call. Deliberately has no room for arguments. */
export interface AuditEntry {
  /** Requested backend, or null when the tool name had no namespace. */
  backend: string | null;
  tool: string;
  outcome: AuditOutcome;
}

export interface McpProxyOptionsServerInfo {
  name: string;
  version: string;
}

export interface McpProxyOptions {
  registry: BackendRegistry;
  connector: BackendConnector;
  /** Receives each audit record; defaults to one JSON line via `write`. */
  audit?: (entry: AuditEntry) => void;
  /** Line sink for the default audit logger; defaults to `console.log`. */
  write?: (line: string) => void;
  /** Operational messages (connect failures etc.); defaults to `console.warn`. */
  log?: (message: string) => void;
  /** Called after each sync that changed the exposed backends. */
  onToolListChanged?: () => void;
  /** Server identity reported to clients. */
  serverInfo?: McpProxyOptionsServerInfo;
}

// ─── Proxy ────────────────────────────────────────────────────────────────────

interface ConnectedBackend {
  config: BackendConfig;
  /** Identity of `config` used to detect changes. */
  key: string;
  client: BackendClient;
  /** Allowed tools the backend actually offers, by un-namespaced name. */
  tools: Map<string, Tool>;
}

function configKey(config: BackendConfig): string {
  return JSON.stringify([config.allowedTools, config.settings ?? null]);
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export class McpProxy {
  private readonly registry: BackendRegistry;
  private readonly connector: BackendConnector;
  private readonly audit: (entry: AuditEntry) => void;
  private readonly log: (message: string) => void;
  private readonly onToolListChanged?: () => void;
  private readonly serverInfo: { name: string; version: string };

  private readonly backends = new Map<string, ConnectedBackend>();
  private readonly servers = new Set<Server>();
  private syncChain: Promise<void> = Promise.resolve();
  /** In-flight 401 recoveries by backend name, so concurrent 401s share one. */
  private readonly recovering = new Map<
    string,
    Promise<ConnectedBackend | null>
  >();
  private unsubscribe: (() => void) | null = null;
  private closed = false;
  /** False until the first sync finishes; that sync is the baseline, not a change. */
  private baselined = false;

  constructor(options: McpProxyOptions) {
    this.registry = options.registry;
    this.connector = options.connector;
    const write = options.write ?? ((line: string) => console.log(line));
    this.audit =
      options.audit ??
      ((entry) => write(JSON.stringify({ event: "mcp_proxy_call", ...entry })));
    this.log = options.log ?? ((message) => console.warn(message));
    this.onToolListChanged = options.onToolListChanged;
    this.serverInfo = options.serverInfo ?? {
      name: "agent-mcp-proxy",
      version: "0.0.0",
    };
  }

  /** Subscribes to registry changes and performs the first sync. */
  async start(): Promise<void> {
    this.unsubscribe = this.registry.onChange(() => {
      void this.sync();
    });
    await this.sync();
  }

  /**
   * Reconciles connected backends with the registry. Syncs are serialized;
   * the returned promise settles once this sync (and any queued before it)
   * has finished. Never rejects.
   */
  sync(): Promise<void> {
    this.syncChain = this.syncChain.then(() => this.syncOnce());
    return this.syncChain;
  }

  private async syncOnce(): Promise<void> {
    if (this.closed) return;
    let configs: BackendConfig[];
    try {
      configs = await this.registry.list();
    } catch {
      this.log(
        "mcp-proxy: backend registry list failed; keeping current backends",
      );
      this.baselined = true;
      return;
    }

    const desired = new Map<string, BackendConfig>();
    for (const config of configs) {
      if (!isValidBackendName(config.name)) {
        this.log(
          `mcp-proxy: skipping backend with invalid backend name ${JSON.stringify(config.name)}`,
        );
        continue;
      }
      if (!config.enabled) continue;
      if (desired.has(config.name)) {
        this.log(
          `mcp-proxy: duplicate backend "${config.name}"; using the first`,
        );
        continue;
      }
      desired.set(config.name, config);
    }

    let changed = false;

    // Remove backends that are gone, disabled or reconfigured.
    for (const [name, backend] of this.backends) {
      const next = desired.get(name);
      if (next && configKey(next) === backend.key) continue;
      this.backends.delete(name);
      await this.closeClient(name, backend.client);
      changed = true;
    }

    // Connect backends that are new, reconfigured or previously failed.
    const pending = [...desired.values()].filter(
      (c) => !this.backends.has(c.name),
    );
    const results = await Promise.all(
      pending.map((c) => this.connectBackend(c)),
    );
    for (const backend of results) {
      if (!backend) continue;
      this.backends.set(backend.config.name, backend);
      changed = true;
    }

    if (changed && this.baselined && !this.closed) this.notifyToolListChanged();
    this.baselined = true;
  }

  private async connectBackend(
    config: BackendConfig,
  ): Promise<ConnectedBackend | null> {
    let client: BackendClient;
    try {
      client = await this.connector.connect(config);
    } catch {
      // The error text may carry connection details; log the name only.
      this.log(`mcp-proxy: backend "${config.name}" failed to connect`);
      return null;
    }
    try {
      const allowed = new Set(config.allowedTools);
      const tools = new Map<string, Tool>();
      for (const tool of await client.listTools()) {
        if (allowed.has(tool.name)) tools.set(tool.name, tool);
      }
      return { config, key: configKey(config), client, tools };
    } catch {
      this.log(`mcp-proxy: backend "${config.name}" failed to list tools`);
      await this.closeClient(config.name, client);
      return null;
    }
  }

  private async closeClient(
    name: string,
    client: BackendClient,
  ): Promise<void> {
    try {
      await client.close();
    } catch {
      this.log(`mcp-proxy: backend "${name}" failed to close`);
    }
  }

  private notifyToolListChanged(): void {
    try {
      this.onToolListChanged?.();
    } catch {
      // A bad listener must not reject syncChain and stall later syncs.
      this.log("mcp-proxy: onToolListChanged threw");
    }
    for (const server of this.servers) {
      server.sendToolListChanged().catch(() => {
        // Not connected yet or already gone; nothing to tell.
      });
    }
  }

  /** Every enabled backend's allowed tools, namespaced. */
  listTools(): Tool[] {
    const out: Tool[] = [];
    for (const [name, backend] of this.backends) {
      for (const tool of backend.tools.values()) {
        out.push({ ...tool, name: namespacedToolName(name, tool.name) });
      }
    }
    return out;
  }

  /**
   * Routes a namespaced call to its backend. Never throws: unknown or
   * disallowed tools and backend failures come back as `isError` results.
   */
  async callTool(
    name: string,
    args: Record<string, unknown> | undefined,
  ): Promise<CallToolResult> {
    const parts = splitNamespacedToolName(name);
    if (!parts) {
      this.audit({ backend: null, tool: name, outcome: "denied" });
      return errorResult(`Unknown tool: ${name}`);
    }
    const backend = this.backends.get(parts.backend);
    if (!backend?.tools.has(parts.tool)) {
      this.audit({
        backend: parts.backend,
        tool: parts.tool,
        outcome: "denied",
      });
      return errorResult(`Unknown tool: ${name}`);
    }
    const audit = (outcome: AuditOutcome) =>
      this.audit({ backend: parts.backend, tool: parts.tool, outcome });
    // The backend's error may echo credentials; results carry fixed messages.
    const genericFailure = () => {
      audit("error");
      return errorResult(`Tool ${name} failed in backend "${parts.backend}"`);
    };
    const reconnectNeeded = () => {
      audit("error");
      return errorResult(
        `Backend "${parts.backend}" needs to be reconnected (authorization failed); ask the owner to reconnect it in the admin app`,
      );
    };

    let result: CallToolResult;
    try {
      result = await backend.client.callTool(parts.tool, args);
    } catch (err) {
      if (
        !(err instanceof BackendUnauthorizedError) ||
        !this.registry.reresolve
      ) {
        return genericFailure();
      }
      this.log(
        `mcp-proxy: backend "${parts.backend}" returned 401; re-resolving`,
      );
      const fresh = await this.recover(parts.backend, backend);
      if (!fresh) return reconnectNeeded();
      try {
        result = await fresh.client.callTool(parts.tool, args);
      } catch (retryErr) {
        return retryErr instanceof BackendUnauthorizedError
          ? reconnectNeeded()
          : genericFailure();
      }
    }
    audit(result.isError ? "error" : "ok");
    return result;
  }

  /**
   * After a 401: one re-resolve, then a reconnect with the fresh config.
   * Concurrent callers share the same recovery. Null when the backend could
   * not be brought back.
   */
  private recover(
    name: string,
    stale: ConnectedBackend,
  ): Promise<ConnectedBackend | null> {
    const current = this.backends.get(name);
    if (current && current !== stale) return Promise.resolve(current);
    let pending = this.recovering.get(name);
    if (!pending) {
      pending = this.recoverOnce(name, stale).finally(() => {
        this.recovering.delete(name);
      });
      this.recovering.set(name, pending);
    }
    return pending;
  }

  private async recoverOnce(
    name: string,
    stale: ConnectedBackend,
  ): Promise<ConnectedBackend | null> {
    try {
      await this.registry.reresolve?.();
    } catch {
      this.log(`mcp-proxy: backend "${name}" re-resolve failed`);
    }
    const task = this.syncChain.then(async () => {
      if (this.closed) return null;
      const current = this.backends.get(name);
      if (current && current !== stale) return current; // a sync replaced it
      let configs: BackendConfig[];
      try {
        configs = await this.registry.list();
      } catch {
        return null;
      }
      const config = configs.find(
        (c) => c.name === name && c.enabled && isValidBackendName(c.name),
      );
      if (current) {
        this.backends.delete(name);
        await this.closeClient(name, current.client);
      }
      if (!config) {
        this.notifyToolListChanged();
        return null;
      }
      const fresh = await this.connectBackend(config);
      if (fresh) this.backends.set(name, fresh);
      else this.notifyToolListChanged();
      return fresh;
    });
    this.syncChain = task.then(
      () => {},
      () => {},
    );
    return task.catch(() => null);
  }

  /**
   * An SDK server bound to this proxy, ready for `server.connect(transport)`.
   * It receives `tools/list_changed` whenever the backends change.
   */
  createServer(): Server {
    const server = new Server(this.serverInfo, {
      capabilities: { tools: { listChanged: true } },
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.listTools(),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) =>
      this.callTool(request.params.name, request.params.arguments),
    );
    this.servers.add(server);
    server.onclose = () => {
      this.servers.delete(server);
    };
    return server;
  }

  /** Unsubscribes from the registry and closes every backend and server. */
  async close(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.syncChain;
    this.closed = true;
    const backends = [...this.backends];
    this.backends.clear();
    await Promise.all(
      backends.map(([name, b]) => this.closeClient(name, b.client)),
    );
    const servers = [...this.servers];
    this.servers.clear();
    await Promise.all(servers.map((s) => s.close().catch(() => {})));
  }
}

// ─── Loopback guard ───────────────────────────────────────────────────────────

/** Default bind address for any proxy listener. */
export const MCP_PROXY_DEFAULT_HOST = "127.0.0.1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Returns `host` when it is a loopback address and throws otherwise. The proxy
 * holds backend credentials, so a listener must never be reachable off-box.
 */
export function assertLoopbackHost(host: string): string {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `mcp-proxy: refusing to bind non-loopback host ${JSON.stringify(host)}`,
    );
  }
  return host;
}
