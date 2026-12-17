/**
 * admin/src/account-images.integration.test.ts
 * Account registry and image migration and services against a real
 * PostgreSQL DB with real AES-256-GCM crypto: credential encrypted at rest and
 * absent from reads, scanStatus default, nullable Agent.imageId, delete guards.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { PrismaAccountImageSource } from "./account-image-source.ts";
import {
  AccountImageService,
  AccountRegistryService,
} from "./account-images.ts";
import { KubernetesAgentProvisioner } from "./agent-provisioner.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import { RecordedKubernetesClient } from "./kubernetes-client.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000003";
const CREDENTIAL = "pull-made-up-credential";

describeOrSkip("account registries and images", () => {
  let prisma: PrismaClient;
  let regs: AccountRegistryService;
  let imgs: AccountImageService;
  let accountId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    regs = new AccountRegistryService(prisma, makeTokenCrypto(KEY));
    imgs = new AccountImageService(prisma);
    accountId = await defaultAccountId(prisma);
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { name: "Image Agent" } });
    await prisma.accountImage.deleteMany({ where: { accountId } });
    await prisma.accountRegistry.deleteMany({ where: { accountId } });
    await prisma.$disconnect();
  });

  it("round-trips a registry with the credential encrypted at rest", async () => {
    const view = await regs.create(accountId, {
      name: "main",
      host: "registry.example.test",
      repositoryPrefix: "team",
      credential: CREDENTIAL,
    });
    const raw = await prisma.accountRegistry.findUniqueOrThrow({
      where: { id: view.id },
    });
    expect(raw.credentialEncrypted).not.toBeNull();
    expect(raw.credentialEncrypted).not.toContain(CREDENTIAL);
    expect(JSON.stringify(await regs.list(accountId))).not.toContain(
      CREDENTIAL,
    );
    expect((await regs.get(accountId, view.id)).hasCredential).toBe(true);
  });

  it("updateCredential sets, replaces and clears, encrypted at rest", async () => {
    const view = await regs.create(accountId, {
      name: "main",
      host: "registry.example.test",
    });
    expect(view.hasCredential).toBe(false);

    const set = await regs.updateCredential(
      accountId,
      view.id,
      "first-made-up",
    );
    expect(set.hasCredential).toBe(true);
    expect(set.updatedAt.getTime()).toBeGreaterThanOrEqual(
      view.updatedAt.getTime(),
    );
    const raw1 = await prisma.accountRegistry.findUniqueOrThrow({
      where: { id: view.id },
    });
    expect(raw1.credentialEncrypted).not.toBeNull();
    expect(raw1.credentialEncrypted).not.toContain("first-made-up");
    expect(await regs.getCredential(accountId, view.id)).toBe("first-made-up");

    await regs.updateCredential(accountId, view.id, "second-made-up");
    expect(await regs.getCredential(accountId, view.id)).toBe("second-made-up");

    const cleared = await regs.updateCredential(accountId, view.id, null);
    expect(cleared.hasCredential).toBe(false);
    expect(await regs.getCredential(accountId, view.id)).toBeNull();
    expect(JSON.stringify(cleared)).not.toContain("second-made-up");
  });

  it("updateCredential refuses an unknown or another account's registry", async () => {
    const view = await regs.create(accountId, {
      name: "main",
      host: "registry.example.test",
      credential: CREDENTIAL,
    });
    await expect(
      regs.updateCredential("other-account", view.id, "x"),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      regs.updateCredential(accountId, "missing", "x"),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await regs.getCredential(accountId, view.id)).toBe(CREDENTIAL);
  });

  it("a credential update reaches the pull Secret on the next reconcile", async () => {
    const crypto = makeTokenCrypto(KEY);
    const reg = await regs.create(accountId, {
      name: "main",
      host: "registry.example.test",
      credential: "puller:first-made-up",
    });
    const img = await imgs.create(accountId, {
      registryId: reg.id,
      repository: "team/app",
      tag: "1.0",
      digest: "sha256:made-up",
      resolvedAt: new Date("2026-06-01T00:00:00Z"),
    });
    const agent = await prisma.agent.create({
      data: { accountId, name: "Image Agent", imageId: img.id },
    });
    const k8s = new RecordedKubernetesClient({
      deployments: {},
      secrets: {},
      pvcs: {},
    });
    const provisioner = new KubernetesAgentProvisioner(
      k8s,
      {
        create: async (id: string) => ({ id: "t", rawToken: `raw-${id}` }),
      } as unknown as AgentTokenService,
      {
        namespace: "ns",
        image: "ghcr.io/x/agent",
        imageTag: "1.0.0",
        apiUrl: "http://api",
        accountImages: new PrismaAccountImageSource(prisma, crypto),
      },
    );
    const password = async () => {
      const secret = await k8s.getSecret("ns", `${agent.id}-pull`);
      const auths = JSON.parse(
        Buffer.from(
          secret.data[".dockerconfigjson"] as string,
          "base64",
        ).toString(),
      ).auths;
      return auths["registry.example.test"].password as string;
    };

    await provisioner.provision(agent.id);
    expect(await password()).toBe("first-made-up");

    await regs.updateCredential(accountId, reg.id, "puller:second-made-up");
    expect((await provisioner.reconcile([{ id: agent.id }])).updated).toEqual([
      agent.id,
    ]);
    expect(await password()).toBe("second-made-up");

    await regs.updateCredential(accountId, reg.id, null);
    await provisioner.reconcile([{ id: agent.id }]);
    await expect(
      k8s.getSecret("ns", `${agent.id}-pull`),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("rejects a duplicate registry name", async () => {
    const input = { name: "dup", host: "registry.example.test" };
    await regs.create(accountId, input);
    await expect(regs.create(accountId, input)).rejects.toBeInstanceOf(
      ConflictError,
    );
  });

  it("defaults scanStatus and guards deletes", async () => {
    const reg = await regs.create(accountId, {
      name: "main",
      host: "registry.example.test",
    });
    const img = await imgs.create(accountId, {
      registryId: reg.id,
      repository: "team/app",
      tag: "1.0",
      digest: "sha256:made-up",
      resolvedAt: new Date("2026-06-01T00:00:00Z"),
    });
    expect(img.scanStatus).toBe("not_scanned");
    expect(img.platformBaseVersion).toBeNull();

    await expect(regs.delete(accountId, reg.id)).rejects.toBeInstanceOf(
      ConflictError,
    );

    const agent = await prisma.agent.create({
      data: { accountId, name: "Image Agent", imageId: img.id },
    });
    await expect(imgs.delete(accountId, img.id)).rejects.toThrow(/assigned to/);

    await prisma.agent.update({
      where: { id: agent.id },
      data: { imageId: null },
    });
    await imgs.delete(accountId, img.id);
    await regs.delete(accountId, reg.id);
    expect(await regs.list(accountId)).toEqual([]);
  });

  it("updateSelfHosted assigns and clears imageId, read back by getDetail", async () => {
    const reg = await regs.create(accountId, {
      name: "main",
      host: "registry.example.test",
    });
    const img = await imgs.create(accountId, {
      registryId: reg.id,
      repository: "team/app",
      tag: "1.0",
      digest: "sha256:made-up",
      resolvedAt: new Date("2026-06-01T00:00:00Z"),
    });
    const agent = await prisma.agent.create({
      data: { accountId, name: "Image Agent" },
    });
    const agents = new AgentService(prisma);

    await agents.updateSelfHosted(agent.id, { imageId: img.id });
    expect((await agents.getDetail(agent.id))?.imageId).toBe(img.id);

    await agents.updateSelfHosted(agent.id, { imageId: null });
    expect((await agents.getDetail(agent.id))?.imageId).toBeNull();
  });

  it("creates agents without an image (nullable column)", async () => {
    const agent = await prisma.agent.create({
      data: { accountId, name: "Image Agent" },
    });
    expect(agent.imageId).toBeNull();
  });
});
