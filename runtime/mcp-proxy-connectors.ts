/**
 * runtime/mcp-proxy-connectors.ts
 *
 * Backend connectors for the MCP proxy (`BackendConnector` from
 * ./mcp-proxy.ts). Credentials come from `BackendConfig.settings`, are held in
 * memory only, and are never logged or put in an error message.
 *
 * Two backend kinds, chosen by `settings.transport`:
 *
 * - `"stdio"`: a bun script spawned as `bun --preload mcp-proxy-lockdown.ts
 *   <script> ...args`. The credentials are in the child's env, and the preload
 *   makes the child non-dumpable (prctl PR_SET_DUMPABLE = 0) before any backend
 *   code runs, so a same-uid sibling cannot read /proc/<pid>/environ. The
 *   preload checks itself and exits with a marker if it cannot lock down; after
 *   connecting, the connector re-checks the child from outside. Either failure
 *   is a clear error and the backend is closed, never left running exposed.
 * - `"http"` / `"sse"`: a remote MCP server over https. Credentials are sent as
 *   request headers. `"http"` tries streamable HTTP and falls back to the
 *   legacy SSE transport; `"sse"` uses SSE only. The URL must be https and its
 *   host must be one of the connector's registered `allowedHosts`; every request
 *   is made with `redirect: "manual"` and a 3xx is an error, so the auth header
 *   is never re-sent anywhere else.
 *
 * Every client a connector returns is wrapped so each configured credential
 * value is replaced with `[REDACTED]` in tool listings, tool results
 * (including nested content and structuredContent) and thrown errors.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  FetchLike,
  Transport,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type BackendClient,
  type BackendConfig,
  type BackendConnector,
  BackendUnauthorizedError,
} from "./mcp-proxy.ts";
import { isProcessLockedDown } from "./process-hardening.ts";

// ─── Settings ─────────────────────────────────────────────────────────────────

/** A bun script backend; its credentials travel in the child's env. */
export interface StdioBackendSettings {
  readonly transport: "stdio";
  /** Path of the bun-runnable script to spawn under the lockdown preload. */
  readonly script: string;
  readonly args?: readonly string[];
  /** Non-secret env for the child (merged over a minimal default env). */
  readonly env?: Readonly<Record<string, string>>;
  /** Secret env for the child; every value is redacted from results. */
  readonly credentialEnv: Readonly<Record<string, string>>;
}

/** A remote MCP server over https; credentials travel as request headers. */
export interface RemoteHttpBackendSettings {
  readonly transport: "http" | "sse";
  /** https URL of the MCP endpoint; its host must be a registered host. */
  readonly url: string;
  /** Auth headers, e.g. `{ Authorization: "Sentry-Bearer <token>" }`. */
  readonly headers: Readonly<Record<string, string>>;
}

export type BackendSettings = StdioBackendSettings | RemoteHttpBackendSettings;

/** Thrown for invalid settings or a refused connection; never holds a secret. */
export class BackendConnectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackendConnectError";
  }
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Checks `value` is a record of non-empty strings with valid keys. */
function stringMap(
  name: string,
  field: string,
  value: unknown,
  keyPattern: RegExp,
  requireNonEmpty: boolean,
): Record<string, string> {
  if (!isRecord(value)) {
    throw new BackendConnectError(
      `backend "${name}": settings.${field} must be an object of strings`,
    );
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    // Keys are names, not secrets; values are never echoed.
    if (!keyPattern.test(k)) {
      throw new BackendConnectError(
        `backend "${name}": settings.${field} has an invalid key`,
      );
    }
    if (typeof v !== "string" || (requireNonEmpty && v === "")) {
      throw new BackendConnectError(
        `backend "${name}": settings.${field}.${k} must be a non-empty string`,
      );
    }
    out[k] = v;
  }
  return out;
}

