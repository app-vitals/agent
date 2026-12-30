/**
 * Runtime adapter contract and runtime-neutral run types.
 *
 * A "runtime" is a coding-agent CLI the agent process spawns once per run
 * (today only the Claude Code CLI, driven by `runtime/claude.ts`). Everything
 * a runtime-agnostic run loop needs from a specific CLI is captured by the
 * `RuntimeAdapter` hooks below; everything the run loop hands back to its
 * callers (`RunResult`, the `Run*Error` classes, the usage/progress shapes) is
 * defined here once and aliased under its historical Claude name in
 * `runtime/claude.ts`.
 *
 * Line references (`claude.ts:N`) point at `runtime/claude.ts` as of the
 * commit that introduced this file; they show which Claude behavior each hook
 * generalizes. This file defines types only and changes no behavior.
 */
import type { ProgressPhase } from "@app-vitals/agent-lib/progress-phases";
import type { ContentBlock } from "../progress-milestones.ts";
import type { RunTelemetry } from "../run-telemetry.ts";

export type { RunTelemetry } from "../run-telemetry.ts";

/** Which coding-agent CLI a run is driven by. */
export type RuntimeKind = "claude" | "codex";

// ---------------------------------------------------------------------------
// Usage and cost
// ---------------------------------------------------------------------------

/**
 * Aggregate token usage for a run, snake_case as the Claude CLI emits it on
 * the terminal `result` event and on each `assistant` line's `message.usage`.
 * Adapters for other runtimes normalize their own counters into this shape
 * (see `RuntimeAdapter.normalizeResult`).
 */
export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/**
 * Per-model token usage entry, as emitted by the Claude CLI's `modelUsage`
 * map (camelCase) — distinct from the snake_case top-level `usage` shape.
 */
export interface ModelUsageEntry {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUSD: number;
  webSearchRequests?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
}

/** Per-model token usage map: model name → ModelUsageEntry. */
export type ModelUsage = Record<string, ModelUsageEntry>;

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

/**
 * The outcome of one successful run. `ClaudeRunResult` (claude.ts) is an alias
 * of this type.
 */
export interface RunResult {
  /** Final assistant text; empty when `streamIncomplete`. */
  result: string;
  sessionId?: string;
  usage?: TokenUsage;
  totalCostUsd?: number;
  modelUsage?: ModelUsage;
  /** True when the first attempt failed and a resumed retry succeeded. */
  recoveredFromError?: boolean;
  /**
   * True when the stream ended cleanly (no process error) but never emitted a
   * terminal `result` event. In that case `result` is empty and `modelUsage`
   * carries whatever per-model usage was accumulated from the `assistant`
   * lines (costUSD unknown → 0), rather than throwing all of it away.
   *
   * Caveat: this accumulated `modelUsage` (and the partial usage attached to
   * `RunTimeoutError`/`RunError`) undercounts `outputTokens`. Each
   * `assistant` line's `usage.output_tokens` only reflects *visible* output —
   * extended-thinking tokens are billed as output but often come back with an
   * empty/redacted `thinking` field, so they never show up in that per-line
   * total. Only the terminal `result` event's `modelUsage` is authoritative;
   * treat any partial/incomplete usage as a lower bound, not a true count.
   * Confirmed against real `claude -p --output-format stream-json --verbose`
   * captures during CSU-1.1 validation — see anthropics/claude-code#27361 and
   * #64153.
   */
  streamIncomplete?: boolean;
  /**
   * Per-run measurement accumulated from the `assistant` stream lines: the
   * first-turn context baseline, turn/tool-call counts, and per-skill token
   * attribution (see `run-telemetry.ts`). Present whenever the stream was
   * consumed at all — including the `streamIncomplete` return shape — and
   * carried as `partialTelemetry` on the thrown error types. Always a lower
   * bound on output tokens for the same reason `modelUsage` is (see above).
   */
  telemetry?: RunTelemetry;
}

// ---------------------------------------------------------------------------
// Callbacks
// ---------------------------------------------------------------------------

/**
 * Callback fired as each new assistant turn/message completes (a new distinct
 * `message.id` is observed), receiving the running accumulated per-model total.
 * The passed map is a fresh snapshot — safe to retain without it mutating.
 *
 * The optional second argument is a generic progress phase (see
 * `@app-vitals/agent-lib/progress-phases`) derived from the tool_use/thinking/text
 * blocks in `message.content` — fired whenever the phase changes from the
 * last one fired for this run (see `_consumeStream`'s phase-collapse logic).
 * Purely additive: existing single-arg callbacks keep typechecking unchanged.
 *
 * A new Skill or Agent dispatch also fires it, with a telemetry snapshot as a
 * third argument: see {@link TelemetryProgressCallback}.
 */
