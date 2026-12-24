/**
 * chat/src/safe-sends.smoke.test.ts
 *
 * Smoke tests for safe sends over fakes: the message size cap (413, nothing
 * stored), idempotent sends by client request id, and the atomic
 * start-thread-and-send route.
 */

import { describe, expect, it } from "bun:test";
import { createChatServiceApp } from "./app.ts";
import { DEFAULT_MAX_MESSAGE_CHARS } from "./routes/utils.ts";
import {
  fakeAdminTokenService,
  fakeAgentTokenService,
  fakeMessageService,
  fakeThreadService,
} from "./test-support/test-fakes.ts";

const ADMIN = {
  Authorization: "Bearer admin-token",
  "content-type": "application/json",
};
const AGENT = {
  Authorization: "Bearer agent-token",
  "content-type": "application/json",
};

function setup(maxMessageChars?: number) {
  const ts = fakeThreadService();
  const ms = fakeMessageService([], ts._threads);
  const admin = createChatServiceApp({
    tokenService: fakeAdminTokenService("admin-token"),
    threadService: ts,
    messageService: ms,
    maxMessageChars,
  });
  const agent = createChatServiceApp({
    tokenService: fakeAgentTokenService("agent-token", "agent-1"),
    threadService: ts,
    messageService: ms,
    maxMessageChars,
  });
  return { ts, ms, admin, agent };
}

const post = (
  app: ReturnType<typeof createChatServiceApp>,
  path: string,
  body: unknown,
  headers = ADMIN,
) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });

describe("message size cap", () => {
  it("refuses a body over the default cap with 413 and stores nothing", async () => {
    const { ts, ms, admin } = setup();
    const t = await ts.create({ agentId: "agent-1" });
    const res = await post(admin, `/threads/${t.id}/messages`, {
      role: "user",
      body: "x".repeat(DEFAULT_MAX_MESSAGE_CHARS + 1),
    });
    expect(res.status).toBe(413);
    expect(ms._messages).toHaveLength(0);
  });

  it("accepts a body exactly at the cap", async () => {
    const { ts, admin } = setup(10);
    const t = await ts.create({ agentId: "agent-1" });
    const res = await post(admin, `/threads/${t.id}/messages`, {
      role: "user",
      body: "x".repeat(10),
    });
    expect(res.status).toBe(201);
  });

  it("honours a configured cap and returns 413 from start-and-send without creating a thread", async () => {
    const { ts, ms, admin } = setup(10);
    const res = await post(admin, "/threads/start-and-send", {
      agentId: "agent-1",
      body: "x".repeat(11),
    });
    expect(res.status).toBe(413);
    expect(ts._threads).toHaveLength(0);
    expect(ms._messages).toHaveLength(0);
  });

  it("does not apply the cap to an agent reply", async () => {
    const { ts, ms, admin, agent } = setup(10);
    const t = await ts.create({ agentId: "agent-1" });
    const created = await post(admin, `/threads/${t.id}/messages`, {
      role: "user",
      body: "hi",
    });
    expect(created.status).toBe(201);
    const userMsg = (await created.json()) as { id: string };
    const res = await post(
      agent,
      `/threads/${t.id}/messages/${userMsg.id}/reply`,
      { body: "x".repeat(11) },
      AGENT,
    );
    expect(res.status).toBe(201);
    const { assistantMessage } = (await res.json()) as {
      assistantMessage: { id: string; role: string; body: string };
    };
    expect(assistantMessage.role).toBe("assistant");
    expect(assistantMessage.body).toBe("x".repeat(11));
    const stored = ms._messages.find((m) => m.id === assistantMessage.id);
    expect(stored?.body).toBe("x".repeat(11));
  });
});

