/**
 * admin/src/http-chat-client.unit.test.ts
 * Pure unit tests for the read-side helpers in http-chat-client.ts.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CHAT_MESSAGE_PAGE_SIZE,
  type ChatClient,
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
