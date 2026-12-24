/**
 * chat/src/thread-title.integration.test.ts
 * Derived thread titles: set-once rule, q search and boot backfill.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_CHAT to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { MessageService } from "./message-service.ts";
import { createPrismaClient } from "./prisma-client.ts";
import { ThreadService } from "./thread-service.ts";
import { backfillThreadTitles } from "./thread-title-backfill.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_CHAT;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("thread titles (integration)", () => {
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

  const titleOf = async (id: string) => (await threads.findById(id))?.title;

  it("first user message titles an untitled thread; later messages never overwrite", async () => {
    const t = await threads.create({ agentId: "a" });
    await messages.create(t.id, {
      role: "user",
      body: "  Plan the launch \nmore",
    });
    expect(await titleOf(t.id)).toBe("Plan the launch");
    await messages.create(t.id, { role: "user", body: "Something else" });
    expect(await titleOf(t.id)).toBe("Plan the launch");
  });

  it("assistant messages do not set a title", async () => {
    const t = await threads.create({ agentId: "a" });
    await messages.create(t.id, { role: "assistant", body: "hi" });
    expect(await titleOf(t.id)).toBeNull();
  });

  it("keeps an explicit title", async () => {
    const t = await threads.create({ agentId: "a", title: "Mine" });
    await messages.create(t.id, { role: "user", body: "ignored" });
    expect(await titleOf(t.id)).toBe("Mine");
  });

  it("createOnce and startThreadAndSend derive the title", async () => {
    const t = await threads.create({ agentId: "a" });
    await messages.createOnce(
      t.id,
      { role: "user", body: "via once" },
      { author: "x", id: "r1" },
    );
    expect(await titleOf(t.id)).toBe("via once");
    const started = await messages.startThreadAndSend({
      thread: { agentId: "a" },
      message: { body: "started thread" },
    });
    expect(started.thread.title).toBe("started thread");
  });

  it("derived title is found by q search", async () => {
    const t = await threads.create({ agentId: "a" });
    await messages.create(t.id, {
      role: "user",
      body: "Quarterly Report draft",
    });
    const found = await threads.list({ q: "quarterly" });
    expect(found.threads.map((x) => x.id)).toContain(t.id);
  });

  describe("backfillThreadTitles", () => {
    it("titles untitled threads with messages, skips others, and is idempotent", async () => {
      const untitled = await prisma.thread.create({ data: { agentId: "a" } });
      const titled = await prisma.thread.create({
        data: { agentId: "a", title: "Keep" },
      });
      const empty = await prisma.thread.create({ data: { agentId: "a" } });
      for (const [threadId, role, body, createdAt] of [
        [untitled.id, "assistant", "ignore me", "2021-01-01T00:00:00Z"],
        [untitled.id, "user", "First\nline two", "2021-01-02T00:00:00Z"],
        [untitled.id, "user", "Later", "2021-01-03T00:00:00Z"],
        [titled.id, "user", "Nope", "2021-01-02T00:00:00Z"],
      ] as const) {
        await prisma.message.create({
          data: { threadId, role, body, createdAt: new Date(createdAt) },
        });
      }
      expect(await backfillThreadTitles(prisma)).toBe(1);
      expect(await titleOf(untitled.id)).toBe("First");
      expect(await titleOf(titled.id)).toBe("Keep");
      expect(await titleOf(empty.id)).toBeNull();
      expect(await backfillThreadTitles(prisma)).toBe(0);
    });
  });
});
