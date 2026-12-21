import { describe, expect, test } from "bun:test";
import {
  ClaudeAbortedError,
  ClaudeRunError,
  type ClaudeRunResult,
  ClaudeTimeoutError,
  type EarlySessionIdCallback as ClaudeEarlySessionIdCallback,
  type ModelUsage as ClaudeModelUsage,
  type ProgressCallback as ClaudeProgressCallback,
  type TokenUsage as ClaudeTokenUsage,
} from "../claude.ts";
import {
  type EarlySessionIdCallback,
  type ModelUsage,
  type ProgressCallback,
  RunAbortedError,
  RunError,
  type RunResult,
  RunTimeoutError,
  type RuntimeAdapter,
  type RuntimeKind,
  type TokenUsage,
} from "./types.ts";

/** Compile-time mutual assignability check: `true` only when A ≡ B. */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

describe("neutral run error classes", () => {
  test("Claude error names are aliases of the neutral classes", () => {
    expect(ClaudeRunError).toBe(RunError);
    expect(ClaudeTimeoutError).toBe(RunTimeoutError);
    expect(ClaudeAbortedError).toBe(RunAbortedError);
  });

  test("an error thrown as a neutral class satisfies instanceof its Claude alias", () => {
    const timeout = new RunTimeoutError(1000, "idle");
    expect(timeout).toBeInstanceOf(ClaudeTimeoutError);
    expect(timeout.reason).toBe("idle");

    const aborted = new RunAbortedError("sess-1");
    expect(aborted).toBeInstanceOf(ClaudeAbortedError);
    expect(aborted.sessionId).toBe("sess-1");

    const runErr = new RunError("boom", 529, "overloaded", "sess-2");
    expect(runErr).toBeInstanceOf(ClaudeRunError);
    expect(runErr.apiErrorStatus).toBe(529);
    expect(runErr.resultMessage).toBe("overloaded");
    expect(runErr.sessionId).toBe("sess-2");
  });

  test("an error thrown as a Claude alias satisfies instanceof the neutral class", () => {
    expect(new ClaudeTimeoutError(5000)).toBeInstanceOf(RunTimeoutError);
    expect(new ClaudeAbortedError()).toBeInstanceOf(RunAbortedError);
    expect(new ClaudeRunError("x", undefined, "", undefined)).toBeInstanceOf(
      RunError,
    );
  });

  test("error names and messages are unchanged from the Claude classes", () => {
    const timeout = new RunTimeoutError(30_000);
    expect(timeout.name).toBe("ClaudeTimeoutError");
    expect(timeout.reason).toBe("ceiling");
    expect(timeout.message).toBe(
      "Claude session timed out after 30s (ceiling)",
    );

    const aborted = new RunAbortedError();
    expect(aborted.name).toBe("ClaudeAbortedError");
    expect(aborted.message).toBe("Claude session was cancelled");

    const runErr = new RunError("claude error: x", undefined, "x", undefined);
    expect(runErr.name).toBe("ClaudeRunError");
    expect(runErr.message).toBe("claude error: x");
  });
});

describe("neutral result type", () => {
  test("ClaudeRunResult and RunResult are the same type", () => {
    const sameResult: Equals<ClaudeRunResult, RunResult> = true;
    const sameUsage: Equals<ClaudeTokenUsage, TokenUsage> = true;
    const sameModelUsage: Equals<ClaudeModelUsage, ModelUsage> = true;
    const sameProgress: Equals<ClaudeProgressCallback, ProgressCallback> = true;
    const sameEarly: Equals<
      ClaudeEarlySessionIdCallback,
      EarlySessionIdCallback
    > = true;
    expect([
      sameResult,
      sameUsage,
      sameModelUsage,
      sameProgress,
      sameEarly,
    ]).toEqual([true, true, true, true, true]);
  });

  test("a fully-populated ClaudeRunResult is accepted as a RunResult", () => {
    const claude: ClaudeRunResult = {
      result: "done",
      sessionId: "sess-3",
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 4,
      },
      totalCostUsd: 0.01,
      modelUsage: {
        "model-a": {
          inputTokens: 1,
          outputTokens: 2,
          cacheReadInputTokens: 3,
          cacheCreationInputTokens: 4,
          costUSD: 0.01,
        },
      },
      recoveredFromError: true,
      streamIncomplete: false,
      telemetry: { turns: 1, toolCalls: 0, skillUsage: [] },
    };
    const neutral: RunResult = claude;
    const back: ClaudeRunResult = neutral;
    expect(back).toBe(claude);
    expect(neutral.result).toBe("done");
    expect(neutral.modelUsage?.["model-a"]?.costUSD).toBe(0.01);
  });
});

describe("runtime adapter contract", () => {
  test("a minimal adapter satisfies the RuntimeAdapter shape", () => {
    const kind: RuntimeKind = "claude";
    const adapter: RuntimeAdapter = {
      kind,
      binary: "fake-cli",
      buildArgs: ({ message, resumeSessionId }) =>
        resumeSessionId ? ["-r", resumeSessionId, message] : [message],
      isResumeArgs: (args) => args.includes("-r"),
      interpretLine: (line) => {
        try {
          const parsed = JSON.parse(line) as { sid?: string };
          return parsed.sid
            ? { kind: "session_init", sessionId: parsed.sid }
            : undefined;
        } catch {
          return undefined;
        }
      },
      isTransientError: (err) => err instanceof RunError,
      classifyFailure: ({ exitCode }) =>
        exitCode === 0 ? undefined : new Error(`exited ${exitCode}`),
      normalizeResult: (event) => ({
        usage: event.usage,
        totalCostUsd: event.totalCostUsd,
        modelUsage: event.modelUsage,
      }),
    };

    expect(
      adapter.buildArgs({
        message: "hi",
        resumeSessionId: "s",
        model: "m",
        allowedTools: [],
      }),
    ).toEqual(["-r", "s", "hi"]);
    expect(adapter.isResumeArgs(["-r", "s"])).toBe(true);
    expect(adapter.interpretLine('{"sid":"abc"}')).toEqual({
      kind: "session_init",
      sessionId: "abc",
    });
    expect(adapter.interpretLine("not json")).toBeUndefined();
    expect(adapter.isTransientError(new RunError("x", undefined, "", ""))).toBe(
      true,
    );
  });
});
