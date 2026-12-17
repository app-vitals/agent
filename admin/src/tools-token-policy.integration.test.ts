/**
 * admin/src/tools-token-policy.integration.test.ts
 * Tools-kind agent tokens against the real admin + runtime apps and a real
 * PostgreSQL DB (tokens minted through AgentTokenService, validated by the
 * auth middleware). Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentChatTokenService } from "./agent-chat-tokens.ts";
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
import { createAgentRuntimeApp } from "./api.ts";
import { NoopChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";
import { RUNTIME_TOKEN_POLICY } from "./tools-token-policy.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const REAL_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

describeOrSkip("tools-kind token policy (integration)", () => {
  let prisma: PrismaClient;
  let agentId: string;
  let toolsToken: string;
  let runtimeToken: string;
  let seedCrypto: ReturnType<typeof makeTokenCrypto>;
  let root: {
    request: (path: string, init?: RequestInit) => Response | Promise<Response>;
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    for (const model of [
      "agentWorkQueueSnapshot",
      "agentPlugin",
      "agentPhaseMethodology",
      "agentToken",
      "agentCronJob",
      "agentTool",
      "agentEnv",
      "agentMember",
      "agent",
    ] as const) {
      await (prisma[model] as { deleteMany(): Promise<unknown> }).deleteMany();
    }
    agentId = (
      await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          name: "Policy Agent",
        },
      })
    ).id;

    const saved = process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = REAL_KEY;
    const crypto = makeTokenCrypto();
    seedCrypto = crypto;
    if (saved === undefined) delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    else process.env.SHIPWRIGHT_ENCRYPTION_KEY = saved;

    const agentTokenService = new AgentTokenService(prisma);
    toolsToken = (await agentTokenService.create(agentId, "t", "tools"))
      .rawToken;
    runtimeToken = (await agentTokenService.create(agentId, "r", "runtime"))
      .rawToken;

    const agentService = new AgentService(prisma);
    const agentEnvService = new AgentEnvService(prisma, crypto);
    const agentPluginService = new AgentPluginService(prisma);
    const agentCronJobService = new AgentCronJobService(prisma);
    const admin = createAdminApp({
      agentService,
      agentEnvService,
      agentCronJobService,
      agentCronRunService: new AgentCronRunService(prisma),
      agentCronRunStatsService: new AgentCronRunStatsService(prisma),
      agentToolService: new AgentToolService(prisma),
      agentTokenService,
      agentPluginService,
      agentMemberService: new AgentMemberService(prisma),
      agentChatTokenService: new AgentChatTokenService(prisma),
      agentGitHubInstallationsService: new AgentGitHubInstallationsService(
        prisma,
      ),
      prisma,
      provisioner: new NoopAgentProvisioner(),
      serviceIntegrations: [],
      chatService: new NoopChatServiceProvisioningClient(),
      slack: { deleteApp: async () => {} },
      decrypt: (v: string) => crypto.decrypt(v),
      sessionSecret: SESSION_SECRET,
    } as unknown as AdminDeps);
    const runtime = createAgentRuntimeApp({
      agentEnvService,
      agentCronJobService,
      agentService,
      agentPluginService,
      agentTokenService,
      sessionSecret: SESSION_SECRET,
    } as unknown as Parameters<typeof createAgentRuntimeApp>[0]);
    // Same mount order as platform-routes.ts: runtime under /agents, then admin.
    const { Hono } = await import("hono");
    const app = new Hono();
    app.route("/agents", runtime);
    app.route("/", admin);
    root = app;
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const call = (token: string, method: string, path: string, body?: unknown) =>
    root.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const denied: Array<[string, string, unknown?]> = [
    ["POST", "tokens", { label: "x" }],
    ["GET", "tokens"],
    ["DELETE", "tokens/some-id"],
    ["POST", "envs", { A: "1" }],
    ["PATCH", "envs", { env: { A: "1" } }],
    ["DELETE", "envs/A"],
    ["POST", "tools", { toolName: "Bash" }],
    ["PATCH", "tools/some-id", {}],
    ["DELETE", "tools/some-id"],
    ["POST", "plugins", { name: "p" }],
    ["PATCH", "plugins", { name: "p", enabled: false }],
    ["DELETE", "plugins", { name: "p" }],
    ["POST", "marketplaces", { name: "m", source: "x" }],
    ["DELETE", "marketplaces/some-id"],
  ];

  for (const [method, suffix, body] of denied) {
    it(`tools token is 403 on ${method} /agents/{id}/${suffix}`, async () => {
      const res = await call(
        toolsToken,
        method,
        `/agents/${agentId}/${suffix}`,
        body,
      );
      expect(res.status).toBe(403);
    });
  }

  it("tools token is 403 on a cron create with a path-form preCheck", async () => {
    const res = await call(toolsToken, "POST", `/agents/${agentId}/crons`, {
      schedule: "* * * * *",
      prompt: "p",
      preCheck: "/usr/bin/true",
    });
    expect(res.status).toBe(403);
  });

  it("tools token may create a cron with a plugin:script preCheck", async () => {
    const res = await call(toolsToken, "POST", `/agents/${agentId}/crons`, {
      schedule: "0 9 * * 1-5",
      prompt: "p",
      preCheck: "plugin:check.sh",
      silent: true,
    });
    expect(res.status).toBe(201);
  });

  it("tools token reads stay allowed", async () => {
    for (const suffix of [
      "envs",
      "crons",
      "tools",
      "plugins",
      "marketplaces",
    ]) {
      const res = await call(toolsToken, "GET", `/agents/${agentId}/${suffix}`);
      expect(res.status).toBe(200);
    }
  });

  it("config gives a tools token env {} and a runtime token its env", async () => {
    // Runtime tokens can no longer write env; seed it directly.
    await new AgentEnvService(prisma, seedCrypto).upsert(agentId, {
      SECRET_KEY: "s3cr3t",
    });

    const asTools = await call(toolsToken, "GET", `/agents/${agentId}/config`);
    expect(asTools.status).toBe(200);
    expect(((await asTools.json()) as { env: unknown }).env).toEqual({});

    const asRuntime = await call(
      runtimeToken,
      "GET",
      `/agents/${agentId}/config`,
    );
    expect(asRuntime.status).toBe(200);
    expect(
      ((await asRuntime.json()) as { env: Record<string, string> }).env,
    ).toEqual({
      SECRET_KEY: "s3cr3t",
    });
  });

  describe("runtime-kind denylist", () => {
    it("runtime token is 403 on token mint and env write", async () => {
      const mint = await call(
        runtimeToken,
        "POST",
        `/agents/${agentId}/tokens`,
        { label: "x" },
      );
      expect(mint.status).toBe(403);
      const env = await call(runtimeToken, "POST", `/agents/${agentId}/envs`, {
        A: "1",
      });
      expect(env.status).toBe(403);
    });

    it("runtime token is 200 on config, crons reconcile and cron run reports", async () => {
      expect(
        (await call(runtimeToken, "GET", `/agents/${agentId}/config`)).status,
      ).toBe(200);
      expect(
        (await call(runtimeToken, "GET", `/agents/${agentId}/crons`)).status,
      ).toBe(200);
      const rec = await call(
        runtimeToken,
        "POST",
        `/agents/${agentId}/crons/reconcile`,
        { crons: [] },
      );
      expect(rec.status).not.toBe(403);
      // A run report must pass the policy (the cron itself need not exist).
      const run = await call(
        runtimeToken,
        "POST",
        `/agents/${agentId}/crons/some-cron/runs`,
        {},
      );
      expect(run.status).not.toBe(403);
      const patch = await call(
        runtimeToken,
        "PATCH",
        `/agents/${agentId}/crons/some-cron/runs/some-run`,
        {},
      );
      expect(patch.status).not.toBe(403);
    });
  });

  describe("runtime-kind policy in enforce mode", () => {
    const saved = process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
    beforeEach(() => {
      process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "enforce";
    });
    afterEach(() => {
      if (saved === undefined)
        delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
      else process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = saved;
    });

    it("every call the runtime makes passes the policy", async () => {
      for (const r of RUNTIME_TOKEN_POLICY) {
        const path = r.path
          .replace("{id}", agentId)
          .replace(/\{[^}]+\}/g, "some-id");
        const res = await call(runtimeToken, r.method, path, {});
        expect(`${r.method} ${r.path} ${res.status}`).not.toEndWith(" 403");
      }
    });

    it("an unlisted route and old denylist entries are 403", async () => {
      expect(
        (await call(runtimeToken, "GET", `/agents/${agentId}/cron-runs/stats`))
          .status,
      ).toBe(403);
      expect(
        (await call(runtimeToken, "POST", `/agents/${agentId}/tokens`, {}))
          .status,
      ).toBe(403);
    });
  });
});
