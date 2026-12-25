/**
 * chat/src/thread-retention.integration.test.ts
 * Integration tests for thread archiving and the retention sweep: real
 * Postgres, real cascades, time windows driven by an injected clock.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_CHAT to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { createChatServiceApp } from "./app.ts";
import { FixedClock } from "./clock.ts";
import { MessageService } from "./message-service.ts";
import { createPrismaClient } from "./prisma-client.ts";
import { ThreadService } from "./thread-service.ts";
import { ThreadRetentionSweeper } from "./thread-retention-sweeper.ts";
import { ChatTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_CHAT;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2027-03-01T12:00:00.000Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY_MS);

describeOrSkip("thread retention (integration)", () => {
  let prisma: PrismaClient;
  let threads: ThreadService;
  let messages: MessageService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.message.deleteMany();
    await prisma.thread.deleteMany();
    threads = new ThreadService(prisma, FixedClock(NOW));
    messages = new MessageService(prisma, FixedClock(NOW));
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  function sweeper(
    archiveAfterDays: number,
    purgeAfterDays: number,
    extra: { batchSize?: number; maxBatchesPerTick?: number } = {},
  ): ThreadRetentionSweeper {
    return new ThreadRetentionSweeper({
      prisma,
      archiveAfterDays,
      purgeAfterDays,
      clock: FixedClock(NOW),
      log: () => {},
      ...extra,
    });
  }

  /** A thread whose last message (answered) was `idleDays` ago. */
  async function idleThread(idleDays: number, agentId = "agent-r") {
    const t = await threads.create({ agentId, title: `idle ${idleDays}` });
    const u = await messages.create(t.id, { role: "user", body: "q" });
    await messages.claim(t.id, agentId);
    await messages.reply(u.id, { body: "a" });
    await prisma.thread.update({
      where: { id: t.id },
      data: { lastActivityAt: daysAgo(idleDays) },
    });
    return t;
  }

  async function archivedAt(id: string): Promise<Date | null | undefined> {
    return (await prisma.thread.findUnique({ where: { id } }))?.archivedAt;
  }

  describe("settings at 0", () => {
    it("archives and deletes nothing", async () => {
      const old = await idleThread(400);
      const archived = await idleThread(400);
      await prisma.thread.update({
        where: { id: archived.id },
        data: { archivedAt: daysAgo(300) },
      });
      expect(await sweeper(0, 0).tick()).toEqual({ archived: 0, purged: 0 });
      expect(await archivedAt(old.id)).toBeNull();
      expect((await archivedAt(archived.id))?.getTime()).toBe(
        daysAgo(300).getTime(),
      );
    });
  });

  describe("archive after N days", () => {
    it("archives an idle thread but not a recent, queued or working one", async () => {
      const idle = await idleThread(31);
      const recent = await idleThread(29);
      const queued = await idleThread(31);
      await messages.create(queued.id, { role: "user", body: "waiting" });
      await prisma.thread.update({
        where: { id: queued.id },
        data: { lastActivityAt: daysAgo(31) },
      });
      const working = await idleThread(31);
      await messages.create(working.id, { role: "user", body: "busy" });
      await messages.claim(working.id, "agent-r");
      await prisma.thread.update({
        where: { id: working.id },
        data: { lastActivityAt: daysAgo(31) },
      });
      const empty = await threads.create({ agentId: "agent-r" });
      await prisma.thread.update({
        where: { id: empty.id },
        data: { createdAt: daysAgo(40) },
      });

      const idleUpdatedAt = (
        await prisma.thread.findUnique({ where: { id: idle.id } })
      )?.updatedAt.getTime();

      const result = await sweeper(30, 0).tick();
      expect(result).toEqual({ archived: 2, purged: 0 });
      expect((await archivedAt(idle.id))?.getTime()).toBe(NOW.getTime());
      // The sweep stamps archivedAt by raw SQL; @updatedAt must not move.
      expect(
        (
          await prisma.thread.findUnique({ where: { id: idle.id } })
        )?.updatedAt.getTime(),
      ).toBe(idleUpdatedAt);
      expect((await archivedAt(empty.id))?.getTime()).toBe(NOW.getTime());
      expect(await archivedAt(recent.id)).toBeNull();
      expect(await archivedAt(queued.id)).toBeNull();
      expect(await archivedAt(working.id)).toBeNull();
    });

    it("archived threads are absent by default and present with the archived filter", async () => {
      const idle = await idleThread(31);
      const recent = await idleThread(1);
      await sweeper(30, 0).tick();

      const byDefault = await threads.list({ agentId: "agent-r" });
      expect(byDefault.threads.map((t) => t.id)).toEqual([recent.id]);
      expect(byDefault.total).toBe(1);
      const activity = await threads.list({
        agentId: "agent-r",
        order: "activity",
      });
      expect(activity.threads.map((t) => t.id)).toEqual([recent.id]);

      const only = await threads.list({ agentId: "agent-r", archived: "only" });
      expect(only.threads.map((t) => t.id)).toEqual([idle.id]);
      const all = await threads.list({
        agentId: "agent-r",
        archived: "include",
        order: "activity",
      });
      expect(all.threads.map((t) => t.id)).toEqual([recent.id, idle.id]);
      expect(all.total).toBe(2);

      // Still readable.
      expect((await threads.findById(idle.id))?.id).toBe(idle.id);
      expect((await messages.list(idle.id)).total).toBe(2);
    });

    it("works in capped batches across ticks", async () => {
      for (let i = 0; i < 5; i++) await idleThread(60);
      const s = sweeper(30, 0, { batchSize: 2, maxBatchesPerTick: 2 });
      expect((await s.tick()).archived).toBe(4);
      expect((await s.tick()).archived).toBe(1);
      expect((await s.tick()).archived).toBe(0);
    });
  });

  describe("sending into an archived thread", () => {
    it("stores the message, unarchives and is returned by claim-next", async () => {
      const t = await idleThread(31);
      await sweeper(30, 0).tick();
      expect(await archivedAt(t.id)).not.toBeNull();

      const m = await messages.create(t.id, { role: "user", body: "back" });
      expect(await archivedAt(t.id)).toBeNull();
      const claimed = await messages.claimNext("agent-r", "agent-r");
      expect(claimed?.message.id).toBe(m.id);
    });

    it("createOnce and a sweep running at the same moment never strand the message", async () => {
      for (let round = 0; round < 8; round++) {
        await prisma.message.deleteMany();
        await prisma.thread.deleteMany();
        const t = await idleThread(31);
        const [, sent] = await Promise.all([
          sweeper(30, 0).tick(),
          messages.createOnce(
            t.id,
            { role: "user", body: `round ${round}` },
            { author: "sam@example.com", id: `r-${round}` },
          ),
        ]);
        expect(await archivedAt(t.id)).toBeNull();
        const claimed = await messages.claimNext("agent-r", "agent-r");
        expect(claimed?.message.id).toBe(sent.message.id);
      }
    });

    it("claim-next skips archived threads", async () => {
      const t = await threads.create({ agentId: "agent-r" });
      await messages.create(t.id, { role: "user", body: "q" });
      await prisma.thread.update({
        where: { id: t.id },
        data: { archivedAt: NOW },
      });
      expect(await messages.claimNext("agent-r", "agent-r")).toBeNull();
    });
  });

  describe("purge after M days", () => {
    it("deletes a thread archived over M days with its messages, not one unarchived in between", async () => {
      const old = await idleThread(100);
      const revived = await idleThread(100);
      const fresh = await idleThread(100);
      await prisma.thread.updateMany({
        where: { id: { in: [old.id, revived.id] } },
        data: { archivedAt: daysAgo(91) },
      });
      await prisma.thread.update({
        where: { id: fresh.id },
        data: { archivedAt: daysAgo(10) },
      });
      // Unarchived in between (a send).
      await messages.create(revived.id, { role: "user", body: "again" });

      const result = await sweeper(0, 90).tick();
      expect(result).toEqual({ archived: 0, purged: 1 });
      expect(await prisma.thread.findUnique({ where: { id: old.id } })).toBe(
        null,
      );
      expect(await prisma.message.count({ where: { threadId: old.id } })).toBe(
        0,
      );
      expect(await archivedAt(revived.id)).toBeNull();
      expect(
        await prisma.thread.findUnique({ where: { id: fresh.id } }),
      ).not.toBeNull();
    });

    it("never deletes a thread that was never archived", async () => {
      const t = await idleThread(1000);
      expect((await sweeper(0, 1).tick()).purged).toBe(0);
      expect(
        await prisma.thread.findUnique({ where: { id: t.id } }),
      ).not.toBeNull();
    });
  });

  describe("manual archive and unarchive", () => {
    it("archives an idle thread and refuses one with queued or working messages", async () => {
      const idle = await idleThread(1);
      const res = await threads.archive(idle.id);
      expect(res.status).toBe("archived");
      expect((await archivedAt(idle.id))?.getTime()).toBe(NOW.getTime());
      // Archiving again keeps the original time.
      expect((await threads.archive(idle.id)).status).toBe("archived");

      const busy = await idleThread(1);
      await messages.create(busy.id, { role: "user", body: "queued" });
      expect((await threads.archive(busy.id)).status).toBe("busy");
      expect(await archivedAt(busy.id)).toBeNull();

      expect((await threads.archive("missing")).status).toBe("not_found");

      const back = await threads.unarchive(idle.id);
      expect(back?.archivedAt).toBeNull();
      expect(await threads.unarchive("missing")).toBeNull();
    });

    it("archiving an already archived thread keeps its original archive time", async () => {
      const t = await idleThread(20);
      await prisma.thread.update({
        where: { id: t.id },
        data: { archivedAt: daysAgo(10) },
      });
      const res = await threads.archive(t.id);
      expect(res.status).toBe("archived");
      // Resetting archivedAt to now would postpone the purge.
      expect(res.thread?.archivedAt?.getTime()).toBe(daysAgo(10).getTime());
      expect((await archivedAt(t.id))?.getTime()).toBe(daysAgo(10).getTime());
    });

    it("PATCH {archived} archives and unarchives through the real service", async () => {
      const tokenService = new ChatTokenService(prisma);
      const { rawToken } = await tokenService.create("retention-patch");
      const app = createChatServiceApp({
        tokenService,
        threadService: threads,
        messageService: messages,
      });
      const t = await idleThread(5);
      const updatedAtOf = async () =>
        (
          await prisma.thread.findUnique({ where: { id: t.id } })
        )?.updatedAt.getTime();
      // archive()/unarchive() write archivedAt by raw SQL, so neither the
      // service clock (update()) nor Prisma's @updatedAt may move updatedAt.
      const before = await updatedAtOf();
      expect(before).toBeDefined();
      const patch = (archived: boolean) =>
        app.request(`/threads/${t.id}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${rawToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ archived }),
        });

      const archivedRes = await patch(true);
      expect(archivedRes.status).toBe(200);
      expect(
        ((await archivedRes.json()) as { archivedAt: string | null })
          .archivedAt,
      ).toBe(NOW.toISOString());
      expect((await archivedAt(t.id))?.getTime()).toBe(NOW.getTime());
      expect(await updatedAtOf()).toBe(before);

      const unarchivedRes = await patch(false);
      expect(unarchivedRes.status).toBe(200);
      expect(
        ((await unarchivedRes.json()) as { archivedAt: string | null })
          .archivedAt,
      ).toBeNull();
      expect(await archivedAt(t.id)).toBeNull();
      expect(await updatedAtOf()).toBe(before);
      // Title untouched by an archived-only PATCH.
      expect(
        (await prisma.thread.findUnique({ where: { id: t.id } }))?.title,
      ).toBe("idle 5");
    });
  });

  describe("agent deletion", () => {
    it("removes every thread of the agent, archived or not", async () => {
      const tokenService = new ChatTokenService(prisma);
      const { rawToken } = await tokenService.create("retention-test");
      const app = createChatServiceApp({
        tokenService,
        threadService: threads,
        messageService: messages,
      });
      const auth = { Authorization: `Bearer ${rawToken}` };

      const active = await idleThread(1, "agent-gone");
      const archived = await idleThread(1, "agent-gone");
      await threads.archive(archived.id);
      const other = await idleThread(1, "agent-stays");

      // The admin deletion flow: list every thread including archived ones,
      // then delete each (see admin/src/chat-service-provisioning-client.ts).
      const list = await app.request(
        "/threads?agentId=agent-gone&offset=0&archived=include",
        { headers: auth },
      );
      expect(list.status).toBe(200);
      const body = (await list.json()) as { threads: { id: string }[] };
      expect(body.threads.map((t) => t.id).sort()).toEqual(
        [active.id, archived.id].sort(),
      );
      for (const t of body.threads) {
        const del = await app.request(`/threads/${t.id}`, {
          method: "DELETE",
          headers: auth,
        });
        expect(del.status).toBe(200);
      }

      expect(
        await prisma.thread.count({ where: { agentId: "agent-gone" } }),
      ).toBe(0);
      expect(
        await prisma.thread.count({ where: { agentId: "agent-stays" } }),
      ).toBe(1);
      expect(other.id).toBeTruthy();
    });
  });
});
