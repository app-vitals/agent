/**
 * The Claude Code CLI as a `RuntimeAdapter`: argv, stream-json line
 * interpretation, `-r` resume detection, error classification and result
 * normalization. The process supervision around it lives in
 * `./agent-run/supervisor.ts`.
 */
import {
  type ModelUsage,
  type NormalizedRunUsage,
  RunError,
  type RuntimeAdapter,
  type RuntimeArgsInput,
  type RuntimeEvent,
  type RuntimeFailureInput,
  type RuntimeResultEvent,
  type TokenUsage,
} from "./agent-run/types.ts";
import type { ContentBlock } from "./progress-milestones.ts";

/**
 * The terminal `result` stream event. Its fields are byte-identical in shape to
 * what the old `--output-format json` single-blob mode returned, plus the
 * stream discriminator (`type`/`subtype`).
 */
interface ClaudeResultEvent {
  type: "result";
  subtype?: string;
  result: string;
  session_id: string;
  is_error: boolean;
  api_error_status?: number;
  usage?: TokenUsage;
  total_cost_usd?: number;
  modelUsage?: ModelUsage;
}

/** One `assistant` stream event — carries a turn's usage keyed by message id. */
interface ClaudeAssistantEvent {
  type: "assistant";
  message: {
    id: string;
    role?: string;
    model?: string;
    usage?: TokenUsage;
    content?: ContentBlock[];
  };
  /** Set on sub-agent turns: the parent session's `Agent` tool_use id. */
  parent_tool_use_id?: string | null;
}

/**
 * Substring match against the Claude CLI's own error text for a transient
 * network drop between the CLI process and the Anthropic API mid-stream
 * (Sentry issue 7616867192 / SENTRY-47, e.g. "API Error: Connection lost
 * mid-response. The response above may be incomplete.") — distinct from
 * other `is_error` failures (auth, rate limits, etc.), which are not
 * eligible for the supervisor's single transient-error retry.
 */
const CONNECTION_LOST_MID_RESPONSE = "Connection lost mid-response";

function _isConnectionLostMidResponse(err: unknown): err is RunError {
  return (
    err instanceof RunError &&
    // resultMessage can be undefined at runtime (CLI is_error result with no
    // result text); a TypeError here would mask the original ClaudeRunError.
    err.resultMessage?.includes(CONNECTION_LOST_MID_RESPONSE) === true
  );
}

function _buildArgs(input: RuntimeArgsInput): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    ...input.allowedTools,
    "--model",
    input.model,
    ...(input.fallbackModel ? ["--fallback-model", input.fallbackModel] : []),
    ...(input.effortLevel ? ["--effort", input.effortLevel] : []),
  ];

  if (input.resumeSessionId) {
    args.push("-r", input.resumeSessionId);
  }

  args.push(input.message);
  return args;
}

/**
 * Map one stream-json stdout line to a runtime event. Blank and non-JSON
 * lines, and event types other than result/system-init/assistant (e.g.
 * `user`), are ignored.
 */
function _interpretLine(rawLine: string): RuntimeEvent | undefined {
  const line = rawLine.trim();
  if (!line) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined; // skip stray non-JSON lines
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const event = parsed as { type?: string };

  if (event.type === "result") {
    const r = parsed as ClaudeResultEvent;
    return {
      kind: "result",
      // Passed through as-is: the CLI can omit `result` on an is_error
      // result, and the error text below must render exactly as before.
      result: r.result,
      sessionId: r.session_id,
      isError: Boolean(r.is_error),
      apiErrorStatus: r.api_error_status,
      usage: r.usage,
      totalCostUsd: r.total_cost_usd,
      modelUsage: r.modelUsage,
    };
  }
  if (event.type === "system") {
    const system = parsed as { subtype?: string; session_id?: string };
    if (system.subtype === "init" && system.session_id) {
      return { kind: "session_init", sessionId: system.session_id };
    }
    return undefined;
  }
  if (event.type !== "assistant") return undefined;

  const { message, parent_tool_use_id: parentToolUseId } =
    parsed as ClaudeAssistantEvent;
  return {
    kind: "turn",
    messageId: message?.id,
    model: message?.model,
    usage: message?.usage,
    content: message?.content,
    parentToolUseId: parentToolUseId ?? undefined,
  };
}

function _classifyFailure(input: RuntimeFailureInput): Error | undefined {
  const {
    exitCode,
    result,
    modelUsage,
    stderr,
    raw,
    earlySessionId,
    telemetry,
  } = input;

  if (exitCode !== 0) {
    if (result?.isError) {
      return new RunError(
        `claude exited ${exitCode}: api_error_status=${result.apiErrorStatus ?? "unknown"} ${result.result}`,
        result.apiErrorStatus,
        result.result ?? "",
        result.sessionId,
        result.modelUsage ?? modelUsage,
        telemetry,
      );
    }
    // A truncated stream that still carried some usage: surface it on the
    // error rather than discarding it.
    if (Object.keys(modelUsage).length > 0) {
      const diagnostic = stderr.trim() || "stream truncated";
      return new RunError(
        `claude exited ${exitCode}: ${diagnostic}`,
        undefined,
        diagnostic,
        result?.sessionId ?? earlySessionId,
        modelUsage,
        telemetry,
      );
    }
    return new Error(
      `claude exited ${exitCode}: ${stderr.trim() || raw.trim()}`,
    );
  }

  // Clean exit with no result: not a failure — the supervisor returns the
  // streamIncomplete shape.
  if (!result) return undefined;
  if (result.isError) {
    return new RunError(
      `claude error: ${result.result}`,
      result.apiErrorStatus,
      result.result ?? "",
      result.sessionId,
      result.modelUsage ?? modelUsage,
      telemetry,
    );
  }
  return undefined;
}

function _normalizeResult(event: RuntimeResultEvent): NormalizedRunUsage {
  return {
    usage: event.usage,
    totalCostUsd: event.totalCostUsd,
    modelUsage: event.modelUsage,
  };
}

/** The Claude Code CLI runtime adapter. */
export const claudeAdapter: RuntimeAdapter = {
  kind: "claude",
  binary: "claude",
  buildArgs: _buildArgs,
  formatInvocation: (prompt) => prompt,
  isResumeArgs: (args) => args.includes("-r"),
  interpretLine: _interpretLine,
  isTransientError: _isConnectionLostMidResponse,
  describeTransientRetry: (err) =>
    `Claude spawn: Connection lost mid-response — retrying once (session ${
      (err instanceof RunError ? err.sessionId : undefined) ?? "unknown"
    })`,
  classifyFailure: _classifyFailure,
  normalizeResult: _normalizeResult,
};
