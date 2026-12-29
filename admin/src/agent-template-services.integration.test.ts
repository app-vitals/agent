/**
 * admin/src/agent-template-services.integration.test.ts
 * CFGUX-8.6: agent services as a template setting, against real Postgres:
 * the allowlist check on template save, creation storing digest-pinned
 * services identical to the agent API's, three-way sync outcomes, and the
 * later-disallowed conflict.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Prisma, type PrismaClient } from "../prisma/client/client.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import {
  NoopAgentProvisioner,
  type ReconcileResult,
} from "./agent-provisioner.ts";
import { agentServicesApplier } from "./agent-services-assignment.ts";
import { AgentServicesPreparer } from "./agent-services-preparer.ts";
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

/** Records workload reconciles; optionally fails them. */
class RecordingProvisioner extends NoopAgentProvisioner {
  reconciled: string[] = [];
  failWith: string | undefined;
  override async reconcile(
    agents: Parameters<NoopAgentProvisioner["reconcile"]>[0],
  ): Promise<ReconcileResult> {
    this.reconciled.push(...agents.map((a) => a.id));
    if (this.failWith) throw new Error(this.failWith);
    return await super.reconcile(agents);
  }
}

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const TEXT_V1 = "services:\n  db:\n    image: ghcr.io/acme/db:1\n";
const TEXT_V2 = "services:\n  db:\n    image: ghcr.io/acme/db:2\n";
// The validator's normalized defaults are stored with the pinned image.
const stored = (image: string) => ({
  db: { image, environment: {}, ports: [], volumes: [] },
});
const PINNED_V1 = stored(`ghcr.io/acme/db@${D1}`);
const PINNED_V2 = stored(`ghcr.io/acme/db@${D2}`);

