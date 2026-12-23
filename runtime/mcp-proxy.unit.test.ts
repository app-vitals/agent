/**
 * Unit tests for runtime/mcp-proxy.ts: namespacing, routing, allowlists,
 * list_changed bookkeeping and audit logging, driven through fake backends
 * (no MCP transport; the smoke test covers the SDK wiring).
 */

import { describe, expect, it } from "bun:test";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  type AuditEntry,
  assertLoopbackHost,
  type BackendClient,
  type BackendConfig,
  type BackendConnector,
  type BackendRegistry,
  BackendUnauthorizedError,
  deriveBackendState,
  isValidBackendName,
  McpProxy,
  namespacedToolName,
  splitNamespacedToolName,
} from "./mcp-proxy.ts";

// ─── Fakes ────────────────────────────────────────────────────────────────────

const SECRET = "sk-fake-secret-value-123";

function tool(name: string): Tool {
  return { name, description: `does ${name}`, inputSchema: { type: "object" } };
}

class FakeRegistry implements BackendRegistry {
  configs: BackendConfig[];
  private listeners = new Set<() => void>();
  constructor(configs: BackendConfig[]) {
    this.configs = configs;
  }
  async list(): Promise<BackendConfig[]> {
    return this.configs;
  }
  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  set(configs: BackendConfig[]): void {
    this.configs = configs;
    for (const cb of this.listeners) cb();
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
}

interface FakeBackend {
  tools: Tool[];
  call?: (
    tool: string,
    args?: Record<string, unknown>,
  ) => Promise<CallToolResult>;
  failConnect?: boolean;
}

class FakeConnector implements BackendConnector {
  readonly calls: {
    backend: string;
    tool: string;
    args?: Record<string, unknown>;
  }[] = [];
  readonly closed: string[] = [];
  readonly connected: string[] = [];
  constructor(private readonly backends: Record<string, FakeBackend>) {}
  async connect(config: BackendConfig): Promise<BackendClient> {
    const backend = this.backends[config.name];
    if (!backend || backend.failConnect) {
      throw new Error(`connect failed with token ${SECRET}`);
    }
    this.connected.push(config.name);
    return {
      listTools: async () => backend.tools,
      callTool: async (name, args) => {
        this.calls.push({ backend: config.name, tool: name, args });
        if (backend.call) return backend.call(name, args);
        return { content: [{ type: "text", text: `${config.name}:${name}` }] };
      },
      close: async () => {
        this.closed.push(config.name);
      },
    };
  }
}

function cfg(
  name: string,
  allowedTools: string[],
  enabled = true,
): BackendConfig {
  return { name, enabled, allowedTools, settings: { token: SECRET } };
}

function setup(
  configs: BackendConfig[],
  backends: Record<string, FakeBackend>,
) {
  const registry = new FakeRegistry(configs);
  const connector = new FakeConnector(backends);
  const audit: AuditEntry[] = [];
  const logs: string[] = [];
  let listChanged = 0;
  const proxy = new McpProxy({
    registry,
    connector,
    audit: (e) => audit.push(e),
    log: (m) => logs.push(m),
    onToolListChanged: () => {
      listChanged++;
    },
  });
  return {
    registry,
    connector,
    audit,
    logs,
    proxy,
    listChanged: () => listChanged,
  };
}

const twoBackends = {
  alpha: { tools: [tool("read"), tool("write"), tool("delete")] },
  beta: { tools: [tool("search")] },
};

function textOf(result: CallToolResult): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

// ─── Names ────────────────────────────────────────────────────────────────────

describe("tool namespacing", () => {
  it("joins backend and tool with a double underscore", () => {
    expect(namespacedToolName("alpha", "read")).toBe("alpha__read");
  });

  it("splits at the first separator so tool names may contain it", () => {
    expect(splitNamespacedToolName("alpha__read__all")).toEqual({
      backend: "alpha",
      tool: "read__all",
    });
  });

  it("returns null when there is no separator or an empty part", () => {
    expect(splitNamespacedToolName("read")).toBeNull();
    expect(splitNamespacedToolName("__read")).toBeNull();
    expect(splitNamespacedToolName("alpha__")).toBeNull();
  });

  it("validates backend names", () => {
    expect(isValidBackendName("alpha")).toBe(true);
    expect(isValidBackendName("my-backend_2")).toBe(true);
    expect(isValidBackendName("a__b")).toBe(false);
    expect(isValidBackendName("a_")).toBe(false);
    expect(isValidBackendName("_a")).toBe(false);
    expect(isValidBackendName("")).toBe(false);
    expect(isValidBackendName("a b")).toBe(false);
  });
});

// ─── Listing and routing ──────────────────────────────────────────────────────

describe("McpProxy listing and routing", () => {
  it("warns with the backend name when the allowlist leaves zero tools", async () => {
    const t = setup([cfg("alpha", [])], twoBackends);
    await t.proxy.start();
    expect(t.logs).toEqual(['mcp-proxy: backend "alpha" exposes zero tools']);
  });

  it("lists every enabled backend's allowed tools, namespaced", async () => {
    const t = setup(
      [cfg("alpha", ["read", "write"]), cfg("beta", ["search"])],
      twoBackends,
    );
    await t.proxy.start();
    const names = t.proxy.listTools().map((x) => x.name);
    expect(names.sort()).toEqual([
      "alpha__read",
      "alpha__write",
      "beta__search",
    ]);
    const read = t.proxy.listTools().find((x) => x.name === "alpha__read");
    expect(read?.description).toBe("does read");
    await t.proxy.close();
  });

  it("routes a call to the right backend with the un-namespaced tool name", async () => {
    const t = setup(
      [cfg("alpha", ["read"]), cfg("beta", ["search"])],
      twoBackends,
    );
    await t.proxy.start();
    const result = await t.proxy.callTool("beta__search", { q: "x" });
    expect(textOf(result)).toBe("beta:search");
    expect(t.connector.calls).toEqual([
      { backend: "beta", tool: "search", args: { q: "x" } },
    ]);
    await t.proxy.close();
  });

  it("neither lists nor calls a tool outside the allowlist", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["alpha__read"]);
    const result = await t.proxy.callTool("alpha__delete", {});
    expect(result.isError).toBe(true);
    expect(t.connector.calls).toEqual([]);
    expect(t.audit).toEqual([
      { backend: "alpha", tool: "delete", outcome: "denied" },
    ]);
    await t.proxy.close();
  });

