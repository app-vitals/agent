/**
 * admin/src/agent-management-access.integration.test.ts
 * Agent management (JSON API) against a real PostgreSQL DB, with the
 * self-serve setting off and on (it must not change the outcome): only
 * platform admins, the owner of the agent's own account and a member of the
 * agent may configure it; only admins and the account owner may delete it.
 * An owner of another account gets 403.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountService } from "./accounts.ts";
import { AgentChatTokenService } from "./agent-chat-tokens.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentCronRunStatsService } from "./agent-cron-run-stats.ts";
import { AgentCronRunService } from "./agent-cron-runs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentGitHubInstallationsService } from "./agent-github-installations.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService } from "./agents.ts";
import type { AdminDeps } from "./agents-api.ts";
import { createAdminApp } from "./agents-api.ts";
import {
  callerScopeDepsFromServices,
  createCallerScopeResolver,
} from "./caller-scope.ts";
import { NoopChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type {
  SpecialtyType,
  SpecialtyTypeResolver,
} from "./specialty-types.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const REAL_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

/** A minimal valid "coding" manifest used to drive seeding assertions below. */
const CODING_TYPE: SpecialtyType = {
  name: "coding",
  displayName: "Coding Agent",
  templatesDir: "workspace/",
  tools: [
    "Read",
    "Write",
    "Edit",
    "Glob",
    "Grep",
    "Bash",
    "WebSearch",
    "WebFetch",
    "Skill",
    "Agent",
  ],
  requiredEnv: [],
};

function fakeSpecialtyTypes(
  byType: Record<string, SpecialtyType> = { coding: CODING_TYPE },
): SpecialtyTypeResolver {
  return {
    getType(specialty: string): SpecialtyType {
      return byType[specialty] ?? (byType.coding as SpecialtyType);
    },
    tryGetType(specialty: string): SpecialtyType | undefined {
      return byType[specialty];
    },
    listTypes() {
      return Object.entries(byType).map(([name, manifest]) => ({
        name,
        displayName: manifest.displayName,
      }));
    },
  };
}

function makeDeps(
  prisma: PrismaClient,
  provisioner: AgentProvisioner = new NoopAgentProvisioner(),
  specialtyRegistry: SpecialtyTypeResolver = fakeSpecialtyTypes(),
): AdminDeps {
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
    specialtyRegistry,
    agentChatTokenService: new AgentChatTokenService(prisma),
    agentGitHubInstallationsService: new AgentGitHubInstallationsService(
      prisma,
    ),
    prisma,
    provisioner,
    serviceIntegrations: [
      {
        name: "task-store",
        listTokensForAgent: async () => [],
        revokeToken: async () => {},
      },
    ],
    chatService: new NoopChatServiceProvisioningClient(),
    slack: {
      deleteApp: async () => {},
    },
    decrypt: (value: string) => crypto.decrypt(value),
    sessionSecret: SESSION_SECRET,
  };
}

const cookieFor = (email: string, isAdmin: boolean) =>
  sign(
    {
      isAdmin,
      userId: `user-${email}`,
      email,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );

/** Run with the self-serve setting off and on; the outcome must not differ. */
const SELF_SERVE = [false, true];

describeOrSkip.each(SELF_SERVE)("management, self-serve=%p", (enabled) => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAdminApp>;
  let agentId: string;

  const call = async (
    email: string,
    isAdmin: boolean,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    app.request(`/agents/${agentId}${path}`, {
      method,
      body: JSON.stringify(body ?? {}),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${await cookieFor(email, isAdmin)}`,
      },
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentWorkQueueSnapshot.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentPhaseMethodology.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();

    const one = await prisma.account.create({
      data: { name: "Account One" },
    });
    const two = await prisma.account.create({
      data: { name: "Account Two" },
    });
    const mk = (accountId: string, email: string, role: string) =>
      prisma.accountMember.create({ data: { accountId, email, role } });
    await mk(one.id, "owner-one@example.com", "owner");
    const member = await mk(one.id, "member-one@example.com", "member");
    await mk(two.id, "owner-two@example.com", "owner");
    agentId = (
      await prisma.agent.create({
        data: { name: "Test Agent", accountId: one.id },
      })
    ).id;
    await prisma.agentMember.create({
      data: { agentId, memberId: member.id },
    });

    const deps = makeDeps(prisma);
    app = createAdminApp({
      ...deps,
      selfServe: {
        enabled,
        defaultMaxAgents: 0,
        contactEmail: "ops@example.com",
      },
      callerScopeResolver: createCallerScopeResolver(
        callerScopeDepsFromServices({
          accountService: new AccountService(prisma),
          agentMemberService: new AgentMemberService(prisma),
        }),
      ),
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const writes = (): Array<[string, string, unknown?]> => [
    ["PATCH", "", { cleanupAfterDays: 20 }],
    ["POST", "/envs", { key: "K", value: "V" }],
    ["POST", "/tokens", { label: "l" }],
    ["DELETE", ""],
  ];

  it("member of the agent: configures it but cannot delete it", async () => {
    const email = "member-one@example.com";
    expect((await call(email, false, "GET", "")).status).toBe(200);
    expect((await call(email, false, "GET", "/envs")).status).toBe(200);
    for (const [method, path, body] of writes().filter(
      ([m, p]) => !(m === "DELETE" && p === ""),
    )) {
      const res = await call(email, false, method, path, body);
      expect([method, path, res.status < 300]).toEqual([method, path, true]);
    }
    const row = await prisma.agent.findUniqueOrThrow({
      where: { id: agentId },
    });
    expect(row.cleanupAfterDays).toBe(20);
    expect(await prisma.agentToken.count({ where: { agentId } })).toBe(1);
    expect((await call(email, false, "DELETE", "")).status).toBe(403);
    expect(await prisma.agent.count({ where: { id: agentId } })).toBe(1);
  });

  it("owner of another account: no access at all", async () => {
    const email = "owner-two@example.com";
    expect((await call(email, false, "GET", "")).status).toBe(403);
    for (const [method, path, body] of writes()) {
      const res = await call(email, false, method, path, body);
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
    expect(await prisma.agent.count({ where: { id: agentId } })).toBe(1);
  });

  it("owner of the agent's account manages it, including delete", async () => {
    const email = "owner-one@example.com";
    expect((await call(email, false, "GET", "")).status).toBe(200);
    expect(
      (await call(email, false, "PATCH", "", { cleanupAfterDays: 20 })).status,
    ).toBe(200);
    expect(
      (await call(email, false, "POST", "/envs", { key: "K", value: "V" }))
        .status,
    ).toBe(201);
    expect((await call(email, false, "DELETE", "")).status).toBe(200);
    expect(await prisma.agent.count({ where: { id: agentId } })).toBe(0);
  });

  it("platform admin manages any agent", async () => {
    const email = "admin@example.com";
    expect(
      (await call(email, true, "PATCH", "", { cleanupAfterDays: 20 })).status,
    ).toBe(200);
    expect((await call(email, true, "DELETE", "")).status).toBe(200);
  });
});
