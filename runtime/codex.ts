/**
 * The OpenAI Codex CLI as a `RuntimeAdapter`: argv, `--json` event-line
 * interpretation, `exec resume` handling, error classification and result
 * normalization. Process supervision lives in `./agent-run/supervisor.ts`.
 *
 * Flags verified against Codex CLI 0.179.0 (`codex exec --help`,
 * `codex exec resume --help`):
 *  - `exec` takes `--json`, `--skip-git-repo-check`, `-m/--model` and
 *    `-s/--sandbox <read-only|workspace-write|danger-full-access>`.
 *  - `exec resume [SESSION_ID] [PROMPT]` takes `--json`,
 *    `--skip-git-repo-check`, `-m` and `--dangerously-bypass-approvals-and-sandbox`
 *    but NOT `-s`, so a resumed turn bypasses the sandbox with that flag
 *    instead; a fresh turn uses `--sandbox danger-full-access`.
 *  - `exec` never prompts for approval (non-interactive), so no approval flag
 *    is passed.
 *  - The prompt is `-` (read from stdin); the run loop writes it and closes
 *    stdin (see `prepareSpawn`).
 */
import {
  type NormalizedRunUsage,
  RunError,
  type RuntimeAdapter,
  type RuntimeArgsInput,
  type RuntimeEvent,
  type RuntimeFailureInput,
  type RuntimeResultEvent,
  type TokenUsage,
} from "./agent-run/types.ts";

interface CodexUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
}

/** A thread id is a UUID; anything else (blank, flag-like) is unusable. */
const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Marks the stdin prompt placeholder as the final argv element. */
const STDIN_PROMPT = "-";

function _buildArgs(input: RuntimeArgsInput): string[] {
  const threadId = input.resumeSessionId?.trim();
  // A missing or unreadable thread id falls back to a fresh session.
  const resume = threadId !== undefined && THREAD_ID_PATTERN.test(threadId);
  const args = resume
    ? [
        "exec",
        "resume",
        "--json",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
      ]
    : [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        "danger-full-access",
      ];
  if (input.model) args.push("-m", input.model);
  if (resume) args.push(threadId);
  // The prompt travels on stdin; `prepareSpawn` swaps the placeholder.
  args.push(input.message);
  return args;
}

/** Replace the trailing prompt with `-` and hand it back as stdin text. */
function _prepareSpawn(args: readonly string[]): {
  args: string[];
  stdin: string;
} {
  return {
    args: [...args.slice(0, -1), STDIN_PROMPT],
    stdin: args[args.length - 1] ?? "",
  };
}

function _toTokenUsage(u: CodexUsage | undefined): TokenUsage | undefined {
  if (!u) return undefined;
  const cached = u.cached_input_tokens ?? 0;
  return {
    // Codex reports cached tokens inside input_tokens; split them out.
    input_tokens: Math.max(0, (u.input_tokens ?? 0) - cached),
    output_tokens: u.output_tokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

/**
 * Map one `--json` stdout line to a runtime event. Blank/non-JSON lines and
 * unrelated events are ignored. The last `agent_message` item becomes the
 * result text (the run loop keeps the last result event).
 */
function _interpretLine(rawLine: string): RuntimeEvent | undefined {
  const line = rawLine.trim();
  if (!line) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const event = parsed as {
    type?: string;
    thread_id?: string;
    usage?: CodexUsage;
    item?: { type?: string; text?: string };
    error?: { message?: string };
  };

  switch (event.type) {
    case "thread.started":
      return event.thread_id
        ? { kind: "session_init", sessionId: event.thread_id }
        : undefined;
    case "item.completed":
      if (event.item?.type !== "agent_message") return undefined;
      return {
        kind: "result",
        result: event.item.text ?? "",
        isError: false,
      };
    case "turn.completed":
      return {
        kind: "turn",
        messageId: "codex-turn",
        usage: _toTokenUsage(event.usage),
      };
    case "turn.failed":
      return {
        kind: "result",
        result: event.error?.message ?? "Codex turn failed",
        isError: true,
      };
    default:
      return undefined;
  }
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
  const sessionId = result?.sessionId ?? earlySessionId;

  if (result?.isError) {
    return new RunError(
      `codex error: ${result.result}`,
      result.apiErrorStatus,
      result.result ?? "",
      sessionId,
      result.modelUsage ?? modelUsage,
      telemetry,
    );
  }
  if (exitCode !== 0) {
    const detail = stderr.trim() || raw.trim();
    if (Object.keys(modelUsage).length > 0) {
      return new RunError(
        `codex exited ${exitCode}: ${detail}`,
        undefined,
        detail,
        sessionId,
        modelUsage,
        telemetry,
      );
    }
    return new Error(`codex exited ${exitCode}: ${detail}`);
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

/** The Codex CLI runtime adapter. */
export const codexAdapter: RuntimeAdapter = {
  kind: "codex",
  binary: "codex",
  buildArgs: _buildArgs,
  prepareSpawn: _prepareSpawn,
  isResumeArgs: (args) => args[0] === "exec" && args[1] === "resume",
  interpretLine: _interpretLine,
  // No known transient signature; the supervisor's resume retry still applies.
  isTransientError: () => false,
  classifyFailure: _classifyFailure,
  normalizeResult: _normalizeResult,
};
