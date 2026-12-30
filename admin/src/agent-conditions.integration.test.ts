/**
 * admin/src/agent-conditions.integration.test.ts
 * Integration tests for the agent conditions snapshot: the service, and
 * PUT/GET /agents/:id/conditions with their access rules.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentChatTokenService } from "./agent-chat-tokens.ts";
import { AgentConditionsService } from "./agent-conditions.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentCronRunStatsService } from "./agent-cron-run-stats.ts";
import { AgentCronRunService } from "./agent-cron-runs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentGitHubInstallationsService } from "./agent-github-installations.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService } from "./agents.ts";
import { type AdminDeps, createAdminApp } from "./agents-api.ts";
import { NoopChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const REAL_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

const STARTED = "2026-01-01T00:00:00.000Z";
const CONDITIONS = [
  {
    type: "model-login-rejected",
    runtime: "claude",
    startedAt: STARTED,
    endsAt: "2026-01-01T01:00:00.000Z",
  },
  { type: "github-rate-limit", startedAt: STARTED },
] as const;

async function reset(prisma: PrismaClient): Promise<void> {
  await prisma.agentToken.deleteMany();
  await prisma.agentMember.deleteMany();
  await prisma.agent.deleteMany();
}

async function createAgent(prisma: PrismaClient, name: string) {
  const agent = await prisma.agent.create({
    data: { accountId: await defaultAccountId(prisma), name },
  });
  return agent.id;
}

function makeDeps(prisma: PrismaClient): AdminDeps {
  const savedKey = process.env.SHIPWRIGHT_ENCRYPTION_KEY;
  process.env.SHIPWRIGHT_ENCRYPTION_KEY = REAL_KEY;
  const crypto = makeTokenCrypto();
  if (savedKey === undefined) {
    delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
  } else {
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = savedKey;
  }
  return {
    agentService: new AgentService(prisma),
    agentEnvService: new AgentEnvService(prisma, crypto),
    agentCronJobService: new AgentCronJobService(prisma),
    agentCronRunService: new AgentCronRunService(prisma),
    agentCronRunStatsService: new AgentCronRunStatsService(prisma),
    agentToolService: new AgentToolService(prisma),
    agentTokenService: new AgentTokenService(prisma),
    agentPluginService: new AgentPluginService(prisma),
    agentMemberService: new AgentMemberService(prisma),
    specialtyRegistry: {
      getType: () => {
        throw new Error("unused");
      },
      tryGetType: () => undefined,
      listTypes: () => [],
    },
    agentChatTokenService: new AgentChatTokenService(prisma),
    agentGitHubInstallationsService: new AgentGitHubInstallationsService(
      prisma,
    ),
    agentConditionsService: new AgentConditionsService(prisma),
    prisma,
    provisioner: new NoopAgentProvisioner(),
    serviceIntegrations: [],
    chatService: new NoopChatServiceProvisioningClient(),
    slack: { deleteApp: async () => {} },
    decrypt: (value: string) => crypto.decrypt(value),
    sessionSecret: SESSION_SECRET,
  };
}

describeOrSkip("AgentConditionsService (integration)", () => {
  let prisma: PrismaClient;
  let service: AgentConditionsService;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await reset(prisma);
    service = new AgentConditionsService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("get() is null until something is pushed, and scoped to the agent", async () => {
    const a = await createAgent(prisma, "A");
    const b = await createAgent(prisma, "B");
    expect(await service.get(a)).toBeNull();
    await service.push(a, {
      reportedAt: new Date(STARTED),
      conditions: [...CONDITIONS],
    });
    expect((await service.get(a))?.conditions).toEqual([...CONDITIONS]);
    expect(await service.get(b)).toBeNull();
  });

  it("push() replaces the whole list in one row", async () => {
    const a = await createAgent(prisma, "A");
    const first = await service.push(a, {
      reportedAt: new Date(STARTED),
      conditions: [...CONDITIONS],
    });
    const second = await service.push(a, {
      reportedAt: new Date("2026-01-02T00:00:00.000Z"),
      conditions: [],
    });
    expect(second.id).toBe(first.id);
    expect((await service.get(a))?.conditions).toEqual([]);
    expect(
      await prisma.agentConditionsSnapshot.count({ where: { agentId: a } }),
    ).toBe(1);
  });

  it("the row is deleted with the agent", async () => {
    const a = await createAgent(prisma, "A");
    await service.push(a, { reportedAt: new Date(), conditions: [] });
    await prisma.agent.delete({ where: { id: a } });
    expect(await prisma.agentConditionsSnapshot.count()).toBe(0);
  });
});

describeOrSkip("/agents/:id/conditions (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAdminApp>;
  let agentId: string;
  let otherId: string;
  let ownToken: string; // runtime kind: what the reporter sends with
  let readToken: string; // tools kind: the agent reading its own state
  let otherToken: string;

  const request = (
    method: "GET" | "PUT",
    headers: Record<string, string>,
    body?: unknown,
    id = agentId,
  ) =>
    app.request(`/agents/${id}/conditions`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  const cookie = async (email: string, isAdmin: boolean) => {
    const now = Math.floor(Date.now() / 1000);
    const jwt = await sign(
      { isAdmin, userId: `user-${email}`, email, iat: now, exp: now + 3600 },
      SESSION_SECRET,
      "HS256",
    );
    return { Cookie: `admin_session=${jwt}` };
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await reset(prisma);
    agentId = await createAgent(prisma, "A");
    otherId = await createAgent(prisma, "B");
    const accountId = await defaultAccountId(prisma);
    const member = await prisma.accountMember.upsert({
      where: {
        accountId_email: { accountId, email: "member@example.com" },
      },
      create: { accountId, email: "member@example.com", role: "member" },
      update: {},
    });
    await prisma.agentMember.create({
      data: { agentId, memberId: member.id },
    });
    const tokens = new AgentTokenService(prisma);
    ownToken = (await tokens.create(agentId, "own")).rawToken;
    readToken = (await tokens.create(agentId, "read", "tools")).rawToken;
    otherToken = (await tokens.create(otherId, "other")).rawToken;
    app = createAdminApp(makeDeps(prisma));
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("round-trips with the agent's own token and replaces the list", async () => {
    const before = Date.now();
    const put = await request("PUT", bearer(ownToken), {
      conditions: CONDITIONS,
    });
    expect(put.status).toBe(200);

    const get = await request("GET", bearer(readToken));
    expect(get.status).toBe(200);
    const { snapshot } = await get.json();
    expect(snapshot.agentId).toBe(agentId);
    expect(snapshot.conditions).toEqual([...CONDITIONS]);
    expect(Date.parse(snapshot.reportedAt)).toBeGreaterThanOrEqual(before);
    expect(await put.json()).toEqual({ snapshot });

    await request("PUT", bearer(ownToken), { conditions: [] });
    const after = await (await request("GET", bearer(readToken))).json();
    expect(after.snapshot.conditions).toEqual([]);
  });

  it("GET is 404 before the first report", async () => {
    expect((await request("GET", bearer(readToken))).status).toBe(404);
  });

  it.each([
    ["unknown type", { conditions: [{ type: "nope", startedAt: STARTED }] }],
    [
      "unknown condition field",
      {
        conditions: [
          { type: "github-rate-limit", startedAt: STARTED, reason: "x" },
        ],
      },
    ],
    ["unknown body field", { conditions: [], reportedAt: STARTED }],
    [
      "unknown runtime",
      {
        conditions: [
          { type: "github-rate-limit", runtime: "x", startedAt: STARTED },
        ],
      },
    ],
    ["missing startedAt", { conditions: [{ type: "github-rate-limit" }] }],
  ])("rejects %s with 400 and stores nothing", async (_name, body) => {
    expect((await request("PUT", bearer(ownToken), body)).status).toBe(400);
    expect(await prisma.agentConditionsSnapshot.count()).toBe(0);
  });

  it("lets the runtime token read its conditions back, unlike github-installations", async () => {
    await request("PUT", bearer(ownToken), { conditions: CONDITIONS });
    const get = await request("GET", bearer(ownToken));
    expect(get.status).toBe(200);
    expect((await get.json()).snapshot.conditions).toEqual([...CONDITIONS]);

    const installations = await app.request(
      `/agents/${agentId}/github-installations`,
      { headers: bearer(ownToken) },
    );
    expect(installations.status).toBe(403);
  });

  it("denies another agent's token on PUT and GET", async () => {
    const body = { conditions: [] };
    expect((await request("PUT", bearer(otherToken), body)).status).toBe(403);
    expect((await request("GET", bearer(otherToken))).status).toBe(403);
    expect(await prisma.agentConditionsSnapshot.count()).toBe(0);
  });

  it("lets a member and an admin read but not write", async () => {
    await request("PUT", bearer(ownToken), { conditions: CONDITIONS });
    for (const headers of [
      await cookie("member@example.com", false),
      await cookie("admin@example.com", true),
    ]) {
      expect((await request("GET", headers)).status).toBe(200);
      const put = await request("PUT", headers, { conditions: [] });
      expect(put.status).toBe(403);
    }
    const kept = await (await request("GET", bearer(readToken))).json();
    expect(kept.snapshot.conditions).toHaveLength(2);
  });

  it("denies a session that is not a member, and an anonymous caller", async () => {
    const stranger = await cookie("stranger@example.com", false);
    expect((await request("GET", stranger)).status).toBe(403);
    expect((await request("GET", {})).status).toBe(401);
    expect((await request("PUT", {}, { conditions: [] })).status).toBe(401);
  });
});
