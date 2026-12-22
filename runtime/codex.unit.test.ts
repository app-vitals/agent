import { describe, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RunError, type RuntimeEvent } from "./agent-run/types.ts";
import { codexAdapter, createCodexAdapter } from "./codex.ts";
import { lines as resumeLines } from "./fixtures/codex-json/cumulative-resume.ts";
import { lines as cumulativeLines } from "./fixtures/codex-json/cumulative-turns.ts";
import * as errs from "./fixtures/codex-json/errors.ts";
import * as collab from "./fixtures/codex-json/collab.ts";
import { lines as itemKindLines } from "./fixtures/codex-json/item-kinds.ts";
import { RunTelemetryAccumulator } from "./run-telemetry.ts";

const base = { message: "hello world", model: "gpt-x", allowedTools: [] };

/** A recording of the real CLI, made by `scripts/codex-smoke.ts`. */
const real = (name: string): string[] =>
  readFileSync(
    join(import.meta.dir, "fixtures/codex-json/real", `${name}.jsonl`),
    "utf8",
  )
    .split("\n")
    .filter(Boolean);

const textTurn = real("text-turn");
const resumed = real("resume");
const THREAD_ID: string = JSON.parse(textTurn[0] ?? "{}").thread_id;

describe("codex argv", () => {
  test("new turn", () => {
    expect(codexAdapter.buildArgs(base)).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "danger-full-access",
      "-m",
      "gpt-x",
      "hello world",
    ]);
  });

  test("resumed turn", () => {
    const args = codexAdapter.buildArgs({
      ...base,
      resumeSessionId: THREAD_ID,
    });
    expect(args).toEqual([
      "exec",
      "resume",
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "-m",
      "gpt-x",
      THREAD_ID,
      "hello world",
    ]);
    expect(codexAdapter.isResumeArgs(args)).toBe(true);
  });

  test.each(["", "  ", "--last", "a b"])(
    "unreadable thread id %p falls back to a fresh session",
    (id) => {
      const args = codexAdapter.buildArgs({ ...base, resumeSessionId: id });
      expect(args.slice(0, 2)).toEqual(["exec", "--json"]);
      expect(codexAdapter.isResumeArgs(args)).toBe(false);
    },
  );

  test("--skip-git-repo-check is always passed", () => {
    for (const resumeSessionId of [undefined, THREAD_ID]) {
      expect(codexAdapter.buildArgs({ ...base, resumeSessionId })).toContain(
        "--skip-git-repo-check",
      );
    }
  });
});

describe("codex stdin", () => {
  test("prompt moves to stdin and argv ends in -", () => {
    const argv = codexAdapter.buildArgs(base);
    const out = codexAdapter.prepareSpawn?.(argv);
    expect(out?.stdin).toBe("hello world");
    expect(out?.args.at(-1)).toBe("-");
    expect(out?.args).not.toContain("hello world");
  });
});

function interpret(lines: string[]): RuntimeEvent[] {
  return lines.flatMap((l) => {
    const e = codexAdapter.interpretLine(l);
    return e ? [e] : [];
  });
}

