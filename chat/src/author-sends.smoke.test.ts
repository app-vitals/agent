/**
 * chat/src/author-sends.smoke.test.ts
 *
 * Smoke tests over fakes for the two additions the admin chat API relies on:
 * GET /threads/author-sends (an author's recent send times, admin only) and
 * an optional file on POST /threads/start-and-send.
 */

import { describe, expect, it } from "bun:test";
import { createChatServiceApp } from "./app.ts";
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

function setup() {
  const ts = fakeThreadService();
  const ms = fakeMessageService([], ts._threads);
  const admin = createChatServiceApp({
    tokenService: fakeAdminTokenService("admin-token"),
    threadService: ts,
    messageService: ms,
  });
  const agent = createChatServiceApp({
    tokenService: fakeAgentTokenService("agent-token", "agent-1"),
    threadService: ts,
    messageService: ms,
  });
  return { ts, ms, admin, agent };
}

const post = (
  app: ReturnType<typeof createChatServiceApp>,
  path: string,
  body: unknown,
  headers = ADMIN,
) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });

describe("GET /threads/author-sends", () => {
  it("returns one author's user-message times, newest first, within the window", async () => {
    const { ts, admin } = setup();
    const t = await ts.create({ agentId: "agent-1" });
    for (const author of [
      "sam@example.com",
      "sam@example.com",
      "kim@example.com",
    ]) {
      await post(admin, `/threads/${t.id}/messages`, {
        role: "user",
        body: "hi",
        authorEmail: author,
        origin: "mcp",
      });
    }
    const since = new Date(Date.now() - 60_000).toISOString();
    const res = await admin.request(
      `/threads/author-sends?authorEmail=sam@example.com&since=${encodeURIComponent(since)}`,
      { headers: ADMIN },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sentAt: string[] };
    expect(body.sentAt).toHaveLength(2);
    expect(Date.parse(body.sentAt[0] ?? "")).toBeGreaterThanOrEqual(
      Date.parse(body.sentAt[1] ?? ""),
    );
  });

  it("honours limit and ignores messages before since", async () => {
    const { ts, admin } = setup();
    const t = await ts.create({ agentId: "agent-1" });
    for (let i = 0; i < 3; i++) {
      await post(admin, `/threads/${t.id}/messages`, {
        role: "user",
        body: "hi",
        authorEmail: "sam@example.com",
      });
    }
    const limited = await admin.request(
      `/threads/author-sends?authorEmail=sam@example.com&since=${encodeURIComponent(new Date(0).toISOString())}&limit=2`,
      { headers: ADMIN },
    );
    expect(
      ((await limited.json()) as { sentAt: string[] }).sentAt,
    ).toHaveLength(2);
    const future = await admin.request(
      `/threads/author-sends?authorEmail=sam@example.com&since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`,
      { headers: ADMIN },
    );
    expect(((await future.json()) as { sentAt: string[] }).sentAt).toEqual([]);
  });

  it("refuses an agent token with 403", async () => {
    const { agent } = setup();
    const res = await agent.request(
      `/threads/author-sends?authorEmail=sam@example.com&since=${encodeURIComponent(new Date().toISOString())}`,
      { headers: AGENT },
    );
    expect(res.status).toBe(403);
  });

  it("requires authorEmail and a valid since", async () => {
    const { admin } = setup();
    expect(
      (
        await admin.request(
          "/threads/author-sends?since=2026-01-01T00:00:00Z",
          { headers: ADMIN },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await admin.request(
          "/threads/author-sends?authorEmail=a@example.com&since=nope",
          {
            headers: ADMIN,
          },
        )
      ).status,
    ).toBe(400);
  });
});

describe("POST /threads/start-and-send with a file", () => {
  it("stores the file on the first message", async () => {
    const { ms, admin } = setup();
    const res = await post(admin, "/threads/start-and-send", {
      agentId: "agent-1",
      body: "see attached",
      title: "Notes",
      attachmentFilename: "notes.md",
      attachmentSize: 5,
      attachmentBytes: Buffer.from("hello").toString("base64"),
    });
    expect(res.status).toBe(201);
    const { message } = (await res.json()) as {
      message: {
        id: string;
        attachmentFilename: string;
        attachmentSize: number;
      };
    };
    expect(message.attachmentFilename).toBe("notes.md");
    expect(message.attachmentSize).toBe(5);
    const stored = ms._messages.find((m) => m.id === message.id);
    expect(Buffer.from(stored?.attachmentBytes ?? []).toString()).toBe("hello");
  });

  it("refuses a file over 10 MB with 413 and creates nothing", async () => {
    const { ts, ms, admin } = setup();
    const res = await post(admin, "/threads/start-and-send", {
      agentId: "agent-1",
      body: "big",
      attachmentFilename: "big.bin",
      attachmentBytes: "A".repeat(14 * 1024 * 1024),
    });
    expect(res.status).toBe(413);
    expect(ts._threads).toHaveLength(0);
    expect(ms._messages).toHaveLength(0);
  });
});
