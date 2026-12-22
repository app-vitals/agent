import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpProxy } from "./mcp-proxy.ts";
import {
  MCP_PROXY_PATH,
  type ProxyHttpServer,
  type RunningProxy,
  serveProxyHttp,
  startProxy,
} from "./mcp-proxy-child.ts";

const HANDOFF = {
  apiUrl: "http://admin.test/",
  agentId: "a 1",
  apiKey: "unit-fake-runtime-key-789",
};

function fakeProxy(audit: string[] = []): McpProxy {
  return new McpProxy({
    registry: {
      list: async () => [
        { name: "echo", enabled: true, allowedTools: ["say"] },
      ],
      onChange: () => () => {},
    },
    connector: {
      connect: async () => ({
        listTools: async () => [
          { name: "say", inputSchema: { type: "object" as const } },
        ],
        callTool: async () => ({ content: [{ type: "text", text: "hi" }] }),
        close: async () => {},
      }),
    },
    write: (l) => audit.push(l),
    log: () => {},
  });
}

const initBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
});
const jsonHeaders = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

let server: ProxyHttpServer | undefined;
let proxy: McpProxy | undefined;
let running: RunningProxy | undefined;

afterEach(async () => {
  await server?.stop();
  await proxy?.close();
  await running?.close();
  server = proxy = running = undefined;
});

describe("serveProxyHttp", () => {
  it("serves tools to an MCP client over streamable HTTP", async () => {
    const audit: string[] = [];
    proxy = fakeProxy(audit);
    await proxy.start();
    server = serveProxyHttp(proxy);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${server.port}${MCP_PROXY_PATH}`),
      ),
    );
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["echo__say"]);
    const result = await client.callTool({ name: "echo__say", arguments: {} });
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
    expect(audit.join("\n")).toContain('"outcome":"ok"');
    await client.close();
  });

  it("answers 404 off-path, 404 for an unknown session, 400 without one", async () => {
    proxy = fakeProxy();
    await proxy.start();
    server = serveProxyHttp(proxy);
    const base = `http://127.0.0.1:${server.port}`;
    expect((await fetch(`${base}/other`)).status).toBe(404);
    const unknown = await fetch(`${base}${MCP_PROXY_PATH}`, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": "nope" },
      body: initBody,
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toContain("Session not found");
    const get = await fetch(`${base}${MCP_PROXY_PATH}`);
    expect(get.status).toBe(400);
    expect(await get.text()).toContain("no session");
  });

  it("drops the per-request server when a sessionless POST is not initialize", async () => {
    proxy = fakeProxy();
    await proxy.start();
    server = serveProxyHttp(proxy);
    const res = await fetch(
      `http://127.0.0.1:${server.port}${MCP_PROXY_PATH}`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      },
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("closes idle sessions and caps the session count on sweep", async () => {
    proxy = fakeProxy();
    await proxy.start();
    let clock = 1_000;
    server = serveProxyHttp(proxy, { now: () => clock });
    const url = `http://127.0.0.1:${server.port}${MCP_PROXY_PATH}`;
    const open = async () => {
      const res = await fetch(url, {
        method: "POST",
        headers: jsonHeaders,
        body: initBody,
      });
      expect(res.status).toBe(200);
      return res.headers.get("mcp-session-id") as string;
    };
    const first = await open();
    // 13h later a new session's creation sweeps the idle first one.
    clock += 13 * 60 * 60_000;
    await open();
    const stale = await fetch(url, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": first },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(stale.status).toBe(404);
  });

  it("evicts the least recently used session beyond the cap", async () => {
    proxy = fakeProxy();
    await proxy.start();
    let clock = 1;
    server = serveProxyHttp(proxy, { now: () => clock++ });
    const url = `http://127.0.0.1:${server.port}${MCP_PROXY_PATH}`;
    const ids: string[] = [];
    for (let i = 0; i < 258; i++) {
      const res = await fetch(url, {
        method: "POST",
        headers: jsonHeaders,
        body: initBody,
      });
      ids.push(res.headers.get("mcp-session-id") as string);
    }
    const oldest = await fetch(url, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": ids[0] as string },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    expect(oldest.status).toBe(404);
    const newest = await fetch(url, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": ids.at(-1) as string },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
    });
    expect(newest.status).toBe(200);
  });

  it("refuses a non-loopback host", () => {
    proxy = fakeProxy();
    expect(() =>
      serveProxyHttp(proxy as McpProxy, { host: "0.0.0.0" }),
    ).toThrow();
  });
});

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("startProxy", () => {
  function adminFetch(calls: string[], servers: unknown[] = []): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${HANDOFF.apiKey}`);
      return Response.json({ servers });
    }) as unknown as typeof fetch;
  }

  it("fetches the registry, serves on a loopback port, refreshes and closes", async () => {
    const calls: string[] = [];
    running = await startProxy(HANDOFF, {
      fetch: adminFetch(calls),
      log: () => {},
      write: () => {},
    });
    expect(running.port).toBeGreaterThan(0);
    const resolved = "http://admin.test/agents/a%201/mcp-servers/resolved";
    const status = "http://admin.test/agents/a%201/mcp-servers/status";
    await until(() => calls.length >= 2);
    // The registry fetch, then the (empty) status report.
    expect(calls).toEqual([resolved, status]);
    await running.refresh();
    // A config sync re-fetches the registry and resends the status.
    await until(() => calls.length >= 4);
    expect(calls).toEqual([resolved, status, resolved, status]);
    const res = await fetch(`http://127.0.0.1:${running.port}/nope`);
    expect(res.status).toBe(404);
    await running.close();
    running = undefined;
  });

  it("reports each backend's state and advertised tools to admin", async () => {
    const bodies: unknown[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/mcp-servers/status")) {
        expect(init?.method).toBe("PUT");
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ updated: 1 });
      }
      return Response.json({
        servers: [
          {
            name: "remote",
            transport: "http",
            url: "http://127.0.0.1:1/mcp",
            args: [],
            toolAllowlist: ["x"],
            credentials: { Authorization: "Bearer unit-fake-backend-cred" },
          },
        ],
      });
    }) as unknown as typeof fetch;
    running = await startProxy(HANDOFF, {
      fetch: fetchFn,
      log: () => {},
      write: () => {},
    });
    await until(() => bodies.length >= 1);
    expect(bodies.at(-1)).toEqual({
      servers: [{ name: "remote", state: "failed", tools: [] }],
    });
    expect(JSON.stringify(bodies)).not.toContain("unit-fake-backend-cred");
  });

  it("builds a connector from the registered hosts when a server is registered", async () => {
    running = await startProxy(HANDOFF, {
      fetch: adminFetch(
        [],
        [
          {
            name: "remote",
            transport: "http",
            url: "http://127.0.0.1:1/mcp",
            args: [],
            toolAllowlist: ["x"],
            credentials: {},
          },
        ],
      ),
      log: () => {},
      write: () => {},
    });
    // The backend is unreachable; the proxy still starts and stays up.
    expect(running.port).toBeGreaterThan(0);
  });
});
