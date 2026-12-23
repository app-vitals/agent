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

describe("toBackendConfigs warns on a tokenless built-in Slack entry", () => {
  it("logs the entry name only and still skips it", () => {
    const logs: string[] = [];
    const entry = BUILTIN;
    expect(toBackendConfigs([entry], { log: (m) => logs.push(m) })).toEqual([]);
    expect(logs).toEqual([
      `mcp-proxy: built-in Slack entry "${entry.name}" skipped: no bot token`,
    ]);
  });
});

const SLACK_TOKEN = "xoxb-unit-fake-slack-token";
const SLACK_ENTRY = {
  ...BUILTIN,
  toolAllowlist: ["post_message", "read_thread"],
  settings: {
    allowChannels: ["C0123456"],
    denyChannels: ["C0999999"],
    allowBroadcast: false,
    rateLimitPerMin: 10,
  },
} as unknown as ResolvedMcpServer;

describe("built-in Slack entry", () => {
  it("maps onto the Slack stdio backend with the token as credential env", () => {
    const [cfg, ...rest] = toBackendConfigs([SLACK_ENTRY, HTTP], {
      slackBotToken: SLACK_TOKEN,
    });
    expect(rest.map((c) => c.name)).toEqual(["tracker"]);
    expect(cfg?.name).toBe("slack");
    expect(cfg?.allowedTools).toEqual(["post_message", "read_thread"]);
    const settings = cfg?.settings as Record<string, unknown>;
    expect(settings.transport).toBe("stdio");
    expect(String(settings.script)).toMatch(/slack-mcp-server\.ts$/);
    expect(settings.credentialEnv).toEqual({ SLACK_BOT_TOKEN: SLACK_TOKEN });
    expect(settings.env).toEqual({
      SLACK_MCP_ALLOW_CHANNELS: "C0123456",
      SLACK_MCP_DENY_CHANNELS: "C0999999",
      SLACK_MCP_ALLOW_BROADCAST: "false",
      SLACK_MCP_RATE_LIMIT_PER_MIN: "10",
    });
    // The token is only in credentialEnv (redacted by the connector).
    expect(JSON.stringify(settings.env)).not.toContain(SLACK_TOKEN);
  });

  it("registers nothing without a bot token", () => {
    expect(toBackendConfigs([SLACK_ENTRY])).toEqual([]);
    expect(toBackendConfigs([SLACK_ENTRY], { slackBotToken: "" })).toEqual([]);
  });

  it("keeps the runtime default rate limit when the setting is null", () => {
    const entry = {
      ...SLACK_ENTRY,
      settings: { ...SLACK_ENTRY.settings, rateLimitPerMin: null },
    } as unknown as ResolvedMcpServer;
    const [cfg] = toBackendConfigs([entry], { slackBotToken: SLACK_TOKEN });
    const env = (
      cfg as unknown as { settings: { env: Record<string, string> } }
    ).settings.env;
    expect(env).not.toHaveProperty("SLACK_MCP_RATE_LIMIT_PER_MIN");
  });

  it("is accepted by the registry, registered only with a token, and rebuilt on a settings change", async () => {
    const changed = {
      ...SLACK_ENTRY,
      settings: { ...SLACK_ENTRY.settings, allowBroadcast: true },
    } as unknown as ResolvedMcpServer;
    const f = fakeFetch([ok([SLACK_ENTRY]), ok([changed]), ok([])]);
    const logs: string[] = [];
    const withToken = new AdminBackendRegistry({
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: KEY,
      slackBotToken: SLACK_TOKEN,
      fetch: f.fn,
      log: (m) => logs.push(m),
    });
    let changes = 0;
    withToken.onChange(() => changes++);
    expect(await withToken.refresh()).toBe(true);
    expect((await withToken.list()).map((c) => c.name)).toEqual(["slack"]);
    expect(withToken.allowedHosts()).toEqual([]);

    // A policy change in the admin app changes the config the proxy syncs.
    expect(await withToken.refresh()).toBe(true);
    expect(changes).toBe(2);
    const [first] = await withToken.list();
    const env = (
      first as unknown as { settings: { env: Record<string, string> } }
    ).settings.env;
    expect(env.SLACK_MCP_ALLOW_BROADCAST).toBe("true");

    // Entry disabled (no longer in the resolved response): no Slack backend.
    expect(await withToken.refresh()).toBe(true);
    expect(await withToken.list()).toEqual([]);

    const f2 = fakeFetch([ok([SLACK_ENTRY])]);
    const reg2 = new AdminBackendRegistry({
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: KEY,
      fetch: f2.fn,
      log: (m) => logs.push(m),
    });
    expect(await reg2.refresh()).toBe(true);
    expect(await reg2.list()).toEqual([]);
    expect(logs).toEqual([
      'mcp-proxy: built-in Slack entry "slack" skipped: no bot token',
    ]);
  });

  it("rejects a builtin entry whose settings are not an object", async () => {
    const bad = {
      ...SLACK_ENTRY,
      settings: "nope",
    } as unknown as ResolvedMcpServer;
    const { reg, logs } = registry([ok([bad])]);
    expect(await reg.refresh()).toBe(false);
    expect(logs).toEqual([
      "mcp-proxy: registry response is malformed; keeping current",
    ]);
  });

  it("accepts a builtin entry with null or absent settings without building an http backend", async () => {
    const nullSettings = {
      ...BUILTIN,
      settings: null,
    } as unknown as ResolvedMcpServer;
    const { reg } = registry([ok([nullSettings])]);
    expect(await reg.refresh()).toBe(true);
    expect(await reg.list()).toEqual([]);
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

  it("does not build a backend for a builtin entry without a token, nor reject the payload", async () => {
    const { reg, logs } = registry([ok([STDIO, BUILTIN, HTTP])]);
    expect(await reg.refresh()).toBe(true);
    expect((await reg.list()).map((c) => c.name)).toEqual(["files", "tracker"]);
    expect(reg.allowedHosts()).toEqual(["mcp.tracker.test:8443"]);
    expect(logs).toEqual([
      'mcp-proxy: built-in Slack entry "slack" skipped: no bot token',
    ]);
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
