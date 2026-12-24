/**
 * chat/src/author-sends.integration.test.ts
 * Integration test for MessageService.listAuthorSendTimes over Postgres: one
 * author's user messages in a window, newest first, capped, and a file sent
 * with start-and-send stored on the first message.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_CHAT to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { MessageService } from "./message-service.ts";
import { createPrismaClient } from "./prisma-client.ts";
import { ThreadService } from "./thread-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_CHAT;

const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("author send times (integration)", () => {
  let prisma: PrismaClient;
  let messages: MessageService;
  let threads: ThreadService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.message.deleteMany();
    await prisma.thread.deleteMany();
    messages = new MessageService(prisma);
    threads = new ThreadService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("counts only the author's user messages since the cutoff", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const send = (authorEmail: string, role = "user") =>
      messages.create(thread.id, { role, body: "hi", authorEmail });
    await send("sam@example.com");
    await send("sam@example.com");
    await send("kim@example.com");
    await send("sam@example.com", "assistant");

    const since = new Date(Date.now() - 60_000);
    const times = await messages.listAuthorSendTimes(
      "sam@example.com",
      since,
      10,
    );
    expect(times).toHaveLength(2);
    expect(times[0]?.getTime()).toBeGreaterThanOrEqual(
      times[1]?.getTime() ?? 0,
    );
    expect(
      await messages.listAuthorSendTimes("sam@example.com", since, 1),
    ).toHaveLength(1);
    expect(
      await messages.listAuthorSendTimes(
        "sam@example.com",
        new Date(Date.now() + 60_000),
        10,
      ),
    ).toEqual([]);
  });

  it("stores a start-and-send file on the first message", async () => {
    const { message } = await messages.startThreadAndSend({
      thread: { agentId: "agent-1", title: "Notes" },
      message: {
        body: "see attached",
        attachmentFilename: "notes.md",
        attachmentSize: 5,
        attachmentBytes: new Uint8Array(Buffer.from("hello")),
      },
    });
    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: message.id },
    });
    expect(stored.attachmentFilename).toBe("notes.md");
    expect(Buffer.from(stored.attachmentBytes ?? []).toString()).toBe("hello");
  });
});
