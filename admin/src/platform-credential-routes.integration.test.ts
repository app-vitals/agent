/**
 * admin/src/platform-credential-routes.integration.test.ts
 * Generated platform credential routes (CREDENTIAL-HIDING-10.1) against a real
 * PostgreSQL DB: the per-agent group switch (AgentCredentialRouteGroup), the
 * masked and resolved views over the admin API with the `api` group on and
 * off, the collision rule with a stored route of a platform name, and the
 * unchanged runtime-key rule for `resolved`.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import { deriveAdminPolicy } from "./default-credential-routes.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN_KEY = "platform-routes-admin-key";
const OPS_KEY = "platform-routes-ops-key";
const READ_KEY = "platform-routes-read-key";
const URLS = {
  taskStoreUrl: "http://task-store.example.svc:4000",
  adminUrl: "http://admin.example.svc:3001",
  chatUrl: "http://chat.example.svc:3000",
};
const ENV = {
  SHIPWRIGHT_TASK_STORE_TOKEN: "ts-env-secret-1",
  SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-env-secret-2",
  SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-env-secret-3",
};

interface WireRoute {
  id: string;
  name: string;
  upstream: string;
  credentialSource: string;
  credentialValue: string | null;
  policy: { methods: string[]; paths: string[] };
}
interface ResolvedRoute {
  id: string;
  name: string;
  upstream: string;
  credential: { source: string; value: string | null };
}

describeOrSkip("platform credential routes (real DB)", () => {
  let prisma: PrismaClient;
  let service: AgentCredentialRouteService;
  let app: ReturnType<typeof createAdminApp>;
  let agentId: string;
  let otherAgentId: string;
  let runtimeKey: string;
  let toolsKey: string;
  let otherRuntimeKey: string;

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
  const base = () => `/agents/${agentId}/credential-routes`;
  const masked = async (token = ADMIN_KEY) => {
    const res = await call(token, "GET", base());
    expect(res.status).toBe(200);
    return ((await res.json()) as { routes: WireRoute[] }).routes;
  };
  const resolved = async () => {
    const res = await call(runtimeKey, "GET", `${base()}/resolved`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { routes: ResolvedRoute[] }).routes;
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeTokenCrypto(KEY);
    const tokens = new AgentTokenService(prisma);
    const envs = new AgentEnvService(prisma, crypto);
    const accountId = await defaultAccountId(prisma);
    agentId = (
      await prisma.agent.create({ data: { name: "Platform A", accountId } })
    ).id;
    otherAgentId = (
      await prisma.agent.create({ data: { name: "Platform B", accountId } })
    ).id;
    runtimeKey = (await tokens.create(agentId, "rt", "runtime")).rawToken;
    toolsKey = (await tokens.create(agentId, "tl", "tools")).rawToken;
    otherRuntimeKey = (await tokens.create(otherAgentId, "rt", "runtime"))
      .rawToken;
    await envs.upsert(agentId, ENV);
    service = new AgentCredentialRouteService(prisma, crypto, undefined, envs, {
      urls: URLS,
    });
    app = createAdminApp({
      agentService: new AgentService(prisma),
      agentEnvService: envs,
      agentTokenService: tokens,
      agentCredentialRouteService: service,
      agentCredentialRouteGroupService: service,
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(
        `admin:${ADMIN_KEY}:*,ops:${OPS_KEY}:platform.ops,read:${READ_KEY}:platform.read`,
      ),
      agentMemberService: {
        exists: async () => false,
        listByEmail: async () => [],
      },
    } as never);
    // A custom route, stored as before.
    const res = await call(ADMIN_KEY, "POST", base(), {
      name: "widgets-api",
      kind: "http",
      upstream: "https://widgets.example.com",
      credentialSource: "literal",
      credentialValue: "widgets-literal-secret",
      policy: { methods: ["GET"], paths: ["/v1/**"] },
    });
    expect(res.status).toBe(201);
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({
      where: { id: { in: [agentId, otherAgentId] } },
    });
    await prisma.$disconnect();
  });

  it("is off by default: both views hold the stored route only", async () => {
    expect(await service.listPlatformGroups(agentId)).toEqual([]);
    expect((await masked()).map((r) => r.name)).toEqual(["widgets-api"]);
    expect((await resolved()).map((r) => r.name)).toEqual(["widgets-api"]);
  });

  it("api group on: masked view adds the three routes, nothing stored per route", async () => {
    await service.setPlatformGroup(agentId, "api", true);
    expect(
      await prisma.agentCredentialRouteGroup.findMany({
        where: { agentId },
        select: { name: true },
      }),
    ).toEqual([{ name: "api" }]);
    expect(
      await prisma.agentCredentialRoute.count({ where: { agentId } }),
    ).toBe(1);

    const routes = await masked();
    expect(routes.map((r) => [r.id, r.name, r.upstream])).toEqual([
      ["platform:admin", "admin", URLS.adminUrl],
      ["platform:chat", "chat", URLS.chatUrl],
      ["platform:task-store", "task-store", URLS.taskStoreUrl],
      [expect.any(String), "widgets-api", "https://widgets.example.com/"],
    ]);
    expect(routes.find((r) => r.name === "admin")?.policy).toEqual(
      deriveAdminPolicy(agentId).policy,
    );
    const text = JSON.stringify(routes);
    for (const v of Object.values(ENV)) expect(text).not.toContain(v);
    // A tools token reads the same masked list.
    expect((await masked(toolsKey)).map((r) => r.id)).toEqual(
      routes.map((r) => r.id),
    );
  });

  it("api group on: resolved view carries the generated routes with env values", async () => {
    await service.setPlatformGroup(agentId, "api", true);
    const routes = await resolved();
    expect(routes.map((r) => [r.name, r.credential])).toEqual([
      [
        "admin",
        {
          source: "agent-env:SHIPWRIGHT_AGENT_TOOLS_API_KEY",
          value: ENV.SHIPWRIGHT_AGENT_TOOLS_API_KEY,
        },
      ],
      [
        "chat",
        {
          source: "agent-env:SHIPWRIGHT_CHAT_SERVICE_TOKEN",
          value: ENV.SHIPWRIGHT_CHAT_SERVICE_TOKEN,
        },
      ],
      [
        "task-store",
        {
          source: "agent-env:SHIPWRIGHT_TASK_STORE_TOKEN",
          value: ENV.SHIPWRIGHT_TASK_STORE_TOKEN,
        },
      ],
      ["widgets-api", { source: "literal", value: "widgets-literal-secret" }],
    ]);
  });

  it("switching off returns both views to the stored routes", async () => {
    await service.setPlatformGroup(agentId, "api", true);
    await service.setPlatformGroup(agentId, "api", true); // idempotent
    expect(await service.setPlatformGroup(agentId, "api", false)).toEqual([]);
    expect(
      await prisma.agentCredentialRouteGroup.count({ where: { agentId } }),
    ).toBe(0);
    expect((await masked()).map((r) => r.name)).toEqual(["widgets-api"]);
    expect((await resolved()).map((r) => r.name)).toEqual(["widgets-api"]);
  });

  it("is per agent and cascades with the agent", async () => {
    await service.setPlatformGroup(agentId, "api", true);
    expect(await service.listPlatformGroups(otherAgentId)).toEqual([]);
    expect(
      (
        (await (
          await call(
            ADMIN_KEY,
            "GET",
            `/agents/${otherAgentId}/credential-routes`,
          )
        ).json()) as { routes: WireRoute[] }
      ).routes,
    ).toEqual([]);
    await prisma.agent.delete({ where: { id: agentId } });
    expect(
      await prisma.agentCredentialRouteGroup.count({ where: { agentId } }),
    ).toBe(0);
  });

  it("collision: the generated route hides a stored one of the same name until the group is off", async () => {
    const created = await call(ADMIN_KEY, "POST", base(), {
      name: "chat",
      kind: "http",
      upstream: "https://stale-chat.example.com",
      credentialSource: "literal",
      credentialValue: "stale-chat-literal",
      policy: { methods: ["*"], paths: ["/**"] },
    });
    expect(created.status).toBe(201);
    const storedId = ((await created.json()) as { route: { id: string } }).route
      .id;
    await service.setPlatformGroup(agentId, "api", true);

    const chats = (await masked()).filter((r) => r.name === "chat");
    expect(chats.map((r) => [r.id, r.upstream])).toEqual([
      ["platform:chat", URLS.chatUrl],
    ]);
    const resolvedChats = (await resolved()).filter((r) => r.name === "chat");
    expect(resolvedChats.map((r) => r.credential.value)).toEqual([
      ENV.SHIPWRIGHT_CHAT_SERVICE_TOKEN,
    ]);
    expect(JSON.stringify(await resolved())).not.toContain(
      "stale-chat-literal",
    );
    // The stored row is untouched and still addressable by its id.
    expect(
      await prisma.agentCredentialRoute.count({ where: { id: storedId } }),
    ).toBe(1);

    await service.setPlatformGroup(agentId, "api", false);
    expect(
      (await masked()).filter((r) => r.name === "chat").map((r) => r.id),
    ).toEqual([storedId]);
  });

  it("generated routes cannot be updated or deleted (404)", async () => {
    await service.setPlatformGroup(agentId, "api", true);
    expect(
      (
        await call(ADMIN_KEY, "PATCH", `${base()}/platform:admin`, {
          enabled: false,
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(ADMIN_KEY, "DELETE", `${base()}/platform:admin`)).status,
    ).toBe(404);
    expect((await masked()).map((r) => r.name)).toContain("admin");
  });

  it("resolved stays runtime-key only with the group on", async () => {
    await service.setPlatformGroup(agentId, "api", true);
    for (const key of [toolsKey, otherRuntimeKey, ADMIN_KEY]) {
      const res = await call(key, "GET", `${base()}/resolved`);
      expect(res.status).toBe(403);
      const text = await res.text();
      for (const v of Object.values(ENV)) expect(text).not.toContain(v);
    }
    expect((await call(null, "GET", `${base()}/resolved`)).status).toBe(401);
  });

  it("rejects an unknown group or agent (422)", async () => {
    await expect(
      service.setPlatformGroup(agentId, "nope", true),
    ).rejects.toThrow("group must be one of api");
    await expect(
      service.setPlatformGroup("no-such-agent", "api", true),
    ).rejects.toThrow("agent not found");
  });

  describe("operator switch endpoint (10.2)", () => {
    const sw = (token: string | null, group: string, enabled: unknown) =>
      call(
        token,
        "PUT",
        `/agents/${agentId}/credential-route-groups/${group}`,
        { enabled },
      );

    it("an operator key switches the group on, the next list and resolve follow, and off restores direct access", async () => {
      const on = await sw(OPS_KEY, "api", true);
      expect(on.status).toBe(200);
      expect(await on.json()).toEqual({ groups: ["api"] });
      expect(await service.listPlatformGroups(agentId)).toEqual(["api"]);
      expect((await masked()).map((r) => r.name)).toContain("task-store");
      expect((await resolved()).map((r) => r.name)).toContain("task-store");
      // Idempotent.
      expect((await sw(ADMIN_KEY, "api", true)).status).toBe(200);
      expect(
        await prisma.agentCredentialRouteGroup.count({ where: { agentId } }),
      ).toBe(1);

      const off = await sw(OPS_KEY, "api", false);
      expect(off.status).toBe(200);
      expect(await off.json()).toEqual({ groups: [] });
      expect((await masked()).map((r) => r.name)).toEqual(["widgets-api"]);
      expect((await resolved()).map((r) => r.name)).toEqual(["widgets-api"]);
    });

    it("only the target agent is affected", async () => {
      expect((await sw(ADMIN_KEY, "api", true)).status).toBe(200);
      expect(await service.listPlatformGroups(otherAgentId)).toEqual([]);
    });

    it("tools, runtime and platform.read tokens are 403 and change nothing", async () => {
      for (const token of [toolsKey, runtimeKey, otherRuntimeKey, READ_KEY]) {
        expect((await sw(token, "api", true)).status).toBe(403);
      }
      expect((await sw(null, "api", true)).status).toBe(401);
      expect(await service.listPlatformGroups(agentId)).toEqual([]);
    });

    it("422 on an unknown group or agent; 400 on a bad body", async () => {
      expect((await sw(ADMIN_KEY, "nope", true)).status).toBe(422);
      expect(
        (
          await call(
            ADMIN_KEY,
            "PUT",
            "/agents/no-such-agent/credential-route-groups/api",
            { enabled: true },
          )
        ).status,
      ).toBe(422);
      expect((await sw(ADMIN_KEY, "api", "yes")).status).toBe(400);
    });
  });
});
