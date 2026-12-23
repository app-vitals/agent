/**
 * Integration tests for GitHubEnterpriseAppService against a real PostgreSQL DB.
 * Apps are per account (account-consistency-6.3): no deployment-wide pair and
 * no fallback.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { SettingAccountRequiredError } from "./account-scoped-settings.ts";
import {
  GitHubEnterpriseAppService,
  PrivateKeyDecryptError,
  PrivateKeyEncryptionUnavailableError,
} from "./github-enterprise-apps.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const PEM =
  "-----BEGIN RSA PRIVATE KEY-----\nSUPERSECRETPEMBODY0123456789\n-----END RSA PRIVATE KEY-----";

const installer = {
  role: "installer" as const,
  appId: "111",
  slug: "inst-app",
  enterpriseSlug: "acme",
  privateKey: PEM,
};

describeOrSkip("GitHubEnterpriseAppService (integration)", () => {
  let prisma: PrismaClient;
  let service: GitHubEnterpriseAppService;
  let acct: string;
  let inst: typeof installer & { accountId: string };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.gitHubEnterpriseApp.deleteMany();
    await prisma.account.deleteMany({
      where: { name: { in: ["ghe-main", "ghe-a", "ghe-b"] } },
    });
    acct = (await prisma.account.create({ data: { name: "ghe-main" } })).id;
    inst = { ...installer, accountId: acct };
    service = new GitHubEnterpriseAppService(
      prisma,
      makeStrictTokenCrypto(KEY_A),
    );
  });

  afterEach(async () => {
    await prisma.gitHubEnterpriseApp.deleteMany();
    await prisma.account.deleteMany({ where: { id: acct } });
    await prisma.$disconnect();
  });

  it("returns null when nothing is saved (feature off)", async () => {
    expect(await service.get("installer", acct)).toBeNull();
    expect(await service.list(acct)).toEqual([]);
  });

  it("refuses to save without an account, writing nothing", async () => {
    await expect(service.save(installer)).rejects.toBeInstanceOf(
      SettingAccountRequiredError,
    );
    await expect(
      service.save({ ...installer, accountId: null }),
    ).rejects.toBeInstanceOf(SettingAccountRequiredError);
    expect(await prisma.gitHubEnterpriseApp.count()).toBe(0);
  });

  it("saves and reads per role; metadata plus keySet only", async () => {
    const saved = await service.save(inst);
    expect(saved.keySet).toBe(true);
    await service.save({
      accountId: acct,
      role: "lookup",
      appId: "222",
      slug: "look-app",
      privateKey: PEM,
    });
    const got = await service.get("installer", acct);
    expect(got).toMatchObject({
      role: "installer",
      appId: "111",
      slug: "inst-app",
      enterpriseSlug: "acme",
      keySet: true,
    });
    expect(JSON.stringify(got)).not.toContain("SUPERSECRETPEMBODY");
    expect(JSON.stringify(await service.list(acct))).not.toContain(
      "SUPERSECRETPEMBODY",
    );
    expect((await service.list(acct)).map((a) => a.role).sort()).toEqual([
      "installer",
      "lookup",
    ]);
  });

  it("save again for the same role replaces the row (at most two rows)", async () => {
    await service.save(inst);
    await service.save({ ...inst, appId: "999" });
    expect(await prisma.gitHubEnterpriseApp.count()).toBe(1);
    expect((await service.get("installer", acct))?.appId).toBe("999");
  });

  it("stores the key encrypted and round-trips it via getPrivateKey", async () => {
    await service.save(inst);
    const row = await prisma.gitHubEnterpriseApp.findFirst({
      where: { role: "installer" },
    });
    expect(row?.privateKeyEncrypted).not.toContain("SUPERSECRETPEMBODY");
    expect(row?.privateKeyEncrypted.split(":")).toHaveLength(3);
    expect(await service.getPrivateKey("installer", acct)).toBe(PEM);
  });

  it("deletes per role", async () => {
    await service.save(inst);
    await service.delete("installer", acct);
    expect(await service.get("installer", acct)).toBeNull();
    await service.delete("installer", acct); // no-op
  });

  it("rejects an unknown role", async () => {
    await expect(
      service.save({ ...inst, role: "bogus" as never }),
    ).rejects.toThrow(/role/);
  });

  it("refuses to save when no encryption key is configured, without echoing the PEM", async () => {
    const noKey = new GitHubEnterpriseAppService(
      prisma,
      makeStrictTokenCrypto(undefined),
    );
    const err = await noKey.save(inst).catch((e) => e);
    expect(err).toBeInstanceOf(PrivateKeyEncryptionUnavailableError);
    expect(err.message).toContain("SHIPWRIGHT_ENCRYPTION_KEY");
    expect(err.message).not.toContain("SUPERSECRETPEMBODY");
    expect(await prisma.gitHubEnterpriseApp.count()).toBe(0);
  });

  it("strict decrypt: wrong key throws, never returning ciphertext or PEM", async () => {
    await service.save(inst);
    const wrong = new GitHubEnterpriseAppService(
      prisma,
      makeStrictTokenCrypto(KEY_B),
    );
    const err = await wrong.getPrivateKey("installer", acct).catch((e) => e);
    expect(err).toBeInstanceOf(PrivateKeyDecryptError);
    expect(err.message).not.toContain("SUPERSECRETPEMBODY");
  });

  it("strict decrypt: tampered and legacy plain-text values throw", async () => {
    await service.save(inst);
    const row = await prisma.gitHubEnterpriseApp.findFirst({
      where: { role: "installer" },
    });
    const [iv, ct, tag] = (row?.privateKeyEncrypted ?? "").split(":");
    const flipped = (ct[0] === "0" ? "1" : "0") + ct.slice(1);
    for (const bad of [`${iv}:${flipped}:${tag}`, PEM]) {
      await prisma.gitHubEnterpriseApp.update({
        where: { id: row?.id },
        data: { privateKeyEncrypted: bad },
      });
      const err = await service
        .getPrivateKey("installer", acct)
        .catch((e) => e);
      expect(err).toBeInstanceOf(PrivateKeyDecryptError);
      expect(err.message).not.toContain("SUPERSECRETPEMBODY");
    }
  });

  describe("account scope (no deployment-wide fallback)", () => {
    const lookup = { ...installer, role: "lookup" as const, appId: "900" };
    let acctA: string;
    let acctB: string;

    beforeEach(async () => {
      acctA = (await prisma.account.create({ data: { name: "ghe-a" } })).id;
      acctB = (await prisma.account.create({ data: { name: "ghe-b" } })).id;
    });

    afterEach(async () => {
      await prisma.gitHubEnterpriseApp.deleteMany();
      await prisma.account.deleteMany({
        where: { id: { in: [acctA, acctB] } },
      });
    });

    it("get(role, accountId) returns only the account's own App; another account has none", async () => {
      await service.save({ ...lookup, accountId: acctA, appId: "901" });
      const own = await service.get("lookup", acctA);
      expect(own?.appId).toBe("901");
      expect(own?.accountId).toBe(acctA);
      expect(await service.get("lookup", acctB)).toBeNull();
      expect(await service.get("lookup")).toBeNull();
    });

    it("listAccountIds returns each account with Apps once", async () => {
      expect(await service.listAccountIds()).toEqual([]);
      await service.save({ ...lookup, accountId: acctA });
      await service.save({ ...installer, accountId: acctA });
      await service.save({ ...installer, accountId: acctB });
      expect((await service.listAccountIds()).sort()).toEqual(
        [acctA, acctB].sort(),
      );
    });

    it("get(role) and list() without accountId find nothing", async () => {
      await service.save({ ...lookup, accountId: acctA });
      expect(await service.get("lookup")).toBeNull();
      expect(await service.list()).toEqual([]);
      expect(await service.list(acctA)).toHaveLength(1);
    });

    it("accounts are isolated: save/delete/recordValidation hit only the targeted row", async () => {
      await service.save({ ...lookup, accountId: acctA, appId: "A" });
      await service.save({ ...lookup, accountId: acctB, appId: "B" });
      await service.recordValidation("lookup", { status: "ok" }, acctA);
      await service.recordValidation("lookup", { status: "ok" }); // no account: no-op
      expect((await service.get("lookup", acctA))?.lastValidationStatus).toBe(
        "ok",
      );
      expect((await service.get("lookup", acctB))?.lastValidationStatus).toBe(
        null,
      );
      await service.delete("lookup", acctA);
      await service.delete("lookup"); // no account: no-op
      expect(await service.get("lookup", acctA)).toBeNull();
      expect((await service.get("lookup", acctB))?.appId).toBe("B");
      expect(await prisma.gitHubEnterpriseApp.count()).toBe(1);
    });

    it("getPrivateKey decrypts only the account's own row", async () => {
      await service.save({
        ...lookup,
        accountId: acctA,
        privateKey: `${PEM}-ACCT`,
      });
      expect(await service.getPrivateKey("lookup", acctA)).toBe(`${PEM}-ACCT`);
      expect(await service.getPrivateKey("lookup", acctB)).toBeNull();
      expect(await service.getPrivateKey("lookup")).toBeNull();
    });

    it("save is idempotent per (accountId, role)", async () => {
      await service.save({ ...lookup, accountId: acctA });
      await service.save({ ...lookup, accountId: acctA, appId: "again" });
      await service.save({ ...lookup, accountId: acctB });
      expect(await prisma.gitHubEnterpriseApp.count()).toBe(2);
    });

    it("the database requires an account and one App per (account, role)", async () => {
      await service.save({ ...lookup, accountId: acctA });
      const row = (accountId: string) => ({
        accountId,
        role: "lookup",
        appId: "x",
        slug: "x",
        privateKeyEncrypted: "x",
      });
      await expect(
        (async () => prisma.gitHubEnterpriseApp.create({ data: row(acctA) }))(),
      ).rejects.toThrow();
      await expect(
        (async () =>
          prisma.$executeRaw`INSERT INTO "GitHubEnterpriseApp" ("id","role","appId","slug","privateKeyEncrypted","updatedAt") VALUES ('no-account','lookup','x','x','x',now())`)(),
      ).rejects.toThrow(/null value|accountId/);
    });

    it("deleting an account cascades to its apps only", async () => {
      await service.save({ ...lookup, accountId: acctA });
      await service.save({ ...lookup, accountId: acctB });
      await prisma.account.delete({ where: { id: acctA } });
      expect(await prisma.gitHubEnterpriseApp.count()).toBe(1);
    });
  });
});
