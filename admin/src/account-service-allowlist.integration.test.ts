/**
 * admin/src/account-service-allowlist.integration.test.ts
 * Service allowlist migration and service against a real PostgreSQL DB:
 * scanStatus default, unique (account, repository, digest), nullable
 * Agent.services, registry scoping, removal guard.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountRegistryService } from "./account-images.ts";
import { AccountServiceAllowlist } from "./account-service-allowlist.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000003";

describeOrSkip("account service allowlist", () => {
  let prisma: PrismaClient;
  let svc: AccountServiceAllowlist;
  let regs: AccountRegistryService;
  let accountId: string;
  let registryId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    svc = new AccountServiceAllowlist(prisma);
    regs = new AccountRegistryService(prisma, makeTokenCrypto(KEY));
    accountId = await defaultAccountId(prisma);
    registryId = (
      await regs.create(accountId, {
        name: "allowlist-reg",
        host: "registry.example.test",
      })
    ).id;
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { name: "Allowlist Agent" } });
    await prisma.accountAllowedService.deleteMany({ where: { accountId } });
    await prisma.accountRegistry.deleteMany({ where: { accountId } });
    await prisma.$disconnect();
  });

  const input = () => ({
    registryId,
    repository: "library/postgres",
    tag: "16",
    digest: "sha256:made-up",
  });

  it("adds an entry with the scanStatus default and rejects a duplicate", async () => {
    const view = await svc.add(accountId, {
      ...input(),
      approvedBy: "a@b.test",
    });
    expect(view.scanStatus).toBe("not_scanned");
    expect(view.approvedAt).toBeInstanceOf(Date);
    await expect(svc.add(accountId, input())).rejects.toBeInstanceOf(
      ConflictError,
    );
    // The database constraint itself also rejects it.
    await expect(
      (async () =>
        prisma.accountAllowedService.create({
          data: { accountId, ...input() },
        }))(),
    ).rejects.toMatchObject({ code: "P2002" });
    expect(await svc.list(accountId)).toHaveLength(1);
  });

  it("refuses a registry from another account", async () => {
    await expect(svc.add("acct-nonexistent", input())).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("stores Agent.services as nullable JSON and guards removal", async () => {
    const plain = await prisma.agent.create({
      data: { accountId, name: "Allowlist Agent" },
    });
    expect(plain.services).toBeNull();
    expect(await svc.getAgentServices(accountId, plain.id)).toBeNull();

    const entry = await svc.add(accountId, input());
    await prisma.agent.update({
      where: { id: plain.id },
      data: { services: { db: { image: "library/postgres:16" } } },
    });
    expect(await svc.getAgentServices(accountId, plain.id)).toEqual({
      db: { image: "library/postgres:16" },
    });
    await expect(svc.remove(accountId, entry.id)).rejects.toThrow(
      /Allowlist Agent/,
    );

    await prisma.agent.update({
      where: { id: plain.id },
      data: { services: { db: { image: "library/redis:7" } } },
    });
    await svc.remove(accountId, entry.id);
    expect(await svc.list(accountId)).toEqual([]);
  });
});