/** Validates `config.settings`. Error messages never contain setting values. */
export function parseBackendSettings(
  name: string,
  settings: unknown,
): BackendSettings {
  if (!isRecord(settings)) {
    throw new BackendConnectError(`backend "${name}": settings are required`);
  }
  if (settings.transport === "stdio") {
    if (typeof settings.script !== "string" || settings.script === "") {
      throw new BackendConnectError(
        `backend "${name}": settings.script must be a non-empty string`,
      );
    }
    let args: string[] | undefined;
    if (settings.args !== undefined) {
      if (
        !Array.isArray(settings.args) ||
        settings.args.some((a) => typeof a !== "string")
      ) {
        throw new BackendConnectError(
          `backend "${name}": settings.args must be an array of strings`,
        );
      }
      args = settings.args as string[];
    }
    return {
      transport: "stdio",
      script: settings.script,
      args,
      env:
        settings.env === undefined
          ? undefined
          : stringMap(name, "env", settings.env, ENV_NAME, false),
      credentialEnv: stringMap(
        name,
        "credentialEnv",
        settings.credentialEnv,
        ENV_NAME,
        true,
      ),
    };
  }
  if (settings.transport === "http" || settings.transport === "sse") {
    if (typeof settings.url !== "string" || settings.url === "") {
      throw new BackendConnectError(
        `backend "${name}": settings.url must be a non-empty string`,
      );
    }
    return {
      transport: settings.transport,
      url: settings.url,
      headers: stringMap(name, "headers", settings.headers, HEADER_NAME, true),
    };
  }
  throw new BackendConnectError(
    `backend "${name}": settings.transport must be "stdio", "http" or "sse"`,
  );
}

// ─── Redaction ────────────────────────────────────────────────────────────────

export const REDACTED: string = "[REDACTED]";

/**
 * Every value that must never reach Claude: each credential env value, each
 * header value, and the part of a header value after its auth scheme (so the
 * bare token is caught too).
 */
export function collectCredentials(settings: BackendSettings): string[] {
  const out = new Set<string>();
  const add = (v: string) => {
    if (v !== "") out.add(v);
  };
  if (settings.transport === "stdio") {
    for (const v of Object.values(settings.credentialEnv)) add(v);
  } else {
    for (const v of Object.values(settings.headers)) {
      add(v);
      const space = v.indexOf(" ");
      if (space > 0) add(v.slice(space + 1).trim());
    }
  }
  return [...out];
}

/** Replaces every credential occurrence in every string of `value`. */
export function redactValue<T>(value: T, credentials: readonly string[]): T {
  const ordered = credentials.filter((c) => c !== "");
  ordered.sort((a, b) => b.length - a.length); // longest first
  if (ordered.length === 0) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      let s = v;
      for (const c of ordered) s = s.split(c).join(REDACTED);
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (isRecord(v)) {
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v))
        out[walk(k) as string] = walk(item);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** Wraps `client` so listings, results and errors are credential-free. */
export function redactBackendClient(
  client: BackendClient,
  credentials: readonly string[],
): BackendClient {
  return {
    listTools: async () => {
      try {
        return redactValue(await client.listTools(), credentials);
      } catch (err) {
        throw redactedError(err, credentials);
      }
    },
    callTool: async (name, args) => {
      try {
        return redactValue(await client.callTool(name, args), credentials);
      } catch (err) {
        throw redactedError(err, credentials);
      }
    },
    close: () => client.close(),
  };
}

