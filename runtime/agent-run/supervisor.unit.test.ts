/**
 * Tests for runtime/agent-run/supervisor.ts, driven by a fake adapter and a
 * fake spawner. The provider-specific equivalence proof lives in
 * runtime/claude.unit.test.ts; these cover the supervisor's own contract.
 */
import "../test-support/test-env.ts";
import { describe, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import type { ContentBlock } from "../progress-milestones.ts";
import {
  createRunSupervisor,
  type RunSessionStore,
  type RunSupervisorOptions,
} from "./supervisor.ts";
import {
  type ModelUsage,
  RunAbortedError,
  RunError,
  type RunTelemetry,
  RunTimeoutError,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeFailureInput,
  type TelemetryProgressCallback,
  type TokenUsage,
} from "./types.ts";

// ─── Fake adapter ─────────────────────────────────────────────────────────────
// Lines are tiny JSON objects: {"t":"init","id"} |
// {"t":"turn","mid","usage"?,"content"?} |
// {"t":"result","text","id","err"?,"status"?}. A result with err:"transient" is
// the adapter's transient error.

const TRANSIENT = "transient-blip";

function fakeInterpret(line: string): RuntimeEvent | undefined {
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(line.trim());
  } catch {
    return undefined;
  }
  if (p.t === "init") return { kind: "session_init", sessionId: String(p.id) };
  if (p.t === "turn")
    return {
      kind: "turn",
      messageId: String(p.mid),
      usage: p.usage as TokenUsage | undefined,
      content: p.content as ContentBlock[] | undefined,
    };
  if (p.t === "result")
    return {
      kind: "result",
      result: String(p.text ?? ""),
      sessionId: p.id as string | undefined,
      isError: Boolean(p.err),
      apiErrorStatus: p.status as number | undefined,
    };
  return undefined;
}

function fakeClassify(input: RuntimeFailureInput): Error | undefined {
  const { result, exitCode, telemetry } = input;
  if (result?.isError || exitCode !== 0) {
    return new RunError(
      `fake failed ${exitCode}`,
      result?.apiErrorStatus,
      result?.result ?? "",
      result?.sessionId ?? input.earlySessionId,
      input.modelUsage,
      telemetry,
    );
  }
  return undefined;
}

const fakeAdapter: RuntimeAdapter = {
  kind: "codex",
  binary: "fake-cli",
  buildArgs: (input) => [
    ...(input.resumeSessionId ? ["--resume", input.resumeSessionId] : []),
    input.message,
  ],
  isResumeArgs: (args) => args.includes("--resume"),
  interpretLine: fakeInterpret,
  isTransientError: (err) =>
    err instanceof RunError && err.resultMessage.includes(TRANSIENT),
  classifyFailure: fakeClassify,
  normalizeResult: () => ({}),
};

// ─── Fake processes ───────────────────────────────────────────────────────────

interface ControlledProc {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: () => void;
  /** Emit one line on stdout. */
  emit: (line: string) => void;
  /** Close stdout and exit with `code`. */
  finish: (code?: number) => void;
}

function controlledProc(): ControlledProc {
  const enc = new TextEncoder();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let resolveExited!: (code: number) => void;
  let done = false;
  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
  });
  const exited = new Promise<number>((r) => {
    resolveExited = r;
  });
  const finish = (code = 0) => {
    if (done) return;
    done = true;
    ctrl.close();
    resolveExited(code);
  };
  return {
    stdout,
    stderr: new ReadableStream({
      start(c) {
        c.close();
      },
    }),
    exited,
    kill: () => finish(143),
    emit: (line) => {
      if (!done) ctrl.enqueue(enc.encode(`${line}\n`));
    },
    finish,
  };
}

function finishedProc(lines: string[], code = 0): ControlledProc {
  const p = controlledProc();
  for (const l of lines) p.emit(l);
  p.finish(code);
  return p;
}

const ok = (text: string, id = "s-1") =>
  JSON.stringify({ t: "result", text, id });
const transientFail = (id = "s-1") =>
  JSON.stringify({ t: "result", text: TRANSIENT, id, err: true });

