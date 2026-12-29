/**
 * admin/src/agent-template-image.integration.test.ts
 * CFGUX-8.5: the agent image as a template setting, against real Postgres:
 * the account check on template save, creation seeding, three-way sync
 * outcomes, the deleted-image conflict, and Sync producing the same workload
 * update and warning as the agent image API.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountImageService } from "./account-images.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { agentImageApplier } from "./agent-image-assignment.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import {
  NoopAgentProvisioner,
  type ReconcileResult,
} from "./agent-provisioner.ts";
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

describeOrSkip("template agent image (integration)", () => {
  let prisma: PrismaClient;
  let engine: AgentTemplateReconcileService;
  let templates: AgentTemplateService;
  let provisioner: RecordingProvisioner;
  let app: ReturnType<typeof createAdminApp>;
  let home: string;
  let other: string;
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
    other = (
      await prisma.account.create({
        data: { name: "Other", status: "active", maxAgents: 20 },
      })
    ).id;
    registryId = (
      await prisma.accountRegistry.create({
        data: { accountId: home, name: "reg", host: "ghcr.io" },
      })
    ).id;
    const images = new AccountImageService(prisma);
    const agentService = new AgentService(prisma, registry as never);
    provisioner = new RecordingProvisioner();
    engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    engine.setImageApplier(agentImageApplier({ agentService, provisioner }));
    templates = new AgentTemplateService(
      prisma,
      crypto,
      registry,
      engine,
      undefined,
      images,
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
      accountImageService: images,
      prisma,
      provisioner,
      sessionSecret: "test-admin-session-secret-32-bytes!",
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    } as unknown as AdminDeps);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const image = async (tag: string, accountId = home) => {
    const reg =
      accountId === home
        ? registryId
        : (
            await prisma.accountRegistry.create({
              data: { accountId, name: "reg", host: "ghcr.io" },
            })
          ).id;
    return (
      await prisma.accountImage.create({
        data: {
          accountId,
          registryId: reg,
          repository: "acme/agent",
          tag,
          digest: `sha256:${tag}`,
        },
      })
    ).id;
  };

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

  const setImage = (imageId: string, accountId = home) =>
    templates.replace(
      { kind: "admin" },
      { accountId, specialty: "specialist" },
      [{ kind: "setting", key: "imageId", payload: { value: imageId } }],
    );

  const read = (id: string) =>
    prisma.agent.findUniqueOrThrow({
      where: { id },
      select: { imageId: true, templateApplied: true },
    });

  /** The agent runs in-cluster: image changes reconcile its workload. */
  const inCluster = (id: string) =>
    prisma.agent.update({ where: { id }, data: { selfHosted: false } });

  describe("template save", () => {
    it("accepts an image of the template's account", async () => {
      const img = await image("1.0");
      await setImage(img);
    });

    it("rejects an image of another account and an unknown image with 422", async () => {
      const foreign = await image("9.9", other);
      await expect(setImage(foreign)).rejects.toBeInstanceOf(
        UnprocessableEntityError,
      );
      await expect(setImage("no-such-image")).rejects.toBeInstanceOf(
        UnprocessableEntityError,
      );
      expect(await prisma.agentTemplateItem.count()).toBe(0);
    });

    it("rejects through putItem as well", async () => {
      const foreign = await image("9.9", other);
      const { template } = await templates.replace(
        { kind: "admin" },
        { accountId: home, specialty: "specialist" },
        [{ kind: "setting", key: "minConfidence", payload: { value: 60 } }],
      );
      await expect(
        templates.putItem({ kind: "admin" }, template.id, {
          kind: "setting",
          key: "imageId",
          payload: { value: foreign },
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
    });
  });

  describe("creation", () => {
    it("creates the agent on the template image and records it", async () => {
      const img = await image("1.0");
      await setImage(img);
      const agent = await create({ name: "seeded" });
      expect(await read(agent.id)).toEqual({
        imageId: img,
        templateApplied: { imageId: img },
      });
    });

    it("does not seed an image deleted from the account", async () => {
      const img = await image("1.0");
      await setImage(img);
      await prisma.accountImage.delete({ where: { id: img } });
      const agent = await create({ name: "no-image" });
      expect(await read(agent.id)).toEqual({
        imageId: null,
        templateApplied: null,
      });
    });

    it("a detached agent ignores the template image", async () => {
      await setImage(await image("1.0"));
      const agent = await create({ name: "detached", templateDetached: true });
      expect((await read(agent.id)).imageId).toBeNull();
    });
  });

  describe("sync", () => {
    it("applies to an agent holding the recorded image, leaves a changed one, and preview equals sync", async () => {
      const v1 = await image("1.0");
      const v2 = await image("2.0");
      const mine = await image("mine");
      await setImage(v1);
      const untouched = await create({ name: "untouched" });
      const edited = await create({ name: "edited" });
      await inCluster(untouched.id);
      await inCluster(edited.id);
      await prisma.agent.update({
        where: { id: edited.id },
        data: { imageId: mine },
      });
      await setImage(v2);

      const previewUntouched = await engine.preview(untouched.id);
      const previewEdited = await engine.preview(edited.id);
      expect(previewUntouched.settings).toMatchObject([
        { key: "imageId", action: "apply", agentValue: v1, templateValue: v2 },
      ]);
      expect(previewEdited.settings).toMatchObject([
        { key: "imageId", action: "leave", agentValue: mine },
      ]);
      // Preview writes nothing and does not touch the workload.
      expect((await read(untouched.id)).imageId).toBe(v1);
      expect(provisioner.reconciled).toEqual([]);

      const syncUntouched = await engine.sync(untouched.id);
      const syncEdited = await engine.sync(edited.id);
      expect(syncUntouched.settings).toEqual(previewUntouched.settings);
      expect(syncEdited.settings).toEqual(previewEdited.settings);
      expect(syncUntouched.warning).toBeUndefined();

      expect(await read(untouched.id)).toEqual({
        imageId: v2,
        templateApplied: { imageId: v2 },
      });
      // Customized on the agent: never overwritten, record keeps the old value.
      expect(await read(edited.id)).toEqual({
        imageId: mine,
        templateApplied: { imageId: v1 },
      });
      // Only the applied agent had its workload reconciled.
      expect(provisioner.reconciled).toEqual([untouched.id]);
    });

    it("keeps the other recorded settings when it records the applied image", async () => {
      const v1 = await image("1.0");
      const v2 = await image("2.0");
      const setBoth = (imageId: string, minConfidence: number) =>
        templates.replace(
          { kind: "admin" },
          { accountId: home, specialty: "specialist" },
          [
            { kind: "setting", key: "imageId", payload: { value: imageId } },
            {
              kind: "setting",
              key: "minConfidence",
              payload: { value: minConfidence },
            },
          ],
        );
      await setBoth(v1, 60);
      const agent = await create({ name: "both-settings" });
      await inCluster(agent.id);
      expect((await read(agent.id)).templateApplied).toEqual({
        imageId: v1,
        minConfidence: 60,
      });
      await setBoth(v2, 70);

      await engine.sync(agent.id);
      const after = await prisma.agent.findUniqueOrThrow({
        where: { id: agent.id },
        select: { imageId: true, minConfidence: true, templateApplied: true },
      });
      expect(after).toEqual({
        imageId: v2,
        minConfidence: 70,
        templateApplied: { imageId: v2, minConfidence: 70 },
      });
      expect(provisioner.reconciled).toEqual([agent.id]);
    });

    it("adopts an agent that already runs the new template image, without a workload update", async () => {
      const v1 = await image("1.0");
      const v2 = await image("2.0");
      await setImage(v1);
      const agent = await create({ name: "adopter" });
      await inCluster(agent.id);
      await prisma.agent.update({
        where: { id: agent.id },
        data: { imageId: v2 },
      });
      await setImage(v2);
      const sync = await engine.sync(agent.id);
      expect(sync.settings).toMatchObject([
        { key: "imageId", action: "adopt" },
      ]);
      expect(await read(agent.id)).toEqual({
        imageId: v2,
        templateApplied: { imageId: v2 },
      });
      expect(provisioner.reconciled).toEqual([]);
    });

    it("leaves an agent moved to the platform default", async () => {
      const v1 = await image("1.0");
      const v2 = await image("2.0");
      await setImage(v1);
      const agent = await create({ name: "default-image" });
      await prisma.agent.update({
        where: { id: agent.id },
        data: { imageId: null },
      });
      await setImage(v2);
      await engine.sync(agent.id);
      expect((await read(agent.id)).imageId).toBeNull();
    });

    it("an image deleted from the account is a preview conflict and nothing is applied", async () => {
      const v1 = await image("1.0");
      const v2 = await image("2.0");
      await setImage(v1);
      const agent = await create({ name: "conflicted" });
      await inCluster(agent.id);
      await setImage(v2);
      await prisma.accountImage.delete({ where: { id: v2 } });

      const preview = await engine.preview(agent.id);
      expect(preview.settings).toEqual([]);
      expect(preview.conflicts).toEqual([
        { kind: "setting", key: "imageId", reason: "image_deleted" },
      ]);

      const sync = await engine.sync(agent.id);
      expect(sync.conflicts).toEqual(preview.conflicts);
      expect(await read(agent.id)).toEqual({
        imageId: v1,
        templateApplied: { imageId: v1 },
      });
      expect(provisioner.reconciled).toEqual([]);
    });
  });

  describe("same service as the agent image API", () => {
    const patchImage = async (id: string, imageId: string) => {
      const res = await app.request(`/agents/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ imageId }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { warning?: string };
    };

    it("produces the same workload update and warning", async () => {
      const v1 = await image("1.0");
      const v2 = await image("2.0");
      await setImage(v1);
      const viaSync = await create({ name: "via-sync" });
      const viaApi = await create({ name: "via-api" });
      await inCluster(viaSync.id);
      await inCluster(viaApi.id);
      await setImage(v2);

      provisioner.reconciled = [];
      const synced = await engine.sync(viaSync.id);
      const syncReconciles = [...provisioner.reconciled];
      provisioner.reconciled = [];
      const patched = await patchImage(viaApi.id, v2);
      expect(syncReconciles).toEqual([viaSync.id]);
      expect(provisioner.reconciled).toEqual([viaApi.id]);
      expect(synced.warning).toBeUndefined();
      expect(patched.warning).toBeUndefined();
      expect((await read(viaSync.id)).imageId).toBe(v2);
      expect((await read(viaApi.id)).imageId).toBe(v2);
    });

    it("surfaces the same warning when the workload update fails, and keeps the image", async () => {
      const v1 = await image("1.0");
      const v2 = await image("2.0");
      await setImage(v1);
      const viaSync = await create({ name: "warn-sync" });
      const viaApi = await create({ name: "warn-api" });
      await inCluster(viaSync.id);
      await inCluster(viaApi.id);
      await setImage(v2);
      provisioner.failWith = "cluster unreachable";

      const synced = await engine.sync(viaSync.id);
      const patched = await patchImage(viaApi.id, v2);
      expect(synced.warning).toBe(
        "image updated, but reconciling the agent workload failed: cluster unreachable",
      );
      expect(synced.warning).toBe(patched.warning);
      expect(await read(viaSync.id)).toEqual({
        imageId: v2,
        templateApplied: { imageId: v2 },
      });
    });
  });
});
