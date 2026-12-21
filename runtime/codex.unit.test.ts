import { describe, expect, mock, test } from "bun:test";
import { RunError, type RuntimeEvent } from "./agent-run/types.ts";
import { codexAdapter } from "./codex.ts";
import {
  lines as cleanLines,
  THREAD_ID,
} from "./fixtures/codex-json/clean-turn.ts";
import { lines as resumedLines } from "./fixtures/codex-json/resumed-turn.ts";

const base = { message: "hello world", model: "gpt-x", allowedTools: [] };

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
    const events = interpret(cleanLines);
    expect(events[0]).toEqual({ kind: "session_init", sessionId: THREAD_ID });
    expect(events.find((e) => e.kind === "turn")).toMatchObject({
      usage: {
        input_tokens: 200,
        cache_read_input_tokens: 1000,
        output_tokens: 40,
      },
    });
    expect(events.at(-2)).toMatchObject({ kind: "result", result: "Done." });
  });

  test("resumed turn re-announces the same thread id", () => {
    expect(interpret(resumedLines)[0]).toEqual({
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
