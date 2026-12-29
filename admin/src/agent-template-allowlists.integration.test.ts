/**
 * admin/src/agent-template-policy.integration.test.ts
 * CFGUX-10.1: the review and patch author allowlists as template settings, against real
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
describeOrSkip("template author allowlists (integration)", () => {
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

  const LISTS: {
    reviewAuthorAllowlist: string[];
    patchAuthorAllowlist: string[];
  } = {
    reviewAuthorAllowlist: ["octocat", "app/review-bot"],
    patchAuthorAllowlist: ["hubot", "dev-user_abc"],
  };

  const setLists = (values: Record<string, unknown>) =>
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
        reviewAuthorAllowlist: true,
        patchAuthorAllowlist: true,
        templateApplied: true,
      },
    });

  it("creates an agent with the template lists and records them", async () => {
    await setLists(LISTS);
    const agent = await create({ name: "lists-seeded" });
    expect(await read(agent.id)).toEqual({
      reviewAuthorAllowlist: LISTS.reviewAuthorAllowlist,
      patchAuthorAllowlist: LISTS.patchAuthorAllowlist,
      templateApplied: { ...LISTS },
    });
  });

  it("an explicit list on the request wins and is not recorded", async () => {
    await setLists(LISTS);
    const agent = await create({
      name: "lists-explicit",
      authorAllowlistRaw: "mine",
    });
    expect(await read(agent.id)).toEqual({
      reviewAuthorAllowlist: ["mine"],
      patchAuthorAllowlist: LISTS.patchAuthorAllowlist,
      templateApplied: { patchAuthorAllowlist: LISTS.patchAuthorAllowlist },
    });
  });

  it("a detached agent ignores the lists", async () => {
    await setLists(LISTS);
    const agent = await create({
      name: "lists-detached",
      templateDetached: true,
    });
    expect(await read(agent.id)).toEqual({
      reviewAuthorAllowlist: [],
      patchAuthorAllowlist: [],
      templateApplied: null,
    });
  });

  it("rejects an invalid login in a template and in the agent API alike", async () => {
    for (const bad of [
      ["-bad"],
      ["a--b"],
      ["ok", "has space"],
      [],
      "octocat",
    ]) {
      await expect(
        setLists({ reviewAuthorAllowlist: bad }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
    }
    const agent = await create({ name: "lists-api" });
    for (const key of ["reviewAuthorAllowlist", "patchAuthorAllowlist"]) {
      const res = await app.request(`/agents/${agent.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer tok-admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ [key]: ["-bad"] }),
      });
      // The API body schema (same isGithubLogin rule) rejects it with 400.
      expect(res.status).toBe(400);
    }
  });

  describe("three-way sync", () => {
    it("applies to an agent still holding the recorded list, leaves a changed one, and preview equals sync", async () => {
      await setLists(LISTS);
      const untouched = await create({ name: "untouched" });
      const edited = await create({ name: "edited" });
      await prisma.agent.update({
        where: { id: edited.id },
        data: { reviewAuthorAllowlist: ["octocat", "extra"] },
      });

      await setLists({
        reviewAuthorAllowlist: ["octocat", "newcomer"],
        patchAuthorAllowlist: LISTS.patchAuthorAllowlist,
      });

      const previewUntouched = await engine.preview(untouched.id);
      const previewEdited = await engine.preview(edited.id);
      const actions = (p: typeof previewEdited) =>
        Object.fromEntries(p.settings.map((c) => [c.key, c.action]));
      expect(actions(previewUntouched)).toEqual({
        reviewAuthorAllowlist: "apply",
        patchAuthorAllowlist: "unchanged",
      });
      expect(actions(previewEdited)).toEqual({
        reviewAuthorAllowlist: "leave",
        patchAuthorAllowlist: "unchanged",
      });

      const syncUntouched = await engine.sync(untouched.id);
      const syncEdited = await engine.sync(edited.id);
      expect(syncUntouched.settings).toEqual(previewUntouched.settings);
      expect(syncEdited.settings).toEqual(previewEdited.settings);

      expect(await read(untouched.id)).toMatchObject({
        reviewAuthorAllowlist: ["octocat", "newcomer"],
        templateApplied: { reviewAuthorAllowlist: ["octocat", "newcomer"] },
      });
      expect(await read(edited.id)).toMatchObject({
        reviewAuthorAllowlist: ["octocat", "extra"],
        // The record keeps the list last applied for a left field.
        templateApplied: { reviewAuthorAllowlist: LISTS.reviewAuthorAllowlist },
      });
    });

    it("adopts a list the agent already holds without changing it", async () => {
      await setLists({ patchAuthorAllowlist: ["hubot"] });
      const agent = await create({ name: "adopt" });
      await prisma.agent.update({
        where: { id: agent.id },
        data: { patchAuthorAllowlist: ["hubot", "other"] },
      });
      await setLists({ patchAuthorAllowlist: ["hubot", "other"] });
      const preview = await engine.preview(agent.id);
      expect(preview.settings.map((c) => c.action)).toEqual(["adopt"]);
      await engine.sync(agent.id);
      expect(await read(agent.id)).toMatchObject({
        patchAuthorAllowlist: ["hubot", "other"],
        templateApplied: { patchAuthorAllowlist: ["hubot", "other"] },
      });
    });

    it("never touches a list the template does not set", async () => {
      await setLists({ reviewAuthorAllowlist: ["octocat"] });
      const agent = await create({ name: "unset-list" });
      await prisma.agent.update({
        where: { id: agent.id },
        data: { patchAuthorAllowlist: ["mine"] },
      });
      await setLists({ reviewAuthorAllowlist: ["octocat", "more"] });
      const sync = await engine.sync(agent.id);
      expect(sync.settings.map((c) => c.key)).toEqual([
        "reviewAuthorAllowlist",
      ]);
      expect(await read(agent.id)).toMatchObject({
        reviewAuthorAllowlist: ["octocat", "more"],
        patchAuthorAllowlist: ["mine"],
      });
    });
  });
});
