/**
 * chat/src/thread-activity.integration.test.ts
 * Integration tests for Thread.lastActivityAt: transactional bump on message
 * create/reply (never on heartbeat), order=activity keyset paging, title
 * search, message cursors and the boot-time backfill.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_CHAT to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { MessageService } from "./message-service.ts";
import { createPrismaClient } from "./prisma-client.ts";
import { backfillThreadLastActivity } from "./thread-activity-backfill.ts";
import { ThreadService } from "./thread-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_CHAT;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describeOrSkip("thread activity (integration)", () => {
  let prisma: PrismaClient;
  let threads: ThreadService;
  let messages: MessageService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.message.deleteMany();
    await prisma.thread.deleteMany();
    threads = new ThreadService(prisma);
    messages = new MessageService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function lastActivity(id: string): Promise<Date | null> {
    return (await threads.findById(id))?.lastActivityAt ?? null;
  }

  describe("transactional bump", () => {
    it("create() sets lastActivityAt to the message time without touching updatedAt", async () => {
      const t = await threads.create({ agentId: "a" });
      expect(t.lastActivityAt).toBeNull();
      const m = await messages.create(t.id, { role: "user", body: "hi" });
      const after = await threads.findById(t.id);
      expect(after?.lastActivityAt?.getTime()).toBe(m.createdAt.getTime());
      expect(after?.updatedAt.getTime()).toBe(t.updatedAt.getTime());
    });

    it("reply() bumps to the assistant message time", async () => {
      const t = await threads.create({ agentId: "a" });
      const u = await messages.create(t.id, { role: "user", body: "q" });
      await tick();
      const r = await messages.reply(u.id, { body: "a" });
      expect(r).not.toBeNull();
      expect((await lastActivity(t.id))?.getTime()).toBe(
        r?.assistantMessage.createdAt.getTime() as number,
      );
    });

    it("heartbeat does not change lastActivityAt", async () => {
      const t = await threads.create({ agentId: "a" });
      const u = await messages.create(t.id, { role: "user", body: "q" });
      await messages.claim(t.id, "worker");
      const before = await lastActivity(t.id);
      await tick();
      expect(
        await messages.heartbeat(u.id, "worker", "thinking"),
      ).not.toBeNull();
      expect((await lastActivity(t.id))?.getTime()).toBe(before?.getTime());
    });

    it("a failed create rolls back (missing thread) and leaves no row", async () => {
      await expect(
        messages.create("no-such-thread", { role: "user", body: "x" }),
      ).rejects.toBeDefined();
      expect(await prisma.message.count()).toBe(0);
    });

    it("posting moves a thread to the top of order=activity", async () => {
      const a = await threads.create({ agentId: "a", title: "A" });
      const b = await threads.create({ agentId: "a", title: "B" });
      await messages.create(a.id, { role: "user", body: "1" });
      await tick();
      await messages.create(b.id, { role: "user", body: "1" });
      await tick();
      let list = await threads.list({ agentId: "a", order: "activity" });
      expect(list.threads.map((x) => x.id)).toEqual([b.id, a.id]);
      await messages.create(a.id, { role: "user", body: "2" });
      list = await threads.list({ agentId: "a", order: "activity" });
      expect(list.threads.map((x) => x.id)).toEqual([a.id, b.id]);
    });
  });

  describe("thread list", () => {
    async function seed(n: number, updatedAt?: Date): Promise<string[]> {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const t = await prisma.thread.create({
          data: {
            agentId: "a",
            title: i === 3 ? "Deploy runbook" : `thread ${i}`,
            updatedAt,
            // Spread over time, with deliberate ties every 10 rows.
            lastActivityAt: new Date(
              Date.UTC(2026, 0, 1) + Math.floor(i / 10) * 1000,
            ),
          },
        });
        ids.push(t.id);
      }
      return ids;
    }

    it("pages 120 threads by cursor, each exactly once, stable under activity changes", async () => {
      const ids = await seed(120);
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      let bumped = false;
      do {
        const res = await threads.list({
          agentId: "a",
          order: "activity",
          limit: 50,
          cursor,
        });
        for (const t of res.threads) seen.push(t.id);
        pages++;
        if (!bumped && res.threads[0]) {
          // Activity lands on an already-returned thread between pages.
          await messages.create((res.threads[0] as { id: string }).id, {
            role: "user",
            body: "new",
          });
          bumped = true;
        }
        cursor = res.nextCursor ?? undefined;
      } while (cursor);
      expect(pages).toBe(3);
      expect(seen.length).toBe(120);
      expect(new Set(seen).size).toBe(120);
      expect(new Set(seen)).toEqual(new Set(ids));
    });

    it("returns a thread bumped mid-listing at most once", async () => {
      const ids = await seed(120);
      const first = await threads.list({
        agentId: "a",
        order: "activity",
        limit: 50,
      });
      const unseen = ids.find(
        (id) => !first.threads.some((t) => t.id === id),
      ) as string;
      await messages.create(unseen, { role: "user", body: "bump" });
      const seen = first.threads.map((t) => t.id);
      let cursor = first.nextCursor ?? undefined;
      while (cursor) {
        const res = await threads.list({
          agentId: "a",
          order: "activity",
          limit: 50,
          cursor,
        });
        for (const t of res.threads) seen.push(t.id);
        cursor = res.nextCursor ?? undefined;
      }
      expect(new Set(seen).size).toBe(seen.length);
    });

    it("lists threads with null lastActivityAt last and pages through them", async () => {
      await seed(3);
      for (let i = 0; i < 3; i++) await threads.create({ agentId: "a" });
      const p1 = await threads.list({
        agentId: "a",
        order: "activity",
        limit: 4,
      });
      expect(p1.threads.filter((t) => t.lastActivityAt === null).length).toBe(
        1,
      );
      const p2 = await threads.list({
        agentId: "a",
        order: "activity",
        limit: 4,
        cursor: p1.nextCursor as string,
      });
      expect(p2.threads.length).toBe(2);
      expect(p2.nextCursor).toBeNull();
    });

    it("pages 3 dated and 3 null-activity threads with limit 2, each id once", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const t = await prisma.thread.create({
          data: {
            agentId: "a",
            lastActivityAt: new Date(Date.UTC(2026, 0, 1) + i * 1000),
          },
        });
        ids.push(t.id);
      }
      for (let i = 0; i < 3; i++) {
        ids.push((await threads.create({ agentId: "a" })).id);
      }
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = await threads.list({
          agentId: "a",
          order: "activity",
          limit: 2,
          cursor,
        });
        seen.push(...res.threads.map((t) => t.id));
        cursor = res.nextCursor ?? undefined;
        pages++;
      } while (cursor);
      expect(pages).toBe(3);
      expect(seen.length).toBe(6);
      expect(new Set(seen)).toEqual(new Set(ids));
    });

    it("q finds a thread outside the 50 newest, case-insensitively", async () => {
      await seed(120);
      const plain = await threads.list({ agentId: "a", limit: 50 });
      expect(plain.threads.some((t) => t.title === "Deploy runbook")).toBe(
        false,
      );
      const res = await threads.list({ agentId: "a", q: "DEPLOY" });
      expect(res.threads.map((t) => t.title)).toEqual(["Deploy runbook"]);
      expect(res.total).toBe(1);
    });

    it("activitySince filters on lastActivityAt", async () => {
      await seed(30);
      const res = await threads.list({
        agentId: "a",
        order: "activity",
        activitySince: new Date(Date.UTC(2026, 0, 1) + 2000),
      });
      expect(res.total).toBe(10);
    });

    it("rejects a cursor without order=activity", async () => {
      await expect(threads.list({ cursor: "x" })).rejects.toBeDefined();
    });

    it("default listing keeps updatedAt desc offset paging (deleteThreadsForAgent walk)", async () => {
      // Every row ties on updatedAt, so only the id tie-breaker orders them.
      const ids = await seed(120, new Date(Date.UTC(2026, 0, 1)));
      const all: string[] = [];
      let offset = 0;
      for (;;) {
        const res = await threads.list({ agentId: "a", offset });
        for (const t of res.threads) all.push(t.id);
        offset += res.threads.length;
        expect("nextCursor" in res).toBe(false);
        if (res.threads.length === 0 || offset >= res.total) break;
      }
      expect(all.length).toBe(120);
      expect(new Set(all)).toEqual(new Set(ids));
      expect(all).toEqual([...ids].sort().reverse());
      // A message bump must not move updatedAt (the default sort key).
      const snapshot = async () =>
        (await threads.list({ agentId: "a", limit: 200 })).threads.map(
          (t) => `${t.id}@${t.updatedAt.getTime()}`,
        );
      const before = await snapshot();
      const target = (await threads.list({ agentId: "a", limit: 1 }))
        .threads[0] as { id: string };
      await messages.create(target.id, { role: "user", body: "x" });
      expect(await snapshot()).toEqual(before);
    });
  });

  describe("message list", () => {
    it("order=desc returns newest first and before pages back to the first message", async () => {
      const t = await threads.create({ agentId: "a" });
      const bodies: string[] = [];
      for (let i = 0; i < 130; i++) {
        bodies.push(`m${i}`);
        await messages.create(t.id, { role: "user", body: `m${i}` });
      }
      const p1 = await messages.list(t.id, { order: "desc", limit: 50 });
      expect(p1.messages[0]?.body).toBe("m129");
      expect(p1.nextCursor).not.toBeNull();
      const got = p1.messages.map((m) => m.body);
      let cursor = p1.nextCursor ?? undefined;
      while (cursor) {
        const res = await messages.list(t.id, {
          order: "desc",
          limit: 50,
          before: cursor,
        });
        got.push(...res.messages.map((m) => m.body));
        cursor = res.nextCursor ?? undefined;
      }
      expect(got.length).toBe(130);
      expect(got[got.length - 1]).toBe("m0");
      expect(new Set(got).size).toBe(130);
    });

    it("after returns only newer messages, ascending", async () => {
      const t = await threads.create({ agentId: "a" });
      const made = [];
      for (let i = 0; i < 5; i++)
        made.push(await messages.create(t.id, { role: "user", body: `m${i}` }));
      const p1 = await messages.list(t.id, { order: "asc", limit: 2 });
      const res = await messages.list(t.id, {
        after: p1.nextCursor as string,
        limit: 10,
      });
      expect(res.messages.map((m) => m.body)).toEqual(["m2", "m3", "m4"]);
      expect(res.nextCursor).toBeNull();
    });

    it("no new params: no nextCursor key, createdAt asc", async () => {
      const t = await threads.create({ agentId: "a" });
      await messages.create(t.id, { role: "user", body: "a" });
      await messages.create(t.id, { role: "user", body: "b" });
      const res = await messages.list(t.id);
      expect("nextCursor" in res).toBe(false);
      expect(res.messages.map((m) => m.body)).toEqual(["a", "b"]);
    });
  });

  describe("backfillThreadLastActivity", () => {
    it("sets the newest message time, leaves empty threads alone, and is idempotent", async () => {
      const withMsgs = await prisma.thread.create({
        data: {
          agentId: "a",
          lastActivityAt: new Date("2020-01-01T00:00:00Z"),
        },
      });
      const empty = await prisma.thread.create({
        data: {
          agentId: "a",
          lastActivityAt: new Date("2020-01-02T00:00:00Z"),
        },
      });
      await prisma.message.create({
        data: {
          threadId: withMsgs.id,
          role: "user",
          body: "1",
          createdAt: new Date("2021-01-01T00:00:00Z"),
        },
      });
      await prisma.message.create({
        data: {
          threadId: withMsgs.id,
          role: "assistant",
          body: "2",
          createdAt: new Date("2021-06-01T00:00:00Z"),
        },
      });
      expect(await backfillThreadLastActivity(prisma)).toBe(1);
      expect((await lastActivity(withMsgs.id))?.toISOString()).toBe(
        "2021-06-01T00:00:00.000Z",
      );
      expect((await lastActivity(empty.id))?.toISOString()).toBe(
        "2020-01-02T00:00:00.000Z",
      );
      expect(await backfillThreadLastActivity(prisma)).toBe(0);
    });
  });
});