export type ProgressCallback = (
  modelUsage: ModelUsage,
  phase?: ProgressPhase,
) => void;

/**
 * A {@link ProgressCallback} that also reads the telemetry snapshot. The run
 * loop passes it only when a new Skill or Agent dispatch appears on the stream,
 * so its presence means "new dispatch". That fire has no `phase`, and its
 * `modelUsage` is empty when no usage has arrived yet. The two types are
 * assignable to each other, so this one can be passed wherever a
 * `ProgressCallback` is accepted.
 */
export type TelemetryProgressCallback = (
  modelUsage: ModelUsage,
  phase?: ProgressPhase,
  telemetry?: RunTelemetry,
) => void;

/**
 * Callback fired the instant a session id is captured off the stream's
 * leading `system`/`init` line — the earliest point in a run a session id is
 * ever available, strictly before any `ProgressCallback` fire (those only
 * happen on later `assistant` lines). Exists so a caller (and `_runClaude`'s
 * own retry gate) can learn "this run now has an id worth resuming with"
 * without waiting for a terminal result or a thrown error to carry it.
 */
export type EarlySessionIdCallback = (sessionId: string) => void;

// ---------------------------------------------------------------------------
// Errors
//
// The classes keep their historical `name` values and message text
// ("ClaudeRunError", "Claude session timed out ...") so existing consumers
// that match on `err.name` (e.g. chat-poller.ts's "ClaudeAbortedError" check)
// or on the message see no change. claude.ts re-exports each class under its
// Claude name, so `ClaudeTimeoutError === RunTimeoutError` and instanceof
// holds in both directions.
// ---------------------------------------------------------------------------

/**
 * A run that ended in a runtime-reported failure (non-zero exit with or
 * without an error result, or a clean exit whose result is an error).
 * Alias: `ClaudeRunError`.
 */
export class RunError extends Error {
  constructor(
    message: string,
    readonly apiErrorStatus: number | undefined,
    readonly resultMessage: string,
    readonly sessionId: string | undefined,
    /** Accumulated per-model usage at the point of failure, if any. */
    readonly modelUsage?: ModelUsage,
    /** Telemetry accumulated before the failure, if the stream was consumed. */
    readonly partialTelemetry?: RunTelemetry,
  ) {
    super(message);
    this.name = "ClaudeRunError";
  }
}

/**
 * True when the model provider rejected the run's login (401). Only 401
 * counts: a 403, a usage limit, an overload or a timeout is something else.
 */
export function isLoginRejectedError(err: unknown): boolean {
  return err instanceof RunError && err.apiErrorStatus === 401;
}

/**
 * Thrown when a run is cancelled via its AbortSignal (e.g. a chat cancel
 * request surfaced through the heartbeat tick). Mirrors RunTimeoutError /
 * RunError's shape — it carries whatever session id the killed run managed to
 * capture so the session stays resumable (see `_saveSessionFromError`). An
 * aborted run is NEVER retried. Alias: `ClaudeAbortedError`.
 */
export class RunAbortedError extends Error {
  constructor(
    /** Session id captured off the leading system/init line, if one arrived. */
    readonly sessionId?: string,
    /** Per-model usage accumulated before the process was killed, if any. */
    readonly partialModelUsage?: ModelUsage,
    /** Telemetry accumulated before the process was killed, if any. */
    readonly partialTelemetry?: RunTelemetry,
  ) {
    super("Claude session was cancelled");
    this.name = "ClaudeAbortedError";
  }
}

/** Which timer fired: idle-reset (no stdout activity) or the hard ceiling. */
export type ClaudeTimeoutReason = "idle" | "ceiling";
/** Neutral name for {@link ClaudeTimeoutReason}; the declared name stays the Claude one so the exported-surface gate sees no rename. */
export type RunTimeoutReason = ClaudeTimeoutReason;

/**
 * Thrown when a run is killed by the idle-reset timer or the hard ceiling.
 * An `idle` timeout is never retried (the session hung); a `ceiling` one may
 * be. Alias: `ClaudeTimeoutError`.
 */
export class RunTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    /** Which limit fired — idle-reset timer or the hard ceiling. */
    readonly reason: ClaudeTimeoutReason = "ceiling",
    /**
     * Per-model usage accumulated before the process was killed, if any.
     * Always partial by definition — a clean finish never reaches this path.
     */
    readonly partialModelUsage?: ModelUsage,
    /**
     * The session id captured off the leading session-init stream line, if
     * one arrived before the timeout fired. A timed-out run never reaches a
     * terminal result event (the only other source of a session id), so this
     * is the only way a timeout can still carry one.
     */
    readonly sessionId?: string,
    /** Telemetry accumulated before the process was killed, if any. */
    readonly partialTelemetry?: RunTelemetry,
  ) {
    super(`Claude session timed out after ${timeoutMs / 1000}s (${reason})`);
    this.name = "ClaudeTimeoutError";
  }
}

