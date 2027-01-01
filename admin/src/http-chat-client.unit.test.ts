/**
 * admin/src/http-chat-client.unit.test.ts
 * Pure unit tests for the read-side helpers in http-chat-client.ts.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CHAT_MESSAGE_PAGE_SIZE,
  type ChatClient,
  ChatConflictError,
  type ChatMessage,
  filterSince,
  HttpChatClient,
  listMessagePage,
  MessageTooLongError,
  NoopChatClient,
  toPolledMessage,
} from "./http-chat-client.ts";

const cassette: Record<string, { status: number; body: unknown }> = JSON.parse(
  readFileSync(
    new URL("./fixtures/http-chat-client-cassette.json", import.meta.url)
      .pathname,
    "utf-8",
  ),
);

/** HttpChatClient over an injected fetchFn replaying one cassette entry. */
function cassetteClient(key: string) {
  const entry = cassette[key];
  if (!entry) throw new Error(`cassette key not found: ${key}`);
  const bodies: unknown[] = [];
  const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify(entry.body), {
      status: entry.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return {
    client: new HttpChatClient("https://chat.example.com", "admin-token", {
      fetchFn,
    }),
    bodies,
  };
}

function msg(id: string): ChatMessage {
  return {
    id,
    threadId: "t",
    role: "user",
    body: id,
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };
}

describe("filterSince (CFB-2.3 incremental ?since polling)", () => {
  const messages = [msg("a"), msg("b"), msg("c"), msg("d")];

  test("returns only messages after the given id", () => {
    expect(filterSince(messages, "b").map((m) => m.id)).toEqual(["c", "d"]);
  });

  test("returns empty when since is the last message", () => {
    expect(filterSince(messages, "d")).toEqual([]);
  });

  test("returns the full list when the since id is not found (re-sync)", () => {
    expect(filterSince(messages, "zzz").map((m) => m.id)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  test("returns everything after the first when since is the first id", () => {
    expect(filterSince(messages, "a").map((m) => m.id)).toEqual([
      "b",
      "c",
      "d",
    ]);
  });
});

describe("filterSince over a newest-first list", () => {
  const newestFirst = [msg("d"), msg("c"), msg("b"), msg("a")];

  test("returns only the messages newer than the given id", () => {
    expect(filterSince(newestFirst, "b", "desc").map((m) => m.id)).toEqual([
      "d",
      "c",
    ]);
  });

  test("returns the full list when the since id is not loaded (re-sync)", () => {
    expect(filterSince(newestFirst, "zzz", "desc")).toHaveLength(4);
  });
});

describe("listMessagePage", () => {
  function clientReturning(
    result: Awaited<ReturnType<ChatClient["listMessages"]>>,
    calls: unknown[],
  ): ChatClient {
    const base = new NoopChatClient();
    base.listMessages = async (_threadId, opts) => {
      calls.push(opts);
      return result;
    };
    return base;
  }

  test("asks for the newest page and returns it oldest first with the older cursor", async () => {
    const calls: unknown[] = [];
    const client = clientReturning(
      {
        messages: [msg("c"), msg("b")],
        total: 3,
        limit: 2,
        offset: 0,
        nextCursor: "cur-b",
      },
      calls,
    );
    const page = await listMessagePage(client, "t", { limit: 2 });
    expect(calls).toEqual([{ order: "desc", limit: 2 }]);
    expect(page.messages.map((m) => m.id)).toEqual(["b", "c"]);
    expect(page.olderCursor).toBe("cur-b");
  });

  test("passes the before cursor and reports the first page as exhausted", async () => {
    const calls: unknown[] = [];
    const client = clientReturning(
      {
        messages: [msg("a")],
        total: 3,
        limit: 50,
        offset: 0,
        nextCursor: null,
      },
      calls,
    );
    const page = await listMessagePage(client, "t", { before: "cur-b" });
    expect(calls).toEqual([
      { order: "desc", limit: CHAT_MESSAGE_PAGE_SIZE, before: "cur-b" },
    ]);
    expect(page.olderCursor).toBeNull();
  });

  test("a service without keyset paging keeps its oldest-first list as-is", async () => {
    const client = clientReturning(
      { messages: [msg("a"), msg("b")], total: 2, limit: 50, offset: 0 },
      [],
    );
    const page = await listMessagePage(client, "t");
    expect(page.messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(page.olderCursor).toBeNull();
  });
});

describe("HttpChatClient.createThread ask fields (COS-31.1)", () => {
  test("sends kind, askFromAgentId and askDepth when given", async () => {
    const { client, bodies } = cassetteClient("createThread_ask_success");
    const thread = await client.createThread("agent-123", {
      title: "ask from agent-456 - 2026-01-03T00:00:00.000Z",
      kind: "ask",
      askFromAgentId: "agent-456",
      askDepth: 1,
    });
    expect(bodies).toEqual([
      {
        agentId: "agent-123",
        title: "ask from agent-456 - 2026-01-03T00:00:00.000Z",
        kind: "ask",
        askFromAgentId: "agent-456",
        askDepth: 1,
      },
    ]);
    expect(thread).toMatchObject({
      id: "thread_ask",
      kind: "ask",
      askFromAgentId: "agent-456",
      askDepth: 1,
    });
  });

  test("omits the ask fields when not given", async () => {
    const { client, bodies } = cassetteClient("createThread_minimal_success");
    await client.createThread("agent-123", { title: "t" });
    expect(bodies).toEqual([{ agentId: "agent-123", title: "t" }]);
  });
});

describe("HttpChatClient authorship fields", () => {
  test("createMessage sends author and origin when given", async () => {
    const { client, bodies } = cassetteClient("createMessage_success");
    await client.createMessage("t1", "user", "hi", undefined, {
      authorEmail: "sam@example.com",
      authorName: "Sam",
      origin: "console",
    });
    expect(bodies).toEqual([
      {
        role: "user",
        body: "hi",
        authorEmail: "sam@example.com",
        authorName: "Sam",
        origin: "console",
      },
    ]);
  });

  test("createMessage omits authorship when not given", async () => {
    const { client, bodies } = cassetteClient("createMessage_success");
    await client.createMessage("t1", "user", "hi");
    expect(bodies).toEqual([{ role: "user", body: "hi" }]);
  });

  test("createThread sends creator and origin when given", async () => {
    const { client, bodies } = cassetteClient("createThread_minimal_success");
    await client.createThread("agent-123", {
      title: "t",
      createdByEmail: "sam@example.com",
      origin: "console",
    });
    expect(bodies).toEqual([
      {
        agentId: "agent-123",
        title: "t",
        createdByEmail: "sam@example.com",
        origin: "console",
      },
    ]);
  });
});

describe("toPolledMessage", () => {
  test("carries authorship and the reply link", () => {
    const polled = toPolledMessage(
      {
        ...msg("m1"),
        authorEmail: "sam@example.com",
        authorName: "Sam",
        origin: "mcp",
        inReplyToMessageId: "u1",
      },
      { bubbleHtml: "<div></div>" },
    );
    expect(polled).toMatchObject({
      authorEmail: "sam@example.com",
      authorName: "Sam",
      origin: "mcp",
      inReplyToMessageId: "u1",
      bubbleHtml: "<div></div>",
    });
  });

  test("never passes through unlisted upstream fields", () => {
    const polled = toPolledMessage(
      { ...msg("m1"), attachmentBytes: [1, 2] } as ChatMessage,
      {},
    );
    expect("attachmentBytes" in polled).toBe(false);
  });
});

describe("HttpChatClient list query parameters", () => {
  function urlCapturingClient() {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({ threads: [], messages: [], total: 0 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    return {
      urls,
      client: new HttpChatClient("https://chat.example.com", "admin-token", {
        fetchFn,
      }),
    };
  }

  test("listThreads forwards order, q, activitySince and cursor", async () => {
    const { client, urls } = urlCapturingClient();
    await client.listThreads("a1", {
      order: "activity",
      q: "deploy",
      activitySince: "2026-01-01T00:00:00.000Z",
      cursor: "abc",
    });
    const url = new URL(urls[0] as string);
    expect(url.searchParams.get("order")).toBe("activity");
    expect(url.searchParams.get("q")).toBe("deploy");
    expect(url.searchParams.get("activitySince")).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(url.searchParams.get("cursor")).toBe("abc");
  });

  test("listThreads forwards archived", async () => {
    const { client, urls } = urlCapturingClient();
    await client.listThreads("a1", { archived: "only" });
    const url = new URL(urls[0] as string);
    expect(url.searchParams.get("archived")).toBe("only");
  });

  test("listThreads with no options sends no new parameters", async () => {
    const { client, urls } = urlCapturingClient();
    await client.listThreads();
    expect(urls[0]).toBe("https://chat.example.com/threads");
  });

  test("listMessages forwards order, before and after", async () => {
    const { client, urls } = urlCapturingClient();
    await client.listMessages("t1", { order: "desc", before: "b", after: "a" });
    const url = new URL(urls[0] as string);
    expect(url.searchParams.get("order")).toBe("desc");
    expect(url.searchParams.get("before")).toBe("b");
    expect(url.searchParams.get("after")).toBe("a");
  });
});

describe("HttpChatClient createMessage 413", () => {
  const clientFor = (res: () => Response) =>
    new HttpChatClient("https://chat.example.com", "admin-token", {
      fetchFn: (async () => res()) as unknown as typeof fetch,
    });

  test("throws MessageTooLongError carrying the service message", async () => {
    const client = clientFor(
      () =>
        new Response(JSON.stringify({ error: "too long" }), { status: 413 }),
    );
    const err = await client.createMessage("t1", "user", "x").catch((e) => e);
    expect(err).toBeInstanceOf(MessageTooLongError);
    expect((err as Error).message).toBe("too long");
  });

  test("falls back to a default message on a non-JSON 413", async () => {
    const client = clientFor(() => new Response("nope", { status: 413 }));
    const err = await client.createMessage("t1", "user", "x").catch((e) => e);
    expect(err).toBeInstanceOf(MessageTooLongError);
    expect((err as Error).message).toBe("Message is too long to send.");
  });
});

describe("HttpChatClient chat API calls", () => {
  interface Call {
    url: string;
    method: string;
    body: unknown;
  }
  const recording = (res: () => Response) => {
    const calls: Call[] = [];
    const client = new HttpChatClient("https://chat.example.com", "tok", {
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return res();
      }) as typeof fetch,
    });
    return { client, calls };
  };
  const json =
    (body: unknown, status = 200) =>
    () =>
      new Response(JSON.stringify(body), { status });

  test("cancelMessage posts to the cancel route and returns the message", async () => {
    const { client, calls } = recording(json(msg("m1")));
    const m = await client.cancelMessage("t1", "m1");
    expect(m?.id).toBe("m1");
    expect(calls[0]).toMatchObject({
      url: "https://chat.example.com/threads/t1/messages/m1/cancel",
      method: "POST",
    });
  });

  test("cancelMessage and getMessage return null on 404", async () => {
    const { client } = recording(json({ error: "nope" }, 404));
    expect(await client.cancelMessage("t1", "m1")).toBeNull();
    expect(await client.getMessage("t1", "m1")).toBeNull();
  });

  test("sendUserMessage reports a replay (200) and a fresh send (201)", async () => {
    const fresh = recording(json(msg("m1"), 201));
    expect(
      (await fresh.client.sendUserMessage({ threadId: "t1", body: "hi" }))
        .replayed,
    ).toBe(false);
    const again = recording(json(msg("m1"), 200));
    const r = await again.client.sendUserMessage({
      threadId: "t1",
      body: "hi",
      clientRequestId: "req-1",
      authorship: { authorEmail: "sam@example.com", origin: "mcp" },
    });
    expect(r.replayed).toBe(true);
    expect(again.calls[0]?.body).toEqual({
      role: "user",
      body: "hi",
      authorEmail: "sam@example.com",
      origin: "mcp",
      clientRequestId: "req-1",
    });
  });

  test("sendUserMessage sends clientRequestId and maps 409 to ChatConflictError", async () => {
    const { client, calls } = recording(json({ error: "used" }, 409));
    const err = await client
      .sendUserMessage({ threadId: "t1", body: "hi", clientRequestId: "req-1" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ChatConflictError);
    expect(
      (calls[0]?.body as { clientRequestId?: string } | undefined)
        ?.clientRequestId,
    ).toBe("req-1");
  });

  test("startThreadAndSend posts one call with authorship, id and file", async () => {
    const { client, calls } = recording(
      json({ thread: { id: "t1" }, message: { id: "m1" } }, 201),
    );
    const r = await client.startThreadAndSend({
      agentId: "a1",
      title: "Subject",
      body: "hi",
      clientRequestId: "req-1",
      authorship: { authorEmail: "sam@example.com", origin: "mcp" },
      attachment: {
        filename: "n.md",
        size: 2,
        bytes: new Uint8Array([104, 105]),
      },
    });
    expect(r.message.id).toBe("m1");
    expect(calls[0]?.url).toBe(
      "https://chat.example.com/threads/start-and-send",
    );
    expect(calls[0]?.body).toEqual({
      agentId: "a1",
      body: "hi",
      title: "Subject",
      clientRequestId: "req-1",
      authorEmail: "sam@example.com",
      origin: "mcp",
      attachmentBytes: "aGk=",
      attachmentFilename: "n.md",
      attachmentSize: 2,
    });
  });

  test("startThreadAndSend maps 413 to MessageTooLongError", async () => {
    const { client } = recording(json({ error: "file too big" }, 413));
    const err = await client
      .startThreadAndSend({ agentId: "a1", body: "x" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(MessageTooLongError);
    expect((err as Error).message).toBe("file too big");
  });

  test("listAuthorSendTimes queries the route and returns null when it is missing", async () => {
    const ok = recording(json({ sentAt: ["2026-01-01T00:00:00.000Z"] }));
    const since = new Date("2026-01-01T00:00:00.000Z");
    expect(
      await ok.client.listAuthorSendTimes("sam@example.com", since, 30),
    ).toEqual(["2026-01-01T00:00:00.000Z"]);
    const url = new URL(ok.calls[0]?.url ?? "");
    expect(url.pathname).toBe("/threads/author-sends");
    expect(url.searchParams.get("authorEmail")).toBe("sam@example.com");
    expect(url.searchParams.get("limit")).toBe("30");
    const old = recording(json({ error: "thread not found" }, 404));
    expect(
      await old.client.listAuthorSendTimes("sam@example.com", since, 30),
    ).toBeNull();
  });

  test("listMessagesAfter pages ascending after the message's keyset cursor", async () => {
    const { client, calls } = recording(
      json({ messages: [msg("m2")], total: 2, limit: 5, offset: 0 }),
    );
    const out = await client.listMessagesAfter("t1", msg("m1"), 5);
    expect(out.map((m) => m.id)).toEqual(["m2"]);
    const url = new URL(calls[0]?.url ?? "");
    expect(url.searchParams.get("order")).toBe("asc");
    const cursor = JSON.parse(
      Buffer.from(url.searchParams.get("after") ?? "", "base64url").toString(),
    );
    expect(cursor).toEqual({ t: "2024-01-01T00:00:00.000Z", id: "m1" });
  });
});

describe("request path segments taken from input", () => {
  const BASE = "https://chat.example.com";
  const HOSTILE = "../../other?x=1#frag";
  const ENC = encodeURIComponent(HOSTILE);

  function recorder() {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("{}", {
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    return {
      client: new HttpChatClient(BASE, "admin-token", { fetchFn }),
      urls,
    };
  }

  type Call = (c: HttpChatClient, t: string, m: string) => Promise<unknown>;

  const threadCalls: [string, Call, (t: string) => string][] = [
    ["getThread", (c, t) => c.getThread(t), (t) => `/threads/${t}`],
    ["updateThread", (c, t) => c.updateThread(t, {}), (t) => `/threads/${t}`],
    ["deleteThread", (c, t) => c.deleteThread(t), (t) => `/threads/${t}`],
    [
      "listMessages",
      (c, t) => c.listMessages(t),
      (t) => `/threads/${t}/messages`,
    ],
    [
      "createMessage",
      (c, t) => c.createMessage(t, "user", "hi"),
      (t) => `/threads/${t}/messages`,
    ],
    [
      "sendUserMessage",
      (c, t) => c.sendUserMessage({ threadId: t, body: "hi" }),
      (t) => `/threads/${t}/messages`,
    ],
    [
      "listMessagesAfter",
      (c, t) => c.listMessagesAfter(t, msg("m1"), 5),
      (t) => `/threads/${t}/messages`,
    ],
    [
      "getThreadStats",
      (c, t) => c.getThreadStats(t),
      (t) => `/threads/${t}/stats`,
    ],
  ];

  const messageCalls: [string, Call, string][] = [
    ["getMessage", (c, t, m) => c.getMessage(t, m), ""],
    ["cancelMessage", (c, t, m) => c.cancelMessage(t, m), "/cancel"],
    ["getAttachment", (c, t, m) => c.getAttachment(t, m), "/attachment"],
  ];

  for (const [name, call, path] of threadCalls) {
    test(`${name} encodes the thread id`, async () => {
      const { client, urls } = recorder();
      await call(client, HOSTILE, "m1");
      expect(urls).toHaveLength(1);
      const url = new URL(urls[0] ?? "");
      expect(url.pathname).toBe(path(ENC));
      expect(url.hash).toBe("");
    });

    test(`${name} refuses a dot or empty thread id without a request`, async () => {
      const { client, urls } = recorder();
      for (const bad of [".", "..", ""]) {
        await expect(call(client, bad, "m1")).rejects.toThrow(
          "invalid chat id",
        );
      }
      expect(urls).toEqual([]);
    });
  }

  for (const [name, call, suffix] of messageCalls) {
    test(`${name} encodes the thread and message ids`, async () => {
      const { client, urls } = recorder();
      await call(client, HOSTILE, HOSTILE);
      expect(urls).toHaveLength(1);
      expect(new URL(urls[0] ?? "").pathname).toBe(
        `/threads/${ENC}/messages/${ENC}${suffix}`,
      );
    });

    test(`${name} answers not found for a dot or empty id without a request`, async () => {
      const { client, urls } = recorder();
      for (const bad of [".", "..", ""]) {
        expect(await call(client, bad, "m1")).toBeNull();
        expect(await call(client, "t1", bad)).toBeNull();
      }
      expect(urls).toEqual([]);
    });
  }
});
