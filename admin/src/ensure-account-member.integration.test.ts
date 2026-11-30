/**
 * admin/src/ensure-account-member.integration.test.ts
 * ensureAccountMember and its interplay with AgentMemberService.add. Real
 * Postgres.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentMemberService, NoAccountMemberError } from "./agent-members.ts";
import { ensureAccountMember } from "./ensure-account-member.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ADMIN = { platformAdmin: true, ownerOfAccountId: null };

describeOrSkip("ensureAccountMember (integration)", () => {
  let prisma: PrismaClient;
  let acme: string;
  let other: string;
  let agentId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.userNotificationPrefs.deleteMany();
    await prisma.chatThreadWatch.deleteMany();
    await prisma.pushSubscription.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.account.deleteMany();
    acme = (await prisma.account.create({ data: { name: "Acme" } })).id;
    other = (await prisma.account.create({ data: { name: "Other" } })).id;
    agentId = (
      await prisma.agent.create({
        data: { id: "ens-agent", name: "ens-agent", accountId: acme },
      })
    ).id;
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("creates a member-role record in the agent's account and the agent member is listed", async () => {
    const ensured = await ensureAccountMember(prisma, {
      email: "New@Acme.com",
      agentAccountId: acme,
      creator: ADMIN,
    });
    if (!ensured.ok) throw new Error(ensured.message);
    expect(ensured.created).toBe(true);
    expect(ensured.member).toMatchObject({
      email: "new@acme.com",
      accountId: acme,
      role: "member",
    });

    const service = new AgentMemberService(prisma);
    await service.add(agentId, "new@acme.com");
    const listed = await service.listByAgentId(agentId);
    expect(listed.map((m) => m.email)).toEqual(["new@acme.com"]);
    expect(await service.exists(agentId, "new@acme.com")).toBe(true);
  });

  it("reuses an existing record unchanged, even in another account, for a caller who cannot create", async () => {
    const owner = await prisma.accountMember.create({
      data: { accountId: other, email: "o@x.com", role: "owner" },
    });
    const ensured = await ensureAccountMember(prisma, {
      email: "o@x.com",
      agentAccountId: acme,
      creator: { platformAdmin: false, ownerOfAccountId: null },
    });
    if (!ensured.ok) throw new Error(ensured.message);
    expect(ensured.created).toBe(false);
    expect(ensured.member.id).toBe(owner.id);
    const after = await prisma.accountMember.findUniqueOrThrow({
      where: { id: owner.id },
    });
    expect(after).toMatchObject({ accountId: other, role: "owner" });
    expect(await prisma.accountMember.count()).toBe(1);
  });

  it("uses the only Account when the agent has none", async () => {
    await prisma.account.delete({ where: { id: other } });
    const ensured = await ensureAccountMember(prisma, {
      email: "n@x.com",
      agentAccountId: null,
      creator: ADMIN,
    });
    if (!ensured.ok) throw new Error(ensured.message);
    expect(ensured.member.accountId).toBe(acme);
  });

  it("fails without writing when no account can be chosen", async () => {
    const ambiguous = await ensureAccountMember(prisma, {
      email: "n@x.com",
      agentAccountId: null,
      creator: ADMIN,
    });
    expect(ambiguous).toMatchObject({ ok: false, code: "ambiguous_account" });
    await prisma.agent.update({
      where: { id: agentId },
      data: { accountId: null },
    });
    await prisma.account.deleteMany();
    const none = await ensureAccountMember(prisma, {
      email: "n@x.com",
      agentAccountId: null,
      creator: ADMIN,
    });
    expect(none).toMatchObject({ ok: false, code: "no_account" });
    expect(await prisma.accountMember.count()).toBe(0);
  });

  it("denies member-role callers and owners of another account, writing nothing", async () => {
    for (const creator of [
      { platformAdmin: false, ownerOfAccountId: null },
      { platformAdmin: false, ownerOfAccountId: other },
    ]) {
      const result = await ensureAccountMember(prisma, {
        email: "n@x.com",
        agentAccountId: acme,
        creator,
      });
      expect(result).toMatchObject({ ok: false, code: "not_permitted" });
    }
    expect(await prisma.accountMember.count()).toBe(0);
  });

  it("lets the owner of the target account create", async () => {
    const result = await ensureAccountMember(prisma, {
      email: "n@x.com",
      agentAccountId: acme,
      creator: { platformAdmin: false, ownerOfAccountId: acme },
    });
    expect(result.ok).toBe(true);
  });

  it("AgentMemberService.add fails without writing when the email has no AccountMember", async () => {
    const service = new AgentMemberService(prisma);
    await expect(service.add(agentId, "ghost@acme.com")).rejects.toThrow(
      NoAccountMemberError,
    );
    expect(await prisma.agentMember.count()).toBe(0);
  });

  it("ensureAccountMember then AgentMemberService.add keys the row on the member id", async () => {
    const ensured = await ensureAccountMember(prisma, {
      email: "later@acme.com",
      agentAccountId: acme,
      creator: ADMIN,
    });
    if (!ensured.ok) throw new Error(ensured.message);
    const service = new AgentMemberService(prisma);
    await service.add(agentId, "later@acme.com");
    const rows = await prisma.agentMember.findMany();
    expect(rows.map((r) => r.memberId)).toEqual([ensured.member.id]);
    expect((await service.listByAgentId(agentId)).map((m) => m.email)).toEqual([
      "later@acme.com",
    ]);
  });
});