  it("does not list an allowlisted tool the backend does not offer", async () => {
    const t = setup([cfg("alpha", ["read", "missing"])], twoBackends);
    await t.proxy.start();
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["alpha__read"]);
    const result = await t.proxy.callTool("alpha__missing", {});
    expect(result.isError).toBe(true);
    await t.proxy.close();
  });

  it("skips disabled backends without connecting them", async () => {
    const t = setup(
      [cfg("alpha", ["read"]), cfg("beta", ["search"], false)],
      twoBackends,
    );
    await t.proxy.start();
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["alpha__read"]);
    expect(t.connector.connected).toEqual(["alpha"]);
    const result = await t.proxy.callTool("beta__search", {});
    expect(result.isError).toBe(true);
    await t.proxy.close();
  });

  it("rejects backends whose name contains the separator", async () => {
    const t = setup([cfg("bad__name", ["read"]), cfg("alpha", ["read"])], {
      ...twoBackends,
      bad__name: { tools: [tool("read")] },
    });
    await t.proxy.start();
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["alpha__read"]);
    expect(t.connector.connected).toEqual(["alpha"]);
    expect(t.logs.some((l) => l.includes("invalid backend name"))).toBe(true);
    await t.proxy.close();
  });

  it("returns an error result for unknown tools instead of throwing", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    for (const name of ["nope", "ghost__read", "alpha__nope"]) {
      const result = await t.proxy.callTool(name, {});
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Unknown tool");
    }
    expect(t.audit.map((e) => e.outcome)).toEqual([
      "denied",
      "denied",
      "denied",
    ]);
    expect(t.audit[0]).toEqual({
      backend: null,
      tool: "nope",
      outcome: "denied",
    });
    await t.proxy.close();
  });
});

