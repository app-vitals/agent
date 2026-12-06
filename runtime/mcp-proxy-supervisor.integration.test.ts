/**
 * Integration: the runtime's McpProxySupervisor starts the real proxy child
 * (mcp-proxy-main.ts) against a fake admin API serving
 * GET /agents/{id}/mcp-servers/resolved, with the fixture stdio backend. An
 * SDK client connects the way Claude does, through the URL written into
 * ~/.claude.json, and sees registry changes after one refresh (the runtime's
 * config-sync tick).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ResolvedMcpServer } from "./mcp-proxy-admin-registry.ts";
import { McpProxySupervisor } from "./mcp-proxy-supervisor.ts";

const AGENT_ID = "proxy-it-agent";
const KEY = "it-fake-runtime-key-5f1c";
const SECRET = "it-fake-backend-secret-77aa";
const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "mcp-proxy",
  "stdio-server.ts",
);

function server(name: string, toolAllowlist: string[]): ResolvedMcpServer {
  return {
    id: `id-${name}`,
    name,
    transport: "stdio",
    command: FIXTURE,
    args: [],
    url: null,
    toolAllowlist,
    credentials: { FIXTURE_SECRET: SECRET },
  };
}

interface FakeAdmin {
  url: string;
  servers: ResolvedMcpServer[];
  auth: string[];
  stop(): void;
}

function startFakeAdmin(): FakeAdmin {
  const admin: FakeAdmin = {
    url: "",
    servers: [],
    auth: [],
    stop: () => {},
  };
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      const auth = req.headers.get("authorization") ?? "";
      admin.auth.push(auth);
      if (path !== `/agents/${AGENT_ID}/mcp-servers/resolved`) {
        return new Response("{}", { status: 404 });
      }
      // Runtime key only, like the real endpoint.
      if (auth !== `Bearer ${KEY}`) return new Response("{}", { status: 403 });
      return Response.json({ servers: admin.servers });
    },
  });
  admin.url = `http://127.0.0.1:${srv.port}`;
  admin.stop = () => void srv.stop(true);
  return admin;
}

let dir: string;
let admin: FakeAdmin;
let sup: McpProxySupervisor;
const clients: Client[] = [];

beforeEach(() => {
  dir = join(
    tmpdir(),
    `mcp-proxy-it-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  admin = startFakeAdmin();
  sup = new McpProxySupervisor({
    apiUrl: admin.url,
    agentId: AGENT_ID,
    apiKey: KEY,
    claudeJsonPath: join(dir, ".claude.json"),
    log: () => {},
  });
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await sup.stop();
  admin.stop();
  rmSync(dir, { recursive: true, force: true });
});

function proxyUrl(): string {
  const json = JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8"));
  expect(Object.keys(json.mcpServers)).toEqual(["proxy"]);
  expect(JSON.stringify(json)).not.toContain(KEY);
  return json.mcpServers.proxy.url;
}

async function connect(): Promise<Client> {
  const client = new Client({ name: "claude-stand-in", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(proxyUrl())));
  clients.push(client);
  return client;
}

const toolNames = async (c: Client) =>
  (await c.listTools()).tools.map((t) => t.name).sort();

describe("McpProxySupervisor against a fake admin API", () => {
  it("serves the admin registry through the one ~/.claude.json entry", async () => {
    admin.servers = [server("alpha", ["pid"])];
    await sup.start();
    expect(sup.port).toBeGreaterThan(0);
    expect(proxyUrl()).toBe(`http://127.0.0.1:${sup.port}/mcp`);

    const client = await connect();
    expect(await toolNames(client)).toEqual(["alpha__pid"]);
    const pid = await client.callTool({ name: "alpha__pid", arguments: {} });
    expect(
      Number((pid.content as Array<{ text: string }>)[0]?.text),
    ).toBeGreaterThan(0);

    // The proxy authenticated with the runtime key it got over stdin.
    expect(admin.auth.length).toBeGreaterThan(0);
    expect(admin.auth.every((a) => a === `Bearer ${KEY}`)).toBe(true);
  }, 30_000);

  it("picks up registry changes on the next refresh and announces them", async () => {
    admin.servers = [server("alpha", ["pid"])];
    await sup.start();
    const client = await connect();
    let announced = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      announced++;
    });
    // Open the server-to-client stream that carries the announcement.
    await Bun.sleep(100);

    // Changed in the admin app: widen alpha, add beta.
    admin.servers = [server("alpha", ["pid", "leak"]), server("beta", ["pid"])];
    await sup.refresh();
    expect(await toolNames(client)).toEqual([
      "alpha__leak",
      "alpha__pid",
      "beta__pid",
    ]);
    expect(await toolNames(await connect())).toEqual([
      "alpha__leak",
      "alpha__pid",
      "beta__pid",
    ]);
    const deadline = Date.now() + 2_000;
    while (announced === 0 && Date.now() < deadline) await Bun.sleep(25);
    expect(announced).toBeGreaterThan(0);

    // Backend credentials never come back through the proxy.
    const leaked = await client.callTool({
      name: "alpha__leak",
      arguments: { name: "FIXTURE_SECRET" },
    });
    expect(JSON.stringify(leaked)).not.toContain(SECRET);

    // Removed in the admin app.
    admin.servers = [server("beta", ["pid"])];
    await sup.refresh();
    expect(await toolNames(client)).toEqual(["beta__pid"]);
  }, 30_000);

  it("keeps serving the last registry when the admin API fails", async () => {
    admin.servers = [server("alpha", ["pid"])];
    await sup.start();
    admin.stop();
    await sup.refresh();
    expect(await toolNames(await connect())).toEqual(["alpha__pid"]);
  }, 30_000);

  it("restarts a proxy that died and re-registers it", async () => {
    admin.servers = [server("alpha", ["pid"])];
    await sup.start();
    const firstPid = sup.pid as number;
    process.kill(firstPid, "SIGKILL");
    const deadline = Date.now() + 5_000;
    while (sup.pid !== null && Date.now() < deadline) await Bun.sleep(25);

    await sup.refresh();
    expect(sup.pid).not.toBe(firstPid);
    expect(proxyUrl()).toBe(`http://127.0.0.1:${sup.port}/mcp`);
    expect(await toolNames(await connect())).toEqual(["alpha__pid"]);
  }, 30_000);
});
