/**
 * admin/src/ensure-account-member.integration.test.ts
 * ensureAccountMember, stamping on every AccountMember creation path, re-add
 * repair of a hidden agent member, and the --verify report. Real Postgres.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountMemberService } from "./account-members.ts";
import { AccountOnboardingService } from "./account-onboarding.ts";
import { AccountService } from "./accounts.ts";
import { AgentMemberService } from "./agent-members.ts";
import { ensureAccountMember } from "./ensure-account-member.ts";
import { verifyMemberIds } from "./member-id-backfill.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ADMIN = { platformAdmin: true, ownerOfAccountId: null };

describeOrSkip("ensureAccountMember (integration)", () => {
  let prisma: PrismaClient;
  let acme: string;
  let other: string;
  let agentId: string;

  async function seedNullRows(email: string) {
    await prisma.agentMember.create({ data: { agentId, email } });
    await prisma.chatThreadWatch.create({
      data: { userEmail: email, threadId: `t-${email}`, agentId },
    });
    await prisma.pushSubscription.create({
      data: {
        userEmail: email,
        endpoint: `ep-${email}`,
        p256dh: "p",
        auth: "a",
      },
    });
    await prisma.userNotificationPrefs.create({ data: { userEmail: email } });
  }

  async function memberIdsFor(email: string) {
    const [a, b, c, d] = await Promise.all([
      prisma.agentMember.findMany({ where: { email } }),
      prisma.chatThreadWatch.findMany({ where: { userEmail: email } }),
      prisma.pushSubscription.findMany({ where: { userEmail: email } }),
      prisma.userNotificationPrefs.findMany({ where: { userEmail: email } }),
    ]);
    return [a, b, c, d].map((rows) => rows.map((r) => r.memberId));
  }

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

  it("stamps null rows in all four tables when it creates the record", async () => {
    await seedNullRows("late@acme.com");
    const ensured = await ensureAccountMember(prisma, {
      email: "late@acme.com",
      agentAccountId: acme,
      creator: ADMIN,
    });
    if (!ensured.ok) throw new Error(ensured.message);
    expect(await memberIdsFor("late@acme.com")).toEqual([
      [ensured.member.id],
      [ensured.member.id],
      [ensured.member.id],
      [ensured.member.id],
    ]);
  });

  it("re-adding a hidden agent member repairs its null memberId", async () => {
    await seedNullRows("hidden@acme.com");
    const service = new AgentMemberService(prisma);
    expect(await service.listByAgentId(agentId)).toEqual([]);

    const ensured = await ensureAccountMember(prisma, {
      email: "hidden@acme.com",
      agentAccountId: acme,
      creator: ADMIN,
    });
    expect(ensured.ok).toBe(true);
    await service.add(agentId, "hidden@acme.com").catch(() => {});
    expect((await service.listByAgentId(agentId)).map((m) => m.email)).toEqual([
      "hidden@acme.com",
    ]);
    expect(await prisma.agentMember.count()).toBe(1);
  });

  it("repairs when the record already exists but the rows were left null", async () => {
    const rec = await prisma.accountMember.create({
      data: { accountId: other, email: "ex@x.com", role: "member" },
    });
    await seedNullRows("ex@x.com");
    await ensureAccountMember(prisma, {
      email: "ex@x.com",
      agentAccountId: acme,
    });
    expect(await memberIdsFor("ex@x.com")).toEqual([
      [rec.id],
      [rec.id],
      [rec.id],
      [rec.id],
    ]);
  });

  describe("stamping on every AccountMember creation path", () => {
    it("AccountMemberService.add", async () => {
      await seedNullRows("svc@x.com");
      const m = await new AccountMemberService(prisma).add(acme, "SVC@x.com");
      expect(await memberIdsFor("svc@x.com")).toEqual([
        [m.id],
        [m.id],
        [m.id],
        [m.id],
      ]);
    });

    it("AccountMemberService.add inside a caller transaction rolls the stamping back with it", async () => {
      await seedNullRows("rb@x.com");
      await prisma
        .$transaction(async (tx) => {
          await new AccountMemberService(prisma).add(
            acme,
            "rb@x.com",
            "member",
            tx,
          );
          throw new Error("abort");
        })
        .catch(() => {});
      expect(await memberIdsFor("rb@x.com")).toEqual([
        [null],
        [null],
        [null],
        [null],
      ]);
    });

    it("AccountService.create", async () => {
      await seedNullRows("boss@x.com");
      const account = await new AccountService(prisma).create(
        "New",
        "boss@x.com",
      );
      const owner = await prisma.accountMember.findFirstOrThrow({
        where: { accountId: account.id },
      });
      expect(await memberIdsFor("boss@x.com")).toEqual([
        [owner.id],
        [owner.id],
        [owner.id],
        [owner.id],
      ]);
    });

    it("AccountOnboardingService (new account and invite)", async () => {
      const onboarding = new AccountOnboardingService(prisma, 3);
      await seedNullRows("first@x.com");
      await onboarding.provisionForEmail("first@x.com");
      const first = await prisma.accountMember.findUniqueOrThrow({
        where: { email: "first@x.com" },
      });
      expect(await memberIdsFor("first@x.com")).toEqual([
        [first.id],
        [first.id],
        [first.id],
        [first.id],
      ]);

      await prisma.accountInvite.create({
        data: { accountId: acme, email: "inv@x.com", invitedBy: "o@x.com" },
      });
      await seedNullRows("inv@x.com");
      await onboarding.provisionForEmail("inv@x.com");
      const invited = await prisma.accountMember.findUniqueOrThrow({
        where: { email: "inv@x.com" },
      });
      expect(invited.accountId).toBe(acme);
      expect(await memberIdsFor("inv@x.com")).toEqual([
        [invited.id],
        [invited.id],
        [invited.id],
        [invited.id],
      ]);
    });
  });

  describe("verifyMemberIds", () => {
    it("reports nothing wrong on a clean database", async () => {
      const report = await verifyMemberIds(prisma);
      expect(report.hasProblems).toBe(false);
    });

    async function runScript() {
      const proc = Bun.spawn(
        [
          "bun",
          `${import.meta.dir}/../scripts/backfill-member-id.ts`,
          "--verify",
        ],
        {
          env: {
            ...process.env,
            DATABASE_URL_SHIPWRIGHT_ADMIN: TEST_DB as string,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, code] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      return { out, code };
    }

    it("the --verify script exits 0 when clean and non-zero with a report otherwise, writing nothing", async () => {
      expect((await runScript()).code).toBe(0);
      await seedNullRows("nul@x.com");
      const { out, code } = await runScript();
      expect(code).toBe(1);
      expect(JSON.parse(out).tables.AgentMember.null.emails).toEqual([
        "nul@x.com",
      ]);
      expect((await prisma.agentMember.findFirstOrThrow()).memberId).toBeNull();
    });

    it("reports null and dangling memberId per table, and writes nothing", async () => {
      await seedNullRows("nul@x.com");
      const good = await prisma.accountMember.create({
        data: { accountId: acme, email: "ok@x.com", role: "member" },
      });
      await prisma.agentMember.create({
        data: { agentId, email: "ok@x.com", memberId: good.id },
      });
      // Dangling: a memberId naming no AccountMember (there is no FK).
      await prisma.userNotificationPrefs.create({
        data: { userEmail: "dang@x.com", memberId: "gone-id" },
      });
      const before = await prisma.agentMember.findMany({
        orderBy: { id: "asc" },
      });

      const report = await verifyMemberIds(prisma);
      expect(report.hasProblems).toBe(true);
      expect(report.tables.AgentMember.null).toEqual({
        count: 1,
        emails: ["nul@x.com"],
      });
      expect(report.tables.ChatThreadWatch.null.count).toBe(1);
      expect(report.tables.PushSubscription.null.emails).toEqual(["nul@x.com"]);
      expect(report.tables.UserNotificationPrefs.null.count).toBe(1);
      expect(report.tables.AgentMember.dangling.count).toBe(0);
      expect(report.tables.UserNotificationPrefs.dangling).toEqual({
        count: 1,
        emails: ["dang@x.com"],
      });
      expect(
        await prisma.agentMember.findMany({ orderBy: { id: "asc" } }),
      ).toEqual(before);
    });
  });
});
