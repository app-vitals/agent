/**
 * runtime/chat-poller-claim-next.unit.test.ts
 *
 * Unit tests for the chat poller's cross-thread claim path: the slot pool
 * (concurrent replies up to a cap), the fallback to the per-thread path
 * against a chat service without POST /threads/claim-next, and the progress
 * phase sent with each heartbeat. Timers are injected — no wall-clock waits.
 */

import { describe, expect, it, mock } from "bun:test";
import { wrapUntrusted } from "@app-vitals/agent-lib/untrusted-text";
import type { ProgressCallback, RunResult } from "./agent-run/types.ts";
import { createChatPoller } from "./chat-poller.ts";
import type {
  ChatServiceClient,
  ClaimNextResult,
  Message,
} from "./http-chat-service-client.ts";

// ─── Helpers ───────────────────────────────────────────────────────────────────

function makeMessage(threadId: string, id = `msg-${threadId}`): Message {
  return {
    id,
    threadId,
    role: "user",
    body: `question in ${threadId}`,
    claimedBy: "agent-1",
    claimedAt: new Date(),
    heartbeatAt: null,
    cancelRequestedAt: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    attachmentFilename: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeThread(id: string) {
  return {
    id,
    agentId: "agent-1",
    memberId: null,
    title: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

/** A claimNext double that hands out a fixed queue, then "empty". */
function queueClaimNext(threadIds: string[], kind: string | null = null) {
  const queue = [...threadIds];
  return mock(async (): Promise<ClaimNextResult> => {
    const threadId = queue.shift();
    if (threadId === undefined) return { status: "empty" };
    return {
      status: "claimed",
      message: makeMessage(threadId),
      thread: { id: threadId, kind },
    };
  });
}

function makeFakeClient(
  overrides: Partial<ChatServiceClient> = {},
): ChatServiceClient {
  return {
    listThreads: async () => ({ threads: [], total: 0, limit: 50, offset: 0 }),
    claimMessage: async () => null,
    heartbeat: async () => ({ cancelRequested: false }),
    replyToMessage: async (threadId) => ({
      userMessage: makeMessage(threadId),
      assistantMessage: makeMessage(threadId, "reply"),
    }),
    getAttachment: async () => null,
    ...overrides,
  };
}

/** Deterministic setInterval: callbacks fire only on tick(). */
function makeFakeInterval() {
  let nextId = 1;
  const active = new Map<number, { fn: () => void; ms: number }>();
  const setIntervalFn = ((fn: () => void, ms: number) => {
    const id = nextId++;
    active.set(id, { fn, ms });
    return id;
  }) as unknown as typeof setInterval;
  const clearIntervalFn = ((id: number) => {
    active.delete(id);
  }) as unknown as typeof clearInterval;
  /** Fire every interval registered with the given period. */
  const tick = (ms: number) => {
    for (const t of [...active.values()]) if (t.ms === ms) t.fn();
  };
  return { setIntervalFn, clearIntervalFn, tick };
}

/** Let queued promise callbacks run (no timers involved). */
async function flush(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** A runner whose runs stay pending until released, tracking concurrency. */
function makeControlledRunner() {
  const pending = new Map<
    string,
    { resolve: (r: RunResult) => void; onProgress?: ProgressCallback }
  >();
  let running = 0;
  let maxRunning = 0;
  const calls: { message: string; sessionKey?: string }[] = [];
  const runner = mock(
    (
      message: string,
      sessionKey?: string,
      onProgress?: ProgressCallback,
    ): Promise<RunResult> => {
      calls.push({ message, sessionKey });
      running++;
      maxRunning = Math.max(maxRunning, running);
      return new Promise<RunResult>((resolve) => {
        pending.set(sessionKey ?? "", {
          resolve: (r) => {
            running--;
            resolve(r);
          },
          onProgress,
        });
      });
    },
  );
  return {
    runner,
    calls,
    release(threadId: string, result: RunResult = { result: "done" }) {
      const p = pending.get(`chat:${threadId}`);
      if (!p) throw new Error(`no pending run for ${threadId}`);
      pending.delete(`chat:${threadId}`);
      p.resolve(result);
    },
    progress(threadId: string, phase: Parameters<ProgressCallback>[1]) {
      pending.get(`chat:${threadId}`)?.onProgress?.({}, phase);
    },
    running: () => running,
    maxRunning: () => maxRunning,
  };
}

const POLL_MS = 5_000;
const BEAT_MS = 3_000;

function startPoller(
  client: ChatServiceClient,
  runner: ReturnType<typeof makeControlledRunner>["runner"],
  maxConcurrentReplies?: number,
) {
  const fake = makeFakeInterval();
  const poller = createChatPoller({
    client,
    runner,
    intervalMs: POLL_MS,
    heartbeatIntervalMs: BEAT_MS,
    maxConcurrentReplies,
    setIntervalFn: fake.setIntervalFn,
    clearIntervalFn: fake.clearIntervalFn,
  });
  poller.start();
  return { poller, fake };
}

// ─── Slot pool ─────────────────────────────────────────────────────────────────

describe("chat poller claim-next: slot pool", () => {
  it("keeps claiming until the configured cap and never runs more than the cap", async () => {
    const claimNext = queueClaimNext(["a", "b", "c", "d", "e"]);
    const replyToMessage = mock(async (threadId: string) => ({
      userMessage: makeMessage(threadId),
      assistantMessage: makeMessage(threadId, "reply"),
    }));
    const client = makeFakeClient({ claimNext, replyToMessage });
    const ctl = makeControlledRunner();
    const { fake, poller } = startPoller(client, ctl.runner, 2);

    fake.tick(POLL_MS);
    await flush();
    expect(ctl.running()).toBe(2);
    expect(claimNext).toHaveBeenCalledTimes(2);

    // Pool full: a further poll claims nothing.
    fake.tick(POLL_MS);
    await flush();
    expect(claimNext).toHaveBeenCalledTimes(2);

    ctl.release("a");
    await flush();
    fake.tick(POLL_MS);
    await flush();
    expect(ctl.running()).toBe(2);
    expect(ctl.calls.map((c) => c.sessionKey)).toEqual([
      "chat:a",
      "chat:b",
      "chat:c",
    ]);
    expect(replyToMessage).toHaveBeenCalledTimes(1);

    ctl.release("b");
    ctl.release("c");
    await flush();
    fake.tick(POLL_MS);
    await flush();
    ctl.release("d");
    ctl.release("e");
    await flush();
    expect(ctl.maxRunning()).toBe(2);
    expect(replyToMessage).toHaveBeenCalledTimes(5);
    poller.stop();
  });

  it("defaults to 3 concurrent replies", async () => {
    const claimNext = queueClaimNext(["a", "b", "c", "d", "e"]);
    const client = makeFakeClient({ claimNext });
    const ctl = makeControlledRunner();
    const { fake, poller } = startPoller(client, ctl.runner);

    fake.tick(POLL_MS);
    await flush();
    expect(ctl.running()).toBe(3);
    poller.stop();
  });

  it("claims a message in another thread on the next poll while a reply is still running", async () => {
    const queue: string[] = ["a"];
    const claimNext = mock(async (): Promise<ClaimNextResult> => {
      const t = queue.shift();
      return t
        ? {
            status: "claimed",
            message: makeMessage(t),
            thread: { id: t, kind: null },
          }
        : { status: "empty" };
    });
    const client = makeFakeClient({ claimNext });
    const ctl = makeControlledRunner();
    const { fake, poller } = startPoller(client, ctl.runner);

    fake.tick(POLL_MS);
    await flush();
    expect(ctl.calls).toHaveLength(1);

    // A message arrives in thread B while A is still running.
    queue.push("b");
    fake.tick(POLL_MS);
    await flush();
    expect(ctl.calls.map((c) => c.sessionKey)).toEqual(["chat:a", "chat:b"]);
    expect(ctl.running()).toBe(2);
    poller.stop();
  });

  it("labels a message from an ask thread as untrusted, using the kind claimNext returns", async () => {
    const claimNext = queueClaimNext(["ask-1"], "ask");
    const client = makeFakeClient({ claimNext });
    const runner = mock(async (_message: string) => ({ result: "ok" }));
    const poller = createChatPoller({ client, runner });

    await poller.pollOnce();

    expect(runner.mock.calls[0]?.[0]).toBe(
      wrapUntrusted("peer-agent-ask", "question in ask-1"),
    );
  });

  it("pollOnce() waits for the replies it started", async () => {
    const claimNext = queueClaimNext(["a", "b"]);
    const replyToMessage = mock(async (threadId: string) => ({
      userMessage: makeMessage(threadId),
      assistantMessage: makeMessage(threadId, "reply"),
    }));
    const client = makeFakeClient({ claimNext, replyToMessage });
    const runner = mock(async () => ({ result: "ok" }));
    const listThreads = mock(client.listThreads);
    client.listThreads = listThreads;

    const poller = createChatPoller({ client, runner });
    await poller.pollOnce();

    expect(replyToMessage).toHaveBeenCalledTimes(2);
    // The new path never lists threads.
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("logs and survives a claimNext failure", async () => {
    const claimNext = mock(async (): Promise<ClaimNextResult> => {
      throw new Error("chat service down");
    });
    const client = makeFakeClient({ claimNext });
    const runner = mock(async () => ({ result: "ok" }));
    const poller = createChatPoller({ client, runner });

    await expect(poller.pollOnce()).resolves.toBeUndefined();
    expect(runner).not.toHaveBeenCalled();
  });
});

// ─── Fallback ──────────────────────────────────────────────────────────────────

describe("chat poller claim-next: fallback to the per-thread path", () => {
  it("answers through listThreads + claimMessage when claimNext reports unsupported (404)", async () => {
    const claimNext = mock(
      async (): Promise<ClaimNextResult> => ({ status: "unsupported" }),
    );
    const claimMessage = mock(async (threadId: string) =>
      threadId === "legacy" ? makeMessage("legacy") : null,
    );
    const replyToMessage = mock(async (threadId: string) => ({
      userMessage: makeMessage(threadId),
      assistantMessage: makeMessage(threadId, "reply"),
    }));
    const client = makeFakeClient({
      claimNext,
      claimMessage,
      replyToMessage,
      listThreads: async () => ({
        threads: [makeThread("legacy")],
        total: 1,
        limit: 50,
        offset: 0,
      }),
    });
    const runner = mock(async () => ({ result: "answer" }));
    const poller = createChatPoller({ client, runner });

    await poller.pollOnce();

    expect(claimNext).toHaveBeenCalledTimes(1);
    expect(claimMessage).toHaveBeenCalledWith("legacy");
    expect(replyToMessage).toHaveBeenCalledTimes(1);
    expect(replyToMessage.mock.calls[0]?.[0]).toBe("legacy");
  });

  it("caps the per-thread path at the configured concurrency and skips threads with a running reply", async () => {
    const threads = ["t1", "t2", "t3", "t4"].map(makeThread);
    const queued = new Set(["t1", "t2", "t3", "t4"]);
    const claimMessage = mock(async (threadId: string) => {
      if (!queued.has(threadId)) return null;
      queued.delete(threadId);
      return makeMessage(threadId);
    });
    const client = makeFakeClient({
      claimNext: async () => ({ status: "unsupported" }),
      claimMessage,
      listThreads: async () => ({
        threads,
        total: threads.length,
        limit: 50,
        offset: 0,
      }),
    });
    const ctl = makeControlledRunner();
    const { fake, poller } = startPoller(client, ctl.runner, 2);

    fake.tick(POLL_MS);
    await flush();
    expect(ctl.running()).toBe(2);

    // A message queued in t1 (still running) must not be claimed concurrently.
    queued.add("t1");
    fake.tick(POLL_MS);
    await flush();
    expect(claimMessage.mock.calls.filter((c) => c[0] === "t1")).toHaveLength(
      1,
    );
    expect(ctl.running()).toBe(2);

    ctl.release("t1");
    await flush();
    fake.tick(POLL_MS);
    await flush();
    expect(ctl.maxRunning()).toBe(2);
    expect(ctl.running()).toBe(2);
    poller.stop();
  });

  it("uses the per-thread path when the client has no claimNext at all", async () => {
    const claimMessage = mock(async () => makeMessage("old"));
    const client = makeFakeClient({
      claimMessage,
      listThreads: async () => ({
        threads: [makeThread("old")],
        total: 1,
        limit: 50,
        offset: 0,
      }),
    });
    const runner = mock(async () => ({ result: "ok" }));
    const poller = createChatPoller({ client, runner });

    await poller.pollOnce();
    expect(claimMessage).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledTimes(1);
  });
});

// ─── Progress phase ────────────────────────────────────────────────────────────

describe("chat poller claim-next: progress phase on heartbeat", () => {
  it("sends 'starting' until the runner reports progress, then the latest phase", async () => {
    const heartbeat = mock(
      async (_threadId: string, _messageId: string, _phase?: string) => ({
        cancelRequested: false,
      }),
    );
    const client = makeFakeClient({
      claimNext: queueClaimNext(["a"]),
      heartbeat,
    });
    const ctl = makeControlledRunner();
    const { fake, poller } = startPoller(client, ctl.runner);

    fake.tick(POLL_MS);
    await flush();
    fake.tick(BEAT_MS);
    ctl.progress("a", "reading");
    fake.tick(BEAT_MS);
    ctl.progress("a", "editing");
    ctl.progress("a", undefined); // a usage-only update keeps the last phase
    fake.tick(BEAT_MS);

    expect(heartbeat.mock.calls).toEqual([
      ["a", "msg-a", "starting"],
      ["a", "msg-a", "reading"],
      ["a", "msg-a", "editing"],
    ]);
    ctl.release("a");
    await flush();
    poller.stop();
  });
});

// ─── stop() ────────────────────────────────────────────────────────────────────

describe("chat poller: stop() halts an in-flight claim round", () => {
  it("claims nothing further on the claimNext path", async () => {
    const queue = queueClaimNext(["a", "b", "c"]);
    let poller: ReturnType<typeof createChatPoller> | undefined;
    const claimNext = mock(async (): Promise<ClaimNextResult> => {
      const result = await queue();
      // stop() lands while the first claim request is in flight.
      poller?.stop();
      return result;
    });
    const client = makeFakeClient({ claimNext });
    const runner = mock(async () => ({ result: "ok" }));
    poller = createChatPoller({ client, runner });

    await poller.pollOnce();

    expect(claimNext).toHaveBeenCalledTimes(1);
  });

  it("claims nothing further on the per-thread path", async () => {
    let poller: ReturnType<typeof createChatPoller> | undefined;
    const claimMessage = mock(async (threadId: string) =>
      makeMessage(threadId),
    );
    const client = makeFakeClient({
      // stop() lands while the thread list is in flight.
      listThreads: async () => {
        poller?.stop();
        return {
          threads: [makeThread("a"), makeThread("b")],
          total: 2,
          limit: 50,
          offset: 0,
        };
      },
      claimMessage,
    });
    const runner = mock(async () => ({ result: "ok" }));
    poller = createChatPoller({ client, runner });

    await poller.pollOnce();

    expect(claimMessage).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
  });

  it("claims again after start()", async () => {
    const claimNext = queueClaimNext(["a"]);
    const client = makeFakeClient({ claimNext });
    const runner = mock(async () => ({ result: "ok" }));
    const fake = makeFakeInterval();
    const poller = createChatPoller({
      client,
      runner,
      intervalMs: POLL_MS,
      setIntervalFn: fake.setIntervalFn,
      clearIntervalFn: fake.clearIntervalFn,
    });
    poller.stop();
    poller.start();

    fake.tick(POLL_MS);
    await flush();

    expect(claimNext).toHaveBeenCalled();
    expect(runner).toHaveBeenCalledTimes(1);
    poller.stop();
  });
});