function redactedError(err: unknown, credentials: readonly string[]): Error {
  // Fixed message, no details: safe to keep so the proxy can recover from it.
  if (err instanceof BackendUnauthorizedError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new Error(redactValue(message, credentials));
}

// ─── Remote HTTP ──────────────────────────────────────────────────────────────

/** A policy refusal (non-https, unregistered host, redirect). */
class RemotePolicyError extends BackendConnectError {}

function requestUrl(input: string | URL | Request): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

function assertAllowedUrl(
  name: string,
  url: URL,
  allowedHosts: readonly string[],
): void {
  if (url.protocol !== "https:") {
    throw new RemotePolicyError(`backend "${name}": remote url must be https`);
  }
  if (!allowedHosts.includes(url.host)) {
    throw new RemotePolicyError(
      `backend "${name}": remote host is not a registered host`,
    );
  }
}

interface GuardedFetch {
  fetch: FetchLike;
  /** Set once a policy refusal happened; it must not trigger a fallback. */
  refused(): boolean;
  /**
   * Runs `fn` in its own call scope: a 401 on any request `fn` makes (in its
   * async context) sets `scope.unauthorized`. Scoped per call so concurrent
   * calls on one client never see or clear each other's 401.
   */
  inCall<T>(scope: CallScope, fn: () => Promise<T>): Promise<T>;
}

interface CallScope {
  unauthorized: boolean;
}

/**
 * A fetch that pins https and the registered host on every request, injects
 * the configured headers, and refuses redirects (`redirect: "manual"`, a 3xx
 * throws) so the headers can never be replayed to another location.
 */
function guardedFetch(
  name: string,
  headers: Readonly<Record<string, string>>,
  allowedHosts: readonly string[],
  baseFetch: typeof fetch,
): GuardedFetch {
  let refused = false;
  const callScope = new AsyncLocalStorage<CallScope>();
  const refuse = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      refused = true;
      throw err;
    }
  };
  const guarded = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = requestUrl(input);
    refuse(() => assertAllowedUrl(name, url, allowedHosts));
    const merged = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    for (const [k, v] of Object.entries(headers)) merged.set(k, v);
    const response = await baseFetch(url, {
      ...init,
      headers: merged,
      redirect: "manual",
    });
    if (
      (response.status >= 300 && response.status < 400) ||
      response.type === "opaqueredirect"
    ) {
      await response.body?.cancel().catch(() => {});
      refuse(() => {
        throw new RemotePolicyError(
          `backend "${name}": remote redirect refused`,
        );
      });
    }
    if (response.status === 401) {
      const scope = callScope.getStore();
      if (scope) scope.unauthorized = true;
    }
    return response;
  }) as FetchLike;
  return {
    fetch: guarded,
    refused: () => refused,
    inCall: (scope, fn) => callScope.run(scope, fn),
  };
}

const CLIENT_INFO = { name: "agent-mcp-proxy", version: "0.0.0" };

async function connectSdkClient(
  transport: Transport,
): Promise<{ client: Client } | { error: unknown }> {
  const client = new Client(CLIENT_INFO);
  try {
    await client.connect(transport);
    return { client };
  } catch (error) {
    await transport.close().catch(() => {});
    return { error };
  }
}

/** True for the SDK's own 401 errors (no auth provider, or a failed post). */
function isSdkUnauthorized(err: unknown): boolean {
  if (err instanceof UnauthorizedError) return true;
  return err instanceof StreamableHTTPError && err.code === 401;
}

function sdkBackendClient(
  client: Client,
  guard?: GuardedFetch,
  afterClose?: () => void,
): BackendClient {
  return {
    listTools: async () => (await client.listTools()).tools,
    callTool: async (name, args) => {
      const scope: CallScope = { unauthorized: false };
      const call = () => client.callTool({ name, arguments: args });
      try {
        return (await (guard
          ? guard.inCall(scope, call)
          : call())) as CallToolResult;
      } catch (err) {
        // Remote only (`guard` is set): the error text is dropped on purpose.
        if (guard && (scope.unauthorized || isSdkUnauthorized(err))) {
          throw new BackendUnauthorizedError();
        }
        throw err;
      }
    },
    close: async () => {
      try {
        await client.close();
      } finally {
        afterClose?.();
      }
    },
  };
}

async function connectRemote(
  name: string,
  settings: RemoteHttpBackendSettings,
  allowedHosts: readonly string[],
  baseFetch: typeof fetch,
): Promise<BackendClient> {
  let url: URL;
  try {
    url = new URL(settings.url);
  } catch {
    throw new BackendConnectError(`backend "${name}": remote url is invalid`);
  }
  assertAllowedUrl(name, url, allowedHosts);
  const guard = guardedFetch(name, settings.headers, allowedHosts, baseFetch);

  if (settings.transport === "http") {
    const streamable = await connectSdkClient(
      new StreamableHTTPClientTransport(url, {
        fetch: guard.fetch,
        redirectPolicy: "follow", // the guard refuses redirects itself
      }),
    );
    if ("client" in streamable)
      return sdkBackendClient(streamable.client, guard);
    if (guard.refused()) throw streamable.error;
    // Anything else (404/405/400 on initialize, ...): try legacy SSE.
  }

  const sse = await connectSdkClient(
    new SSEClientTransport(url, {
      fetch: guard.fetch,
      eventSourceInit: { fetch: guard.fetch },
      redirectPolicy: "follow",
    }),
  );
  if ("client" in sse) return sdkBackendClient(sse.client, guard);
  if (guard.refused() && sse.error instanceof BackendConnectError) {
    throw sse.error;
  }
  throw new BackendConnectError(`backend "${name}": remote connect failed`);
}

