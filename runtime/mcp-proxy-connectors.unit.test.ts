/**
 * Unit tests for runtime/mcp-proxy-connectors.ts: settings validation, remote
 * header injection, https/host pinning, redirect refusal, credential
 * redaction and the SSE fallback, over a fake fetch (no network). The stdio
 * lockdown is covered by mcp-proxy-connectors.smoke.test.ts.
 */

import { describe, expect, it } from "bun:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type BackendClient,
  type BackendConfig,
  BackendUnauthorizedError,
} from "./mcp-proxy.ts";
import {
  collectCredentials,
  createBackendConnector,
  parseBackendSettings,
  redactBackendClient,
  redactValue,
} from "./mcp-proxy-connectors.ts";

const TOKEN = "tok-fake-abc123XYZ";
const HOST = "mcp.example.test";
const URL_OK = `https://${HOST}/mcp`;

function config(settings: Record<string, unknown>): BackendConfig {
  return { name: "remote", enabled: true, allowedTools: ["ping"], settings };
}

type Seen = { url: string; method: string; headers: Headers };

/** Fake MCP server speaking streamable HTTP (JSON responses) or legacy SSE. */
function fakeServer(opts: {
  mode: "streamable" | "sse";
  redirectTo?: string;
  result?: CallToolResult;
}) {
  const seen: Seen[] = [];
  const enc = new TextEncoder();
  let stream: ReadableStreamDefaultController<Uint8Array> | null = null;

  function reply(msg: { id?: number; method: string }): unknown {
    if (msg.method === "initialize") {
      return {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "fake", version: "1" },
      };
    }
    if (msg.method === "tools/list") {
      return { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
    }
    return opts.result ?? { content: [{ type: "text", text: "pong" }] };
  }

  const fetchFn = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    seen.push({
      url: url.href,
      method,
      headers: new Headers(init?.headers),
    });
    if (opts.redirectTo) {
      return new Response(null, {
        status: 302,
        headers: { location: opts.redirectTo },
      });
    }
    if (opts.mode === "streamable") {
      if (method === "GET") return new Response(null, { status: 405 });
      if (method !== "POST") return new Response(null, { status: 405 });
      const msg = JSON.parse(String(init?.body));
      if (msg.id === undefined) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: reply(msg) });
    }
    // Legacy SSE: POST to the base URL is unsupported; GET opens the stream.
    if (url.pathname === "/mcp" && method === "POST") {
      return new Response(null, { status: 405 });
    }
    if (url.pathname === "/mcp" && method === "GET") {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          stream = c;
          c.enqueue(enc.encode("event: endpoint\ndata: /messages\n\n"));
        },
      });
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.pathname === "/messages" && method === "POST") {
      const msg = JSON.parse(String(init?.body));
      if (msg.id !== undefined) {
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: reply(msg),
        });
        stream?.enqueue(enc.encode(`event: message\ndata: ${payload}\n\n`));
      }
      return new Response(null, { status: 202 });
    }
    return new Response(null, { status: 404 });
  };
  return { fetch: fetchFn as typeof fetch, seen };
}

function connector(
  server: { fetch: typeof fetch },
  logs: string[] = [],
  allowedHosts: string[] = [HOST],
) {
  return createBackendConnector({
    allowedHosts,
    fetch: server.fetch,
    log: (m) => logs.push(m),
  });
}

const goodSettings = {
  transport: "http",
  url: URL_OK,
  headers: { Authorization: `Sentry-Bearer ${TOKEN}` },
};

