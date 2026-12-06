/**
 * runtime/mcp-proxy-admin-registry.ts
 *
 * The proxy's `BackendRegistry`, backed by the admin API's runtime-only
 * `GET /agents/{id}/mcp-servers/resolved` (enabled servers with decrypted
 * credentials). Runs inside the proxy child, which holds the runtime key; the
 * admin answers 403 to Claude's tools-kind token.
 *
 * `refresh()` fetches once and notifies listeners only when the registry
 * changed (including a credential rotation). A failed fetch keeps the last
 * good registry; a 404 (an admin without the endpoint) means no servers. Log
 * lines carry the status code at most, never a URL query, key or credential.
 */

import type { components } from "@app-vitals/agent-lib/admin-types";
import type { BackendConfig, BackendRegistry } from "./mcp-proxy.ts";

export type ResolvedMcpServer = components["schemas"]["AgentMcpServerResolved"];

/**
 * Maps admin servers onto connector settings (see mcp-proxy-connectors.ts).
 * Servers with a transport this runtime does not connect (e.g. `builtin`) are
 * skipped, never mapped onto an http backend.
 */
export function toBackendConfigs(
  servers: readonly ResolvedMcpServer[],
): BackendConfig[] {
  return servers
    .filter((s) => isSupportedTransport(s.transport))
    .map((s) => ({
      name: s.name,
      // The resolved endpoint only returns enabled servers.
      enabled: true,
      allowedTools: [...s.toolAllowlist],
      settings:
        s.transport === "stdio"
          ? {
              transport: "stdio",
              script: s.command ?? "",
              args: [...s.args],
              credentialEnv: { ...s.credentials },
            }
          : {
              transport: "http",
              url: s.url ?? "",
              headers: { ...s.credentials },
            },
    }));
}

/**
 * The `host[:port]` of every registered http server: the only hosts the
 * remote connector may talk to.
 */
export function registeredHosts(
  servers: readonly ResolvedMcpServer[],
): string[] {
  const hosts = new Set<string>();
  for (const s of servers) {
    if (s.transport !== "http" || !s.url) continue;
    try {
      hosts.add(new URL(s.url).host);
    } catch {
      // Invalid URL: the connector refuses it anyway.
    }
  }
  return [...hosts];
}

/** Transports this runtime can connect; others (e.g. `builtin`) are skipped. */
function isSupportedTransport(transport: unknown): boolean {
  return transport === "stdio" || transport === "http";
}

function isResolvedServer(v: unknown): v is ResolvedMcpServer {
  if (typeof v !== "object" || v === null) return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.name === "string" &&
    typeof s.transport === "string" &&
    Array.isArray(s.args) &&
    Array.isArray(s.toolAllowlist) &&
    typeof s.credentials === "object" &&
    s.credentials !== null
  );
}

export interface AdminBackendRegistryOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key. Held in memory only. */
  apiKey: string;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

export class AdminBackendRegistry implements BackendRegistry {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly log: (message: string) => void;
  private readonly listeners = new Set<() => void>();
  private servers: ResolvedMcpServer[] = [];
  private key = JSON.stringify([]);

  constructor(options: AdminBackendRegistryOptions) {
    this.url = `${options.apiUrl.replace(/\/+$/, "")}/agents/${encodeURIComponent(options.agentId)}/mcp-servers/resolved`;
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetch ?? fetch;
    this.log = options.log ?? ((m) => console.warn(m));
  }

  async list(): Promise<BackendConfig[]> {
    return toBackendConfigs(this.servers);
  }

  allowedHosts(): string[] {
    return registeredHosts(this.servers);
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Immediate re-fetch after a backend answered 401 (admin refreshes tokens). */
  async reresolve(): Promise<void> {
    await this.refresh();
  }

  /** Fetches the registry; true when it changed. Never throws. */
  async refresh(): Promise<boolean> {
    const next = await this.fetchServers();
    if (next === null) return false;
    const key = JSON.stringify(next);
    if (key === this.key) return false;
    this.servers = next;
    this.key = key;
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch {
        this.log("mcp-proxy: registry change listener threw");
      }
    }
    return true;
  }

  private async fetchServers(): Promise<ResolvedMcpServer[] | null> {
    let response: Response;
    try {
      response = await this.fetchFn(this.url, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        },
      });
    } catch {
      // The error text may echo request details; log nothing more.
      this.log("mcp-proxy: registry fetch failed; keeping current registry");
      return null;
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return [];
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      this.log(
        `mcp-proxy: registry fetch returned ${response.status}; keeping current registry`,
      );
      return null;
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      this.log("mcp-proxy: registry response is not JSON; keeping current");
      return null;
    }
    const servers = (body as { servers?: unknown } | null)?.servers;
    if (!Array.isArray(servers) || !servers.every(isResolvedServer)) {
      this.log("mcp-proxy: registry response is malformed; keeping current");
      return null;
    }
    // Entries with a transport this runtime does not handle yet (e.g. a
    // `builtin` entry) are skipped, not treated as a malformed payload.
    return servers.filter((s) => isSupportedTransport(s.transport));
  }
}