function memorySessions(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const store: RunSessionStore = {
    get: (k) => map.get(k),
    set: (k, v) => {
      map.set(k, v);
    },
  };
  return { map, store };
}

interface Harness {
  spawnCalls: string[][];
  spawnOptions: Record<string, unknown>[];
  messages: string[];
  exceptions: unknown[];
  run: ReturnType<typeof createRunSupervisor>;
}

function harness(
  procs: (() => ControlledProc)[],
  overrides: Partial<RunSupervisorOptions> = {},
): Harness {
  const spawnCalls: string[][] = [];
  const spawnOptions: Record<string, unknown>[] = [];
  const messages: string[] = [];
  const exceptions: unknown[] = [];
  const sentry: ErrorCapturingClient = {
    captureException: (e) => {
      exceptions.push(e);
    },
    captureMessage: (m) => {
      messages.push(m);
    },
  };
  const spawner = mock((cmd: string[], opts: Record<string, unknown>) => {
    spawnCalls.push(cmd);
    spawnOptions.push(opts);
    const next = procs.shift();
    if (!next) throw new Error("unexpected spawn");
    return next();
  }) as unknown as typeof Bun.spawn;
  const run = createRunSupervisor({
    adapter: fakeAdapter,
    spawner,
    sessions: memorySessions().store,
    workspace: process.cwd(),
    sentryClient: sentry,
    timeoutMs: 5000,
    idleTimeoutMs: 5000,
    resolveArgsConfig: () => ({ model: "m", allowedTools: [] }),
    ...overrides,
  });
  return { spawnCalls, spawnOptions, messages, exceptions, run };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("createRunSupervisor", () => {
  const statusFail = (status: number) =>
    JSON.stringify({ t: "result", text: "no", id: "s-1", err: true, status });

  test("a rejected login (401) is not retried or captured, even on a resumed session", async () => {
    const h = harness([() => finishedProc([statusFail(401)], 1)], {
      sessions: memorySessions({ k: "s-1" }).store,
    });
    await expect(h.run("hello", "k")).rejects.toMatchObject({
      apiErrorStatus: 401,
    });
    expect(h.spawnCalls).toHaveLength(1);
    expect(h.exceptions).toEqual([]);
    expect(h.messages).toEqual([]);
  });

  test("a 403 is still retried once and captured", async () => {
    const h = harness([
      () => finishedProc([statusFail(403)], 1),
      () => finishedProc([statusFail(403)], 1),
    ]);
    await expect(h.run("hello")).rejects.toMatchObject({ apiErrorStatus: 403 });
    expect(h.spawnCalls).toHaveLength(2);
    expect(h.exceptions).toHaveLength(1);
  });

  test("spawns the adapter binary with the adapter's argv and returns the result", async () => {
    const h = harness([() => finishedProc([ok("hi")])]);
    const out = await h.run("hello");
    expect(h.spawnCalls).toEqual([["fake-cli", "hello"]]);
    expect(out.result).toBe("hi");
    expect(out.sessionId).toBe("s-1");
  });

  test("an adapter with prepareSpawn gets rewritten argv and the prompt on a closed stdin", async () => {
    const writes: string[] = [];
    let ended = false;
    const proc = finishedProc([ok("hi")]) as unknown as Record<string, unknown>;
    proc.stdin = {
      write: (d: string) => writes.push(d),
      end: () => {
        ended = true;
      },
    };
    const h = harness([() => proc as never], {
      adapter: {
        ...fakeAdapter,
        prepareSpawn: (args) => ({
          args: [...args.slice(0, -1), "-"],
          stdin: args.at(-1) ?? "",
        }),
      },
    });
    await h.run("hello");
    expect(h.spawnCalls).toEqual([["fake-cli", "-"]]);
    expect(h.spawnOptions[0]?.stdin).toBe("pipe");
    expect(writes).toEqual(["hello"]);
    expect(ended).toBe(true);
  });

  test("an adapter without prepareSpawn leaves stdin unpiped", async () => {
    const h = harness([() => finishedProc([ok("hi")])]);
    await h.run("hello");
    expect(h.spawnOptions).toHaveLength(1);
    expect(h.spawnOptions[0]?.stdin).toBeUndefined();
  });

  test("a result without a session id falls back to the init line's id", async () => {
    const h = harness([
      () =>
        finishedProc([
          JSON.stringify({ t: "init", id: "s-early" }),
          JSON.stringify({ t: "result", text: "hi" }),
        ]),
    ]);
    const out = await h.run("hello");
    expect(out.sessionId).toBe("s-early");
  });

  test("a clean run whose result carries no usage returns the accumulated turn usage", async () => {
    const h = harness([
      () =>
        finishedProc([
          JSON.stringify({ t: "init", id: "s-early" }),
          JSON.stringify({
            t: "turn",
            mid: "m-1",
            usage: { input_tokens: 200, output_tokens: 40 },
          }),
          JSON.stringify({ t: "result", text: "hi" }),
        ]),
    ]);
    const out = await h.run("hello");
    expect(out.streamIncomplete).toBeUndefined();
    expect(out.modelUsage).toMatchObject({
      unknown: { inputTokens: 200, outputTokens: 40 },
    });
  });

  test("accumulated usage with no result cost is priced from the pricing table", async () => {
    const turn = (model: string) =>
      JSON.stringify({
        t: "turn",
        mid: `m-${model}`,
        model,
        usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
      });
    const unknown = harness([() => finishedProc([turn("m"), ok("hi")])], {
      adapter: {
        ...fakeAdapter,
        interpretLine: (l) => {
          const e = fakeInterpret(l);
          const p = JSON.parse(l);
          return e?.kind === "turn" ? { ...e, model: p.model } : e;
        },
      },
    });
    const unknownOut = await unknown.run("hello");
    expect(unknownOut.totalCostUsd).toBe(0);
    const gpt = harness([() => finishedProc([turn("gpt-5"), ok("hi")])], {
      adapter: {
        ...fakeAdapter,
        interpretLine: (l) => {
          const e = fakeInterpret(l);
          const p = JSON.parse(l);
          return e?.kind === "turn" ? { ...e, model: p.model } : e;
        },
      },
    });
    const out = await gpt.run("hello");
    expect(out.totalCostUsd).toBeCloseTo(11.25, 6);
    expect(out.modelUsage?.["gpt-5"]?.costUSD).toBeCloseTo(11.25, 6);
    expect(out.usage?.input_tokens).toBe(1_000_000);
  });

  test("accumulated cache tokens are priced at the read and creation rates", async () => {
    const h = harness(
      [
        () =>
          finishedProc([
            JSON.stringify({
              t: "turn",
              mid: "m-1",
              model: "gpt-5",
              usage: {
                input_tokens: 1_000_000,
                output_tokens: 0,
                cache_read_input_tokens: 1_000_000,
                cache_creation_input_tokens: 1_000_000,
              },
            }),
            JSON.stringify({ t: "result", text: "hi" }),
          ]),
      ],
      {
        adapter: {
          ...fakeAdapter,
          interpretLine: (l) => {
            const e = fakeInterpret(l);
            const p = JSON.parse(l);
            return e?.kind === "turn" ? { ...e, model: p.model } : e;
          },
        },
      },
    );
    const out = await h.run("hello");
    // input 1.25 + cache read 1.25 * 0.1 + cache creation 1.25 * 1.25
    expect(out.totalCostUsd).toBeCloseTo(1.25 + 0.125 + 1.5625, 6);
    expect(out.usage?.cache_read_input_tokens).toBe(1_000_000);
    expect(out.usage?.cache_creation_input_tokens).toBe(1_000_000);
  });

  test("a createLineInterpreter adapter gets the built args and its multi-event output is fully consumed", async () => {
    const received: (readonly string[])[] = [];
    const interpretLine = mock(() => {
      throw new Error("stateless interpretLine must not be used");
    });
    const h = harness([() => finishedProc(["x"])], {
      adapter: {
        ...fakeAdapter,
        interpretLine,
        createLineInterpreter: (args) => {
          received.push(args);
          return () => [
            { kind: "turn", messageId: "m-1", model: "gpt-5" },
            { kind: "result", result: "multi", isError: false },
          ];
        },
      },
    });
    const out = await h.run("hello");
    expect(received).toEqual([["hello"]]);
    expect(interpretLine).not.toHaveBeenCalled();
    expect(out.result).toBe("multi");
    expect(out.streamIncomplete).toBeFalsy();
    expect(out.modelUsage).toBeUndefined();
  });

  test("a clean exit with no result event returns streamIncomplete", async () => {
    const h = harness([
      () => finishedProc([JSON.stringify({ t: "init", id: "s-cut" })]),
    ]);
    const out = await h.run("hello");
    expect(out.streamIncomplete).toBe(true);
    expect(out.result).toBe("");
  });

  test("a clean run with no result usage and no turn usage leaves modelUsage undefined", async () => {
    const h = harness([() => finishedProc([ok("hi")])]);
    const out = await h.run("hello");
    expect(out.modelUsage).toBeUndefined();
  });

  test("serializes runs on the same session key, but not across keys", async () => {
    const first = controlledProc();
    const second = controlledProc();
    const other = controlledProc();
    const queue = [() => first, () => other, () => second];
    const h = harness(queue);

    const a = h.run("a", "k1");
    const c = h.run("c", "k2");
    const b = h.run("b", "k1");
    // Let the microtask queue drain: k1's first run and k2 start, the second
    // k1 run waits behind the first.
    await Bun.sleep(20);
    expect(h.spawnCalls.map((c) => c.at(-1))).toEqual(["a", "c"]);

    other.emit(ok("C", "s-k2"));
    other.finish();
    await c;
    expect(h.spawnCalls).toHaveLength(2);

    first.emit(ok("A", "s-k1"));
    first.finish();
    await a;
    await Bun.sleep(20);
    // The queued run starts only now, resuming the session the first saved.
    expect(h.spawnCalls[2]).toEqual(["fake-cli", "--resume", "s-k1", "b"]);
    second.emit(ok("B", "s-k1"));
    second.finish();
    expect((await b).result).toBe("B");
  });

  test("a silent process hits the idle timeout", async () => {
    const h = harness([() => controlledProc()], {
      timeoutMs: 5000,
      idleTimeoutMs: 20,
    });
    const err = await h.run("x").catch((e) => e);
    expect(err).toBeInstanceOf(RunTimeoutError);
    expect((err as RunTimeoutError).reason).toBe("idle");
    expect((err as RunTimeoutError).timeoutMs).toBe(20);
  });

  test("a continuously active process hits the ceiling, not the idle timeout", async () => {
    const proc = controlledProc();
    const ticker = setInterval(
      () => proc.emit(JSON.stringify({ t: "noise" })),
      10,
    );
    const h = harness([() => proc], { timeoutMs: 120, idleTimeoutMs: 60 });
    try {
      const err = await h.run("x").catch((e) => e);
      expect(err).toBeInstanceOf(RunTimeoutError);
      expect((err as RunTimeoutError).reason).toBe("ceiling");
      expect((err as RunTimeoutError).timeoutMs).toBe(120);
    } finally {
      clearInterval(ticker);
    }
  });

  test("abort kills the process and throws RunAbortedError carrying the init session id", async () => {
    const proc = controlledProc();
    const h = harness([() => proc]);
    const ac = new AbortController();
    const pending = h.run("x", undefined, undefined, ac.signal);
    proc.emit(JSON.stringify({ t: "init", id: "s-init" }));
    await Bun.sleep(10);
    ac.abort();
    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(RunAbortedError);
    expect((err as RunAbortedError).sessionId).toBe("s-init");
  });

  test("an aborted run with a resumable session is not retried", async () => {
    const proc = controlledProc();
    const { map, store } = memorySessions({ k: "s-old" });
    const h = harness([() => proc], { sessions: store });
    const ac = new AbortController();
    ac.abort();
    const err = await h.run("x", "k", undefined, ac.signal).catch((e) => e);
    expect(err).toBeInstanceOf(RunAbortedError);
    expect(h.spawnCalls).toHaveLength(1);
    expect(map.get("k")).toBe("s-old");
  });

  test("retries a transient error exactly once from scratch and reports it", async () => {
    const h = harness([
      () => finishedProc([transientFail("s-t")], 1),
      () => finishedProc([ok("recovered", "s-t")]),
    ]);
    const out = await h.run("x");
    expect(out.result).toBe("recovered");
    expect(h.spawnCalls).toEqual([
      ["fake-cli", "x"],
      ["fake-cli", "x"],
    ]);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toContain("codex spawn: transient error");
    expect(h.messages[0]).toContain("s-t");
    expect(h.exceptions).toHaveLength(0);
  });

  test("uses the adapter's transient-retry message when provided", async () => {
    const h = harness(
      [
        () => finishedProc([transientFail()], 1),
        () => finishedProc([ok("ok")]),
      ],
      {
        adapter: {
          ...fakeAdapter,
          describeTransientRetry: () => "custom retry text",
        },
      },
    );
    await h.run("x");
    expect(h.messages).toEqual(["custom retry text"]);
  });

  test("a second transient error is not retried again (no stacked resume retry)", async () => {
    const { store } = memorySessions({ k: "s-old" });
    const h = harness(
      [
        () => finishedProc([transientFail()], 1),
        () => finishedProc([transientFail()], 1),
      ],
      { sessions: store },
    );
    const err = await h.run("x", "k").catch((e) => e);
    expect(err).toBeInstanceOf(RunError);
    expect(h.spawnCalls).toHaveLength(2);
  });

  test("a non-transient failure with a session id gets one resume retry", async () => {
    const h = harness([
      () =>
        finishedProc(
          [JSON.stringify({ t: "result", text: "boom", id: "s-r", err: true })],
          1,
        ),
      () => finishedProc([ok("ok", "s-r")]),
    ]);
    const out = await h.run("x");
    expect(out.recoveredFromError).toBe(true);
    expect(h.spawnCalls[1]).toEqual(["fake-cli", "--resume", "s-r", "x"]);
  });
});

describe("shared run modules stay provider-neutral", () => {
  // types.ts is the adapter contract: it names the runtimes (`RuntimeKind`)
  // and keeps the historical error names/messages, so it is excluded. Every
  // other non-test module here must not mention a provider.
  test("no provider names in runtime/agent-run/ modules", () => {
    const dir = import.meta.dir;
    const files = readdirSync(dir).filter(
      (f) => f.endsWith(".ts") && !f.includes(".test.") && f !== "types.ts",
    );
    expect(files).toContain("supervisor.ts");
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8");
      expect({ file: f, hit: /claude|anthropic/i.test(text) }).toEqual({
        file: f,
        hit: false,
      });
    }
  });
});

