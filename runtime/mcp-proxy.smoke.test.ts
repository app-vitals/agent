/**
 * Smoke test for runtime/mcp-proxy.ts over real MCP SDK wiring: backend MCP
 * servers and the proxy's own server talk over in-memory transports
 * (InMemoryTransport.createLinkedPair), and an SDK client drives tools/list,
 * tools/call and the tools/list_changed notification end to end.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  type AuditEntry,
  type BackendClient,
  type BackendConfig,
  type BackendConnector,
  type BackendRegistry,
  McpProxy,
} from "./mcp-proxy.ts";

const SECRET = "smoke-fake-credential-456";

/** A real SDK MCP server offering `tools`, each echoing its arguments. */
function backendServer(name: string, tools: string[]): Server {
  const server = new Server(
    { name, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t,
      inputSchema: { type: "object" as const },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "explode") throw new Error(`boom ${SECRET}`);
    return {
      content: [
        {
          type: "text",
          text: `${name}.${req.params.name}(${JSON.stringify(req.params.arguments ?? {})})`,
        },
      ],
    };
  });
  return server;
}

/** Connects an SDK client to an in-memory backend server per config. */
class InMemoryConnector implements BackendConnector {
  constructor(private readonly offered: Record<string, string[]>) {}
  async connect(config: BackendConfig): Promise<BackendClient> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = backendServer(config.name, this.offered[config.name] ?? []);
    await server.connect(serverSide);
    const client = new Client({ name: "proxy", version: "1.0.0" });
    await client.connect(clientSide);
    return {
      listTools: async () => (await client.listTools()).tools,
      callTool: async (name, args) =>
        (await client.callTool({ name, arguments: args })) as CallToolResult,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }
}

class MutableRegistry implements BackendRegistry {
  private listener: (() => void) | null = null;
  constructor(public configs: BackendConfig[]) {}
  async list(): Promise<BackendConfig[]> {
    return this.configs;
  }
  onChange(cb: () => void): () => void {
    this.listener = cb;
    return () => {
      this.listener = null;
    };
  }
  set(configs: BackendConfig[]): void {
    this.configs = configs;
    this.listener?.();
  }
}

function cfg(name: string, allowedTools: string[]): BackendConfig {
  return { name, enabled: true, allowedTools, settings: { token: SECRET } };
}

function text(result: unknown): string {
  return (result as CallToolResult).content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("");
}

describe("McpProxy over the MCP SDK", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  async function boot(configs: BackendConfig[]) {
    const registry = new MutableRegistry(configs);
    const audit: AuditEntry[] = [];
    const proxy = new McpProxy({
      registry,
      connector: new InMemoryConnector({
        alpha: ["read", "write", "explode"],
        beta: ["search"],
      }),
      audit: (e) => audit.push(e),
      log: () => {},
    });
    await proxy.start();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await proxy.createServer().connect(serverSide);
    const client = new Client({ name: "smoke", version: "1.0.0" });
    let listChanged = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChanged++;
    });
    await client.connect(clientSide);
    cleanups.push(async () => {
      await client.close();
      await proxy.close();
    });
    return { registry, proxy, client, audit, listChanged: () => listChanged };
  }

  it("lists namespaced allowed tools and routes calls to the right backend", async () => {
    const t = await boot([
      cfg("alpha", ["read", "explode"]),
      cfg("beta", ["search"]),
    ]);

    const { tools } = await t.client.listTools();
    expect(tools.map((x) => x.name).sort()).toEqual([
      "alpha__explode",
      "alpha__read",
      "beta__search",
    ]);

    const result = await t.client.callTool({
      name: "beta__search",
      arguments: { q: "hello" },
    });
    expect(text(result)).toBe('beta.search({"q":"hello"})');

    const denied = await t.client.callTool({
      name: "alpha__write",
      arguments: {},
    });
    expect(denied.isError).toBe(true);

    const failed = await t.client.callTool({
      name: "alpha__explode",
      arguments: {},
    });
    expect(failed.isError).toBe(true);

    expect(t.audit).toEqual([
      { backend: "beta", tool: "search", outcome: "ok" },
      { backend: "alpha", tool: "write", outcome: "denied" },
      { backend: "alpha", tool: "explode", outcome: "error" },
    ]);
    expect(JSON.stringify(t.audit)).not.toContain(SECRET);
  });

  it("sends tools/list_changed when a backend is added or removed", async () => {
    const t = await boot([cfg("alpha", ["read"])]);

    t.registry.set([cfg("alpha", ["read"]), cfg("beta", ["search"])]);
    await t.proxy.sync();
    await Bun.sleep(0);
    expect(t.listChanged()).toBe(1);
    expect(
      (await t.client.listTools()).tools.map((x) => x.name).sort(),
    ).toEqual(["alpha__read", "beta__search"]);

    t.registry.set([cfg("beta", ["search"])]);
    await t.proxy.sync();
    await Bun.sleep(0);
    expect(t.listChanged()).toBe(2);
    expect((await t.client.listTools()).tools.map((x) => x.name)).toEqual([
      "beta__search",
    ]);
  });
});