// ─── Stdio lockdown ───────────────────────────────────────────────────────────

/** Printed to stderr by the lockdown preload when it cannot lock down. */
export const LOCKDOWN_FAILED_MARKER: string = "MCP_PROXY_LOCKDOWN_FAILED";

const DEFAULT_PRELOAD = fileURLToPath(
  new URL("./mcp-proxy-lockdown.ts", import.meta.url),
);

async function connectStdio(
  name: string,
  settings: StdioBackendSettings,
  preload: string,
  bunPath: string,
): Promise<BackendClient> {
  try {
    statSync(settings.script);
  } catch {
    throw new BackendConnectError(
      `backend "${name}": stdio script not found; cannot run it under the lockdown preload`,
    );
  }
  const transport = new StdioClientTransport({
    command: bunPath,
    args: ["--preload", preload, settings.script, ...(settings.args ?? [])],
    env: {
      ...getDefaultEnvironment(),
      ...settings.env,
      ...settings.credentialEnv,
    },
    stderr: "pipe",
  });
  // Keep only a bounded tail to look for the marker; never logged or surfaced.
  let stderrTail = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4096);
  });

  const result = await connectSdkClient(transport);
  if ("error" in result) {
    if (stderrTail.includes(LOCKDOWN_FAILED_MARKER)) {
      throw new BackendConnectError(
        `backend "${name}": lockdown preload failed (prctl unavailable or ineffective); refusing to run the backend exposed`,
      );
    }
    throw new BackendConnectError(
      `backend "${name}": failed to start under the lockdown preload`,
    );
  }
  const pid = transport.pid;
  if (pid === null || !isProcessLockedDown(pid)) {
    await result.client.close().catch(() => {});
    throw new BackendConnectError(
      `backend "${name}": backend process is not locked down; refusing to run it exposed`,
    );
  }
  return sdkBackendClient(result.client);
}

// ─── Connector ────────────────────────────────────────────────────────────────

export interface BackendConnectorOptions {
  /**
   * Registered hosts (`host[:port]`) that remote-HTTP backends may use. A
   * backend whose URL host is not listed is refused before any request.
   */
  allowedHosts: readonly string[];
  /** Fetch used for remote backends; defaults to the global one. Tests inject. */
  fetch?: typeof fetch;
  /** Operational messages; receives names only, never credentials. */
  log?: (message: string) => void;
  /** Lockdown preload script; defaults to ./mcp-proxy-lockdown.ts. */
  lockdownPreload?: string;
  /** bun executable for stdio backends; defaults to the current runtime. */
  bunPath?: string;
}

/**
 * The proxy's `BackendConnector`: stdio backends under the lockdown preload,
 * remote backends over https with injected headers, all with credential
 * redaction on the returned client.
 */
export function createBackendConnector(
  options: BackendConnectorOptions,
): BackendConnector {
  const log = options.log ?? ((m: string) => console.warn(m));
  return {
    async connect(config: BackendConfig): Promise<BackendClient> {
      const settings = parseBackendSettings(config.name, config.settings);
      const credentials = collectCredentials(settings);
      try {
        const client =
          settings.transport === "stdio"
            ? await connectStdio(
                config.name,
                settings,
                options.lockdownPreload ?? DEFAULT_PRELOAD,
                options.bunPath ?? process.execPath,
              )
            : await connectRemote(
                config.name,
                settings,
                options.allowedHosts,
                options.fetch ?? fetch,
              );
        return redactBackendClient(client, credentials);
      } catch (err) {
        log(`mcp-proxy: backend "${config.name}" connector refused or failed`);
        throw redactedError(err, credentials);
      }
    },
  };
}