// ---------------------------------------------------------------------------
// Runtime events (output of the per-line interpreter)
// ---------------------------------------------------------------------------

/**
 * The run's session id became known. Claude: the leading
 * `{"type":"system","subtype":"init","session_id":...}` line (claude.ts:341-356).
 * The run loop keeps only the first one and fires `EarlySessionIdCallback`.
 */
interface RuntimeSessionInitEvent {
  kind: "session_init";
  sessionId: string;
}

/**
 * One assistant turn (or a partial line of one). Claude: an `assistant` line
 * (claude.ts:358-421). The run loop feeds `content` to telemetry and progress
 * phases on every line, and accumulates `usage` into `ModelUsage` once per
 * distinct `messageId` (claude.ts:384-415).
 */
export interface RuntimeTurnEvent {
  kind: "turn";
  /** Dedupe key for usage accumulation; usage is ignored without it. */
  messageId?: string;
  /** Model that produced the turn; the run loop defaults to "unknown". */
  model?: string;
  usage?: TokenUsage;
  content?: ContentBlock[];
  /** Set on sub-agent turns: the parent session's tool_use id. */
  parentToolUseId?: string;
}

/**
 * The terminal result of the run. Claude: the `result` line
 * (claude.ts:337-340), whose snake_case fields are mapped onto this shape.
 */
export interface RuntimeResultEvent {
  kind: "result";
  result: string;
  sessionId?: string;
  isError: boolean;
  /** Upstream API HTTP status on an error result, if reported. */
  apiErrorStatus?: number;
  usage?: TokenUsage;
  totalCostUsd?: number;
  modelUsage?: ModelUsage;
}

/** Every event an adapter's line interpreter can yield. */
export type RuntimeEvent =
  | RuntimeSessionInitEvent
  | RuntimeTurnEvent
  | RuntimeResultEvent;

/**
 * A per-run line interpreter. May return several events for one line (e.g. a
 * text block for progress plus the terminal result) or none.
 */
export type RuntimeLineInterpreter = (
  line: string,
) => RuntimeEvent | readonly RuntimeEvent[] | undefined;

// ---------------------------------------------------------------------------
// Adapter hook inputs and outputs
// ---------------------------------------------------------------------------

/** Inputs to `RuntimeAdapter.buildArgs`, already resolved by the run loop. */
export interface RuntimeArgsInput {
  /** The prompt for this run. */
  message: string;
  /** Session to resume, or undefined for a fresh session. */
  resumeSessionId?: string;
  model: string;
  fallbackModel?: string;
  effortLevel?: string;
  /** Tools to allow, already merged with the floor and deduplicated. */
  allowedTools: readonly string[];
}

/** Everything known about a finished process, for failure classification. */
export interface RuntimeFailureInput {
  exitCode: number;
  /** The terminal result event, if one arrived. */
  result?: RuntimeResultEvent;
  /** Per-model usage accumulated from turn events. */
  modelUsage: ModelUsage;
  stderr: string;
  /** Full raw stdout, for a diagnostic when nothing else is available. */
  raw: string;
  /** Session id from a `session_init` event, if one arrived. */
  earlySessionId?: string;
  telemetry: RunTelemetry;
}

/** Usage and cost fields of a `RunResult`, normalized from a result event. */
export interface NormalizedRunUsage {
  usage?: TokenUsage;
  totalCostUsd?: number;
  modelUsage?: ModelUsage;
}

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

/**
 * What a coding-agent CLI must provide to plug into the runtime-neutral run
 * loop. The loop itself (spawn, cgroup containment, idle/ceiling timers,
 * abort, per-session serialization, session persistence, the resume retry)
 * stays runtime-agnostic; each hook below replaces one Claude-specific piece
 * of `runtime/claude.ts`.
 */
export interface RuntimeAdapter {
  /** Which runtime this adapter drives. */
  kind: RuntimeKind;

  /**
   * Executable spawned for each run. Claude: `"claude"`, spawned as
   * `[binary, ...args]` (claude.ts:505, claude.ts:511).
   */
  binary: string;

  /**
   * Build the CLI argv (excluding the binary) for one attempt. Claude
   * (`_buildArgs`, claude.ts:238-277): `-p --output-format stream-json
   * --verbose --permission-mode acceptEdits --allowedTools <tools...> --model
   * <model>`, then `--fallback-model` / `--effort` when set, then
   * `-r <resumeSessionId>` when resuming (claude.ts:271-273), then the
   * message last.
   */
  buildArgs(input: RuntimeArgsInput): string[];