// ─── Failures ─────────────────────────────────────────────────────────────────

class ReresolvableRegistry extends FakeRegistry {
  reresolves = 0;
  onReresolve?: () => void;
  async reresolve(): Promise<void> {
    this.reresolves++;
    this.onReresolve?.();
  }
}

function setupReresolve(statuses: Array<"401" | "ok">) {
  const registry = new ReresolvableRegistry([cfg("alpha", ["read"])]);
  const audit: AuditEntry[] = [];
  const logs: string[] = [];
  const attempts: string[] = [];
  let connects = 0;
  const closed: number[] = [];
  const connector: BackendConnector = {
    async connect(config) {
      const n = ++connects;
      return {
        listTools: async () => [tool("read")],
        callTool: async () => {
          const next = statuses.shift() ?? "ok";
          attempts.push(`${n}:${next}`);
          if (next === "401") throw new BackendUnauthorizedError();
          return { content: [{ type: "text", text: `fresh-${config.name}` }] };
        },
        close: async () => {
          closed.push(n);
        },
      };
    },
  };
  const proxy = new McpProxy({
    registry,
    connector,
    audit: (e) => audit.push(e),
    log: (m) => logs.push(m),
  });
  return { registry, proxy, audit, logs, attempts, closed };
}

describe("McpProxy 401 re-resolve", () => {
  it("re-resolves once, reconnects and retries once on a 401, then succeeds", async () => {
    const t = setupReresolve(["401", "ok"]);
    await t.proxy.start();
    const result = await t.proxy.callTool("alpha__read", {});
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toBe("fresh-alpha");
    expect(t.registry.reresolves).toBe(1);
    expect(t.attempts).toEqual(["1:401", "2:ok"]);
    expect(t.closed).toEqual([1]);
    expect(t.audit).toEqual([
      { backend: "alpha", tool: "read", outcome: "ok" },
    ]);
    await t.proxy.close();
  });

  it("returns a reconnect-needed error after a second 401, with no token", async () => {
    const t = setupReresolve(["401", "401", "ok"]);
    await t.proxy.start();
    const result = await t.proxy.callTool("alpha__read", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('"alpha"');
    expect(textOf(result)).toMatch(/reconnect/i);
    expect(t.registry.reresolves).toBe(1);
    expect(t.attempts).toEqual(["1:401", "2:401"]);
    expect(t.audit).toEqual([
      { backend: "alpha", tool: "read", outcome: "error" },
    ]);
    const all = JSON.stringify([textOf(result), t.logs, t.audit]);
    expect(all).not.toContain(SECRET);
    await t.proxy.close();
  });

  it("does not re-resolve on a non-401 failure", async () => {
    const registry = new ReresolvableRegistry([cfg("alpha", ["read"])]);
    const connector = new FakeConnector({
      alpha: {
        tools: [tool("read")],
        call: async () => {
          throw new Error(`boom ${SECRET}`);
        },
      },
    });
    const proxy = new McpProxy({
      registry,
      connector,
      audit: () => {},
      log: () => {},
    });
    await proxy.start();
    const result = await proxy.callTool("alpha__read", {});
    expect(result.isError).toBe(true);
    expect(registry.reresolves).toBe(0);
    expect(connector.connected).toEqual(["alpha"]);
    await proxy.close();
  });

  it("behaves as a generic failure when the registry has no reresolve hook", async () => {
    const t = setup([cfg("alpha", ["read"])], {
      alpha: {
        tools: [tool("read")],
        call: async () => {
          throw new BackendUnauthorizedError();
        },
      },
    });
    await t.proxy.start();
    const result = await t.proxy.callTool("alpha__read", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Tool alpha__read failed in backend "alpha"');
    expect(t.connector.connected).toEqual(["alpha"]);
    await t.proxy.close();
  });

  it("returns reconnect-needed when the reconnect itself fails", async () => {
    const t = setupReresolve(["401"]);
    await t.proxy.start();
    t.registry.onReresolve = () => {
      t.registry.configs = [];
    };
    const result = await t.proxy.callTool("alpha__read", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/reconnect/i);
    expect(t.attempts).toEqual(["1:401"]);
    await t.proxy.close();
  });

  it("shares one re-resolve between concurrent 401s on a backend", async () => {
    const t = setupReresolve(["401", "401", "ok", "ok"]);
    await t.proxy.start();
    const [a, b] = await Promise.all([
      t.proxy.callTool("alpha__read", {}),
      t.proxy.callTool("alpha__read", {}),
    ]);
    expect(a.isError).toBeUndefined();
    expect(b.isError).toBeUndefined();
    expect(t.registry.reresolves).toBe(1);
    await t.proxy.close();
  });
});

describe("McpProxy failures", () => {
  it("audits a throwing backend call as error and leaks no secret or stack", async () => {
    const t = setup([cfg("alpha", ["read"])], {
      alpha: {
        tools: [tool("read")],
        call: async () => {
          throw new Error(`upstream rejected token ${SECRET}`);
        },
      },
    });
    await t.proxy.start();
    const result = await t.proxy.callTool("alpha__read", {});
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("at ");
    expect(t.audit).toEqual([
      { backend: "alpha", tool: "read", outcome: "error" },
    ]);
    expect(JSON.stringify(t.logs)).not.toContain(SECRET);
    await t.proxy.close();
  });

  it("audits a backend isError result as error and passes it through", async () => {
    const t = setup([cfg("alpha", ["read"])], {
      alpha: {
        tools: [tool("read")],
        call: async () => ({
          isError: true,
          content: [{ type: "text", text: "not found" }],
        }),
      },
    });
    await t.proxy.start();
    const result = await t.proxy.callTool("alpha__read", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("not found");
    expect(t.audit).toEqual([
      { backend: "alpha", tool: "read", outcome: "error" },
    ]);
    await t.proxy.close();
  });

  it("keeps the other backends when one fails to connect, without logging the error text", async () => {
    const t = setup([cfg("alpha", ["read"]), cfg("beta", ["search"])], {
      alpha: { tools: [tool("read")], failConnect: true },
      beta: { tools: [tool("search")] },
    });
    await t.proxy.start();
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["beta__search"]);
    expect(t.logs.some((l) => l.includes("alpha"))).toBe(true);
    expect(JSON.stringify(t.logs)).not.toContain(SECRET);
    await t.proxy.close();
  });

  it("retries a backend that failed to connect on the next sync", async () => {
    const backends: Record<string, FakeBackend> = {
      alpha: { tools: [tool("read")], failConnect: true },
    };
    const t = setup([cfg("alpha", ["read"])], backends);
    await t.proxy.start();
    expect(t.proxy.listTools()).toEqual([]);
    backends.alpha.failConnect = false;
    await t.proxy.sync();
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["alpha__read"]);
    expect(t.listChanged()).toBe(1);
    await t.proxy.close();
  });

  it("keeps the current backends when the registry list fails", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    t.registry.list = async () => {
      throw new Error(`registry down ${SECRET}`);
    };
    await t.proxy.sync();
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["alpha__read"]);
    expect(JSON.stringify(t.logs)).not.toContain(SECRET);
    await t.proxy.close();
  });
});

