/**
 * Adapter contract suite: the shared runner behaviors every RuntimeAdapter
 * must exhibit when driven by the runtime-neutral supervisor. One set of
 * assertions runs against each adapter (Claude, Codex) through a case table
 * of per-adapter fixture lines, with fake spawners. A divergence in one
 * adapter (e.g. its transient-error rule) fails that adapter's block only.
 */
import "./test-support/test-env.ts";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import { createRunSupervisor } from "./agent-run/supervisor.ts";
import {
  RunAbortedError,
  RunError,
  type RunResult,
  RunTimeoutError,
  type RuntimeAdapter,
} from "./agent-run/types.ts";
import { claudeAdapter } from "./claude-adapter.ts";
import { createCodexAdapter } from "./codex.ts";
import {
  topLevelForbidden as codexPermanentError,
  topLevelPermanent as codexLoginRejected,
  turnFailedTransient as codexTransientError,
} from "./fixtures/codex-json/errors.ts";
import { lines as claudeCleanLines } from "./fixtures/stream-json/clean-multi-turn.ts";

/** A real recorded Codex turn (`scripts/codex-smoke.ts`). */
const codexCleanLines: string[] = readFileSync(
  join(import.meta.dir, "fixtures/codex-json/real/text-turn.jsonl"),
  "utf8",
)
  .split("\n")
  .filter(Boolean);

// ─── Per-adapter case table ───────────────────────────────────────────────────

interface AdapterCase {
  name: string;
  makeAdapter: () => RuntimeAdapter;
  /** A complete successful stream and what it must yield. */
  successLines: string[];
  successSessionId: string;
  successResult: string;
  /** Session id announced, then one turn that reports token usage; no result. */
  partialLines: (sessionId: string) => string[];
  /** partialLines followed by a failure the adapter treats as transient. */
  transientFailureLines: (sessionId: string) => string[];
  /** partialLines followed by a failure the adapter treats as permanent. */
  permanentFailureLines: (sessionId: string) => string[];
  /** partialLines followed by a rejected login (401). */
  loginRejectedLines: (sessionId: string) => string[];
}

const claudeResultError = (
  sessionId: string,
  text: string,
  apiErrorStatus?: number,
): string =>
  JSON.stringify({
    type: "result",
    subtype: "error",
    is_error: true,
    result: text,
    api_error_status: apiErrorStatus,
    session_id: sessionId,
  });

const claudePartial = (sessionId: string): string[] => [
  JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "claude-sonnet-4-6",
  }),
  JSON.stringify({
    type: "assistant",
    message: {
      id: "msg_partial",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "working" }],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 10,
        cache_creation_input_tokens: 5,
      },
    },
    session_id: sessionId,
  }),
];

const codexPartial = (sessionId: string): string[] => [
  JSON.stringify({ type: "thread.started", thread_id: sessionId }),
  JSON.stringify({ type: "turn.started" }),
  JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 40 },
  }),
];

const CASES: AdapterCase[] = [
  {
    name: "claude",
    makeAdapter: () => claudeAdapter,
    successLines: claudeCleanLines,
    successSessionId: "sess-clean-multi",
    successResult: "Final answer",
    partialLines: claudePartial,
    transientFailureLines: (id) => [
      ...claudePartial(id),
      claudeResultError(
        id,
        "API Error: Connection lost mid-response. The response above may be incomplete.",
      ),
    ],
    permanentFailureLines: (id) => [
      ...claudePartial(id),
      claudeResultError(id, "Something failed"),
    ],
    loginRejectedLines: (id) => [
      ...claudePartial(id),
      claudeResultError(id, "Invalid API key", 401),
    ],
  },
  {
    name: "codex",
    makeAdapter: () => createCodexAdapter(),
    successLines: codexCleanLines,
    successSessionId: JSON.parse(codexCleanLines[0] ?? "{}").thread_id,
    successResult: "ok",
    partialLines: codexPartial,
    transientFailureLines: (id) => [...codexPartial(id), codexTransientError],
    permanentFailureLines: (id) => [...codexPartial(id), codexPermanentError],
    loginRejectedLines: (id) => [...codexPartial(id), codexLoginRejected],
  },
];

// ─── Fake spawner ─────────────────────────────────────────────────────────────

/** What one spawned attempt does. */
interface Script {
  lines: string[];
  exitCode?: number;
  /** Keep stdout open after the lines until the process is killed (exit 143). */
  hang?: boolean;
  /** Hold all output back until this resolves. */
  gate?: Promise<void>;
}

