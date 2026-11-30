/**
 * admin/src/push-service.integration.test.ts (ACM-4.1)
 * ChatThreadWatch and PushSubscription reads/writes key on memberId; email is
 * resolved through the AccountMember lookup. Null-memberId rows are skipped.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { resetMemberIdFixture } from "./test-support/member-id-test-support.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { PushService } from "./push-service.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const P256DH =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg";

describeOrSkip("PushService by memberId (integration)", () => {
  let prisma: PrismaClient;
  let service: PushService;
  let pushed: string[];
  let aliceId: string;
  let bobId: string;
  let agentId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const f = await resetMemberIdFixture(prisma);
    aliceId = f.alice.id;
    bobId = f.bob.id;
    agentId = f.agent.id;
    pushed = [];
    const fetchImpl = (async (url: string) => {
      pushed.push(url);
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    service = new PushService(
      prisma as never,
      {
        subject: "mailto:a@x.com",
        publicKey:
          "BAl-hYOXgpZwx-qqRoAapu5iSeHrlcJdy89wjv1NyctfsYSyGKCVO97vvlOVR4h61MROU8CZLAxzQEj8vIFsTaI",
        privateKey: "Sl9AT1gAl_yFgHlTToZkarQRWNYHVTAviDf5osjxXN0",
      },
      fetchImpl,
      "title",
    );
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  describe("ChatThreadWatch", () => {
    it("recordWatch stamps memberId and is idempotent per user+thread", async () => {
      await service.recordWatch("alice@acme.com", agentId, "t1");
      await service.recordWatch("alice@acme.com", agentId, "t1");
      const rows = await prisma.chatThreadWatch.findMany();
      expect(rows.length).toBe(1);
      expect(rows[0]?.memberId).toBe(aliceId);
    });

    it("recordWatch for an email with no member still stores the row with null memberId", async () => {
      await service.recordWatch("ghost@nowhere.com", agentId, "t1");
      const rows = await prisma.chatThreadWatch.findMany();
      expect(rows.map((r) => r.memberId)).toEqual([null]);
    });

    it("notifyThreadReply reaches watchers by memberId and skips null-memberId watches", async () => {
      await service.recordWatch("alice@acme.com", agentId, "t1");
      await prisma.chatThreadWatch.create({
        data: { userEmail: "bob@acme.com", threadId: "t1", agentId },
      }); // legacy, memberId null
      await prisma.pushSubscription.create({
        data: {
          userEmail: "alice@acme.com",
          memberId: aliceId,
          endpoint: "https://push/alice",
          p256dh: P256DH,
          auth: AUTH,
        },
      });
      await prisma.pushSubscription.create({
        data: {
          userEmail: "bob@acme.com",
          memberId: bobId,
          endpoint: "https://push/bob",
          p256dh: P256DH,
          auth: AUTH,
        },
      });
      const res = await service.notifyThreadReply({
        threadId: "t1",
        agentId,
        title: "t",
        preview: "p",
      });
      expect(res.delivered).toBe(1);
      expect(pushed).toEqual(["https://push/alice"]);
    });
  });

  describe("PushSubscription", () => {
    it("subscribe stamps memberId; re-subscribe by endpoint updates it", async () => {
      expect(
        await service.subscribe("Alice@Acme.com", "https://p/1", P256DH, AUTH),
      ).toEqual({ ok: true });
      let row = await prisma.pushSubscription.findUniqueOrThrow({
        where: { endpoint: "https://p/1" },
      });
      expect(row.memberId).toBe(aliceId);
      await service.subscribe("bob@acme.com", "https://p/1", P256DH, AUTH);
      row = await prisma.pushSubscription.findUniqueOrThrow({
        where: { endpoint: "https://p/1" },
      });
      expect(row.memberId).toBe(bobId);
    });

    it("subscribe for an email with no member record stores nothing", async () => {
      expect(
        await service.subscribe(
          "ghost@nowhere.com",
          "https://p/g",
          P256DH,
          AUTH,
        ),
      ).toEqual({ ok: false, reason: "no_member" });
      expect(await prisma.pushSubscription.count()).toBe(0);
    });

    it("sendToUsers resolves emails to members and skips null-memberId subscriptions", async () => {
      await service.subscribe(
        "alice@acme.com",
        "https://p/alice",
        P256DH,
        AUTH,
      );
      await prisma.pushSubscription.create({
        data: {
          userEmail: "bob@acme.com",
          endpoint: "https://p/legacy",
          p256dh: P256DH,
          auth: AUTH,
        },
      });
      const res = await service.sendToUsers(
        ["alice@acme.com", "bob@acme.com", "ghost@nowhere.com"],
        () => "{}",
      );
      expect(res.delivered).toBe(1);
      expect(pushed).toEqual(["https://p/alice"]);
    });

    it("unsubscribe is scoped to the owning member", async () => {
      await service.subscribe("alice@acme.com", "https://p/1", P256DH, AUTH);
      await service.unsubscribe("bob@acme.com", "https://p/1");
      expect(await prisma.pushSubscription.count()).toBe(1);
      await service.unsubscribe("alice@acme.com", "https://p/1");
      expect(await prisma.pushSubscription.count()).toBe(0);
    });
  });
});
