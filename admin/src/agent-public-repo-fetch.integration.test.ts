/**
 * admin/src/agent-public-repo-fetch.integration.test.ts
 * Integration tests for the Agent.publicRepoFetch setting against a
 * real PostgreSQL DB.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentChatTokenService } from "./agent-chat-tokens.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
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
import type { AdminDeps } from "./agents-api.ts";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { NoopChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type {
  SpecialtyType,
  SpecialtyTypeResolver,
} from "./specialty-types.ts";
import { makeTokenCrypto } from "./token-crypto.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const REAL_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createAdminPrismaClient(TEST_DB as string);
}

const CODING_TYPE: SpecialtyType = {
  name: "coding",
  displayName: "Coding Agent",
  templatesDir: "workspace/",
  tools: ["Read", "Write", "Edit"],
  requiredEnv: [],
};

function fakeSpecialtyTypes(): SpecialtyTypeResolver {
  const byType: Record<string, SpecialtyType> = { coding: CODING_TYPE };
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
    specialtyRegistry: fakeSpecialtyTypes(),
    agentChatTokenService: new AgentChatTokenService(prisma),
    agentGitHubInstallationsService: new AgentGitHubInstallationsService(
      prisma,
    ),
    prisma,
    provisioner: new NoopAgentProvisioner(),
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

describeOrSkip("Agent.publicRepoFetch (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.agentCredentialRoute.deleteMany();
    await prisma.agentMarketplace.deleteMany();
    await prisma.agentWorkQueueSnapshot.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function setup() {
    const agent = await prisma.agent.create({
      data: {
        accountId: await defaultAccountId(prisma),
        name: "A",
        repos: ["acme/app"],
      },
    });
    const deps = makeDeps(prisma);
    const adminKey = "pr-fetch-admin-key";
    const opsKey = "pr-fetch-ops-key";
    const runtimeKey = "pr-fetch-runtime-key";
    const toolsKey = "pr-fetch-tools-key";
    const app = createAdminApp({
      ...deps,
      adminApiKeys: parseAdminApiKeys(
        `root:${adminKey}:*,operator:${opsKey}:platform.ops`,
      ),
      agentTokenService: {
        ...deps.agentTokenService,
        validate: async (t: string) =>
          t === runtimeKey
            ? { agentId: agent.id, kind: "runtime" as const }
            : t === toolsKey
              ? { agentId: agent.id, kind: "tools" as const }
              : null,
      },
    } as AdminDeps);
    const patch = (value: boolean | null, key: string) =>
      app.request(`/agents/${agent.id}`, {
        method: "PATCH",
        body: JSON.stringify({ publicRepoFetch: value }),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
      });
    const routes = new AgentCredentialRouteService(
      prisma,
      makeTokenCrypto(REAL_KEY),
    );
    return { agent, patch, routes, adminKey, opsKey, runtimeKey, toolsKey };
  }

  it("migration adds one nullable boolean column; existing rows are NULL", async () => {
    const cols = await prisma.$queryRaw<
      Array<{ data_type: string; is_nullable: string }>
    >`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'Agent' AND column_name = 'publicRepoFetch'`;
    expect(cols).toEqual([{ data_type: "boolean", is_nullable: "YES" }]);
    const agent = await prisma.agent.create({
      data: { accountId: await defaultAccountId(prisma), name: "Legacy" },
    });
    expect(agent.publicRepoFetch).toBeNull();
  });

  it("default is off; turning it on adds publicFetch to the generated git route only", async () => {
    const { agent, patch, routes, adminKey } = await setup();
    const git = async () =>
      (await routes.listResolved(agent.id)).find((r) => r.name === "git");
    expect((await git())?.policy.publicFetch).toBeUndefined();

    const on = await patch(true, adminKey);
    expect(on.status).toBe(200);
    expect(
      ((await on.json()) as { publicRepoFetch: boolean }).publicRepoFetch,
    ).toBe(true);
    // The next resolved read (what the running agent refreshes) carries it.
    const route = await git();
    expect(route?.policy.publicFetch).toBe(true);
    // The repo list is untouched.
    expect(route?.policy.paths).toEqual(["/acme/app"]);
    expect(
      (await prisma.agent.findUnique({ where: { id: agent.id } }))?.repos,
    ).toEqual(["acme/app"]);
    expect(
      (await routes.listResolved(agent.id)).filter((r) => r.policy.publicFetch),
    ).toHaveLength(1);

    expect((await patch(null, adminKey)).status).toBe(200);
    expect((await git())?.policy.publicFetch).toBeUndefined();
  });

  it("platform.ops and agent keys of every kind get 403 and nothing changes", async () => {
    const { agent, patch, opsKey, runtimeKey, toolsKey } = await setup();
    for (const key of [opsKey, runtimeKey, toolsKey]) {
      expect((await patch(true, key)).status).toBe(403);
    }
    expect(
      (await prisma.agent.findUnique({ where: { id: agent.id } }))
        ?.publicRepoFetch,
    ).toBeNull();
  });

  it("a hand-written route cannot set publicFetch", async () => {
    const { agent, routes } = await setup();
    await expect(
      routes.create(agent.id, {
        name: "extra-git",
        kind: "git",
        upstream: "https://github.com",
        credentialSource: "github-app",
        policy: { methods: ["GET"], paths: ["/acme/x"], publicFetch: true },
      }),
    ).rejects.toThrow();
    expect(await prisma.agentCredentialRoute.count()).toBe(0);
  });

  it("the change is audited with before and after", async () => {
    const { agent, adminKey } = await setup();
    const rows: Array<Record<string, unknown>> = [];
    const recorder = new AuditRecorder({
      prisma: {
        adminAuditEvent: {
          create: (async ({ data }: { data: Record<string, unknown> }) => {
            rows.push(data);
            return data;
          }) as never,
        },
      },
      log: () => {},
      logError: () => {},
    });
    const root = new Hono();
    root.use("*", auditContextMiddleware({ env: {} }));
    root.use(
      "*",
      auditMiddleware({
        recorder,
        actions: AUDIT_ACTIONS,
        resolveAgentAccountId: async () => "acct-1",
      }),
    );
    root.route(
      "/",
      createAdminApp({
        ...makeDeps(prisma),
        adminApiKeys: parseAdminApiKeys(`root:${adminKey}:*`),
      }),
    );
    const res = await root.request(`/agents/${agent.id}`, {
      method: "PATCH",
      body: JSON.stringify({ publicRepoFetch: true }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminKey}`,
      },
    });
    expect(res.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "agent.update",
      targetId: agent.id,
    });
    expect(
      (rows[0]?.detail as { changes: unknown } | undefined)?.changes,
    ).toEqual({
      publicRepoFetch: { before: null, after: true },
    });
  });
});
