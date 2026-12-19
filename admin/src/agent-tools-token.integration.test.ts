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
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import {
  AgentToolsTokenService,
  TOOLS_TOKEN_ENV_KEY,
} from "./agent-tools-token.ts";
import { AgentService, createAgent } from "./agents.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { identityCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("AgentToolsTokenService (integration)", () => {
  let prisma: PrismaClient;
  let tokens: AgentTokenService;
  let envs: AgentEnvService;
  let record: AgentRuntimeCredentialService;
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
    record = new AgentRuntimeCredentialService(prisma, identityCrypto);
    svc = new AgentToolsTokenService(
      tokens,
      record,
      { error: (m: string) => void errors.push(m) },
      envs,
    );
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

  async function createViaProvisioning(name: string): Promise<string> {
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
        name,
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
    return (result as { agent: { id: string } }).agent.id;
  }

  it("a new agent gets its token in the record and none in the env bundle", async () => {
    const id = await createViaProvisioning("agent-record");
    expect(await envs.getValue(id, TOOLS_TOKEN_ENV_KEY)).toBeNull();
    const bundle = await envs.getConfigBundle(id);
    expect(bundle?.env ?? {}).not.toHaveProperty(TOOLS_TOKEN_ENV_KEY);
    const raw = (await record.resolve(id))[TOOLS_TOKEN_ENV_KEY];
    expect(await tokens.validate(raw as string)).toEqual({
      agentId: id,
      kind: "tools",
    });
    expect(await svc.ensureToolsToken(id)).toBe("unchanged");
    expect(await prisma.agentToken.count({ where: { agentId: id } })).toBe(1);
  });

  it("rotation after a revoke writes the record, not the bundle", async () => {
    const id = await newAgent("agent-rotate");
    await svc.ensureToolsToken(id);
    const before = (await record.resolve(id))[TOOLS_TOKEN_ENV_KEY];
    const [tok] = await tokens.listForAgent(id);
    await tokens.revoke((tok as { id: string }).id, id);
    expect(await svc.ensureToolsToken(id)).toBe("created");
    const after = (await record.resolve(id))[TOOLS_TOKEN_ENV_KEY];
    expect(after).not.toBe(before);
    expect((await tokens.validate(after as string))?.kind).toBe("tools");
    expect(await envs.getValue(id, TOOLS_TOKEN_ENV_KEY)).toBeNull();
  });

  it("a valid bundle-only token is adopted into the record, not re-minted", async () => {
    const id = await newAgent("agent-legacy");
    const bundled = (await tokens.create(id, "tools (auto)", "tools")).rawToken;
    await envs.patch(id, { [TOOLS_TOKEN_ENV_KEY]: bundled });
    expect(await svc.ensureToolsToken(id)).toBe("unchanged");
    expect((await record.resolve(id))[TOOLS_TOKEN_ENV_KEY]).toBe(bundled);
    // One token, still valid: nothing minted, nothing orphaned.
    expect(await prisma.agentToken.count({ where: { agentId: id } })).toBe(1);
    expect(await tokens.validate(bundled)).toEqual({
      agentId: id,
      kind: "tools",
    });
  });

  it("a revoked bundle-only token is not adopted: a new token is minted into the record", async () => {
    const id = await newAgent("agent-legacy-revoked");
    const { token, rawToken: bundled } = await tokens.create(
      id,
      "tools (auto)",
      "tools",
    );
    await tokens.revoke(token.id, id);
    await envs.patch(id, { [TOOLS_TOKEN_ENV_KEY]: bundled });
    expect(await svc.ensureToolsToken(id)).toBe("created");
    const stored = (await record.resolve(id))[TOOLS_TOKEN_ENV_KEY];
    expect(stored).toBeTruthy();
    expect(stored).not.toBe(bundled);
    expect(await tokens.validate(bundled)).toBeNull();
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
      expect((await record.resolve(id))[TOOLS_TOKEN_ENV_KEY]).toBeTruthy();
    }
  });
});