describe("idempotent send", () => {
  it("returns the original message for a repeated clientRequestId", async () => {
    const { ts, ms, admin } = setup();
    const t = await ts.create({ agentId: "agent-1" });
    const payload = {
      role: "user",
      body: "hello",
      authorEmail: "sam@example.com",
      clientRequestId: "req-1",
    };
    const a = await post(admin, `/threads/${t.id}/messages`, payload);
    const b = await post(admin, `/threads/${t.id}/messages`, payload);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(((await b.json()) as { id: string }).id).toBe(
      ((await a.json()) as { id: string }).id,
    );
    expect(ms._messages).toHaveLength(1);
  });

  it("does not return another author's message for the same request id", async () => {
    const { ts, ms, admin } = setup();
    const t = await ts.create({ agentId: "agent-1" });
    const send = (email: string) =>
      post(admin, `/threads/${t.id}/messages`, {
        role: "user",
        body: `from ${email}`,
        authorEmail: email,
        clientRequestId: "req-1",
      });
    const a = (await (await send("a@example.com")).json()) as { id: string };
    const b = (await (await send("b@example.com")).json()) as { id: string };
    expect(b.id).not.toBe(a.id);
    expect(ms._messages).toHaveLength(2);
  });

  it("rejects a non-string or oversized clientRequestId with 400", async () => {
    const { ts, admin } = setup();
    const t = await ts.create({ agentId: "agent-1" });
    for (const clientRequestId of [5, "", "x".repeat(201)]) {
      const res = await post(admin, `/threads/${t.id}/messages`, {
        role: "user",
        body: "hi",
        clientRequestId,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("POST /threads/start-and-send", () => {
  it("creates the thread and its first message, and replays by clientRequestId", async () => {
    const { ts, ms, admin } = setup();
    const payload = {
      agentId: "agent-1",
      title: "Release",
      body: "is it blocked?",
      authorEmail: "sam@example.com",
      origin: "mcp",
      clientRequestId: "start-1",
    };
    const a = await post(admin, "/threads/start-and-send", payload);
    expect(a.status).toBe(201);
    const first = (await a.json()) as {
      thread: { id: string; createdByEmail: string; origin: string };
      message: { id: string; threadId: string; role: string };
    };
    expect(first.message.threadId).toBe(first.thread.id);
    expect(first.message.role).toBe("user");
    expect(first.thread.createdByEmail).toBe("sam@example.com");
    expect(first.thread.origin).toBe("mcp");

    const b = await post(admin, "/threads/start-and-send", payload);
    expect(b.status).toBe(200);
    const second = (await b.json()) as typeof first;
    expect(second.thread.id).toBe(first.thread.id);
    expect(second.message.id).toBe(first.message.id);
    expect(ts._threads).toHaveLength(1);
    expect(ms._messages).toHaveLength(1);
  });

  it("requires agentId and body", async () => {
    const { admin } = setup();
    expect(
      (await post(admin, "/threads/start-and-send", { body: "x" })).status,
    ).toBe(400);
    expect(
      (await post(admin, "/threads/start-and-send", { agentId: "agent-1" }))
        .status,
    ).toBe(400);
  });

  it("scopes an agent token to its own agentId and refuses authorship fields", async () => {
    const { ts, agent } = setup();
    const other = await post(
      agent,
      "/threads/start-and-send",
      { agentId: "agent-2", body: "hi" },
      AGENT,
    );
    expect(other.status).toBe(403);
    const authored = await post(
      agent,
      "/threads/start-and-send",
      { agentId: "agent-1", body: "hi", authorEmail: "x@example.com" },
      AGENT,
    );
    expect(authored.status).toBe(403);
    expect(ts._threads).toHaveLength(0);
    const ok = await post(
      agent,
      "/threads/start-and-send",
      { agentId: "agent-1", body: "hi", clientRequestId: "r" },
      AGENT,
    );
    expect(ok.status).toBe(201);
  });

  it("keeps idempotency keys separate per agent token", async () => {
    const { ts, ms, agent } = setup();
    const agent2 = createChatServiceApp({
      tokenService: fakeAgentTokenService("agent-token-2", "agent-2"),
      threadService: ts,
      messageService: ms,
    });
    const AGENT2 = { ...AGENT, Authorization: "Bearer agent-token-2" };
    const a = await post(
      agent,
      "/threads/start-and-send",
      { agentId: "agent-1", body: "from one", clientRequestId: "same" },
      AGENT,
    );
    const b = await post(
      agent2,
      "/threads/start-and-send",
      { agentId: "agent-2", body: "from two", clientRequestId: "same" },
      AGENT2,
    );
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    const first = (await a.json()) as {
      thread: { id: string; agentId: string };
      message: { id: string };
    };
    const second = (await b.json()) as typeof first;
    expect(second.thread.id).not.toBe(first.thread.id);
    expect(second.message.id).not.toBe(first.message.id);
    expect(second.thread.agentId).toBe("agent-2");
    expect(ts._threads).toHaveLength(2);
    expect(ms._messages).toHaveLength(2);
  });
});
