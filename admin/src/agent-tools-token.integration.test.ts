/**
 * Integration tests for AgentToolsTokenService against a real PostgreSQL DB.
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import {
  AgentToolsTokenService,
  TOOLS_TOKEN_ENV_KEY,
} from "./agent-tools-token.ts";
import { AgentService, createAgent } from "./agents.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { identityCrypto } from "./token-crypto.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("AgentToolsTokenService (integration)", () => {
  let prisma: PrismaClient;
  let tokens: AgentTokenService;
  let envs: AgentEnvService;
  let svc: AgentToolsTokenService;
  let errors: string[];

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    tokens = new AgentTokenService(prisma);
    envs = new AgentEnvService(prisma, identityCrypto);
    errors = [];
    svc = new AgentToolsTokenService(tokens, envs, {
      error: (m: string) => void errors.push(m),
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function newAgent(name: string): Promise<string> {
    return (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name },
      })
    ).id;
  }

  it("creates a token and secret env row that validates as tools-kind, idempotently", async () => {
    const id = await newAgent("agent-a");
    expect(await svc.ensureToolsToken(id)).toBe("created");
    const row = await prisma.agentEnv.findUnique({
      where: { agentId_key: { agentId: id, key: TOOLS_TOKEN_ENV_KEY } },
    });
    expect(row?.secret).toBe(true);
    const raw = await envs.getValue(id, TOOLS_TOKEN_ENV_KEY);
    expect(await tokens.validate(raw as string)).toEqual({
      agentId: id,
      kind: "tools",
    });
    expect(await svc.ensureToolsToken(id)).toBe("unchanged");
    expect(await prisma.agentToken.count({ where: { agentId: id } })).toBe(1);
  });

  it("repairs a revoked token", async () => {
    const id = await newAgent("agent-a");
    await svc.ensureToolsToken(id);
    const [tok] = await tokens.listForAgent(id);
    await tokens.revoke((tok as { id: string }).id, id);
    expect(await svc.ensureToolsToken(id)).toBe("created");
    const raw = await envs.getValue(id, TOOLS_TOKEN_ENV_KEY);
    expect((await tokens.validate(raw as string))?.kind).toBe("tools");
  });

  it("backfill leaves the others covered when one agent fails", async () => {
    const a = await newAgent("agent-a");
    const b = await newAgent("agent-b");
    const result = await svc.ensureAll([
      { id: a },
      { id: "missing-agent" },
      { id: b },
    ]);
    expect(result.created.sort()).toEqual([a, b].sort());
    expect(result.failed.map((f) => f.agentId)).toEqual(["missing-agent"]);
    for (const id of [a, b]) {
      expect(await envs.getValue(id, TOOLS_TOKEN_ENV_KEY)).not.toBeNull();
    }
  });

  it("createAgent provisioning mints the token and env row", async () => {
    const result = await createAgent(
      {
        agentService: new AgentService(prisma),
        agentToolService: new AgentToolService(prisma),
        agentPluginService: new AgentPluginService(prisma),
        agentMemberService: new AgentMemberService(prisma),
        agentEnvService: envs,
        agentCronJobService: new AgentCronJobService(prisma),
        provisioner: { canProvision: false, provision: async () => {} },
        specialtyRegistry: new SpecialtyTypes(),
        toolsTokenService: svc,
      } as never,
      {
        name: "agent-created",
        specialty: "specialist",
        accountId: await defaultAccountId(prisma),
        runtime: undefined,
        reposRaw: undefined,
        authorAllowlistRaw: undefined,
        patchAuthorAllowlistRaw: undefined,
        memberEmailsRaw: undefined,
        restrictSlackToMembersRaw: undefined,
        claudeCodeOauthToken: undefined,
        anthropicApiKey: undefined,
      },
    );
    expect(result.ok).toBe(true);
    const id = (result as { agent: { id: string } }).agent.id;
    const raw = await envs.getValue(id, TOOLS_TOKEN_ENV_KEY);
    expect((await tokens.validate(raw as string))?.kind).toBe("tools");
  });
});