  /**
   * Optional: rewrite how a skill invocation is spelled in a prompt for this
   * runtime. Claude keeps `/plugin:skill` (identity); Codex expands skills
   * from `$plugin:skill`. Adapters apply it inside `buildArgs`, so every
   * prompt path (cron, loop, Slack, chat, resume, preCheck output) is covered.
   */
  formatInvocation?(prompt: string): string;

  /**
   * Optional: feed the prompt on stdin. Given the argv from `buildArgs`,
   * returns the argv to spawn and the text to write to the child's stdin
   * (which the run loop then closes). Absent for CLIs that take the prompt as
   * an argument (Claude).
   */
  prepareSpawn?(args: readonly string[]): { args: string[]; stdin: string };

  /**
   * Resume semantics: whether `args` (as returned by `buildArgs`) resume an
   * existing session. Claude: `args.includes("-r")` (claude.ts:619), used to
   * drop the first-turn context baseline from telemetry because a resumed
   * first turn replays prior conversation. Resuming itself is expressed by
   * passing `resumeSessionId` to `buildArgs`: the run loop resumes with the
   * stored session id at call start (claude.ts:789-793) and, after a
   * retry-eligible failure, retries once resuming the known, captured or
   * error-carried session id (claude.ts:856-901), marking the result
   * `recoveredFromError`.
   */
  isResumeArgs(args: readonly string[]): boolean;

  /**
   * Per-line event interpreter: map one stdout line (already split on
   * newlines, untrimmed) to a runtime event, or `undefined` to ignore it.
   * Must never throw on malformed input. Claude (`handleLine`,
   * claude.ts:324-422): blank and non-JSON lines are skipped
   * (claude.ts:325-334); `result` → `RuntimeResultEvent` (claude.ts:337-340);
   * `system`/`init` → `RuntimeSessionInitEvent` (claude.ts:341-356);
   * `assistant` → `RuntimeTurnEvent` (claude.ts:358-421); everything else
   * (e.g. `user`) is ignored (claude.ts:358). Every non-blank line resets the
   * idle timer regardless of what this returns (claude.ts:327).
   */
  interpretLine(line: string): RuntimeEvent | undefined;

  /**
   * Optional: build a fresh interpreter for ONE run, given that run's argv
   * (as returned by `buildArgs`). Use it when interpretation needs per-run
   * state (the Codex adapter tracks the current thread and cumulative usage).
   * The run loop prefers it over the stateless `interpretLine`.
   */
  createLineInterpreter?(args: readonly string[]): RuntimeLineInterpreter;

  /**
   * Transient-error predicate: true when a failed attempt should be re-run
   * once from scratch (NOT resumed), before and independent of the resume
   * retry. A transient failure is also excluded from the resume retry so the
   * two never stack. Claude: `_isConnectionLostMidResponse`
   * (claude.ts:146-153) — a `RunError` whose `resultMessage` contains
   * "Connection lost mid-response" — consumed by `_spawn`
   * (claude.ts:713-743) and the `retryBlocked` gate (claude.ts:885-888).
   */
  isTransientError(err: unknown): boolean;

  /**
   * Message reported (Sentry `captureMessage`) when the run loop re-runs an
   * attempt because `isTransientError` matched. Optional so the run loop stays
   * free of runtime-specific wording; when absent the loop reports a generic
   * message naming `kind`. Claude: "Claude spawn: Connection lost
   * mid-response — retrying once (session <id>)" (claude.ts:730-734).
   */
  describeTransientRetry?(err: unknown): string;

  /**
   * Error classification for a process that was neither aborted nor timed
   * out (those are classified by the run loop as `RunAbortedError` /
   * `RunTimeoutError` first, claude.ts:626-638). Returns the error to throw,
   * or `undefined` when the run succeeded (or ended `streamIncomplete`).
   * Claude (claude.ts:640-690): a non-zero exit with an error result →
   * `RunError` carrying the API status, result text and session id; a
   * non-zero exit with accumulated usage but no error result → `RunError`
   * with the stderr diagnostic; any other non-zero exit → plain `Error`; a
   * zero exit with no result → `undefined` (the loop returns the
   * `streamIncomplete` shape, claude.ts:669-679); a zero exit with an error
   * result → `RunError`.
   */
  classifyFailure(input: RuntimeFailureInput): Error | undefined;

  /**
   * Usage and cost normalization for a successful terminal result. Claude
   * (claude.ts:692-699): the result event's `usage`, `total_cost_usd` and
   * `modelUsage` pass through unchanged. Per-turn usage accumulation into
   * `ModelUsage` (claude.ts:384-415) is done by the run loop from
   * `RuntimeTurnEvent.usage`, so an adapter only maps its own per-turn
   * counters onto `TokenUsage` in `interpretLine`.
   */
  normalizeResult(event: RuntimeResultEvent): NormalizedRunUsage;
}
