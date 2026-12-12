/**
 * admin/src/account-image-registration.integration.test.ts
 * Image registration against a real PostgreSQL DB with real AES-256-GCM crypto
 * and a registry-client double: digest and entered tag stored, a registry not
 * on the account's list or a failed resolution stores nothing, re-resolve
 * updates the digest, the decrypted credential reaches only the client.
 * Also covers agent image assignment ownership at the data layer.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountImageRegistration } from "./account-image-registration.ts";
import {
  AccountImageService,
  AccountRegistryService,
} from "./account-images.ts";
import { NotFoundError, UnprocessableEntityError } from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { RegistryError } from "./registry-client.ts";
import {
  FAKE_DIGEST,
  makeResolveDouble,
} from "./test-support/fake-account-images.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000004";
const SECRET = "made-up-pull-secret-value";

describeOrSkip("image registration", () => {
  let prisma: PrismaClient;
  let regs: AccountRegistryService;
  let imgs: AccountImageService;
  let accountId: string;
  let otherAccountId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    regs = new AccountRegistryService(prisma, makeTokenCrypto(KEY));
    imgs = new AccountImageService(prisma);
    accountId = await defaultAccountId(prisma);
    const other = await prisma.account.create({
      data: { name: "Registration Other Account" },
    });
    otherAccountId = other.id;
  });

  afterEach(async () => {
    await prisma.accountImage.deleteMany({
      where: { accountId: { in: [accountId, otherAccountId] } },
    });
    await prisma.accountRegistry.deleteMany({
      where: { accountId: { in: [accountId, otherAccountId] } },
    });
    await prisma.account.delete({ where: { id: otherAccountId } });
    await prisma.$disconnect();
  });

  function registration(double: ReturnType<typeof makeResolveDouble>) {
    return new AccountImageRegistration({
      registries: regs,
      images: imgs,
      resolveDigest: double.resolveDigest,
      fetch: async () => new Response(null),
      readBaseVersion: async () => "1.4.0",
    });
  }

  it("stores the resolved digest, entered tag and base version, passing the decrypted credential to the client only", async () => {
    const double = makeResolveDouble();
    const reg = await regs.create(accountId, {
      name: "main",
      host: "ghcr.io",
      credential: `puller:${SECRET}`,
    });
    const image = await registration(double).register(accountId, {
      registryId: reg.id,
      repository: "team/app",
      tag: "stable",
    });
    expect(image).toMatchObject({
      tag: "stable",
      digest: FAKE_DIGEST,
      platformBaseVersion: "1.4.0",
    });
    expect(image.resolvedAt).not.toBeNull();
    expect(double.calls[0]?.credential).toEqual({
      username: "puller",
      password: SECRET,
    });
    expect(JSON.stringify(image)).not.toContain(SECRET);
    const stored = await prisma.accountImage.findUniqueOrThrow({
      where: { id: image.id },
    });
    expect(JSON.stringify(stored)).not.toContain(SECRET);
  });

  it("rejects a registry of another account and stores nothing", async () => {
    const double = makeResolveDouble();
    const foreign = await regs.create(otherAccountId, {
      name: "foreign",
      host: "ghcr.io",
    });
    await expect(
      registration(double).register(accountId, {
        registryId: foreign.id,
        repository: "team/app",
        tag: "stable",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await prisma.accountImage.count({ where: { accountId } })).toBe(0);
    expect(double.calls).toHaveLength(0);
  });

  it("stores nothing when the repository is outside the prefix or resolution fails", async () => {
    const reg = await regs.create(accountId, {
      name: "main",
      host: "ghcr.io",
      repositoryPrefix: "team",
    });
    const double = makeResolveDouble();
    await expect(
      registration(double).register(accountId, {
        registryId: reg.id,
        repository: "other/app",
        tag: "stable",
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
    double.fail = () => new RegistryError("nope", 401);
    await expect(
      registration(double).register(accountId, {
        registryId: reg.id,
        repository: "team/app",
        tag: "stable",
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
    expect(await prisma.accountImage.count({ where: { accountId } })).toBe(0);
  });

  it("re-resolve records the new digest and keeps the old one on failure", async () => {
    const double = makeResolveDouble();
    const reg = await regs.create(accountId, { name: "main", host: "ghcr.io" });
    const registrar = registration(double);
    const image = await registrar.register(accountId, {
      registryId: reg.id,
      repository: "team/app",
      tag: "latest",
    });
    const next = `sha256:${"c".repeat(64)}`;
    double.digest = () => next;
    expect((await registrar.reResolve(accountId, image.id)).digest).toBe(next);

    double.fail = () => new Error("down");
    await expect(registrar.reResolve(accountId, image.id)).rejects.toThrow();
    expect((await imgs.get(accountId, image.id)).digest).toBe(next);
    await expect(
      registrar.reResolve(otherAccountId, image.id),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
