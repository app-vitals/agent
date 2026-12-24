/**
 * chat/src/safe-sends.integration.test.ts
 * Integration tests for idempotent sends and atomic start-and-send against a
 * real Postgres: races settled by the ClientRequest unique constraint,
 * atomicity of the thread+message write, and author scoping.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_CHAT to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { createChatServiceApp } from "./app.ts";
import { ConflictError } from "./errors.ts";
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

describeOrSkip("safe sends (integration)", () => {
  let prisma: PrismaClient;
  let messages: MessageService;
  let threads: ThreadService;
  let app: ReturnType<typeof createChatServiceApp>;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.clientRequest.deleteMany();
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

  const key = (author: string, id = "req-1") => ({ author, id });
  const data = (body = "hi") => ({ role: "user", body });

  it("racing sends with the same key store one message with one id", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        messages.createOnce(thread.id, data(), key("sam@example.com")),
      ),
    );
    expect(new Set(results.map((r) => r.message.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await prisma.message.count({ where: { threadId: thread.id } })).toBe(
      1,
    );
    expect(await prisma.clientRequest.count()).toBe(1);
  });

  it("the same request id from another author is a separate send", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const a = await messages.createOnce(thread.id, data("a"), key("a@x.com"));
    const b = await messages.createOnce(thread.id, data("b"), key("b@x.com"));
    expect(b.message.id).not.toBe(a.message.id);
    expect(b.message.body).toBe("b");
    expect(b.replayed).toBe(false);
  });

  it("a repeat in another thread is a conflict, not a second message", async () => {
    const t1 = await threads.create({ agentId: "agent-1" });
    const t2 = await threads.create({ agentId: "agent-1" });
    await messages.createOnce(t1.id, data(), key("a@x.com"));
    await expect(
      messages.createOnce(t2.id, data(), key("a@x.com")),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await prisma.message.count()).toBe(1);
  });

  it("racing start-and-send calls create one thread and one message", async () => {
    const input = () => ({
      thread: { agentId: "agent-1", title: "t", createdByEmail: "sam@x.com" },
      message: { body: "first", authorEmail: "sam@x.com" },
      clientRequest: key("sam@x.com", "start-1"),
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => messages.startThreadAndSend(input())),
    );
    expect(new Set(results.map((r) => r.thread.id)).size).toBe(1);
    expect(new Set(results.map((r) => r.message.id)).size).toBe(1);
    expect(await prisma.thread.count()).toBe(1);
    expect(await prisma.message.count()).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
  });

  it("start-and-send is atomic: a failed message write leaves no thread", async () => {
    // A NUL byte is not storable in a Postgres text column, so the message
    // insert fails after the thread insert in the same transaction.
    await expect(
      messages.startThreadAndSend({
        thread: { agentId: "agent-1" },
        message: { body: "bad\u0000body" },
        clientRequest: key("sam@x.com", "atomic"),
      }),
    ).rejects.toBeDefined();
    expect(await prisma.thread.count()).toBe(0);
    expect(await prisma.message.count()).toBe(0);
    expect(await prisma.clientRequest.count()).toBe(0);
  });

  it("start-and-send without a key creates a new thread each time", async () => {
    const input = {
      thread: { agentId: "agent-1" },
      message: { body: "x" },
    };
    const a = await messages.startThreadAndSend(input);
    const b = await messages.startThreadAndSend(input);
    expect(a.thread.id).not.toBe(b.thread.id);
    expect(a.replayed).toBe(false);
  });

  it("bumps lastActivityAt on the new thread", async () => {
    const r = await messages.startThreadAndSend({
      thread: { agentId: "agent-1" },
      message: { body: "x" },
    });
    const row = await prisma.thread.findUnique({ where: { id: r.thread.id } });
    expect(row?.lastActivityAt).not.toBeNull();
  });

  it("an idempotent send bumps lastActivityAt to the message time", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    expect(thread.lastActivityAt).toBeNull();
    const r = await messages.createOnce(thread.id, data(), key("a@x.com"));
    const row = await prisma.thread.findUnique({ where: { id: thread.id } });
    expect(row?.lastActivityAt?.getTime()).toBe(r.message.createdAt.getTime());
  });

  it("deleting the message lets the same key send afresh", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const a = await messages.createOnce(thread.id, data(), key("a@x.com"));
    await messages.delete(a.message.id);
    const b = await messages.createOnce(thread.id, data(), key("a@x.com"));
    expect(b.replayed).toBe(false);
    expect(b.message.id).not.toBe(a.message.id);
  });

  it("over HTTP: an admin retry returns 200 with the same id; the author is the actor", async () => {
    const thread = await threads.create({ agentId: "agent-1" });
    const send = (email: string) =>
      app.request(`/threads/${thread.id}/messages`, {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({
          role: "user",
          body: "hello",
          authorEmail: email,
          clientRequestId: "http-1",
        }),
      });
    const a = await send("sam@x.com");
    const b = await send("sam@x.com");
    const c = await send("lee@x.com");
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(c.status).toBe(201);
    const [ja, jb, jc] = (await Promise.all([
      a.json(),
      b.json(),
      c.json(),
    ])) as { id: string }[];
    expect(jb.id).toBe(ja.id);
    expect(jc.id).not.toBe(ja.id);
  });
});
