/**
 * admin/src/account-member-removal.integration.test.ts
 * AccountMemberService.remove deletes the removed person's access and
 * notification rows (AgentMember, ChatThreadWatch, PushSubscription,
 * UserNotificationPrefs), atomically with the removal. Real Postgres.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  AccountMemberNotFoundError,
  AccountMemberService,
  LastOwnerError,
} from "./account-members.ts";
import { AgentMemberService } from "./agent-members.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("AccountMemberService.remove cleanup (integration)", () => {
  let prisma: PrismaClient;
  let service: AccountMemberService;
  let acme: string;
  let agentId: string;

  async function seedRows(label: string, memberId: string) {
    await prisma.agentMember.create({ data: { agentId, memberId } });
    await prisma.chatThreadWatch.create({
      data: { threadId: `t-${label}`, agentId, memberId },
    });
    await prisma.pushSubscription.create({
      data: { endpoint: `ep-${label}`, p256dh: "p", auth: "a", memberId },
    });
    await prisma.userNotificationPrefs.create({ data: { memberId } });
  }

  async function rowCounts(memberId: string) {
    return Promise.all([
      prisma.agentMember.count({ where: { memberId } }),
      prisma.chatThreadWatch.count({ where: { memberId } }),
      prisma.pushSubscription.count({ where: { memberId } }),
      prisma.userNotificationPrefs.count({ where: { memberId } }),
    ]);
  }

  async function addMember(email: string, role: "owner" | "member") {
    return prisma.accountMember.create({
      data: { accountId: acme, email, role },
    });
  }

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    service = new AccountMemberService(prisma);
    await prisma.userNotificationPrefs.deleteMany();
    await prisma.chatThreadWatch.deleteMany();
    await prisma.pushSubscription.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.account.deleteMany();
    acme = (await prisma.account.create({ data: { name: "Acme" } })).id;
    agentId = (
      await prisma.agent.create({
        data: { id: "rm-agent", name: "rm-agent", accountId: acme },
      })
    ).id;
    await addMember("owner@acme.com", "owner");
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("deletes the person's rows by memberId, and no one else's", async () => {
    const bob = await addMember("bob@acme.com", "member");
    const carol = await addMember("carol@acme.com", "member");
    await seedRows("bob", bob.id);
    await seedRows("carol", carol.id);
    await service.remove(acme, "bob@acme.com");

    expect(await rowCounts(bob.id)).toEqual([0, 0, 0, 0]);
    expect(await rowCounts(carol.id)).toEqual([1, 1, 1, 1]);
    expect(await prisma.accountMember.count({ where: { id: bob.id } })).toBe(0);
  });

  it("matches the member by case-insensitive email when removing", async () => {
    const dee = await addMember("dee@acme.com", "member");
    await seedRows("dee", dee.id);
    await service.remove(acme, "Dee@Acme.com");
    expect(await rowCounts(dee.id)).toEqual([0, 0, 0, 0]);
  });

  it("deletes nothing when the last owner is refused", async () => {
    const owner = await prisma.accountMember.findUniqueOrThrow({
      where: { email: "owner@acme.com" },
    });
    await seedRows("owner", owner.id);
    await expect(service.remove(acme, "owner@acme.com")).rejects.toBeInstanceOf(
      LastOwnerError,
    );
    expect(await rowCounts(owner.id)).toEqual([1, 1, 1, 1]);
    expect(await prisma.accountMember.count()).toBe(1);
  });

  it("deletes nothing when the member is unknown", async () => {
    await seedRows("ghost", "ghost-member-id");
    await expect(service.remove(acme, "ghost@acme.com")).rejects.toBeInstanceOf(
      AccountMemberNotFoundError,
    );
    expect(await rowCounts("ghost-member-id")).toEqual([1, 1, 1, 1]);
  });

  it("rolls back the removal and the deletes when a step fails partway", async () => {
    const fay = await addMember("fay@acme.com", "member");
    await seedRows("fay", fay.id);
    // Fail the final AccountMember delete after the row deletes have run.
    const failing = new Proxy(prisma, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return (fn: (tx: unknown) => Promise<unknown>) =>
          target.$transaction(async (tx) =>
            fn(
              new Proxy(tx, {
                get(t, p, r) {
                  if (p !== "accountMember") return Reflect.get(t, p, r);
                  return new Proxy(t.accountMember, {
                    get(m, mp, mr) {
                      if (mp === "delete") {
                        return async () => {
                          throw new Error("boom");
                        };
                      }
                      return Reflect.get(m, mp, mr);
                    },
                  });
                },
              }),
            ),
          );
      },
    }) as PrismaClient;

    await expect(
      new AccountMemberService(failing).remove(acme, "fay@acme.com"),
    ).rejects.toThrow("boom");
    expect(await rowCounts(fay.id)).toEqual([1, 1, 1, 1]);
    expect(await prisma.accountMember.count({ where: { id: fay.id } })).toBe(1);
  });

  it("after re-adding, the person can be added to the same agent again with no earlier settings", async () => {
    const gus = await addMember("gus@acme.com", "member");
    await seedRows("gus", gus.id);
    await service.remove(acme, "gus@acme.com");

    const readded = await service.add(acme, "gus@acme.com");
    expect(readded.id).not.toBe(gus.id);

    const agentMembers = new AgentMemberService(prisma);
    await agentMembers.add(agentId, "gus@acme.com");
    expect(await agentMembers.exists(agentId, "gus@acme.com")).toBe(true);
    const rows = await prisma.agentMember.findMany({
      where: { memberId: readded.id },
    });
    expect(rows).toHaveLength(1);
    expect(
      await prisma.agentMember.count({ where: { memberId: gus.id } }),
    ).toBe(0);
    expect(await prisma.chatThreadWatch.count()).toBe(0);
    expect(await prisma.pushSubscription.count()).toBe(0);
    expect(await prisma.userNotificationPrefs.count()).toBe(0);
  });
});