describe("parseBackendSettings", () => {
  it("accepts stdio and remote shapes", () => {
    expect(
      parseBackendSettings("a", {
        transport: "stdio",
        script: "/x/server.ts",
        credentialEnv: { API_KEY: "v" },
      }).transport,
    ).toBe("stdio");
    expect(parseBackendSettings("a", goodSettings).transport).toBe("http");
    expect(
      parseBackendSettings("a", { ...goodSettings, transport: "sse" })
        .transport,
    ).toBe("sse");
  });

  it("rejects bad shapes without echoing credential values", () => {
    const bad: unknown[] = [
      undefined,
      {},
      { transport: "ftp" },
      { transport: "http", url: URL_OK },
      { transport: "http", url: URL_OK, headers: { A: 5 } },
      { transport: "http", url: URL_OK, headers: { A: "" } },
      { transport: "http", url: URL_OK, headers: { "bad name": TOKEN } },
      { transport: "stdio", script: "", credentialEnv: {} },
      {
        transport: "stdio",
        script: "/s.ts",
        credentialEnv: { K: TOKEN, L: 1 },
      },
      { transport: "stdio", script: "/s.ts", credentialEnv: {}, args: [1] },
    ];
    for (const settings of bad) {
      let message = "";
      try {
        parseBackendSettings("a", settings as never);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(TOKEN);
    }
  });
});

describe("remote HTTP connector", () => {
  it("injects the configured header on every request", async () => {
    const server = fakeServer({ mode: "streamable" });
    const client = await connector(server).connect(config(goodSettings));
    expect((await client.listTools()).map((t) => t.name)).toEqual(["ping"]);
    const res = await client.callTool("ping", {});
    expect(res.content).toEqual([{ type: "text", text: "pong" }]);
    expect(server.seen.length).toBeGreaterThan(2);
    for (const s of server.seen) {
      expect(s.headers.get("authorization")).toBe(`Sentry-Bearer ${TOKEN}`);
    }
    await client.close();
  });

  it("turns a 401 on a tool call into BackendUnauthorizedError without leaking the header", async () => {
    const server = fakeServer({ mode: "streamable" });
    let reject = false;
    const wrapped = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (reject && String(init?.body).includes('"tools/call"')) {
        server.seen.push({
          url: String(input),
          method: "POST",
          headers: new Headers(init?.headers),
        });
        return new Response(`denied ${TOKEN}`, { status: 401 });
      }
      return server.fetch(input, init);
    }) as typeof fetch;
    const logs: string[] = [];
    const client = await connector({ fetch: wrapped }, logs).connect(
      config(goodSettings),
    );
    reject = true;
    const err = await client.callTool("ping", {}).catch((e: Error) => e);
    expect(err).toBeInstanceOf(BackendUnauthorizedError);
    expect(JSON.stringify([(err as Error).message, logs])).not.toContain(TOKEN);
    expect((err as Error).message).not.toContain("Bearer");
    reject = false;
    await client.close();
  });

  describe("concurrent tool calls keep their own 401 signal", () => {
    // Legacy SSE surfaces a POST failure as a plain Error (no status code), so
    // only the per-call 401 signal can tell a 401 from another failure.
    /** SSE backend whose `tools/call` for a held `who` waits for `respond`. */
    function gatedSse() {
      const server = fakeServer({ mode: "sse" });
      const held = new Map<
        string,
        { reached: () => void; response: Promise<Response> }
      >();
      const wrapped = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const body = String(init?.body ?? "");
        for (const [who, h] of held) {
          if (
            body.includes('"tools/call"') &&
            body.includes(`"who":"${who}"`)
          ) {
            h.reached();
            return h.response;
          }
        }
        return server.fetch(input, init);
      }) as typeof fetch;
      const hold = (who: string) => {
        const reached = Promise.withResolvers<void>();
        const response = Promise.withResolvers<Response>();
        held.set(who, {
          reached: reached.resolve,
          response: response.promise,
        });
        return { reached: reached.promise, respond: response.resolve };
      };
      return { wrapped, hold };
    }

    /** A 401 whose body stays open until `finish` is called. */
    function held401() {
      let close!: () => void;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          close = () => c.close();
        },
      });
      return { response: new Response(body, { status: 401 }), finish: close };
    }

    it("a 401 on call A is not erased by concurrent call B", async () => {
      const s = gatedSse();
      const client = await connector({ fetch: s.wrapped }).connect(
        config({ ...goodSettings, transport: "sse" }),
      );
      const a = s.hold("a");
      const errA = client.callTool("ping", { who: "a" }).catch((e) => e);
      await a.reached;
      const r401 = held401();
      a.respond(r401.response); // A's 401 is seen; its body is still open
      await Bun.sleep(5);
      // B starts (and succeeds) while A is still handling its 401.
      await client.callTool("ping", { who: "b" });
      r401.finish();
      expect(await errA).toBeInstanceOf(BackendUnauthorizedError);
      await client.close();
    });

    it("an unrelated failure on call B is not misread as a 401", async () => {
      const s = gatedSse();
      const client = await connector({ fetch: s.wrapped }).connect(
        config({ ...goodSettings, transport: "sse" }),
      );
      const b = s.hold("b");
      const errB = client.callTool("ping", { who: "b" }).catch((e) => e);
      await b.reached;
      const a = s.hold("a");
      const errA = client.callTool("ping", { who: "a" }).catch((e) => e);
      await a.reached;
      a.respond(new Response(null, { status: 401 }));
      expect(await errA).toBeInstanceOf(BackendUnauthorizedError);
      b.respond(new Response("boom", { status: 500 }));
      const err = await errB;
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(BackendUnauthorizedError);
      await client.close();
    });
  });

  it("passes BackendUnauthorizedError through redactBackendClient", async () => {
    const inner: BackendClient = {
      listTools: async () => [],
      callTool: async () => {
        throw new BackendUnauthorizedError();
      },
      close: async () => {},
    };
    const err = await redactBackendClient(inner, [TOKEN])
      .callTool("x", {})
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(BackendUnauthorizedError);
  });

  it("never logs the header or token", async () => {
    const logs: string[] = [];
    const server = fakeServer({ mode: "streamable" });
    const client = await connector(server, logs).connect(config(goodSettings));
    await client.callTool("ping", {});
    await client.close();
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain("Sentry-Bearer");
  });

  it("refuses non-https urls before any request", async () => {
    const server = fakeServer({ mode: "streamable" });
    await expect(
      connector(server).connect(
        config({ ...goodSettings, url: `http://${HOST}/mcp` }),
      ),
    ).rejects.toThrow(/https/);
    expect(server.seen).toHaveLength(0);
  });

  it("refuses a host that is not registered", async () => {
    const server = fakeServer({ mode: "streamable" });
    const err = await connector(server)
      .connect(
        config({ ...goodSettings, url: "https://evil.example.test/mcp" }),
      )
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/registered/);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(server.seen).toHaveLength(0);
  });

  it("refuses a redirect and never re-sends the header", async () => {
    const server = fakeServer({
      mode: "streamable",
      redirectTo: "https://other.example.test/mcp",
    });
    const err = await connector(server)
      .connect(config(goodSettings))
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/redirect/);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(server.seen.every((s) => s.url.startsWith(`https://${HOST}`))).toBe(
      true,
    );
    // A redirect is a refusal, not a cue to fall back to SSE and retry.
    expect(server.seen).toHaveLength(1);
  });

  it("falls back to legacy SSE when streamable HTTP is unsupported", async () => {
    const server = fakeServer({ mode: "sse" });
    const client = await connector(server).connect(config(goodSettings));
    expect((await client.listTools()).map((t) => t.name)).toEqual(["ping"]);
    expect((await client.callTool("ping", {})).content).toEqual([
      { type: "text", text: "pong" },
    ]);
    const posts = server.seen.filter((s) => s.method === "POST");
    expect(posts.some((s) => s.url.endsWith("/messages"))).toBe(true);
    for (const s of server.seen) {
      expect(s.headers.get("authorization")).toBe(`Sentry-Bearer ${TOKEN}`);
    }
    await client.close();
  });

  it("uses SSE directly when settings.transport is sse", async () => {
    const server = fakeServer({ mode: "sse" });
    const client = await connector(server).connect(
      config({ ...goodSettings, transport: "sse" }),
    );
    expect((await client.listTools()).length).toBe(1);
    expect(
      server.seen.some((s) => s.method === "POST" && s.url.endsWith("/mcp")),
    ).toBe(false);
    await client.close();
  });

  it("redacts the credential from tool results", async () => {
    const server = fakeServer({
      mode: "streamable",
      result: {
        content: [{ type: "text", text: `auth was ${TOKEN}!` }],
        structuredContent: { nested: [{ v: `x${TOKEN}` }] },
      },
    });
    const client = await connector(server).connect(config(goodSettings));
    const res = await client.callTool("ping", {});
    expect(JSON.stringify(res)).not.toContain(TOKEN);
    expect(JSON.stringify(res)).toContain("[REDACTED]");
    await client.close();
  });
});

