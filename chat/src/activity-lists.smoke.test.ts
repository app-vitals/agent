/**
 * chat/src/activity-lists.smoke.test.ts
 *
 * Smoke tests for the thread/message list query parameters: order=activity,
 * q, activitySince, cursor (threads) and order=desc, before, after (messages).
 * In-process via app.request() against the in-memory fakes.
 */

import { describe, expect, it } from "bun:test";
import { createChatServiceApp } from "./app.ts";
import type { Message } from "./message-service.ts";
import {
  fakeAdminTokenService,
  fakeMessageService,
  fakeThreadService,
} from "./test-support/test-fakes.ts";
import type { Thread } from "./thread-service.ts";

const H = { Authorization: "Bearer admin-token" };

function appWith(ts = fakeThreadService(), ms = fakeMessageService()) {
  return createChatServiceApp({
    tokenService: fakeAdminTokenService("admin-token"),
    threadService: ts,
    messageService: ms,
  });
}

function seedThreads(n: number): Thread[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `t${String(i).padStart(3, "0")}`,
    agentId: "a1",
    memberId: null,
    title: i === 2 ? "Deploy notes" : `thread ${i}`,
    kind: null,
    askFromAgentId: null,
    askDepth: null,
    createdAt: new Date(0),
    updatedAt: new Date(i * 1000),
    lastActivityAt: new Date(i * 1000),
    createdByEmail: null,
    origin: null,
    archivedAt: null,
  }));
}

type ThreadsBody = {
  threads: (Thread & { lastActivityAt?: string })[];
  total: number;
  nextCursor?: string | null;
};

describe("GET /threads — activity params", () => {
  it("without new params the body has no nextCursor and no lastActivityAt", async () => {
    const app = appWith(fakeThreadService(seedThreads(3)));
    const res = await app.request("/threads", { headers: H });
    const raw = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual([
      "limit",
      "offset",
      "threads",
      "total",
    ]);
    for (const t of raw.threads as Record<string, unknown>[]) {
      expect("lastActivityAt" in t).toBe(false);
    }
  });

  it("POST/GET/PATCH/DELETE /threads/:id omit lastActivityAt without new params", async () => {
    const app = appWith(fakeThreadService(seedThreads(1)));
    const json = { "Content-Type": "application/json", ...H };
    const created = await app.request("/threads", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ agentId: "a1" }),
    });
    expect(created.status).toBe(201);
    expect("lastActivityAt" in ((await created.json()) as object)).toBe(false);
    for (const [method, body] of [
      ["GET", undefined],
      ["PATCH", JSON.stringify({ title: "renamed" })],
      ["DELETE", undefined],
    ] as const) {
      const res = await app.request("/threads/t000", {
        method,
        headers: json,
        body,
      });
      expect(res.status).toBe(200);
      expect("lastActivityAt" in ((await res.json()) as object)).toBe(false);
    }
  });

  it("order=activity sorts newest activity first and cursor pages without repeats", async () => {
    const app = appWith(fakeThreadService(seedThreads(120)));
    const seen: string[] = [];
    let cursor: string | null | undefined;
    do {
      const qs = new URLSearchParams({ order: "activity", limit: "50" });
      if (cursor) qs.set("cursor", cursor);
      const res = await app.request(`/threads?${qs}`, { headers: H });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ThreadsBody;
      expect(body.threads[0]?.lastActivityAt).toBeDefined();
      seen.push(...body.threads.map((t) => t.id));
      cursor = body.nextCursor;
      if (!cursor) expect(body.nextCursor).toBeNull();
    } while (cursor);
    expect(seen.length).toBe(120);
    expect(new Set(seen).size).toBe(120);
    expect(seen[0]).toBe("t119");
    expect(seen[119]).toBe("t000");
  });

  it("q matches titles case-insensitively beyond the first page", async () => {
    const app = appWith(fakeThreadService(seedThreads(120)));
    const res = await app.request("/threads?q=DEPLOY", { headers: H });
    const body = (await res.json()) as ThreadsBody;
    expect(body.threads.map((t) => t.title)).toEqual(["Deploy notes"]);
  });

  it("activitySince filters older threads", async () => {
    const app = appWith(fakeThreadService(seedThreads(10)));
    const since = new Date(7000).toISOString();
    const res = await app.request(
      `/threads?order=activity&activitySince=${encodeURIComponent(since)}`,
      { headers: H },
    );
    const body = (await res.json()) as ThreadsBody;
    expect(body.threads.map((t) => t.id)).toEqual(["t009", "t008", "t007"]);
  });

  it("rejects bad order, bad activitySince, bad cursor and cursor without order", async () => {
    const app = appWith(fakeThreadService(seedThreads(2)));
    for (const qs of [
      "order=bogus",
      "activitySince=nope",
      "order=activity&cursor=%21%21",
      "cursor=abc",
    ]) {
      const res = await app.request(`/threads?${qs}`, { headers: H });
      expect(res.status).toBe(400);
    }
  });
});

describe("GET /threads/:id/messages — order and cursors", () => {
  async function seeded(n: number) {
    const ts = fakeThreadService();
    const ms = fakeMessageService();
    const thread = await ts.create({ agentId: "a1" });
    for (let i = 0; i < n; i++)
      await ms.create(thread.id, { role: "user", body: `m${i}` });
    return { app: appWith(ts, ms), id: thread.id };
  }

  type MsgBody = { messages: Message[]; nextCursor?: string | null };

  it("without new params the body has no nextCursor", async () => {
    const { app, id } = await seeded(3);
    const raw = (await (
      await app.request(`/threads/${id}/messages`, { headers: H })
    ).json()) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual([
      "limit",
      "messages",
      "offset",
      "total",
    ]);
  });

  it("order=desc returns newest first and before reaches the first message", async () => {
    const { app, id } = await seeded(130);
    const got: string[] = [];
    let cursor: string | null | undefined;
    do {
      const qs = new URLSearchParams({ order: "desc", limit: "50" });
      if (cursor) qs.set("before", cursor);
      const res = await app.request(`/threads/${id}/messages?${qs}`, {
        headers: H,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as MsgBody;
      got.push(...body.messages.map((m) => m.body));
      cursor = body.nextCursor;
    } while (cursor);
    expect(got.length).toBe(130);
    expect(got[0]).toBe("m129");
    expect(got[129]).toBe("m0");
  });

  it("after returns newer messages ascending", async () => {
    const { app, id } = await seeded(5);
    const first = (await (
      await app.request(`/threads/${id}/messages?order=asc&limit=2`, {
        headers: H,
      })
    ).json()) as MsgBody;
    const res = await app.request(
      `/threads/${id}/messages?after=${first.nextCursor}`,
      { headers: H },
    );
    const body = (await res.json()) as MsgBody;
    expect(body.messages.map((m) => m.body)).toEqual(["m2", "m3", "m4"]);
    expect(body.nextCursor).toBeNull();
  });

  it("rejects a bad order value", async () => {
    const { app, id } = await seeded(1);
    const res = await app.request(`/threads/${id}/messages?order=sideways`, {
      headers: H,
    });
    expect(res.status).toBe(400);
  });
});
