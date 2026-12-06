import { describe, expect, it } from "bun:test";
import {
  AdminBackendRegistry,
  type ResolvedMcpServer,
  registeredHosts,
  toBackendConfigs,
} from "./mcp-proxy-admin-registry.ts";

const KEY = "unit-fake-runtime-key-456";
const CRED = "unit-fake-backend-token";

const STDIO: ResolvedMcpServer = {
  id: "s1",
  name: "files",
  transport: "stdio",
  command: "/opt/backends/files.ts",
  args: ["--root", "/tmp"],
  url: null,
  toolAllowlist: ["read"],
  credentials: { FILES_TOKEN: CRED },
};

const HTTP: ResolvedMcpServer = {
  id: "s2",
  name: "tracker",
  transport: "http",
  command: null,
  args: [],
  url: "https://mcp.tracker.test:8443/mcp",
  toolAllowlist: ["search", "get"],
  credentials: { Authorization: `Bearer ${CRED}` },
};

describe("toBackendConfigs", () => {
  it("maps stdio and http servers onto connector settings", () => {
    expect(toBackendConfigs([STDIO, HTTP])).toEqual([
      {
        name: "files",
        enabled: true,
        allowedTools: ["read"],
        settings: {
          transport: "stdio",
          script: "/opt/backends/files.ts",
          args: ["--root", "/tmp"],
          credentialEnv: { FILES_TOKEN: CRED },
        },
      },
      {
        name: "tracker",
        enabled: true,
        allowedTools: ["search", "get"],
        settings: {
          transport: "http",
          url: "https://mcp.tracker.test:8443/mcp",
          headers: { Authorization: `Bearer ${CRED}` },
        },
      },
    ]);
  });
});

// A transport this runtime does not connect yet (the built-in Slack entry).
const BUILTIN = {
  id: "s3",
  name: "slack",
  transport: "builtin",
  builtin: "slack",
  command: null,
  args: [],
  url: null,
  toolAllowlist: [],
  credentials: {},
} as unknown as ResolvedMcpServer;

describe("toBackendConfigs skips unsupported transports", () => {
  it("never maps a builtin entry onto an http backend", () => {
    expect(
      toBackendConfigs([BUILTIN, HTTP]).map((c) => c.settings?.transport),
    ).toEqual(["http"]);
  });
});

describe("registeredHosts", () => {
  it("returns the host[:port] of every http server URL", () => {
    expect(
      registeredHosts([
        STDIO,
        HTTP,
        { ...HTTP, name: "bad", url: "not a url" },
      ]),
    ).toEqual(["mcp.tracker.test:8443"]);
  });
});

interface Call {
  url: string;
  auth: string | null;
}

function fakeFetch(responses: Array<() => Response>) {
  const calls: Call[] = [];
  let i = 0;
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      auth: new Headers(init?.headers).get("authorization"),
    });
    const next = responses[Math.min(i++, responses.length - 1)];
    if (!next) throw new Error("no response");
    return next();
  }) as typeof fetch;
  return { fn, calls };
}

const ok = (servers: ResolvedMcpServer[]) => () =>
  new Response(JSON.stringify({ servers }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function registry(responses: Array<() => Response>) {
  const f = fakeFetch(responses);
  const logs: string[] = [];
  const reg = new AdminBackendRegistry({
    apiUrl: "http://admin.test/",
    agentId: "agent 1",
    apiKey: KEY,
    fetch: f.fn,
    log: (m) => logs.push(m),
  });
  return { reg, calls: f.calls, logs };
}

describe("AdminBackendRegistry", () => {
  it("keeps notifying and logs when a change listener throws", async () => {
    const { reg, logs } = registry([ok([STDIO])]);
    let second = 0;
    reg.onChange(() => {
      throw new Error("listener boom");
    });
    reg.onChange(() => {
      second++;
    });
    expect(await reg.refresh()).toBe(true);
    expect(second).toBe(1);
    expect(logs).toEqual(["mcp-proxy: registry change listener threw"]);
  });

  it("reresolve re-fetches immediately and never throws", async () => {
    const { reg, calls } = registry([ok([STDIO])]);
    await reg.reresolve();
    expect(calls).toHaveLength(1);
    expect((await reg.list()).length).toBe(1);
  });

  it("is empty until the first refresh", async () => {
    const { reg } = registry([ok([STDIO])]);
    expect(await reg.list()).toEqual([]);
    expect(reg.allowedHosts()).toEqual([]);
  });

  it("fetches the resolved endpoint with the runtime key", async () => {
    const { reg, calls } = registry([ok([STDIO, HTTP])]);
    expect(await reg.refresh()).toBe(true);
    expect(calls).toEqual([
      {
        url: "http://admin.test/agents/agent%201/mcp-servers/resolved",
        auth: `Bearer ${KEY}`,
      },
    ]);
    expect((await reg.list()).map((c) => c.name)).toEqual(["files", "tracker"]);
    expect(reg.allowedHosts()).toEqual(["mcp.tracker.test:8443"]);
  });

  it("notifies listeners only when the registry changed", async () => {
    const { reg } = registry([
      ok([STDIO]),
      ok([STDIO]),
      ok([STDIO, HTTP]),
      ok([{ ...STDIO, credentials: { FILES_TOKEN: "rotated" } }]),
    ]);
    let changes = 0;
    const off = reg.onChange(() => changes++);
    expect(await reg.refresh()).toBe(true);
    expect(await reg.refresh()).toBe(false);
    expect(await reg.refresh()).toBe(true);
    expect(changes).toBe(2);
    off();
    expect(await reg.refresh()).toBe(true); // credential rotation is a change
    expect(changes).toBe(2);
  });

  it("keeps the last good registry when a fetch fails, never logging secrets", async () => {
    const { reg, logs } = registry([
      ok([STDIO]),
      () => new Response("denied", { status: 403 }),
      () => new Response("{not json", { status: 200 }),
      () => {
        throw new Error(`socket closed ${KEY}`);
      },
      () => new Response(JSON.stringify({ servers: "nope" }), { status: 200 }),
    ]);
    await reg.refresh();
    for (let i = 0; i < 4; i++) expect(await reg.refresh()).toBe(false);
    expect((await reg.list()).map((c) => c.name)).toEqual(["files"]);
    expect(logs.length).toBe(4);
    expect(logs.some((l) => l.includes("403"))).toBe(true);
    for (const l of logs) {
      expect(l).not.toContain(KEY);
      expect(l).not.toContain(CRED);
    }
  });

  it("skips builtin entries instead of rejecting the whole payload", async () => {
    const { reg, logs } = registry([ok([STDIO, BUILTIN, HTTP])]);
    expect(await reg.refresh()).toBe(true);
    expect((await reg.list()).map((c) => c.name)).toEqual(["files", "tracker"]);
    expect(reg.allowedHosts()).toEqual(["mcp.tracker.test:8443"]);
    expect(logs).toEqual([]);
  });

  it("treats 404 (admin without the endpoint) as an empty registry", async () => {
    const { reg } = registry([
      ok([STDIO]),
      () => new Response("{}", { status: 404 }),
    ]);
    await reg.refresh();
    expect(await reg.refresh()).toBe(true);
    expect(await reg.list()).toEqual([]);
  });
});