// ─── Changes ──────────────────────────────────────────────────────────────────

describe("McpProxy backend changes", () => {
  it("emits list_changed when a backend is added", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    expect(t.listChanged()).toBe(0);
    t.registry.set([cfg("alpha", ["read"]), cfg("beta", ["search"])]);
    await t.proxy.sync();
    expect(t.listChanged()).toBe(1);
    expect(
      t.proxy
        .listTools()
        .map((x) => x.name)
        .sort(),
    ).toEqual(["alpha__read", "beta__search"]);
    await t.proxy.close();
  });

  it("emits list_changed and closes the client when a backend is removed", async () => {
    const t = setup(
      [cfg("alpha", ["read"]), cfg("beta", ["search"])],
      twoBackends,
    );
    await t.proxy.start();
    t.registry.set([cfg("alpha", ["read"])]);
    await t.proxy.sync();
    expect(t.listChanged()).toBe(1);
    expect(t.connector.closed).toEqual(["beta"]);
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["alpha__read"]);
    const result = await t.proxy.callTool("beta__search", {});
    expect(result.isError).toBe(true);
    await t.proxy.close();
  });

  it("closes the client when a backend is disabled", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    t.registry.set([cfg("alpha", ["read"], false)]);
    await t.proxy.sync();
    expect(t.connector.closed).toEqual(["alpha"]);
    expect(t.listChanged()).toBe(1);
    await t.proxy.close();
  });

  it("reconnects a backend whose config changed and applies the new allowlist", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    t.registry.set([cfg("alpha", ["read", "write"])]);
    await t.proxy.sync();
    expect(t.connector.closed).toEqual(["alpha"]);
    expect(t.connector.connected).toEqual(["alpha", "alpha"]);
    expect(
      t.proxy
        .listTools()
        .map((x) => x.name)
        .sort(),
    ).toEqual(["alpha__read", "alpha__write"]);
    expect(t.listChanged()).toBe(1);
    await t.proxy.close();
  });

  it("does not emit list_changed when nothing changed", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    await t.proxy.sync();
    expect(t.listChanged()).toBe(0);
    expect(t.connector.connected).toEqual(["alpha"]);
    await t.proxy.close();
  });

  it("resyncs on registry onChange and unsubscribes on close", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    expect(t.registry.listenerCount).toBe(1);
    t.registry.set([cfg("beta", ["search"])]);
    await t.proxy.sync();
    expect(t.proxy.listTools().map((x) => x.name)).toEqual(["beta__search"]);
    await t.proxy.close();
    expect(t.registry.listenerCount).toBe(0);
    expect(t.connector.closed.sort()).toEqual(["alpha", "beta"]);
  });

  it("keeps syncing when onToolListChanged throws", async () => {
    const registry = new FakeRegistry([cfg("alpha", ["read"])]);
    const connector = new FakeConnector(twoBackends);
    const logs: string[] = [];
    let calls = 0;
    const proxy = new McpProxy({
      registry,
      connector,
      audit: () => {},
      log: (m) => logs.push(m),
      onToolListChanged: () => {
        calls++;
        throw new Error("listener broke");
      },
    });
    await proxy.start();
    registry.set([cfg("alpha", ["read"]), cfg("beta", ["search"])]);
    await expect(proxy.sync()).resolves.toBeUndefined();
    expect(calls).toBe(1);
    expect(logs).toContain("mcp-proxy: onToolListChanged threw");

    // A later sync still runs and applies the next change.
    registry.set([cfg("beta", ["search"])]);
    await expect(proxy.sync()).resolves.toBeUndefined();
    expect(proxy.listTools().map((x) => x.name)).toEqual(["beta__search"]);
    expect(calls).toBe(2);
    await proxy.close();
  });
});