describeOrSkip("template services (integration)", () => {
  let prisma: PrismaClient;
  let engine: AgentTemplateReconcileService;
  let templates: AgentTemplateService;
  let provisioner: RecordingProvisioner;
  let app: ReturnType<typeof createAdminApp>;
  let home: string;
  let registryId: string;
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
    await prisma.accountAllowedService.deleteMany();
    await prisma.accountImage.deleteMany();
    await prisma.accountRegistry.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    home = (
      await prisma.account.create({
        data: { name: "Home", status: "active", maxAgents: 20 },
      })
    ).id;
    registryId = (
      await prisma.accountRegistry.create({
        data: { accountId: home, name: "reg", host: "ghcr.io" },
      })
    ).id;
    const agentService = new AgentService(prisma, registry as never);
    const preparer = new AgentServicesPreparer({ prisma });
    provisioner = new RecordingProvisioner();
    engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    engine.setServicesApplier(
      agentServicesApplier({
        agentService,
        servicesPreparer: preparer,
        provisioner,
      }),
    );
    templates = new AgentTemplateService(
      prisma,
      crypto,
      registry,
      engine,
      undefined,
      undefined,
      preparer,
    );
    app = createAdminApp({
      agentService,
      agentEnvService: new AgentEnvService(prisma, crypto),
      agentCronJobService: new AgentCronJobService(prisma),
      agentToolService: new AgentToolService(prisma),
      agentTokenService: new AgentTokenService(prisma),
      agentPluginService: new AgentPluginService(prisma),
      agentMemberService: new AgentMemberService(prisma),
      specialtyRegistry: registry as never,
      agentTemplateReconcileService: engine,
      agentServices: preparer,
      prisma,
      provisioner,
      sessionSecret: "test-admin-session-secret-32-bytes!",
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    } as unknown as AdminDeps);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const allow = (tag: string, digest: string) =>
    prisma.accountAllowedService.create({
      data: {
        accountId: home,
        registryId,
        repository: "acme/db",
        tag,
        digest,
      },
    });

  const headers = {
    Authorization: "Bearer tok-admin",
    "Content-Type": "application/json",
  };

  const create = async (body: Record<string, unknown>) => {
    const res = await app.request("/agents", {
      method: "POST",
      headers,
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

  const setServices = (text: string) =>
    templates.replace(
      { kind: "admin" },
      { accountId: home, specialty: "specialist" },
      [{ kind: "setting", key: "services", payload: { value: text } }],
    );

  const read = (id: string) =>
    prisma.agent.findUniqueOrThrow({
      where: { id },
      select: { services: true, templateApplied: true },
    });

  const inCluster = (id: string) =>
    prisma.agent.update({ where: { id }, data: { selfHosted: false } });

  describe("template save", () => {
    it("accepts allowlisted services", async () => {
      await allow("1", D1);
      await setServices(TEXT_V1);
    });

    it("rejects an image not on the allowlist with 422 and stores nothing", async () => {
      await expect(setServices(TEXT_V1)).rejects.toBeInstanceOf(
        UnprocessableEntityError,
      );
      expect(await prisma.agentTemplateItem.count()).toBe(0);
    });

    it("rejects text that does not parse with 422, also through putItem", async () => {
      await allow("1", D1);
      await expect(setServices("services: [")).rejects.toBeInstanceOf(
        UnprocessableEntityError,
      );
      const { template } = await templates.replace(
        { kind: "admin" },
        { accountId: home, specialty: "specialist" },
        [{ kind: "setting", key: "minConfidence", payload: { value: 60 } }],
      );
      await expect(
        templates.putItem({ kind: "admin" }, template.id, {
          kind: "setting",
          key: "services",
          payload: { value: TEXT_V2 },
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
    });
  });

  describe("creation", () => {
    it("stores services pinned to the approved digest, identical to the agent API, and records them", async () => {
      await allow("1", D1);
      await setServices(TEXT_V1);
      const agent = await create({ name: "seeded" });
      expect(await read(agent.id)).toEqual({
        services: PINNED_V1,
        templateApplied: { services: PINNED_V1 },
      });

      // The agent API saving the same text stores the same value.
      const viaApi = await create({ name: "via-api", templateDetached: true });
      const res = await app.request(`/agents/${viaApi.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ services: TEXT_V1 }),
      });
      expect(res.status).toBe(200);
      expect((await read(viaApi.id)).services).toEqual(
        (await read(agent.id)).services,
      );
    });

    it("pins to the approved digest whatever the tag points at now", async () => {
      await allow("1", D1);
      await setServices(TEXT_V1);
      // A later approval of the same tag at a new digest wins for new agents.
      await allow("1", D2);
      const agent = await create({ name: "latest-approval" });
      expect((await read(agent.id)).services).toEqual(PINNED_V2);
    });

    it("does not seed services whose image was removed from the allowlist", async () => {
      await allow("1", D1);
      await setServices(TEXT_V1);
      await prisma.accountAllowedService.deleteMany();
      const agent = await create({ name: "no-services" });
      expect(await read(agent.id)).toEqual({
        services: null,
        templateApplied: null,
      });
    });

    it("a detached agent ignores the template services", async () => {
      await allow("1", D1);
      await setServices(TEXT_V1);
      const agent = await create({ name: "detached", templateDetached: true });
      expect((await read(agent.id)).services).toBeNull();
    });
  });

  describe("sync", () => {
    it("updates an agent holding the recorded services, leaves a changed one, and preview equals sync", async () => {
      await allow("1", D1);
      await allow("2", D2);
      await setServices(TEXT_V1);
      const untouched = await create({ name: "untouched" });
      const edited = await create({ name: "edited" });
      await inCluster(untouched.id);
      await inCluster(edited.id);
      const mine = { cache: { image: `ghcr.io/acme/db@${D1}` } };
      await prisma.agent.update({
        where: { id: edited.id },
        data: { services: mine },
      });
      await setServices(TEXT_V2);

      const previewUntouched = await engine.preview(untouched.id);
      const previewEdited = await engine.preview(edited.id);
      expect(previewUntouched.settings).toMatchObject([
        {
          key: "services",
          action: "apply",
          agentValue: PINNED_V1,
          templateValue: PINNED_V2,
        },
      ]);
      expect(previewEdited.settings).toMatchObject([
        { key: "services", action: "leave", agentValue: mine },
      ]);
      // Preview writes nothing and does not touch the workload.
      expect((await read(untouched.id)).services).toEqual(PINNED_V1);
      expect(provisioner.reconciled).toEqual([]);

      const syncUntouched = await engine.sync(untouched.id);
      const syncEdited = await engine.sync(edited.id);
      expect(syncUntouched.settings).toEqual(previewUntouched.settings);
      expect(syncEdited.settings).toEqual(previewEdited.settings);

      expect(await read(untouched.id)).toEqual({
        services: PINNED_V2,
        templateApplied: { services: PINNED_V2 },
      });
      expect(await read(edited.id)).toEqual({
        services: mine,
        templateApplied: { services: PINNED_V1 },
      });
      // Only the updated agent had its workload reconciled.
      expect(provisioner.reconciled).toEqual([untouched.id]);
    });

    it("leaves an agent whose services were cleared", async () => {
      await allow("1", D1);
      await allow("2", D2);
      await setServices(TEXT_V1);
      const agent = await create({ name: "cleared" });
      await prisma.agent.update({
        where: { id: agent.id },
        data: { services: Prisma.DbNull },
      });
      await setServices(TEXT_V2);
      await engine.sync(agent.id);
      expect((await read(agent.id)).services).toBeNull();
    });

    it("adopts an agent that already has the new services, without a workload update", async () => {
      await allow("1", D1);
      await allow("2", D2);
      await setServices(TEXT_V1);
      const agent = await create({ name: "adopter" });
      await inCluster(agent.id);
      await prisma.agent.update({
        where: { id: agent.id },
        data: { services: PINNED_V2 },
      });
      await setServices(TEXT_V2);
      const sync = await engine.sync(agent.id);
      expect(sync.settings).toMatchObject([
        { key: "services", action: "adopt" },
      ]);
      expect(await read(agent.id)).toEqual({
        services: PINNED_V2,
        templateApplied: { services: PINNED_V2 },
      });
      expect(provisioner.reconciled).toEqual([]);
    });

    it("keeps the other recorded settings when it records the applied services", async () => {
      await allow("1", D1);
      await allow("2", D2);
      const setBoth = (text: string, minConfidence: number) =>
        templates.replace(
          { kind: "admin" },
          { accountId: home, specialty: "specialist" },
          [
            { kind: "setting", key: "services", payload: { value: text } },
            {
              kind: "setting",
              key: "minConfidence",
              payload: { value: minConfidence },
            },
          ],
        );
      await setBoth(TEXT_V1, 60);
      const agent = await create({ name: "both-settings" });
      await setBoth(TEXT_V2, 70);
      await engine.sync(agent.id);
      const after = await prisma.agent.findUniqueOrThrow({
        where: { id: agent.id },
        select: { services: true, minConfidence: true, templateApplied: true },
      });
      expect(after).toEqual({
        services: PINNED_V2,
        minConfidence: 70,
        templateApplied: { services: PINNED_V2, minConfidence: 70 },
      });
    });

    it("an image no longer allowed is a preview conflict and nothing is applied", async () => {
      await allow("1", D1);
      const v2 = await allow("2", D2);
      await setServices(TEXT_V1);
      const agent = await create({ name: "conflicted" });
      await inCluster(agent.id);
      await setServices(TEXT_V2);
      await prisma.accountAllowedService.delete({ where: { id: v2.id } });

      const preview = await engine.preview(agent.id);
      expect(preview.settings).toEqual([]);
      expect(preview.conflicts).toEqual([
        { kind: "setting", key: "services", reason: "services_not_allowed" },
      ]);

      const sync = await engine.sync(agent.id);
      expect(sync.conflicts).toEqual(preview.conflicts);
      expect(await read(agent.id)).toEqual({
        services: PINNED_V1,
        templateApplied: { services: PINNED_V1 },
      });
      expect(provisioner.reconciled).toEqual([]);
    });

    it("surfaces the services-updated warning when the workload update fails, and keeps the services", async () => {
      await allow("1", D1);
      await allow("2", D2);
      await setServices(TEXT_V1);
      const agent = await create({ name: "warned" });
      await inCluster(agent.id);
      await setServices(TEXT_V2);
      provisioner.failWith = "cluster unreachable";
      const sync = await engine.sync(agent.id);
      expect(sync.warning).toBe(
        "services updated, but reconciling the agent workload failed: cluster unreachable",
      );
      expect(await read(agent.id)).toEqual({
        services: PINNED_V2,
        templateApplied: { services: PINNED_V2 },
      });
    });
  });
});