interface FakeSpawner {
  spawner: typeof Bun.spawn;
  /** argv (after the binary) of every spawned attempt, in order. */
  argvs: string[][];
}

function fakeSpawner(scripts: Script[]): FakeSpawner {
  const argvs: string[][] = [];
  const enc = new TextEncoder();
  const spawner = ((cmd: string[]) => {
    const script = scripts[argvs.length];
    // Record before throwing so an unexpected extra spawn (a wrong retry) is
    // visible in argvs even when the supervisor swallows the throw.
    argvs.push(cmd.slice(1));
    if (!script) throw new Error(`unexpected spawn #${argvs.length}`);
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      resolveExited = r;
    });
    let closeStdout!: () => void;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        closeStdout = () => {
          if (closed) return;
          closed = true;
          controller.close();
        };
        (async () => {
          await script.gate;
          for (const line of script.lines) {
            if (closed) return;
            controller.enqueue(enc.encode(`${line}\n`));
          }
          if (!script.hang) {
            closeStdout();
            resolveExited(script.exitCode ?? 0);
          }
        })();
      },
    });
    return {
      stdout,
      stderr: new ReadableStream<Uint8Array>({
        start(c) {
          c.close();
        },
      }),
      stdin: { write: () => 0, end: () => 0 },
      exited,
      kill: () => {
        closeStdout();
        resolveExited(143);
      },
    };
  }) as unknown as typeof Bun.spawn;
  return { spawner, argvs };
}

// ─── Harness ──────────────────────────────────────────────────────────────────

interface HarnessOptions {
  initialSessions?: Record<string, string>;
  timeoutMs?: number;
  idleTimeoutMs?: number;
}

function harness(c: AdapterCase, scripts: Script[], opts: HarnessOptions = {}) {
  const store = new Map(Object.entries(opts.initialSessions ?? {}));
  const writes: Array<[string, string]> = [];
  const messages: string[] = [];
  const sentry: ErrorCapturingClient = {
    captureException: () => {},
    captureMessage: (m: string) => {
      messages.push(m);
    },
  };
  const adapter = c.makeAdapter();
  const spawn = fakeSpawner(scripts);
  const run = createRunSupervisor({
    adapter,
    spawner: spawn.spawner,
    sessions: {
      get: (k) => store.get(k),
      set: (k, id) => {
        writes.push([k, id]);
        store.set(k, id);
      },
    },
    workspace: process.cwd(),
    sentryClient: sentry,
    timeoutMs: opts.timeoutMs ?? 5000,
    idleTimeoutMs: opts.idleTimeoutMs ?? 5000,
    resolveArgsConfig: () => ({ model: "test-model", allowedTools: [] }),
  });
  const isResume = (argv: string[]) => adapter.isResumeArgs(argv);
  return { run, adapter, store, writes, messages, isResume, ...spawn };
}

async function rejection(p: Promise<RunResult>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error("expected the run to reject");
    },
    (e: unknown) => e,
  );
}

const sumUsage = (m: Record<string, { inputTokens: number }> | undefined) =>
  Object.values(m ?? {}).reduce((n, e) => n + e.inputTokens, 0);

// ─── The contract ─────────────────────────────────────────────────────────────

