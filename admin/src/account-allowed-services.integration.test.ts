/**
 * admin/src/account-allowed-services.integration.test.ts
 * Allowlist add-by-reference and agent services save against a real
 * PostgreSQL DB, with a registry-client double (injected fetch).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountRegistryService } from "./account-images.ts";
import {
  AgentServicesPreparer,
  AllowedServiceAdder,
} from "./account-allowed-services.ts";
import { AccountServiceAllowlist } from "./account-service-allowlist.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { RegistryFetch } from "./registry-client.ts";
import { AgentService } from "./agents.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000004";
const D1 = `sha256:${"1".repeat(64)}`;
const D2 = `sha256:${"2".repeat(64)}`;

describeOrSkip("allowlist add and agent services save", () => {
  let prisma: PrismaClient;
  let accountId: string;
  let registryId: string;
  let allowlist: AccountServiceAllowlist;
  let adder: AllowedServiceAdder;
  let preparer: AgentServicesPreparer;
  /** The digest the double registry reports for any tag. */
  let currentDigest: string;
  const crypto = makeTokenCrypto(KEY);

  const registryDouble: RegistryFetch = async (url) => {
    if (url.includes("/token")) {
      return new Response(JSON.stringify({ token: "t" }));
    }
    return new Response("{}", {
      headers: { "docker-content-digest": currentDigest },
    });
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    accountId = await defaultAccountId(prisma);
    registryId = (
      await new AccountRegistryService(prisma, crypto).create(accountId, {
        name: "allowed-services-reg",
        host: "docker.io",
      })
    ).id;
    currentDigest = D1;
    allowlist = new AccountServiceAllowlist(prisma);
    adder = new AllowedServiceAdder({
      prisma,
      allowlist,
      crypto,
      fetch: registryDouble,
    });
    preparer = new AgentServicesPreparer({ prisma });
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { name: "Services Save Agent" } });
    await prisma.accountAllowedService.deleteMany({ where: { accountId } });
    await prisma.accountRegistry.deleteMany({ where: { accountId } });
    await prisma.$disconnect();
  });

  const ref = { repository: "postgres", tag: "16" };

  it("add resolves and stores the digest with scanStatus not_scanned", async () => {
    const view = await adder.add(accountId, { registryId, ...ref });
    expect(view.digest).toBe(D1);
    expect(view.scanStatus).toBe("not_scanned");
    const row = await prisma.accountAllowedService.findUnique({
      where: { id: view.id },
    });
    expect(row?.digest).toBe(D1);
    await expect(
      adder.add(accountId, { registryId, ...ref }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("add refuses a registry that is not on the account", async () => {
    await expect(
      adder.add(accountId, { registryId: "nope", ...ref }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("saves services pinned to the approved digest even after the tag moves", async () => {
    await adder.add(accountId, { registryId, ...ref });
    currentDigest = D2; // the tag moved after approval
    const agents = new AgentService(prisma);
    const agent = await agents.create({
      name: "Services Save Agent",
      accountId,
    } as never);

    const doc = "services:\n  db:\n    image: postgres:16\n";
    const prepared = await preparer.prepare(accountId, doc);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    await agents.updateSelfHosted(agent.id, {
      selfHosted: false,
      services: prepared.services,
    });
    const stored = await allowlist.getAgentServices(accountId, agent.id);
    expect(stored?.db?.image).toBe(`docker.io/postgres@${D1}`);

    // Removing the entry is refused while the agent uses it.
    const [entry] = await allowlist.list(accountId);
    await expect(
      allowlist.remove(accountId, entry?.id as string),
    ).rejects.toBeInstanceOf(ConflictError);

    await agents.updateSelfHosted(agent.id, {
      selfHosted: false,
      services: null,
    });
    expect(await allowlist.getAgentServices(accountId, agent.id)).toBeNull();
  });

  it("rejects a non-allowlisted image and unsafe keys without storing", async () => {
    const notListed = await preparer.prepare(
      accountId,
      "services:\n  cache:\n    image: redis:7\n",
    );
    expect(notListed.ok).toBe(false);
    if (!notListed.ok) {
      expect(notListed.rejection.image).toBe("redis:7");
      expect(notListed.rejection.action?.type).toBe("add_to_allowlist");
    }
    const unsafe = await preparer.prepare(
      accountId,
      "services:\n  db:\n    image: postgres:16\n    privileged: true\n",
    );
    expect(unsafe.ok).toBe(false);
    if (!unsafe.ok) expect(unsafe.rejection.error).toContain("privileged");
  });
});
