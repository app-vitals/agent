/**
 * chat/src/message-authorship.integration.test.ts
 * Integration tests for message/thread authorship and reply links — the
 * stored author, origin and creator columns, and reply() recording which user
 * message it answers. Runs the real routes over Prisma-backed services.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_CHAT to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { createChatServiceApp } from "./app.ts";
import { MessageService } from "./message-service.ts";
import { createPrismaClient } from "./prisma-client.ts";
import { fakeAdminTokenService } from "./test-support/test-fakes.ts";
import { ThreadService } from "./thread-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_CHAT;

const describeOrSkip = TEST_DB ? describe : describe.skip;

const ADMIN = {
  Authorization: "Bearer admin-token",
  "content-type": "application/json",
};

describeOrSkip("message authorship (integration)", () => {
  let prisma: PrismaClient;
  let messages: MessageService;
  let threads: ThreadService;
  let app: ReturnType<typeof createChatServiceApp>;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.message.deleteMany();
    await prisma.thread.deleteMany();
    messages = new MessageService(prisma);
    threads = new ThreadService(prisma);
    app = createChatServiceApp({
      tokenService: fakeAdminTokenService("admin-token"),
      threadService: threads,
      messageService: messages,
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("an admin-token send stores the acting email and origin mcp", async () => {
    const thread = await threads.create({ agentId: "agent-1" });

    const res = await app.request(`/threads/${thread.id}/messages`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({
        role: "user",
        body: "is the release blocked?",
        authorEmail: "sam@example.com",
        authorName: "Sam Lee",
        origin: "mcp",
      }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; origin: string };
    expect(created.origin).toBe("mcp");

    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored.authorEmail).toBe("sam@example.com");
    expect(stored.authorName).toBe("Sam Lee");
    expect(stored.origin).toBe("mcp");
    expect(stored.inReplyToMessageId).toBeNull();
  });

  it("a console send stores origin console", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const created = await messages.create(thread.id, {
      role: "user",
      body: "hello",
      authorEmail: "sam@example.com",
      origin: "console",
    });

    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored.origin).toBe("console");
    expect(stored.authorEmail).toBe("sam@example.com");
    expect(stored.authorName).toBeNull();
  });

  it("a message without authorship stores null author and origin", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const created = await messages.create(thread.id, {
      role: "user",
      body: "hello",
    });
    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored.authorEmail).toBeNull();
    expect(stored.authorName).toBeNull();
    expect(stored.origin).toBeNull();
  });

  it("an admin-token thread create stores the creator and origin", async () => {
    const res = await app.request("/threads", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({
        agentId: "agent-1",
        createdByEmail: "sam@example.com",
        origin: "mcp",
      }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };

    const stored = await prisma.thread.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored.createdByEmail).toBe("sam@example.com");
    expect(stored.origin).toBe("mcp");
  });

  it("with U1 and U2 queued, the reply to U2 links to U2", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const u1 = await messages.create(thread.id, { role: "user", body: "U1" });
    const u2 = await messages.create(thread.id, { role: "user", body: "U2" });

    const res = await app.request(
      `/threads/${thread.id}/messages/${u2.id}/reply`,
      {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ body: "answer to U2" }),
      },
    );
    expect(res.status).toBe(201);
    const { assistantMessage } = (await res.json()) as {
      assistantMessage: { id: string; inReplyToMessageId: string };
    };
    expect(assistantMessage.inReplyToMessageId).toBe(u2.id);

    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: assistantMessage.id },
    });
    expect(stored.inReplyToMessageId).toBe(u2.id);
    expect(stored.inReplyToMessageId).not.toBe(u1.id);
  });

  it("the message list carries the new fields", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const u1 = await messages.create(thread.id, {
      role: "user",
      body: "U1",
      authorEmail: "sam@example.com",
      authorName: "Sam",
      origin: "mcp",
    });
    await messages.reply(u1.id, { body: "A1" });

    const res = await app.request(`/threads/${thread.id}/messages`, {
      headers: ADMIN,
    });
    const body = (await res.json()) as {
      messages: Array<Record<string, unknown>>;
    };
    expect(body.messages[0]).toMatchObject({
      authorEmail: "sam@example.com",
      authorName: "Sam",
      origin: "mcp",
      inReplyToMessageId: null,
    });
    expect(body.messages[1]).toMatchObject({
      role: "assistant",
      inReplyToMessageId: u1.id,
      authorEmail: null,
    });
  });
});
