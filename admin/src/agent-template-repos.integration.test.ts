/**
 * admin/src/agent-template-repos.integration.test.ts
 * CFGUX-8.4: repos as template items, against real Postgres: creation seeding
 * with the applied list, add-only sync, the dropped-repo note and
 * preview-equals-sync.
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
describeOrSkip("template repos (integration)", () => {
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

  const setRepos = (...repos: string[]) =>
    templates.replace(
      { kind: "admin" },
      { accountId: home, specialty: "specialist" },
      repos.map((key) => ({ kind: "repo" as const, key, payload: {} })),
    );

  const read = (id: string) =>
    prisma.agent.findUniqueOrThrow({
      where: { id },
      select: { repos: true, templateApplied: true },
    });

  it("creates an agent with the template repos and records them", async () => {
    await setRepos("acme/app", "acme/lib");
    const agent = await create({ name: "repos-seeded" });
    expect(await read(agent.id)).toEqual({
      repos: ["acme/app", "acme/lib"],
      templateApplied: { repos: ["acme/app", "acme/lib"] },
    });
  });

  it("keeps explicit repos first and does not duplicate a repo both list", async () => {
    await setRepos("acme/app", "acme/lib");
    const agent = await create({
      name: "repos-explicit",
      reposRaw: "acme/mine\nacme/app",
    });
    expect(await read(agent.id)).toEqual({
      repos: ["acme/mine", "acme/app", "acme/lib"],
      templateApplied: { repos: ["acme/app", "acme/lib"] },
    });
  });

  it("keeps the submitted repo order whatever order the rows are stored in", async () => {
    // Reinserting the first row unchanged puts it behind the others on disk, so
    // a read with no explicit order returns it last. "zeta" first also rules
    // out key order.
    const repos = ["acme/zeta", "acme/app", "acme/lib"];
    await setRepos(...repos);
    const { payload: _payload, ...first } =
      await prisma.agentTemplateItem.delete({
        where: {
          id: (
            await prisma.agentTemplateItem.findFirstOrThrow({
              where: { kind: "repo", key: "acme/zeta" },
            })
          ).id,
        },
      });
    await prisma.agentTemplateItem.create({ data: { ...first, payload: {} } });
    const agent = await create({ name: "repos-order" });
    expect(await read(agent.id)).toEqual({
      repos,
      templateApplied: { repos },
    });
  });

  it("a detached agent gets no template repos and no record", async () => {
    await setRepos("acme/app");
    const agent = await create({
      name: "repos-detached",
      templateDetached: true,
    });
    expect(await read(agent.id)).toEqual({ repos: [], templateApplied: null });
  });

  it("keeps the repos record when the template also seeds a setting", async () => {
    await templates.replace(
      { kind: "admin" },
      { accountId: home, specialty: "specialist" },
      [
        { kind: "repo" as const, key: "acme/app", payload: {} },
        {
          kind: "setting" as const,
          key: "reviewOnRequest",
          payload: { value: false },
        },
      ],
    );
    const agent = await create({ name: "repos-and-setting" });
    expect(await read(agent.id)).toEqual({
      repos: ["acme/app"],
      templateApplied: { repos: ["acme/app"], reviewOnRequest: false },
    });
  });

  it("skips a template repo whose folder name collides with an explicit repo", async () => {
    await setRepos("other/app");
    const agent = await create({
      name: "repos-collision",
      reposRaw: "acme/app",
    });
    expect(await read(agent.id)).toEqual({
      repos: ["acme/app"],
      templateApplied: null,
    });
  });

  it("rejects an invalid repo name on template save", async () => {
    await expect(setRepos("not-a-repo")).rejects.toBeInstanceOf(
      UnprocessableEntityError,
    );
    await expect(setRepos("a/b/c")).rejects.toBeInstanceOf(
      UnprocessableEntityError,
    );
  });

  describe("add-only sync", () => {
    it("adds a new template repo, leaves a removed one alone, never removes, and preview equals sync", async () => {
      await setRepos("acme/app", "acme/lib");
      const agent = await create({ name: "sync-repos" });
      // The user removes a template repo on purpose and adds one by hand.
      await prisma.agent.update({
        where: { id: agent.id },
        data: { repos: ["acme/app", "acme/mine"] },
      });
      // The template adds a repo and drops another.
      await setRepos("acme/lib", "acme/new");

      const preview = await engine.preview(agent.id);
      expect(preview.repos).toEqual({
        add: ["acme/new"],
        removedOnAgent: ["acme/lib"],
        noLongerInTemplate: ["acme/app"],
        nextApplied: ["acme/app", "acme/lib", "acme/new"],
      });
      // Preview wrote nothing.
      expect((await read(agent.id)).repos).toEqual(["acme/app", "acme/mine"]);

      const sync = await engine.sync(agent.id);
      expect(sync.repos).toEqual(preview.repos);
      expect(await read(agent.id)).toEqual({
        // acme/app is not removed, acme/lib is not re-added, acme/mine stays.
        repos: ["acme/app", "acme/mine", "acme/new"],
        templateApplied: { repos: ["acme/app", "acme/lib", "acme/new"] },
      });

      // A second sync has nothing left to do.
      const again = await engine.preview(agent.id);
      expect(again.repos?.add).toEqual([]);
      const second = await engine.sync(agent.id);
      expect(second.repos).toEqual(again.repos);
      expect((await read(agent.id)).repos).toEqual([
        "acme/app",
        "acme/mine",
        "acme/new",
      ]);
    });

    it("lists a repo that left the template as a note and keeps it on the agent", async () => {
      await setRepos("acme/app");
      const agent = await create({ name: "dropped-note" });
      await setRepos();
      const preview = await engine.preview(agent.id);
      expect(preview.repos?.noLongerInTemplate).toEqual(["acme/app"]);
      const sync = await engine.sync(agent.id);
      expect(sync.repos).toEqual(preview.repos);
      expect((await read(agent.id)).repos).toEqual(["acme/app"]);
    });

    it("prunes a recorded repo that left both the template and the agent, adding nothing", async () => {
      const setting = {
        kind: "setting" as const,
        key: "reviewOnRequest",
        payload: { value: false },
      };
      await templates.replace(
        { kind: "admin" },
        { accountId: home, specialty: "specialist" },
        [{ kind: "repo" as const, key: "acme/app", payload: {} }, setting],
      );
      const agent = await create({ name: "prune-record" });
      await prisma.agent.update({
        where: { id: agent.id },
        data: { repos: [] },
      });
      await templates.replace(
        { kind: "admin" },
        { accountId: home, specialty: "specialist" },
        [setting],
      );
      const sync = await engine.sync(agent.id);
      expect(sync.repos?.add).toEqual([]);
      expect(await read(agent.id)).toEqual({
        repos: [],
        templateApplied: { repos: [], reviewOnRequest: false },
      });
    });

    it("does not touch a repo added by hand that the template later lists", async () => {
      await setRepos("acme/app");
      const agent = await create({ name: "custom-repo" });
      await prisma.agent.update({
        where: { id: agent.id },
        data: { repos: ["acme/app", "acme/mine"] },
      });
      await setRepos("acme/app", "acme/mine");
      const sync = await engine.sync(agent.id);
      expect(sync.repos?.add).toEqual([]);
      expect(await read(agent.id)).toEqual({
        repos: ["acme/app", "acme/mine"],
        templateApplied: { repos: ["acme/app"] },
      });
    });

    it("an agent with no record gets the template repos it lacks once", async () => {
      const agent = await create({ name: "no-record" });
      await setRepos("acme/app");
      await engine.sync(agent.id);
      expect(await read(agent.id)).toEqual({
        repos: ["acme/app"],
        templateApplied: { repos: ["acme/app"] },
      });
      await prisma.agent.update({
        where: { id: agent.id },
        data: { repos: [] },
      });
      await engine.sync(agent.id);
      expect((await read(agent.id)).repos).toEqual([]);
    });

    it("skips a template repo whose folder name collides with one on the agent", async () => {
      await setRepos("other/app");
      const agent = await create({ name: "collide", reposRaw: "acme/app" });
      expect((await read(agent.id)).repos).toEqual(["acme/app"]);
      const sync = await engine.sync(agent.id);
      expect(sync.repos?.add).toEqual([]);
    });

    it("does not change settings classification when only repos differ", async () => {
      await setRepos("acme/app");
      const agent = await create({ name: "repos-only" });
      await setRepos("acme/app", "acme/lib");
      const sync = await engine.sync(agent.id);
      expect(sync.settings).toEqual([]);
      expect((await read(agent.id)).repos).toEqual(["acme/app", "acme/lib"]);
    });
  });
});