describe("codex session persistence + events", () => {
  test("clean turn yields session_init, usage turn and result", () => {
    const events = interpret(textTurn);
    expect(events[0]).toEqual({ kind: "session_init", sessionId: THREAD_ID });
    expect(events.find((e) => e.kind === "turn")).toMatchObject({
      usage: {
        input_tokens: 3,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 10730,
        output_tokens: 5,
      },
    });
    expect(events.at(-2)).toMatchObject({ kind: "result", result: "ok" });
  });

  test("resumed turn re-announces the same thread id", () => {
    expect(interpret(resumed)[0]).toEqual({
      kind: "session_init",
      sessionId: THREAD_ID,
    });
  });

  test("ignores junk lines", () => {
    expect(codexAdapter.interpretLine("not json")).toBeUndefined();
    expect(codexAdapter.interpretLine("")).toBeUndefined();
  });

  test("turn.failed is classified as RunError carrying the thread id", () => {
    const result = codexAdapter.interpretLine(
      JSON.stringify({ type: "turn.failed", error: { message: "boom" } }),
    );
    const err = codexAdapter.classifyFailure({
      exitCode: 1,
      result: result as never,
      modelUsage: {},
      stderr: "",
      raw: "",
      earlySessionId: THREAD_ID,
      telemetry: {} as never,
    });
    expect(err).toMatchObject({ resultMessage: "boom", sessionId: THREAD_ID });
  });

  test("non-zero exit with accumulated usage is a RunError carrying the thread id", () => {
    const modelUsage = {
      unknown: {
        inputTokens: 200,
        outputTokens: 40,
        cacheReadInputTokens: 1000,
        cacheCreationInputTokens: 0,
        costUSD: 0,
      },
    };
    const err = codexAdapter.classifyFailure({
      exitCode: 2,
      modelUsage,
      stderr: "bad flag\n",
      raw: "",
      earlySessionId: THREAD_ID,
      telemetry: {} as never,
    });
    expect(err).toBeInstanceOf(RunError);
    expect(err).toMatchObject({
      message: "codex exited 2: bad flag",
      sessionId: THREAD_ID,
      modelUsage,
    });
  });

  test("non-zero exit without usage is a plain Error", () => {
    const err = codexAdapter.classifyFailure({
      exitCode: 2,
      modelUsage: {},
      stderr: "",
      raw: "raw out\n",
      earlySessionId: THREAD_ID,
      telemetry: {} as never,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RunError);
    expect(err?.message).toBe("codex exited 2: raw out");
  });

  test("clean exit without result is not a failure", () => {
    const fn = mock(() =>
      codexAdapter.classifyFailure({
        exitCode: 0,
        modelUsage: {},
        stderr: "",
        raw: "",
        telemetry: {} as never,
      }),
    );
    expect(fn()).toBeUndefined();
  });
});

describe("codex events (fixtures)", () => {
  const run = (
    adapter: ReturnType<typeof createCodexAdapter>,
    resume: boolean,
    lines: string[],
  ) => {
    const args = adapter.buildArgs({
      ...base,
      resumeSessionId: resume ? THREAD_ID : undefined,
    });
    const interp = adapter.createLineInterpreter?.(args);
    if (!interp) throw new Error("no interpreter");
    return lines.flatMap((l) => {
      const o = interp(l);
      return o === undefined ? [] : Array.isArray(o) ? [...o] : [o];
    });
  };
  const turns = (ev: RuntimeEvent[]) =>
    ev.filter((e) => e.kind === "turn" && e.messageId) as Extract<
      RuntimeEvent,
      { kind: "turn" }
    >[];

  test("cumulative totals become per-turn deltas with unique message ids", () => {
    const t = turns(run(createCodexAdapter(), false, cumulativeLines));
    expect(t).toHaveLength(2);
    // turn 1: input 1200 incl. 1000 cached; output 40 + reasoning 10
    expect(t[0]?.usage).toEqual({
      input_tokens: 200,
      output_tokens: 50,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 0,
    });
    // turn 2 delta: input 800 (700 cached), output 60 + reasoning 20
    expect(t[1]?.usage).toEqual({
      input_tokens: 100,
      output_tokens: 80,
      cache_read_input_tokens: 700,
      cache_creation_input_tokens: 0,
    });
    expect(t[0]?.messageId).not.toBe(t[1]?.messageId);
  });

  test("every turn carries the model from the argv", () => {
    const a = createCodexAdapter();
    const args = a.buildArgs({ ...base, model: "gpt-5" });
    const interp = a.createLineInterpreter?.(args);
    if (!interp) throw new Error("no interpreter");
    const t = turns(
      cumulativeLines.flatMap((l) => {
        const o = interp(l);
        return o === undefined ? [] : Array.isArray(o) ? [...o] : [o];
      }),
    );
    expect(t.length).toBeGreaterThan(0);
    for (const turn of t) expect(turn.model).toBe("gpt-5");
  });

  test("resume in the same process reports only its own delta", () => {
    const a = createCodexAdapter();
    run(a, false, cumulativeLines);
    const t = turns(run(a, true, resumeLines));
    expect(t[0]?.usage).toEqual({
      input_tokens: 100,
      output_tokens: 40,
      cache_read_input_tokens: 500,
      cache_creation_input_tokens: 0,
    });
  });

  test("resume with no remembered baseline reports no usage (documented)", () => {
    const t = turns(run(createCodexAdapter(), true, resumeLines));
    expect(t[0]?.usage).toBeUndefined();
  });

  test("cache-write tokens are split out of input", () => {
    const t = turns(
      run(createCodexAdapter(), false, [
        JSON.stringify({
          type: "turn.completed",
          usage: {
            input_tokens: 100,
            cached_input_tokens: 30,
            cache_write_input_tokens: 20,
            output_tokens: 5,
          },
        }),
      ]),
    );
    expect(t[0]?.usage).toEqual({
      input_tokens: 50,
      output_tokens: 5,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 20,
    });
  });

  test("a counter that goes backwards resets the baseline to zero", () => {
    const completed = (input: number, cached: number, output: number) =>
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
        },
      });
    const t = turns(
      run(createCodexAdapter(), false, [
        JSON.stringify({ type: "thread.started", thread_id: THREAD_ID }),
        completed(2000, 1700, 100),
        completed(300, 100, 20),
      ]),
    );
    expect(t).toHaveLength(2);
    // totals dropped, so the second report is taken as the delta in full
    expect(t[1]?.usage).toEqual({
      input_tokens: 200,
      output_tokens: 20,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 0,
    });
  });

  test("item.started emits an early tool_use block sharing the completed item id", () => {
    const item = { id: "item_0", type: "command_execution" };
    const evs = run(createCodexAdapter(), false, [
      JSON.stringify({ type: "item.started", item }),
      JSON.stringify({ type: "item.completed", item }),
    ]);
    expect(evs).toHaveLength(2);
    expect(evs[0]).toEqual({
      kind: "turn",
      content: [{ type: "tool_use", id: "item_0", name: "Bash" }],
    });
    const acc = new RunTelemetryAccumulator();
    for (const e of evs) {
      if (e.kind === "turn") acc.observeContent(e.content);
    }
    expect(acc.toolCalls).toBe(1);
  });

  test("warning error items are non-fatal", () => {
    expect(run(createCodexAdapter(), false, [errs.warningItem])).toEqual([]);
  });

  test("error items without a severity are non-fatal and only logged", () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      expect(run(createCodexAdapter(), false, [errs.plainErrorItem])).toEqual(
        [],
      );
      expect(debug).toHaveBeenCalledWith(
        "[codex] non-fatal error item: Command failed hard",
      );
    } finally {
      debug.mockRestore();
    }
  });

  test("an error item after the final message keeps the run successful", () => {
    const evs = run(createCodexAdapter(), false, [
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_m", type: "agent_message", text: "done" },
      }),
      errs.plainErrorItem,
    ]);
    const results = evs.filter((e) => e.kind === "result");
    expect(results).toEqual([
      { kind: "result", result: "done", isError: false },
    ]);
  });

  test.each([
    ["turn.failed reset", errs.turnFailedTransient, true],
    ["turn.failed 503", errs.turnFailedOverloaded, true],
    [
      "turn.failed 429",
      JSON.stringify({
        type: "turn.failed",
        error: { message: "unexpected status 429 Too Many Requests" },
      }),
      true,
    ],
    [
      "turn.failed 408",
      JSON.stringify({
        type: "turn.failed",
        error: { message: "unexpected status 408 Request Timeout" },
      }),
      true,
    ],
    ["top-level 401", errs.topLevelPermanent, false],
    [
      "turn.failed usage limit (permanent beats 'try again')",
      JSON.stringify({
        type: "turn.failed",
        error: { message: "usage limit reached, try again later" },
      }),
      false,
    ],
  ])("fatal %s classifies transient=%p", (_n, line, transient) => {
    const a = createCodexAdapter();
    const [ev] = run(a, false, [line]);
    expect(ev).toMatchObject({ kind: "result", isError: true });
    const err = a.classifyFailure({
      exitCode: 1,
      result: ev as never,
      modelUsage: {},
      stderr: "",
      raw: "",
      telemetry: {} as never,
    });
    expect(err).toBeInstanceOf(RunError);
    expect(a.isTransientError(err)).toBe(transient);
  });

  test("truncated stream yields no result event", () => {
    const ev = run(createCodexAdapter(), false, errs.truncated);
    expect(ev.some((e) => e.kind === "result")).toBe(false);
  });

  test("item kinds map to neutral tool blocks without payloads; unknown ignored with debug log", () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    const ev = run(createCodexAdapter(), false, itemKindLines);
    const blocks = ev.flatMap((e) =>
      e.kind === "turn" && e.content ? e.content : [],
    );
    const tools = blocks
      .filter((b) => b.type === "tool_use")
      .map((b) => b.name);
    expect(tools).toEqual([
      "Bash",
      "Edit",
      "mcp__git_hub__list_prs",
      "WebSearch",
    ]);
    expect(blocks.some((b) => b.type === "thinking")).toBe(true);
    const json = JSON.stringify(ev);
    for (const secret of ["/etc/secret", "/abs/secret.ts", "private query"]) {
      expect(json).not.toContain(secret);
    }
    expect(json).not.toContain("future");
    expect(debug).toHaveBeenCalled();
    debug.mockRestore();
  });

  test("agent_message sets the result text", () => {
    const ev = run(createCodexAdapter(), false, textTurn);
    expect(ev.find((e) => e.kind === "result")).toMatchObject({
      result: "ok",
    });
  });

  test("real resume reports only its own share of the cumulative totals", () => {
    const a = createCodexAdapter();
    run(a, false, textTurn);
    const t = turns(run(a, true, resumed));
    expect(t[0]?.usage).toEqual({
      input_tokens: 3,
      output_tokens: 5,
      cache_read_input_tokens: 10730,
      cache_creation_input_tokens: 78,
    });
  });

  test("real shell turn counts one Bash call and ends on the final answer", () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      const ev = run(createCodexAdapter(), false, real("shell-command"));
      const acc = new RunTelemetryAccumulator();
      for (const e of ev) {
        if (e.kind === "turn") acc.observeContent(e.content);
      }
      // the wrapping `tool_call` item must not count the command twice
      expect(acc.toolCalls).toBe(1);
      expect(ev.filter((e) => e.kind === "result").at(-1)).toMatchObject({
        result: "```text\ncodex-smoke\n```",
        isError: false,
      });
    } finally {
      debug.mockRestore();
    }
  });

  test("real invalid-model failure is permanent", () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      const a = createCodexAdapter();
      const results = run(a, false, real("invalid-model")).filter(
        (e) => e.kind === "result",
      );
      const err = a.classifyFailure({
        exitCode: 1,
        result: results.at(-1) as never,
        modelUsage: {},
        stderr: "",
        raw: "",
        telemetry: {} as never,
      });
      expect(err).toBeInstanceOf(RunError);
      expect(err?.message).toContain("does not exist");
      expect(a.isTransientError(err)).toBe(false);
    } finally {
      debug.mockRestore();
    }
  });

  describe("codex subagent spawns", () => {
    const dispatchBlocks = (lines: string[]) =>
      run(createCodexAdapter(), false, lines).flatMap((e) =>
        e.kind === "turn" && e.content
          ? e.content.filter((b: { type: string }) => b.type === "tool_use")
          : [],
      );

    const telemetryOf = (lines: string[]) => {
      const t = new RunTelemetryAccumulator();
      t.observeContent(dispatchBlocks(lines));
      return t;
    };

    test("two spawns record two dispatches typed from the first mention; wait is not a dispatch", () => {
      const blocks = dispatchBlocks(collab.twoSpawns);
      expect(blocks.map((b) => b.name)).toEqual([
        "Agent",
        "Agent",
        "AgentWait",
      ]);
      expect(
        blocks.map(
          (b) => (b.input as { subagent_type?: string })?.subagent_type,
        ),
      ).toEqual([
        "shipwright:spec-compliance-reviewer",
        "shipwright:docs-refresher",
        undefined,
      ]);
      const tel = telemetryOf(collab.twoSpawns);
      const agents = tel
        .snapshot()
        .skillUsage.filter((b) => b.kind === "agent");
      expect(agents.map((b) => [b.name, b.invocations]).sort()).toEqual([
        ["shipwright:docs-refresher", 1],
        ["shipwright:spec-compliance-reviewer", 1],
      ]);
    });

    test("a spawn with no mention is general-purpose; started+completed counts once", () => {
      const blocks = dispatchBlocks(collab.noMention);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]?.input).toEqual({ subagent_type: "general-purpose" });
    });

    test("multi_agent_v1 MCP spawns and wait map like collab items", () => {
      const blocks = dispatchBlocks(collab.mcpSpawnAndWait);
      expect(blocks.map((b) => b.name)).toEqual([
        "Agent",
        "Agent",
        "AgentWait",
      ]);
      expect(
        blocks.map(
          (b) => (b.input as { subagent_type?: string })?.subagent_type,
        ),
      ).toEqual(["shipwright:code-reviewer", "general-purpose", undefined]);
      expect(JSON.stringify(blocks)).not.toContain("diff");
    });

    test("a failed spawn records no dispatch and the prompt never leaves the adapter", () => {
      expect(dispatchBlocks(collab.failedSpawn)).toEqual([]);
      const json = JSON.stringify(dispatchBlocks(collab.twoSpawns));
      expect(json).not.toContain("Run $shipwright");
      expect(json).not.toContain("diff");
    });
  });
});