describe("credential redaction", () => {
  it("collects env values, header values and the part after the scheme", () => {
    const creds = collectCredentials({
      transport: "http",
      url: URL_OK,
      headers: { Authorization: `Sentry-Bearer ${TOKEN}` },
    });
    expect(creds).toContain(TOKEN);
    expect(creds).toContain(`Sentry-Bearer ${TOKEN}`);
    expect(
      collectCredentials({
        transport: "stdio",
        script: "/s.ts",
        credentialEnv: { K: "secret-1", L: "secret-2" },
      }),
    ).toEqual(expect.arrayContaining(["secret-1", "secret-2"]));
  });

  it("redacts every occurrence in nested values, longest first", () => {
    const out = redactValue(
      { a: ["pre-abc-post abc", { b: "abc" }], n: 3, k: null },
      ["abc", "pre-abc-post"],
    );
    expect(JSON.stringify(out)).not.toContain("abc");
    expect(out).toEqual({
      a: ["[REDACTED] [REDACTED]", { b: "[REDACTED]" }],
      n: 3,
      k: null,
    });
  });

  it("ignores empty credentials rather than mangling output", () => {
    expect(redactValue("hello", [""])).toBe("hello");
  });

  it("redacts thrown errors and tool listings too", async () => {
    const inner: BackendClient = {
      listTools: async () => [
        {
          name: "t",
          description: `uses ${TOKEN}`,
          inputSchema: { type: "object" },
        },
      ],
      callTool: async () => {
        throw new Error(`failed with ${TOKEN}`);
      },
      close: async () => {},
    };
    const client = redactBackendClient(inner, [TOKEN]);
    expect(JSON.stringify(await client.listTools())).not.toContain(TOKEN);
    const err = await client.callTool("t", {}).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN);
  });
});
