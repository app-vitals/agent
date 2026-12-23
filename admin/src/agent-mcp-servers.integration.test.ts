/**
 * admin/src/agent-mcp-servers.integration.test.ts
 * Per-agent MCP servers against a real PostgreSQL DB with real AES-256-GCM
 * crypto: CRUD over the admin API (masked reads, encrypted at rest) and the
 * auth matrix of GET /agents/{id}/mcp-servers/resolved.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN_KEY = "mcp-admin-key";
const SECRET = "sk-test-super-secret-value";

describeOrSkip("agent MCP servers", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAdminApp>;
  let agentId: string;
  let otherAgentId: string;
  let runtimeKey: string;
  let toolsKey: string;
  let otherRuntimeKey: string;
  let otherToolsKey: string;

  const call = (
    token: string | null,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeTokenCrypto(KEY);
    const tokens = new AgentTokenService(prisma);
    agentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "Mcp A" },
      })
    ).id;
    otherAgentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "Mcp B" },
      })
    ).id;
    runtimeKey = (await tokens.create(agentId, "rt", "runtime")).rawToken;
    toolsKey = (await tokens.create(agentId, "tl", "tools")).rawToken;
    otherRuntimeKey = (await tokens.create(otherAgentId, "rt", "runtime"))
      .rawToken;
    otherToolsKey = (await tokens.create(otherAgentId, "tl", "tools")).rawToken;
    const mcpServers = new AgentMcpServerService(prisma, crypto);
    app = createAdminApp({
      agentService: new AgentService(prisma),
      agentEnvService: new AgentEnvService(prisma, crypto),
      agentTokenService: tokens,
      agentMcpServerService: mcpServers,
      agentMcpServerStatusService: mcpServers,
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_KEY}:*`),
      agentMemberService: {
        exists: async () => false,
        listByEmail: async () => [],
      },
    } as never);
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({
      where: { id: { in: [agentId, otherAgentId] } },
    });
    await prisma.$disconnect();
  });

  const base = () => `/agents/${agentId}/mcp-servers`;
  const create = (body: unknown = stdioBody) =>
    call(ADMIN_KEY, "POST", base(), body);
  const stdioBody = {
    name: "files",
    transport: "stdio",
    command: "mcp-files",
    args: ["--root", "/work"],
    toolAllowlist: ["read_file"],
    credentials: { API_KEY: SECRET },
  };

  describe("authorization and identity (MCP-1.3)", () => {
    it("persists authorizedBy from the caller and identityLabel; ignores a client authorizedBy", async () => {
      const res = await create({
        ...stdioBody,
        authorizedBy: "spoof@example.com",
        identityLabel: "docs-bot",
      });
      expect(res.status).toBe(201);
      const { server } = (await res.json()) as {
        server: { id: string; authorizedBy: string; identityLabel: string };
      };
      expect(server.authorizedBy).toBe("admin");
      expect(server.identityLabel).toBe("docs-bot");
      const row = await prisma.agentMcpServer.findUniqueOrThrow({
        where: { id: server.id },
      });
      expect(row.authorizedBy).toBe("admin");
      expect(row.identityLabel).toBe("docs-bot");
    });

    it("returns 403 and writes nothing for the agent's own runtime and tools tokens", async () => {
      const created = await create();
      const { server } = (await created.json()) as { server: { id: string } };
      for (const key of [runtimeKey, toolsKey]) {
        expect((await call(key, "POST", base(), stdioBody)).status).toBe(403);
        expect(
          (
            await call(key, "PATCH", `${base()}/${server.id}`, {
              enabled: false,
            })
          ).status,
        ).toBe(403);
        expect(
          (await call(key, "DELETE", `${base()}/${server.id}`)).status,
        ).toBe(403);
      }
      const row = await prisma.agentMcpServer.findUniqueOrThrow({
        where: { id: server.id },
      });
      expect(row.enabled).toBe(true);
    });
  });

  describe("member write access", () => {
    const sessionFor = async (email: string) =>
      `admin_session=${await sign(
        {
          userId: `u-${email}`,
          email,
          isAdmin: false,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        SESSION_SECRET,
        "HS256",
      )}`;

    const memberApp = (agentIds: string[], accountId: string) => {
      const crypto = makeTokenCrypto(KEY);
      return createAdminApp({
        agentService: new AgentService(prisma),
        agentEnvService: new AgentEnvService(prisma, crypto),
        agentTokenService: new AgentTokenService(prisma),
        agentMcpServerService: new AgentMcpServerService(prisma, crypto),
        sessionSecret: SESSION_SECRET,
        adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_KEY}:*`),
        agentMemberService: {
          exists: async () => false,
          listByEmail: async () => [],
        },
        callerScopeResolver: async () => ({
          kind: "scoped" as const,
          accountId,
          agentIds,
          role: "member" as const,
        }),
      } as never);
    };

    it("a member of the agent writes MCP servers; a member of another agent gets 403 and nothing is stored", async () => {
      const cookie = await sessionFor("member@example.com");
      const { accountId } = await prisma.agent.findUniqueOrThrow({
        where: { id: agentId },
      });
      const post = (a: typeof app) =>
        a.request(base(), {
          method: "POST",
          body: JSON.stringify(stdioBody),
          headers: { "Content-Type": "application/json", Cookie: cookie },
        });

      const denied = await post(memberApp([otherAgentId], accountId));
      expect(denied.status).toBe(403);
      expect(await prisma.agentMcpServer.count({ where: { agentId } })).toBe(0);

      const ok = await post(memberApp([agentId], accountId));
      expect(ok.status).toBe(201);
      expect(await prisma.agentMcpServer.count({ where: { agentId } })).toBe(1);
    });
  });

  describe("CRUD", () => {
    it("creates, lists with masked credentials, updates and deletes", async () => {
      const res = await create();
      expect(res.status).toBe(201);
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      const { server } = JSON.parse(text) as {
        server: { id: string; credentials: Record<string, string> };
      };
      expect(server.credentials).toEqual({ API_KEY: "***" });

      const list = await call(ADMIN_KEY, "GET", base());
      expect(list.status).toBe(200);
      const listText = await list.text();
      expect(listText).not.toContain(SECRET);
      expect(JSON.parse(listText).servers).toHaveLength(1);

      const patch = await call(ADMIN_KEY, "PATCH", `${base()}/${server.id}`, {
        enabled: false,
        toolAllowlist: ["read_file", "list_dir"],
      });
      expect(patch.status).toBe(200);
      const patched = (await patch.json()) as {
        server: { enabled: boolean; toolAllowlist: string[] };
      };
      expect(patched.server.enabled).toBe(false);
      expect(patched.server.toolAllowlist).toEqual(["read_file", "list_dir"]);

      // credentials untouched by a patch that omits them
      const row = await prisma.agentMcpServer.findUniqueOrThrow({
        where: { id: server.id },
      });
      expect(row.credentialKeys).toEqual(["API_KEY"]);

      expect(
        (await call(ADMIN_KEY, "DELETE", `${base()}/${server.id}`)).status,
      ).toBe(204);
      expect(
        (await call(ADMIN_KEY, "DELETE", `${base()}/${server.id}`)).status,
      ).toBe(404);
      expect(
        (await (await call(ADMIN_KEY, "GET", base())).json()).servers,
      ).toEqual([]);
    });

    it("stores credentials encrypted, not as plain text", async () => {
      await create();
      const row = await prisma.agentMcpServer.findFirstOrThrow({
        where: { agentId },
      });
      expect(row.credentialsEncrypted).toBeTruthy();
      expect(row.credentialsEncrypted).not.toContain(SECRET);
      expect(JSON.stringify(row)).not.toContain(SECRET);
    });

    it("answers 409 for a duplicate name and 422 for invalid input, without echoing secrets", async () => {
      expect((await create()).status).toBe(201);
      const dup = await create();
      expect(dup.status).toBe(409);
      expect(await dup.text()).not.toContain(SECRET);
      const bad = await create({
        name: "x",
        transport: "http",
        credentials: { API_KEY: SECRET },
      });
      expect(bad.status).toBe(422);
      expect(await bad.text()).not.toContain(SECRET);
    });

    it("404s an unknown server on patch and does not touch another agent's server", async () => {
      const created = (await (await create()).json()) as {
        server: { id: string };
      };
      expect(
        (
          await call(
            ADMIN_KEY,
            "PATCH",
            `/agents/${otherAgentId}/mcp-servers/${created.server.id}`,
            { enabled: false },
          )
        ).status,
      ).toBe(404);
    });
  });

  describe("built-in Slack entry", () => {
    const slackBody = {
      name: "slack",
      transport: "builtin",
      builtin: "slack",
      toolAllowlist: ["post_message"],
      settings: {
        allowChannels: ["c012abc"],
        denyChannels: ["G099"],
        allowBroadcast: true,
        rateLimitPerMin: 10,
      },
    };

    it("creates, edits and resolves only non-secret settings", async () => {
      const res = await create(slackBody);
      expect(res.status).toBe(201);
      const { server } = (await res.json()) as {
        server: { id: string; settings: Record<string, unknown> };
      };
      expect(server.settings).toEqual({
        allowChannels: ["C012ABC"],
        denyChannels: ["G099"],
        allowBroadcast: true,
        rateLimitPerMin: 10,
      });
      const row = await prisma.agentMcpServer.findUniqueOrThrow({
        where: { id: server.id },
      });
      expect(row.credentialsEncrypted).toBeNull();
      expect(row.credentialKeys).toEqual([]);

      const patch = await call(ADMIN_KEY, "PATCH", `${base()}/${server.id}`, {
        settings: { allowBroadcast: false, rateLimitPerMin: 3 },
        toolAllowlist: ["post_message", "read_thread"],
      });
      expect(patch.status).toBe(200);

      const resolved = await call(
        runtimeKey,
        "GET",
        `/agents/${agentId}/mcp-servers/resolved`,
      );
      expect(resolved.status).toBe(200);
      const body = (await resolved.json()) as {
        servers: Array<Record<string, unknown>>;
      };
      expect(body.servers).toHaveLength(1);
      expect(body.servers[0]).toMatchObject({
        name: "slack",
        transport: "builtin",
        builtin: "slack",
        credentials: {},
        toolAllowlist: ["post_message", "read_thread"],
        settings: {
          allowChannels: [],
          denyChannels: [],
          allowBroadcast: false,
          rateLimitPerMin: 3,
        },
      });
    });

    it("rejects credentials, command, args and url (422) and a second entry (409)", async () => {
      for (const extra of [
        { credentials: { TOKEN: SECRET } },
        { command: "x" },
        { args: ["x"] },
        { url: "https://x.example.com" },
        { toolAllowlist: ["not_a_tool"] },
        { settings: { rateLimitPerMin: 0 } },
        { settings: { allowChannels: ["bad"] } },
      ]) {
        const res = await create({ ...slackBody, ...extra });
        expect(res.status).toBe(422);
        expect(await res.text()).not.toContain(SECRET);
      }
      expect((await create(slackBody)).status).toBe(201);
      expect((await create(slackBody)).status).toBe(409);
    });

    it("a PATCH cannot add a credential to the entry", async () => {
      const { server } = (await (await create(slackBody)).json()) as {
        server: { id: string };
      };
      const res = await call(ADMIN_KEY, "PATCH", `${base()}/${server.id}`, {
        credentials: { TOKEN: SECRET },
      });
      expect(res.status).toBe(422);
      expect(await res.text()).not.toContain(SECRET);
    });

    it("403s the runtime and tools tokens on writes", async () => {
      for (const key of [runtimeKey, toolsKey]) {
        expect((await call(key, "POST", base(), slackBody)).status).toBe(403);
      }
    });
  });

  describe("GET /agents/{id}/mcp-servers/resolved auth matrix", () => {
    const resolved = () => `/agents/${agentId}/mcp-servers/resolved`;

    beforeEach(async () => {
      await create();
    });

    it("returns decrypted credentials for the agent's runtime key", async () => {
      const res = await call(runtimeKey, "GET", resolved());
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        servers: Array<{
          name: string;
          credentials: Record<string, string>;
          toolAllowlist: string[];
        }>;
      };
      expect(body.servers).toHaveLength(1);
      expect(body.servers[0]?.credentials).toEqual({ API_KEY: SECRET });
      expect(body.servers[0]?.toolAllowlist).toEqual(["read_file"]);
    });

    it("omits disabled servers", async () => {
      await prisma.agentMcpServer.updateMany({
        where: { agentId },
        data: { enabled: false },
      });
      const res = await call(runtimeKey, "GET", resolved());
      expect(res.status).toBe(200);
      expect((await res.json()).servers).toEqual([]);
    });

    it("403s the agent's tools token", async () => {
      const res = await call(toolsKey, "GET", resolved());
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain(SECRET);
    });

    it("403s other agents' runtime and tools keys", async () => {
      for (const key of [otherRuntimeKey, otherToolsKey]) {
        const res = await call(key, "GET", resolved());
        expect(res.status).toBe(403);
        expect(await res.text()).not.toContain(SECRET);
      }
    });

    it("403s an admin key (runtime-only) and 401s no credential", async () => {
      const admin = await call(ADMIN_KEY, "GET", resolved());
      expect(admin.status).toBe(403);
      expect(await admin.text()).not.toContain(SECRET);
      expect((await call(null, "GET", resolved())).status).toBe(401);
    });

    it("masked list stays readable by the tools token; writes do not", async () => {
      const list = await call(toolsKey, "GET", base());
      expect(list.status).toBe(200);
      expect(await list.text()).not.toContain(SECRET);
      expect((await call(toolsKey, "POST", base(), stdioBody)).status).toBe(
        403,
      );
      expect((await call(runtimeKey, "POST", base(), stdioBody)).status).toBe(
        403,
      );
    });
  });
  describe("PUT /agents/{id}/mcp-servers/status (MCP setup UX 2.1)", () => {
    const status = () => `/agents/${agentId}/mcp-servers/status`;
    const report = (servers: unknown[]) => ({ servers });
    type Listed = {
      servers: Array<{
        name: string;
        backendStatus: { state: string; tools: string[] } | null;
      }>;
    };
    const listed = async (key = ADMIN_KEY) => {
      const res = await call(key, "GET", base());
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      return (JSON.parse(text) as Listed).servers.map((s) => [
        s.name,
        s.backendStatus && {
          state: s.backendStatus.state,
          tools: s.backendStatus.tools,
        },
      ]);
    };

    beforeEach(async () => {
      await create();
      await create({
        name: "search",
        transport: "http",
        url: "https://mcp.example.com/rpc",
        toolAllowlist: [],
        credentials: { Authorization: SECRET },
      });
    });

    it("stores the runtime key's report and returns it on the masked list", async () => {
      const res = await call(
        runtimeKey,
        "PUT",
        status(),
        report([
          { name: "files", state: "connected", tools: ["read_file", "write"] },
          { name: "search", state: "zero_tools", tools: ["query"] },
          { name: "unknown", state: "failed", tools: [] },
        ]),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ updated: 2 });
      expect(await listed()).toEqual([
        ["files", { state: "connected", tools: ["read_file", "write"] }],
        ["search", { state: "zero_tools", tools: ["query"] }],
      ]);
      // Readable like other MCP server reads (the tools key's masked list).
      expect(await listed(toolsKey)).toEqual(await listed());
      // Stored rows hold names, states and tool names only.
      const rows = await prisma.agentMcpServerBackendStatus.findMany({
        where: { server: { agentId } },
      });
      expect(rows).toHaveLength(2);
      expect(JSON.stringify(rows)).not.toContain(SECRET);
    });

    it("replaces the previous report: a server missing from it loses its status", async () => {
      await call(
        runtimeKey,
        "PUT",
        status(),
        report([
          { name: "files", state: "connected", tools: ["read_file"] },
          { name: "search", state: "zero_tools", tools: [] },
        ]),
      );
      const res = await call(
        runtimeKey,
        "PUT",
        status(),
        report([{ name: "files", state: "needs_reconnect", tools: ["x"] }]),
      );
      expect(res.status).toBe(200);
      expect(await listed()).toEqual([
        ["files", { state: "needs_reconnect", tools: [] }],
        ["search", null],
      ]);
    });

    it("shows no status for a disabled server and drops it on delete", async () => {
      await call(
        runtimeKey,
        "PUT",
        status(),
        report([{ name: "files", state: "failed", tools: [] }]),
      );
      await prisma.agentMcpServer.updateMany({
        where: { agentId, name: "files" },
        data: { enabled: false },
      });
      expect((await listed())[0]).toEqual(["files", null]);
      await prisma.agentMcpServer.deleteMany({
        where: { agentId, name: "files" },
      });
      expect(
        await prisma.agentMcpServerBackendStatus.count({
          where: { server: { agentId } },
        }),
      ).toBe(0);
    });

    it("refuses every caller but the agent's own runtime key, storing nothing", async () => {
      const body = report([{ name: "files", state: "failed", tools: [] }]);
      for (const key of [toolsKey, otherRuntimeKey, otherToolsKey, ADMIN_KEY]) {
        const res = await call(key, "PUT", status(), body);
        expect(res.status).toBe(403);
      }
      expect((await call(null, "PUT", status(), body)).status).toBe(401);
      expect(
        await prisma.agentMcpServerBackendStatus.count({
          where: { server: { agentId } },
        }),
      ).toBe(0);
    });

    it("another agent's report never touches this agent's servers", async () => {
      await call(
        runtimeKey,
        "PUT",
        status(),
        report([{ name: "files", state: "connected", tools: ["a"] }]),
      );
      const res = await call(
        otherRuntimeKey,
        "PUT",
        `/agents/${otherAgentId}/mcp-servers/status`,
        report([]),
      );
      expect(res.status).toBe(200);
      expect((await listed())[0]).toEqual([
        "files",
        { state: "connected", tools: ["a"] },
      ]);
    });

    it("rejects an invalid state (400) or server name (422)", async () => {
      expect(
        (
          await call(
            runtimeKey,
            "PUT",
            status(),
            report([{ name: "files", state: "bogus", tools: [] }]),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await call(
            runtimeKey,
            "PUT",
            status(),
            report([{ name: "bad name", state: "failed", tools: [] }]),
          )
        ).status,
      ).toBe(422);
    });
  });
});