describe("codex formatInvocation", () => {
  const fmt = (p: string) => codexAdapter.formatInvocation?.(p) ?? p;

  test("rewrites a leading token", () => {
    expect(fmt("/shipwright:dev-task abc")).toBe("$shipwright:dev-task abc");
  });
  test("rewrites a token after a cron header", () => {
    expect(
      fmt("[Cron job: c1] Current time: x\n\n/shipwright:review a/b#1"),
    ).toBe("[Cron job: c1] Current time: x\n\n$shipwright:review a/b#1");
  });
  test("rewrites a token on a later line and mid-sentence", () => {
    expect(fmt("hi\nplease run /a:b now")).toBe("hi\nplease run $a:b now");
  });
  test("rewrites several tokens", () => {
    expect(fmt("/a:b then /c:d")).toBe("$a:b then $c:d");
  });
  test("leaves paths and URLs alone", () => {
    const s =
      "see /usr/local/a:b/c and src/x/y:z and https://h.io/p:q /etc/foo";
    expect(fmt(s)).toBe(s);
  });
  test("leaves fenced code blocks alone", () => {
    const s = "```\n/a:b\n```\n/c:d";
    expect(fmt(s)).toBe("```\n/a:b\n```\n$c:d");
  });
  test("leaves preclaim, header text and existing $ form alone", () => {
    const s = "[preclaim:id:abc123]\n[Cron job: x]\n$a:b";
    expect(fmt(s)).toBe(s);
  });
  test("buildArgs applies the translation to the prompt", () => {
    const args = codexAdapter.buildArgs({ ...base, message: "/a:b x" });
    expect(args[args.length - 1]).toBe("$a:b x");
  });
});