describe.each(CASES)("adapter contract: $name", (c) => {
  test("new turn: spawns once fresh, returns the result and persists the session", async () => {
    const h = harness(c, [{ lines: c.successLines }]);
    const out = await h.run("hi", "k1");
    expect(h.argvs).toHaveLength(1);
    expect(h.isResume(h.argvs[0] ?? [])).toBe(false);
    expect(out.result).toBe(c.successResult);
    expect(out.sessionId).toBe(c.successSessionId);
    expect(out.recoveredFromError).toBeUndefined();
    expect(h.store.get("k1")).toBe(c.successSessionId);
    // Early init-line write plus the settle-time _saveSession write.
    expect(h.writes).toEqual([
      ["k1", c.successSessionId],
      ["k1", c.successSessionId],
    ]);
  });

  test("resume: a stored session id is resumed", async () => {
    const h = harness(c, [{ lines: c.successLines }], {
      initialSessions: { k1: "stored-session-1" },
    });
    const out = await h.run("hi", "k1");
    expect(h.argvs).toHaveLength(1);
    expect(h.isResume(h.argvs[0] ?? [])).toBe(true);
    expect(h.argvs[0]).toContain("stored-session-1");
    expect(out.recoveredFromError).toBeUndefined();
  });

  test("resume retry: a failed resume is retried once and marked recovered", async () => {
    const h = harness(
      c,
      [
        { lines: c.permanentFailureLines("stored-session-1"), exitCode: 1 },
        { lines: c.successLines },
      ],
      { initialSessions: { k1: "stored-session-1" } },
    );
    const out = await h.run("hi", "k1");
    expect(h.argvs).toHaveLength(2);
    expect(h.isResume(h.argvs[1] ?? [])).toBe(true);
    expect(h.argvs[1]).toContain("stored-session-1");
    expect(out.recoveredFromError).toBe(true);
    expect(out.result).toBe(c.successResult);
  });

  test("resume retry happens once: a second failure rethrows the original error", async () => {
    const h = harness(
      c,
      [
        { lines: c.permanentFailureLines("stored-session-1"), exitCode: 1 },
        { lines: c.permanentFailureLines("stored-session-1"), exitCode: 1 },
        { lines: c.successLines },
      ],
      { initialSessions: { k1: "stored-session-1" } },
    );
    const err = await rejection(h.run("hi", "k1"));
    expect(err).toBeInstanceOf(RunError);
    expect(h.argvs).toHaveLength(2);
  });

  test("transient error: re-run once from scratch (not resumed), not stacked with the resume retry", async () => {
    const h = harness(c, [
      { lines: c.transientFailureLines("sess-t"), exitCode: 1 },
      { lines: c.successLines },
    ]);
    const out = await h.run("hi", "k1");
    expect(h.argvs).toHaveLength(2);
    expect(h.isResume(h.argvs[1] ?? [])).toBe(false);
    expect(out.recoveredFromError).toBeUndefined();
    expect(out.result).toBe(c.successResult);
    expect(h.messages).toHaveLength(1);
  });

  test("transient error: a second transient failure is not retried again", async () => {
    const h = harness(c, [
      { lines: c.transientFailureLines("sess-t"), exitCode: 1 },
      { lines: c.transientFailureLines("sess-t"), exitCode: 1 },
      { lines: c.successLines },
    ]);
    const err = await rejection(h.run("hi", "k1"));
    expect(err).toBeInstanceOf(RunError);
    expect(h.argvs).toHaveLength(2);
  });

  test("a permanent error on a fresh run is retried by resuming the captured session", async () => {
    const h = harness(c, [
      { lines: c.permanentFailureLines("sess-p"), exitCode: 1 },
      { lines: c.successLines },
    ]);
    const out = await h.run("hi", "k1");
    expect(h.argvs).toHaveLength(2);
    expect(h.isResume(h.argvs[1] ?? [])).toBe(true);
    expect(h.argvs[1]).toContain("sess-p");
    expect(out.recoveredFromError).toBe(true);
    expect(h.messages).toHaveLength(0);
  });

  test("a rejected login (401) is never retried, and its session stays resumable", async () => {
    const h = harness(c, [
      { lines: c.loginRejectedLines("sess-401"), exitCode: 1 },
    ]);
    const err = await rejection(h.run("hi", "k1"));
    expect((err as RunError).apiErrorStatus).toBe(401);
    expect(h.argvs).toHaveLength(1);
    expect(h.messages).toHaveLength(0);
    expect(h.store.get("k1")).toBe("sess-401");
  });

  test("idle timeout: kills a silent run, carries the session id, is never retried", async () => {
    const h = harness(c, [{ lines: c.partialLines("sess-i"), hang: true }], {
      idleTimeoutMs: 40,
      timeoutMs: 5000,
    });
    const err = await rejection(h.run("hi", "k1"));
    expect(err).toBeInstanceOf(RunTimeoutError);
    expect((err as RunTimeoutError).reason).toBe("idle");
    expect((err as RunTimeoutError).timeoutMs).toBe(40);
    expect((err as RunTimeoutError).sessionId).toBe("sess-i");
    expect(h.argvs).toHaveLength(1);
    expect(h.store.get("k1")).toBe("sess-i");
  });

  test("ceiling timeout: fires despite activity headroom, is retried once", async () => {
    const h = harness(
      c,
      [
        { lines: c.partialLines("sess-c"), hang: true },
        { lines: c.partialLines("sess-c"), hang: true },
        { lines: c.successLines },
      ],
      { idleTimeoutMs: 5000, timeoutMs: 40 },
    );
    const err = await rejection(h.run("hi", "k1"));
    expect(err).toBeInstanceOf(RunTimeoutError);
    expect((err as RunTimeoutError).reason).toBe("ceiling");
    expect((err as RunTimeoutError).timeoutMs).toBe(40);
    expect(h.argvs).toHaveLength(2);
    expect(h.isResume(h.argvs[1] ?? [])).toBe(true);
    expect(h.argvs[1]).toContain("sess-c");
  });

  test("abort: kills the run, is never retried and keeps the session resumable", async () => {
    const ac = new AbortController();
    const h = harness(c, [{ lines: c.partialLines("sess-a"), hang: true }]);
    const p = h.run("hi", "k1", undefined, ac.signal);
    setTimeout(() => ac.abort(), 30);
    const err = await rejection(p);
    expect(err).toBeInstanceOf(RunAbortedError);
    expect((err as RunAbortedError).sessionId).toBe("sess-a");
    expect(h.argvs).toHaveLength(1);
    expect(h.store.get("k1")).toBe("sess-a");
  });

  test("abort: an already-aborted signal still never retries", async () => {
    const ac = new AbortController();
    ac.abort();
    const h = harness(c, [{ lines: c.partialLines("sess-a"), hang: true }]);
    const err = await rejection(h.run("hi", "k1", undefined, ac.signal));
    expect(err).toBeInstanceOf(RunAbortedError);
    expect(h.argvs).toHaveLength(1);
  });

  test("session persistence on error: a failed first run leaves its session resumable", async () => {
    const h = harness(c, [
      { lines: c.permanentFailureLines("sess-e"), exitCode: 1 },
      { lines: c.permanentFailureLines("sess-e"), exitCode: 1 },
    ]);
    await rejection(h.run("hi", "k1"));
    expect(h.store.get("k1")).toBe("sess-e");
    // Two attempts, each: early init-line write plus settle-time error write.
    expect(h.writes).toHaveLength(4);
  });

  test("session persistence: the early session id is written before the run settles", async () => {
    const h = harness(c, [{ lines: c.partialLines("sess-early"), hang: true }]);
    const ac = new AbortController();
    const p = h.run("hi", "k1", undefined, ac.signal);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.store.get("k1")).toBe("sess-early");
    ac.abort();
    await rejection(p);
  });

  test("no session key: nothing is persisted", async () => {
    const h = harness(c, [{ lines: c.successLines }]);
    const out = await h.run("hi");
    expect(out.sessionId).toBe(c.successSessionId);
    expect(h.writes).toHaveLength(0);
  });

  test("serialization: same session key runs one at a time, different keys overlap", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = harness(c, [
      { lines: c.successLines, gate },
      { lines: c.successLines },
      { lines: c.successLines },
    ]);
    const first = h.run("one", "same");
    const second = h.run("two", "same");
    const other = h.run("three", "different");
    await other;
    await new Promise((r) => setTimeout(r, 30));
    // first (gated) and other have spawned; second waits behind first
    expect(h.argvs).toHaveLength(2);
    release();
    await Promise.all([first, second]);
    expect(h.argvs).toHaveLength(3);
  });

  test("partial usage on error: a failed run carries the usage seen so far", async () => {
    const h = harness(c, [
      { lines: c.permanentFailureLines("sess-u"), exitCode: 1 },
      { lines: c.permanentFailureLines("sess-u"), exitCode: 1 },
    ]);
    const err = (await rejection(h.run("hi", "k1"))) as RunError;
    expect(err).toBeInstanceOf(RunError);
    expect(sumUsage(err.modelUsage)).toBeGreaterThan(0);
  });

  test("partial usage on timeout: the timeout error carries the usage seen so far", async () => {
    const h = harness(c, [{ lines: c.partialLines("sess-u"), hang: true }], {
      idleTimeoutMs: 40,
    });
    const err = (await rejection(h.run("hi", "k1"))) as RunTimeoutError;
    expect(err).toBeInstanceOf(RunTimeoutError);
    expect(sumUsage(err.partialModelUsage)).toBeGreaterThan(0);
  });
});

describe("adapter contract: formatInvocation", () => {
  for (const c of [
    { name: "claude", adapter: claudeAdapter, expected: "/a:b run" },
    { name: "codex", adapter: createCodexAdapter(), expected: "$a:b run" },
  ]) {
    test(`${c.name}: formatInvocation is applied to the argv prompt`, () => {
      const fmt = c.adapter.formatInvocation;
      expect(fmt).toBeDefined();
      expect(fmt?.("/a:b run")).toBe(c.expected);
      const args = c.adapter.buildArgs({
        message: "/a:b run",
        model: "m",
        allowedTools: [],
      });
      expect(args[args.length - 1]).toBe(c.expected);
    });
  }
});