// ─── Skill/Agent dispatch progress ────────────────────────────────────────────

const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: "tool_use",
  id,
  name,
  input,
});
const skillUse = (id: string, skill = "demo:skill") =>
  toolUse(id, "Skill", { skill });
const turnLine = (
  mid: string,
  content: unknown[],
  usage?: Partial<TokenUsage>,
) => JSON.stringify({ t: "turn", mid, content, usage });

interface DispatchFire {
  modelUsage: ModelUsage;
  phase: string | undefined;
  telemetry: RunTelemetry;
}

/** Records only the fires that carry a telemetry snapshot. */
function dispatchRecorder() {
  const fires: DispatchFire[] = [];
  const callback: TelemetryProgressCallback = (
    modelUsage,
    phase,
    telemetry,
  ) => {
    if (telemetry !== undefined) fires.push({ modelUsage, phase, telemetry });
  };
  return { fires, callback };
}

const dispatched = (fire: DispatchFire | undefined) =>
  fire?.telemetry.skillUsage
    .filter((row) => row.kind !== "root")
    .map((row) => [row.kind, row.name, row.invocations]);

describe("createRunSupervisor — skill/agent dispatch progress", () => {
  test("a new dispatch fires progress with the skill usage before the run ends", async () => {
    const proc = controlledProc();
    let settled = false;
    let onDispatch!: (fire: DispatchFire) => void;
    const firstDispatch = new Promise<DispatchFire>((r) => {
      onDispatch = r;
    });
    const h = harness([() => proc]);
    const onProgress: TelemetryProgressCallback = (
      modelUsage,
      phase,
      telemetry,
    ) => {
      if (telemetry) onDispatch({ modelUsage, phase, telemetry });
    };
    const running = h.run("hello", undefined, onProgress).finally(() => {
      settled = true;
    });

    proc.emit(turnLine("m-1", [skillUse("tu-1")]));
    const fire = await firstDispatch;

    expect(settled).toBe(false);
    expect(fire.phase).toBeUndefined();
    // No usage has arrived yet, so the model map is empty.
    expect(fire.modelUsage).toEqual({});
    expect(dispatched(fire)).toEqual([["skill", "demo:skill", 1]]);

    proc.emit(ok("hi"));
    proc.finish();
    await running;
  });

  test("Agent and Task dispatches fire; other tool calls do not", async () => {
    const { fires, callback } = dispatchRecorder();
    const h = harness([
      () =>
        finishedProc([
          turnLine("m-1", [toolUse("tu-1", "Read", {})]),
          turnLine("m-2", [
            toolUse("tu-2", "Agent", { subagent_type: "explorer" }),
          ]),
          turnLine("m-3", [toolUse("tu-3", "Bash", {})]),
          turnLine("m-4", [
            toolUse("tu-4", "Task", { subagent_type: "planner" }),
          ]),
          ok("hi"),
        ]),
    ]);

    await h.run("hello", undefined, callback);

    expect(fires).toHaveLength(2);
    expect(dispatched(fires[0])).toEqual([["agent", "explorer", 1]]);
    expect(dispatched(fires[1])).toEqual([
      ["agent", "explorer", 1],
      ["agent", "planner", 1],
    ]);
  });

  test("a repeated line does not fire again, a second dispatch of the same skill does", async () => {
    const { fires, callback } = dispatchRecorder();
    const line = turnLine("m-1", [skillUse("tu-1")]);
    const h = harness([
      () =>
        finishedProc([
          line,
          line,
          turnLine("m-2", [skillUse("tu-2")]),
          ok("hi"),
        ]),
    ]);

    await h.run("hello", undefined, callback);

    expect(fires.map(dispatched)).toEqual([
      [["skill", "demo:skill", 1]],
      [["skill", "demo:skill", 2]],
    ]);
  });

  test("a dispatch on a usage-bearing line includes that turn, ahead of the token-only fire", async () => {
    const calls: { tokens?: number; turns?: number }[] = [];
    const h = harness([
      () =>
        finishedProc([
          turnLine("m-1", [skillUse("tu-1")], {
            input_tokens: 7,
            output_tokens: 3,
          }),
          ok("hi"),
        ]),
    ]);

    const onProgress: TelemetryProgressCallback = (
      modelUsage,
      phase,
      telemetry,
    ) => {
      // Phase fires carry no usage yet; only compare the phase-less ones.
      if (phase !== undefined) return;
      calls.push({
        tokens: modelUsage.unknown?.inputTokens,
        turns: telemetry?.turns,
      });
    };
    await h.run("hello", undefined, onProgress);

    expect(calls).toEqual([
      { tokens: 7, turns: 1 },
      { tokens: 7, turns: undefined },
    ]);
  });

  test("the construction-time and per-call callbacks each get their own snapshot", async () => {
    const construction = dispatchRecorder();
    const perCall = dispatchRecorder();
    const h = harness(
      [() => finishedProc([turnLine("m-1", [skillUse("tu-1")]), ok("hi")])],
      { onProgress: construction.callback },
    );

    await h.run("hello", undefined, perCall.callback);

    expect(construction.fires).toHaveLength(1);
    expect(perCall.fires).toEqual(construction.fires);
    expect(perCall.fires[0]?.telemetry).not.toBe(
      construction.fires[0]?.telemetry,
    );
  });
});
