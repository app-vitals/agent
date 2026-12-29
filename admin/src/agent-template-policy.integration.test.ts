/**
 * admin/src/agent-template-policy.integration.test.ts
 * CFGUX-8.3: the agent policy fields as template settings, against real
 * Postgres: creation seeding with the applied-values record, three-way sync
 * outcomes and preview-equals-sync.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService } from "./agents.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { SpecialtyType } from "./specialty-types.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const TYPE: SpecialtyType = {
  name: "specialist",
  displayName: "Specialist",
  templatesDir: "workspace/",
  tools: ["Read"],
  requiredEnv: [],
};
const registry = {
  getType: () => TYPE,
  tryGetType: (s: string) => (s === TYPE.name ? TYPE : undefined),
  listTypes: () => [{ name: TYPE.name, displayName: TYPE.displayName }],
};
describeOrSkip("template policy settings (integration)", () => {
  let prisma: PrismaClient;
  let engine: AgentTemplateReconcileService;
  let templates: AgentTemplateService;
  let app: ReturnType<typeof createAdminApp>;
  /** Templates are per account; agents and templates default to this one. */
  let home: string;
  const crypto = makeStrictTokenCrypto("ab".repeat(32));
  if (!crypto) throw new Error("test crypto");

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentMarketplace.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    home = (
      await prisma.account.create({
        data: { name: "Home", status: "active", maxAgents: 20 },
      })
    ).id;
    engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    templates = new AgentTemplateService(prisma, crypto, registry, engine);
    app = createAdminApp({
      agentService: new AgentService(prisma, registry as never),
      agentEnvService: new AgentEnvService(prisma, crypto),
      agentCronJobService: new AgentCronJobService(prisma),
      agentToolService: new AgentToolService(prisma),
      agentTokenService: new AgentTokenService(prisma),
      agentPluginService: new AgentPluginService(prisma),
      agentMemberService: new AgentMemberService(prisma),
      specialtyRegistry: registry as never,
      agentTemplateReconcileService: engine,
      prisma,
      provisioner: new NoopAgentProvisioner(),
      sessionSecret: "test-admin-session-secret-32-bytes!",
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    } as unknown as AdminDeps);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const create = async (body: Record<string, unknown>) => {
    const res = await app.request("/agents", {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        specialty: "specialist",
        accountId: home,
        ...body,
      }),
    });
    expect(res.status).toBe(200);
    const { id } = (await res.json()) as { id: string };
    return prisma.agent.findUniqueOrThrow({ where: { id } });
  };

  const POLICY = {
    autoPostReviews: false,
    allowSelfReview: true,
    cleanupMergedWorktrees: false,
    minConfidence: 90,
    maxFindings: 9,
    cleanupAfterDays: 3,
    reviewRetentionDays: 7,
  } as const;
  type PolicyKey = keyof typeof POLICY;

  const setPolicy = (values: Partial<Record<PolicyKey, unknown>>) =>
    templates.replace(
      { kind: "admin" },
      { accountId: home, specialty: "specialist" },
      Object.entries(values).map(([key, value]) => ({
        kind: "setting" as const,
        key,
        payload: { value },
      })),
    );

  const read = (id: string) =>
    prisma.agent.findUniqueOrThrow({
      where: { id },
      select: {
        autoPostReviews: true,
        allowSelfReview: true,
        cleanupMergedWorktrees: true,
        minConfidence: true,
        maxFindings: true,
        cleanupAfterDays: true,
        reviewRetentionDays: true,
        templateApplied: true,
      },
    });

  it("creates an agent with exactly the template values and records them", async () => {
    await setPolicy(POLICY);
    const agent = await create({ name: "policy-seeded" });
    expect(await read(agent.id)).toEqual({
      ...POLICY,
      templateApplied: { ...POLICY },
    });
  });

  it("leaves fields the template does not set at their defaults and unrecorded", async () => {
    await setPolicy({ minConfidence: 60 });
    const agent = await create({ name: "policy-partial" });
    expect(await read(agent.id)).toEqual({
      autoPostReviews: true,
      allowSelfReview: false,
      cleanupMergedWorktrees: true,
      minConfidence: 60,
      maxFindings: 5,
      cleanupAfterDays: 14,
      reviewRetentionDays: 30,
      templateApplied: { minConfidence: 60 },
    });
  });

  it("a detached agent ignores the policy values", async () => {
    await setPolicy(POLICY);
    const agent = await create({
      name: "policy-detached",
      templateDetached: true,
    });
    expect((await read(agent.id)).minConfidence).toBe(75);
    expect((await read(agent.id)).templateApplied).toBeNull();
  });

  it("rejects the values the agent update API rejects", async () => {
    for (const [key, value] of [
      ["autoPostReviews", "yes"],
      ["minConfidence", 101],
      ["maxFindings", 0],
      ["cleanupAfterDays", -1],
      ["reviewRetentionDays", 3651],
      ["minConfidence", 1.5],
    ] as const) {
      await expect(setPolicy({ [key]: value })).rejects.toBeInstanceOf(
        UnprocessableEntityError,
      );
    }
    const agent = await create({ name: "policy-api" });
    const res = await app.request(`/agents/${agent.id}`, {
      method: "PATCH",
      headers: {
        Authorization: "Bearer tok-admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ minConfidence: 101 }),
    });
    expect(res.status).toBe(422);
  });

  describe("three-way sync", () => {
    it("applies to an agent still at the recorded value, leaves a changed one, and preview equals sync", async () => {
      await setPolicy(POLICY);
      const untouched = await create({ name: "untouched" });
      const edited = await create({ name: "edited" });
      await prisma.agent.update({
        where: { id: edited.id },
        data: { minConfidence: 40, allowSelfReview: false },
      });

      // The template moves on: new values for three fields.
      await setPolicy({
        ...POLICY,
        minConfidence: 95,
        allowSelfReview: false,
        maxFindings: 12,
      });

      const previewUntouched = await engine.preview(untouched.id);
      const previewEdited = await engine.preview(edited.id);
      const actions = (p: typeof previewEdited) =>
        Object.fromEntries(p.settings.map((c) => [c.key, c.action]));
      expect(actions(previewUntouched)).toMatchObject({
        minConfidence: "apply",
        allowSelfReview: "apply",
        maxFindings: "apply",
        autoPostReviews: "unchanged",
      });
      expect(actions(previewEdited)).toMatchObject({
        minConfidence: "leave",
        // The agent already equals the new template value: adopt, no change.
        allowSelfReview: "adopt",
        maxFindings: "apply",
      });

      const syncUntouched = await engine.sync(untouched.id);
      const syncEdited = await engine.sync(edited.id);
      expect(syncUntouched.settings).toEqual(previewUntouched.settings);
      expect(syncEdited.settings).toEqual(previewEdited.settings);

      expect(await read(untouched.id)).toMatchObject({
        minConfidence: 95,
        allowSelfReview: false,
        maxFindings: 12,
        templateApplied: {
          minConfidence: 95,
          allowSelfReview: false,
          maxFindings: 12,
        },
      });
      expect(await read(edited.id)).toMatchObject({
        minConfidence: 40, // customized: never overwritten
        allowSelfReview: false,
        maxFindings: 12,
        // The record keeps the value last applied for a left field.
        templateApplied: {
          minConfidence: 90,
          allowSelfReview: false,
          maxFindings: 12,
        },
      });
    });

    it("never touches a field the template does not set", async () => {
      await setPolicy({ minConfidence: 60 });
      const agent = await create({ name: "unset-fields" });
      await prisma.agent.update({
        where: { id: agent.id },
        data: { maxFindings: 20 },
      });
      await setPolicy({ minConfidence: 70 });
      const sync = await engine.sync(agent.id);
      expect(sync.settings.map((c) => c.key)).toEqual(["minConfidence"]);
      expect(await read(agent.id)).toMatchObject({
        minConfidence: 70,
        maxFindings: 20,
        templateApplied: { minConfidence: 70 },
      });
    });
  });
});