// ─── Audit ────────────────────────────────────────────────────────────────────

describe("McpProxy audit log", () => {
  it("records backend, tool and outcome only, never arguments or credentials", async () => {
    const t = setup([cfg("alpha", ["read"])], twoBackends);
    await t.proxy.start();
    await t.proxy.callTool("alpha__read", { password: SECRET });
    expect(t.audit).toEqual([
      { backend: "alpha", tool: "read", outcome: "ok" },
    ]);
    expect(Object.keys(t.audit[0]).sort()).toEqual([
      "backend",
      "outcome",
      "tool",
    ]);
    expect(JSON.stringify(t.audit)).not.toContain(SECRET);
    await t.proxy.close();
  });

  it("writes one JSON line per call by default", async () => {
    const lines: string[] = [];
    const proxy = new McpProxy({
      registry: new FakeRegistry([cfg("alpha", ["read"])]),
      connector: new FakeConnector(twoBackends),
      log: () => {},
      write: (line) => lines.push(line),
    });
    await proxy.start();
    await proxy.callTool("alpha__read", { password: SECRET });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      event: "mcp_proxy_call",
      backend: "alpha",
      tool: "read",
      outcome: "ok",
    });
    expect(lines[0]).not.toContain(SECRET);
    await proxy.close();
  });
});

