/**
 * admin/src/account-allowed-services-owner.integration.test.ts
 * Owner access to the account allowlist API against a real PostgreSQL DB:
 * per-account scoping (an owner reaches only their own account's entries) and
 * audit attribution (the owner's mutations are recorded under the owner).
 * The registry is a double (injected fetch); auth, services and the audit
 * recorder are real.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AllowedServiceAdder } from "./account-allowed-services.ts";
import { createAccountAllowedServicesApp } from "./account-allowed-services-api.ts";
import { AccountRegistryService } from "./account-images.ts";
import { AccountServiceAllowlist } from "./account-service-allowlist.ts";
import { AccountService } from "./accounts.ts";
import { makeSessionCookie } from "./admin-ui.fixtures.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import {
  callerScopeDepsFromServices,
  createCallerScopeResolver,
} from "./caller-scope.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { RegistryFetch } from "./registry-client.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000004";
const SECRET = "s".repeat(32);
const DIGEST = `sha256:${"3".repeat(64)}`;
const OWNER = "owner-a@allowlist-owner.test";
const OTHER_OWNER = "owner-b@allowlist-owner.test";
const MEMBER = "member-a@allowlist-owner.test";

const registryDouble: RegistryFetch = async (url) =>
  url.includes("/token")
    ? new Response(JSON.stringify({ token: "t" }))
    : new Response("{}", { headers: { "docker-content-digest": DIGEST } });

describeOrSkip("owner access to allowed services", () => {
  let prisma: PrismaClient;
  let acctA: string;
  let acctB: string;
  let regA: string;
  let regB: string;
  let app: Hono;
  let allowlist: AccountServiceAllowlist;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeTokenCrypto(KEY);
    acctA = (await prisma.account.create({ data: { name: "Owner Test A" } }))
      .id;
    acctB = (await prisma.account.create({ data: { name: "Owner Test B" } }))
      .id;
    await prisma.accountMember.createMany({
      data: [
        { accountId: acctA, email: OWNER, role: "owner" },
        { accountId: acctB, email: OTHER_OWNER, role: "owner" },
        { accountId: acctA, email: MEMBER, role: "member" },
      ],
    });
    const registries = new AccountRegistryService(prisma, crypto);
    regA = (await registries.create(acctA, { name: "r", host: "docker.io" }))
      .id;
    regB = (await registries.create(acctB, { name: "r", host: "docker.io" }))
      .id;
    allowlist = new AccountServiceAllowlist(prisma);
    const accounts = new AccountService(prisma);
    const resolver = createCallerScopeResolver(
      callerScopeDepsFromServices({
        accountService: accounts,
        agentMemberService: { listByEmail: async () => [] },
      }),
    );
    app = new Hono();
    app.use("*", auditContextMiddleware());
    app.use(
      "*",
      auditMiddleware({
        recorder: new AuditRecorder({
          prisma,
          log: () => {},
          logError: () => {},
        }),
        actions: AUDIT_ACTIONS,
      }),
    );
    app.route(
      "/",
      createAccountAllowedServicesApp({
        allowlist,
        adder: new AllowedServiceAdder({
          prisma,
          allowlist,
          crypto,
          fetch: registryDouble,
        }),
        sessionSecret: SECRET,
        agentTokenService: { validate: async () => null },
        callerScopeResolver: resolver,
      }),
    );
  });

  afterEach(async () => {
    const ids = [acctA, acctB];
    await prisma.adminAuditEvent.deleteMany({
      where: { accountId: { in: ids } },
    });
    await prisma.accountAllowedService.deleteMany({
      where: { accountId: { in: ids } },
    });
    await prisma.accountRegistry.deleteMany({
      where: { accountId: { in: ids } },
    });
    await prisma.account.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  const as = async (email: string) => ({
    Cookie: `admin_session=${await makeSessionCookie(SECRET, "u", email, false)}`,
    "Content-Type": "application/json",
  });
  const add = async (email: string, accountId: string, registryId: string) =>
    app.request(`/accounts/${accountId}/allowed-services`, {
      method: "POST",
      headers: await as(email),
      body: JSON.stringify({ registryId, repository: "postgres", tag: "16" }),
    });

  it("scopes an owner to their own account's entries", async () => {
    const created = await add(OWNER, acctA, regA);
    expect(created.status).toBe(201);
    const entry = await created.json();
    expect(entry).toMatchObject({ accountId: acctA, approvedBy: OWNER });
    expect(await allowlist.list(acctA)).toHaveLength(1);

    // The other account's owner and a member are refused, nothing changes.
    expect((await add(OTHER_OWNER, acctA, regA)).status).toBe(403);
    expect((await add(MEMBER, acctA, regA)).status).toBe(403);
    expect((await add(OWNER, acctB, regB)).status).toBe(403);
    const list = await app.request(`/accounts/${acctA}/allowed-services`, {
      headers: await as(OTHER_OWNER),
    });
    expect(list.status).toBe(403);
    const del = await app.request(
      `/accounts/${acctA}/allowed-services/${entry.id}`,
      { method: "DELETE", headers: await as(OTHER_OWNER) },
    );
    expect(del.status).toBe(403);
    expect(await allowlist.list(acctA)).toHaveLength(1);
    expect(await allowlist.list(acctB)).toHaveLength(0);

    const own = await app.request(`/accounts/${acctA}/allowed-services`, {
      headers: await as(OWNER),
    });
    expect((await own.json()).entries).toHaveLength(1);
  });

  it("records owner add and remove as audit events attributed to the owner", async () => {
    const created = await add(OWNER, acctA, regA);
    const entry = await created.json();
    const removed = await app.request(
      `/accounts/${acctA}/allowed-services/${entry.id}`,
      { method: "DELETE", headers: await as(OWNER) },
    );
    expect(removed.status).toBe(204);

    const rows = await prisma.adminAuditEvent.findMany({
      where: { accountId: acctA },
      orderBy: { createdAt: "asc" },
    });
    expect(rows.map((r) => r.action)).toEqual([
      "allowed-service.add",
      "allowed-service.remove",
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        actorKind: "session",
        actorEmail: OWNER,
        outcome: "success",
        accountId: acctA,
      });
    }
    expect(rows[1]?.targetId).toBe(entry.id);
  });

  it("records a refused cross-account write as denied under the caller", async () => {
    expect((await add(OTHER_OWNER, acctA, regA)).status).toBe(403);
    const rows = await prisma.adminAuditEvent.findMany({
      where: { accountId: acctA },
    });
    for (const row of rows) {
      expect(row.actorEmail).not.toBe(OWNER);
      expect(row.outcome).not.toBe("success");
    }
    expect(await allowlist.list(acctA)).toHaveLength(0);
  });
});
