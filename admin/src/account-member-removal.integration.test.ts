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

  async function seedRows(email: string, memberId: string | null) {
    await prisma.agentMember.create({ data: { agentId, email, memberId } });
    await prisma.chatThreadWatch.create({
      data: { userEmail: email, threadId: `t-${email}`, agentId, memberId },
    });
    await prisma.pushSubscription.create({
      data: {
        userEmail: email,
        endpoint: `ep-${email}`,
        p256dh: "p",
        auth: "a",
        memberId,
      },
    });
    await prisma.userNotificationPrefs.create({
      data: { userEmail: email, memberId },
    });
  }

  async function rowCounts(email: string) {
    return Promise.all([
      prisma.agentMember.count({ where: { email } }),
      prisma.chatThreadWatch.count({ where: { userEmail: email } }),
      prisma.pushSubscription.count({ where: { userEmail: email } }),
      prisma.userNotificationPrefs.count({ where: { userEmail: email } }),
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

  it("deletes the person's rows by memberId and by email where memberId is null, and no one else's", async () => {
    const bob = await addMember("bob@acme.com", "member");
    const carol = await addMember("carol@acme.com", "member");
    await seedRows("bob@acme.com", bob.id);
    await seedRows("carol@acme.com", carol.id);
    await service.remove(acme, "bob@acme.com");

    expect(await rowCounts("bob@acme.com")).toEqual([0, 0, 0, 0]);
    expect(await rowCounts("carol@acme.com")).toEqual([1, 1, 1, 1]);
    expect(await prisma.accountMember.count({ where: { id: bob.id } })).toBe(0);
  });

  it("deletes null-memberId rows matched by email (case-insensitive)", async () => {
    await addMember("dee@acme.com", "member");
    await seedRows("Dee@Acme.com", null);
    await service.remove(acme, "dee@acme.com");
    expect(await rowCounts("Dee@Acme.com")).toEqual([0, 0, 0, 0]);
  });

  it("deletes rows stamped with the member's id even if the stored email differs", async () => {
    const eve = await addMember("eve@acme.com", "member");
    await seedRows("eve-old@acme.com", eve.id);
    await service.remove(acme, "eve@acme.com");
    expect(await rowCounts("eve-old@acme.com")).toEqual([0, 0, 0, 0]);
  });

  it("deletes nothing when the last owner is refused", async () => {
    const owner = await prisma.accountMember.findUniqueOrThrow({
      where: { email: "owner@acme.com" },
    });
    await seedRows("owner@acme.com", owner.id);
    await expect(service.remove(acme, "owner@acme.com")).rejects.toBeInstanceOf(
      LastOwnerError,
    );
    expect(await rowCounts("owner@acme.com")).toEqual([1, 1, 1, 1]);
    expect(await prisma.accountMember.count()).toBe(1);
  });

  it("deletes nothing when the member is unknown", async () => {
    await seedRows("ghost@acme.com", null);
    await expect(service.remove(acme, "ghost@acme.com")).rejects.toBeInstanceOf(
      AccountMemberNotFoundError,
    );
    expect(await rowCounts("ghost@acme.com")).toEqual([1, 1, 1, 1]);
  });

  it("rolls back the removal and the deletes when a step fails partway", async () => {
    const fay = await addMember("fay@acme.com", "member");
    await seedRows("fay@acme.com", fay.id);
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
    expect(await rowCounts("fay@acme.com")).toEqual([1, 1, 1, 1]);
    expect(await prisma.accountMember.count({ where: { id: fay.id } })).toBe(1);
  });

  it("after re-adding, the person can be added to the same agent again with no earlier settings", async () => {
    const gus = await addMember("gus@acme.com", "member");
    await seedRows("gus@acme.com", gus.id);
    await service.remove(acme, "gus@acme.com");

    const readded = await service.add(acme, "gus@acme.com");
    expect(readded.id).not.toBe(gus.id);

    const agentMembers = new AgentMemberService(prisma);
    await agentMembers.add(agentId, "gus@acme.com");
    expect(await agentMembers.exists(agentId, "gus@acme.com")).toBe(true);
    const rows = await prisma.agentMember.findMany({
      where: { email: "gus@acme.com" },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).not.toBe(undefined);
    expect(await prisma.chatThreadWatch.count()).toBe(0);
    expect(await prisma.pushSubscription.count()).toBe(0);
    expect(await prisma.userNotificationPrefs.count()).toBe(0);
  });
});