// ─── Backend status ───────────────────────────────────────────────────────────

describe("deriveBackendState", () => {
  it("is connected when at least one advertised tool is allowed", () => {
    expect(
      deriveBackendState({
        outcome: "connected",
        advertised: ["read", "write"],
        allowed: ["read"],
      }),
    ).toBe("connected");
  });

  it("is zero_tools when connected but the allowlist matches nothing", () => {
    expect(
      deriveBackendState({
        outcome: "connected",
        advertised: ["read"],
        allowed: [],
      }),
    ).toBe("zero_tools");
    expect(
      deriveBackendState({
        outcome: "connected",
        advertised: [],
        allowed: ["read"],
      }),
    ).toBe("zero_tools");
  });

  it("is failed after a connect or list failure", () => {
    expect(deriveBackendState({ outcome: "connect_failed" })).toBe("failed");
    expect(deriveBackendState({ outcome: "list_failed" })).toBe("failed");
  });

  it("is needs_reconnect on a 401 and stays so while connecting keeps failing", () => {
    expect(deriveBackendState({ outcome: "unauthorized" })).toBe(
      "needs_reconnect",
    );
    expect(
      deriveBackendState({
        outcome: "connect_failed",
        previous: "needs_reconnect",
      }),
    ).toBe("needs_reconnect");
    expect(
      deriveBackendState({
        outcome: "connected",
        advertised: ["read"],
        allowed: ["read"],
        previous: "needs_reconnect",
      }),
    ).toBe("connected");
  });
});

describe("McpProxy backend status", () => {
  it("reports each enabled backend's state and advertised tools (before the allowlist)", async () => {
    const t = setup(
      [
        cfg("alpha", ["read"]),
        cfg("beta", []),
        cfg("gamma", ["x"]),
        cfg("off", ["read"], false),
      ],
      {
        ...twoBackends,
        gamma: { tools: [], failConnect: true },
      },
    );
    await t.proxy.start();
    expect(t.proxy.backendStatus()).toEqual([
      {
        name: "alpha",
        state: "connected",
        tools: ["read", "write", "delete"],
      },
      { name: "beta", state: "zero_tools", tools: ["search"] },
      { name: "gamma", state: "failed", tools: [] },
    ]);
    const all = JSON.stringify(t.proxy.backendStatus());
    expect(all).not.toContain(SECRET);
    await t.proxy.close();
  });

  it("is failed when listing tools fails", async () => {
    const registry = new FakeRegistry([cfg("alpha", ["read"])]);
    const proxy = new McpProxy({
      registry,
      connector: {
        connect: async () => ({
          listTools: async () => {
            throw new Error(`list failed ${SECRET}`);
          },
          callTool: async () => ({ content: [] }),
          close: async () => {},
        }),
      },
      audit: () => {},
      log: () => {},
    });
    await proxy.start();
    expect(proxy.backendStatus()).toEqual([
      { name: "alpha", state: "failed", tools: [] },
    ]);
    await proxy.close();
  });

  it("is needs_reconnect when connecting answers 401", async () => {
    const registry = new FakeRegistry([cfg("alpha", ["read"])]);
    const proxy = new McpProxy({
      registry,
      connector: {
        connect: async () => {
          throw new BackendUnauthorizedError();
        },
      },
      audit: () => {},
      log: () => {},
    });
    await proxy.start();
    expect(proxy.backendStatus()).toEqual([
      { name: "alpha", state: "needs_reconnect", tools: [] },
    ]);
    await proxy.close();
  });

  it("drops a backend's status when it is removed or disabled, and follows a recovery", async () => {
    const backends: Record<string, FakeBackend> = {
      alpha: { tools: [tool("read")], failConnect: true },
      beta: { tools: [tool("search")] },
    };
    const t = setup(
      [cfg("alpha", ["read"]), cfg("beta", ["search"])],
      backends,
    );
    await t.proxy.start();
    expect(t.proxy.backendStatus().map((s) => s.state)).toEqual([
      "failed",
      "connected",
    ]);
    backends.alpha.failConnect = false;
    t.registry.configs = [
      cfg("alpha", ["read"]),
      cfg("beta", ["search"], false),
    ];
    await t.proxy.sync();
    expect(t.proxy.backendStatus()).toEqual([
      { name: "alpha", state: "connected", tools: ["read"] },
    ]);
    await t.proxy.close();
  });

  it("marks needs_reconnect after a failed 401 recovery and notifies", async () => {
    const registry = new ReresolvableRegistry([cfg("alpha", ["read"])]);
    let connects = 0;
    let changes = 0;
    const proxy = new McpProxy({
      registry,
      connector: {
        async connect() {
          connects++;
          return {
            listTools: async () => [tool("read")],
            callTool: async () => {
              throw new BackendUnauthorizedError();
            },
            close: async () => {},
          };
        },
      },
      audit: () => {},
      log: () => {},
      onStatusChange: () => {
        changes++;
      },
    });
    await proxy.start();
    const before = changes;
    expect(before).toBeGreaterThan(0);
    const result = await proxy.callTool("alpha__read", {});
    expect(result.isError).toBe(true);
    expect(connects).toBe(2);
    expect(proxy.backendStatus()).toEqual([
      { name: "alpha", state: "needs_reconnect", tools: ["read"] },
    ]);
    expect(changes).toBeGreaterThan(before);
    await proxy.close();
  });

  it("keeps syncing when onStatusChange throws", async () => {
    const registry = new FakeRegistry([cfg("alpha", ["read"])]);
    const logs: string[] = [];
    const proxy = new McpProxy({
      registry,
      connector: new FakeConnector(twoBackends),
      audit: () => {},
      log: (m) => logs.push(m),
      onStatusChange: () => {
        throw new Error("listener bug");
      },
    });
    await proxy.start();
    expect(proxy.backendStatus()[0]?.state).toBe("connected");
    expect(logs).toContain("mcp-proxy: onStatusChange threw");
    await proxy.close();
  });
});

// ─── Loopback guard ───────────────────────────────────────────────────────────

describe("assertLoopbackHost", () => {
  it("accepts loopback hosts", () => {
    expect(assertLoopbackHost("127.0.0.1")).toBe("127.0.0.1");
    expect(assertLoopbackHost("::1")).toBe("::1");
    expect(assertLoopbackHost("localhost")).toBe("localhost");
  });

  it("refuses any other host", () => {
    for (const host of ["0.0.0.0", "::", "10.0.0.5", "example.test", ""]) {
      expect(() => assertLoopbackHost(host)).toThrow(/loopback/);
    }
  });
});
