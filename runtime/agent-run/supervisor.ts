/**
 * Runtime-neutral run supervisor.
 *
 * Owns everything about running a coding-agent CLI that does not depend on
 * which CLI it is: the per-session queue, spawn with cgroup containment and
 * tree kill, the idle and ceiling timers, abort handling, the transient-error
 * and resume retries, session persistence, child env building, session-activity
 * registration and Sentry reporting. Everything runtime-specific (argv, stdout
 * line interpretation, resume detection, error classification, result
 * normalization) comes from the `RuntimeAdapter` passed in.
 *
 * This module must stay free of provider names (enforced by
 * supervisor.unit.test.ts): any provider wording reaches it through the
 * adapter or the options below.
 */

import { buildChildEnv } from "@app-vitals/agent-lib/child-env";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import {
  calculateCost,
  normalizeModelToRateKey,
} from "@app-vitals/agent-lib/pricing";
import type { ProgressPhase } from "@app-vitals/agent-lib/progress-phases";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import {
  createRunCgroup,
  killTree,
  markCgroupUnavailable,
  removeRunCgroup,
} from "../process-tree-kill.ts";
import { phaseForBlock } from "../progress-milestones.ts";
import {
  type RunTelemetry,
  RunTelemetryAccumulator,
} from "../run-telemetry.ts";
import { sessionActivity } from "../session-activity.ts";
import {
  type EarlySessionIdCallback,
  isLoginRejectedError,
  type ModelUsage,
  type ProgressCallback,
  RunAbortedError,
  RunError,
  type RunResult,
  RunTimeoutError,
  type RunTimeoutReason,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeLineInterpreter,
  type RuntimeResultEvent,
  type RuntimeTurnEvent,
  type TelemetryProgressCallback,
  type TokenUsage,
} from "./types.ts";

/** Session-key → runtime session id store used for resume. */
export interface RunSessionStore {
  get: (key: string) => Promise<string | undefined> | string | undefined;
  set: (key: string, id: string) => Promise<void> | void;
  clear?: (key: string) => Promise<void> | void;
}

/**
 * Model and tool configuration for one attempt, resolved by the caller at the
 * moment the argv is built (call start, and again for a resume retry).
 */
interface RunArgsConfig {
  model: string;
  fallbackModel?: string;
  effortLevel?: string;
  /** Tools to allow, already merged with any floor and deduplicated. */
  allowedTools: readonly string[];
}

/** Dependencies and settings for {@link createRunSupervisor}. */
export interface RunSupervisorOptions {
  adapter: RuntimeAdapter;
  spawner: typeof Bun.spawn;
  sessions: RunSessionStore;
  /** Working directory of the spawned CLI. */
  workspace: string;
  sentryClient?: ErrorCapturingClient;
  /** Hard ceiling: set once per attempt, never reset. */
  timeoutMs: number;
  /** Idle-reset timeout: restarted on every non-blank stdout line. */
  idleTimeoutMs: number;
  /** Construction-time progress callback, fired beside the per-call one. */
  onProgress?: ProgressCallback;
  /** Resolves model/tool config each time an argv is built. */
  resolveArgsConfig: () => RunArgsConfig;
}

/** One run: the function {@link createRunSupervisor} returns. */
type RunFunction = (
  message: string,
  sessionKey?: string,
  onProgress?: ProgressCallback,
  signal?: AbortSignal,
  extraEnv?: Record<string, string>,
  onEarlySessionId?: EarlySessionIdCallback,
) => Promise<RunResult>;

interface ConsumedStream {
  result?: RuntimeResultEvent;
  modelUsage: ModelUsage;
  raw: string;
  sessionId?: string;
  telemetry: RunTelemetry;
}

/** Deep-clone a ModelUsage map so callbacks get an immutable snapshot. */
function _snapshotUsage(usage: ModelUsage): ModelUsage {
  const out: ModelUsage = {};
  for (const [model, entry] of Object.entries(usage)) {
    out[model] = { ...entry };
  }
  return out;
}

/**
 * Price per-turn accumulated usage from the pricing table: fills each model's
 * `costUSD` and returns the summed usage and total cost. Unknown models price
 * at 0. Used when a runtime's result carries no usage or cost of its own.
 */
function _priceAccumulated(accumulated: ModelUsage): {
  usage: TokenUsage;
  totalCostUsd: number;
  modelUsage: ModelUsage;
} {
  const modelUsage = _snapshotUsage(accumulated);
  const usage: TokenUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let totalCostUsd = 0;
  for (const [model, entry] of Object.entries(modelUsage)) {
    const turn: TokenUsage = {
      input_tokens: entry.inputTokens,
      output_tokens: entry.outputTokens,
      cache_read_input_tokens: entry.cacheReadInputTokens,
      cache_creation_input_tokens: entry.cacheCreationInputTokens,
    };
    entry.costUSD = calculateCost(
      turn,
      normalizeModelToRateKey(model) ?? model,
    );
    totalCostUsd += entry.costUSD;
    usage.input_tokens += turn.input_tokens;
    usage.output_tokens += turn.output_tokens;
    usage.cache_read_input_tokens += turn.cache_read_input_tokens;
    usage.cache_creation_input_tokens += turn.cache_creation_input_tokens;
  }
  return { usage, totalCostUsd, modelUsage };
}

function _errorSessionId(err: unknown): string | undefined {
  return err instanceof RunError ||
    err instanceof RunTimeoutError ||
    err instanceof RunAbortedError
    ? err.sessionId
    : undefined;
}

/**
 * Create a run function that supervises one CLI process per attempt, driven by
 * `options.adapter`.
 */
export function createRunSupervisor(
  options: RunSupervisorOptions,
): RunFunction {
  const {
    adapter,
    spawner,
    sessions,
    workspace,
    sentryClient,
    timeoutMs,
    idleTimeoutMs,
    onProgress,
    resolveArgsConfig,
  } = options;

  // Per-session queue: ensures messages on the same thread run serially
  const sessionQueues = new Map<string, Promise<unknown>>();

  function _enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = sessionQueues.get(key) ?? Promise.resolve();
    const next = prev
      .then(
        () => fn(),
        () => fn(),
      )
      .finally(() => {
        if (sessionQueues.get(key) === next) sessionQueues.delete(key);
      });
    sessionQueues.set(key, next);
    return next as Promise<T>;
  }

  function _buildArgs(
    message: string,
    resumeSessionId: string | undefined,
  ): string[] {
    return adapter.buildArgs({
      message,
      resumeSessionId,
      ...resolveArgsConfig(),
    });
  }

  /**
   * Consume an NDJSON stdout stream incrementally. Each non-blank line resets
   * the idle timer and is handed to the adapter's interpreter; turn events
   * accumulate per-model usage (deduped by message id) and fire progress, a new
   * Skill/Agent dispatch fires progress with a telemetry snapshot, the
   * first session-init event fires `onEarlySessionId`, and the last result
   * event is kept. Lines the adapter ignores are skipped without losing prior
   * accumulation.
   */
  async function _consumeStream(
    stream: ReadableStream<Uint8Array>,
    onLine?: () => void,
    perCallOnProgress?: ProgressCallback,
    onEarlySessionId?: EarlySessionIdCallback,
    interpret: RuntimeLineInterpreter = (l) => adapter.interpretLine(l),
  ): Promise<ConsumedStream> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const accumulated: ModelUsage = {};
    const seenMessageIds = new Set<string>();
    const telemetry = new RunTelemetryAccumulator();
    let result: RuntimeResultEvent | undefined;
    let buffer = "";
    let raw = "";
    // Last phase fired for THIS _consumeStream call (i.e. this one run
    // invocation) — reset per call, never global/module state. Used to
    // collapse repeated identical phases to a single onProgress fire.
    let lastFiredPhase: ProgressPhase | undefined;
    // Captured off the very first session-init event, if one arrives — the
    // earliest point in the stream a session id is ever available. Populated
    // once and never overwritten, so a stray later init event can't clobber
    // it.
    let earlySessionId: string | undefined;

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      onLine?.();
      const out = interpret(line);
      if (!out) return;
      for (const event of Array.isArray(out) ? out : [out]) handleEvent(event);
    };

    /** Add a turn's usage to the totals; false when there is nothing new. */
    const accumulateUsage = (event: RuntimeTurnEvent): boolean => {
      if (!event.messageId || !event.usage) return false;
      if (seenMessageIds.has(event.messageId)) return false; // dedupe repeated turn lines
      seenMessageIds.add(event.messageId);

      const model = event.model ?? "unknown";
      telemetry.observeUsage(
        event.messageId,
        model,
        event.usage,
        event.parentToolUseId,
      );
      let entry = accumulated[model];
      if (!entry) {
        entry = {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0, // authoritative cost is only known from the result event
        };
        accumulated[model] = entry;
      }
      entry.inputTokens += event.usage.input_tokens ?? 0;
      // NOTE: per-turn output_tokens excludes extended-thinking tokens
      // (billed as output, but the thinking content is often redacted before
      // it reaches this line) — this accumulation undercounts true output
      // tokens whenever the result event isn't reached. See
      // `RunResult.streamIncomplete` for the full explanation.
      entry.outputTokens += event.usage.output_tokens ?? 0;
      entry.cacheReadInputTokens += event.usage.cache_read_input_tokens ?? 0;
      entry.cacheCreationInputTokens +=
        event.usage.cache_creation_input_tokens ?? 0;
      return true;
    };

    const handleEvent = (event: RuntimeEvent) => {
      if (event.kind === "result") {
        result = event;
        return;
      }
      if (event.kind === "session_init") {
        if (earlySessionId === undefined && event.sessionId) {
          earlySessionId = event.sessionId;
          // Fired here, on the leading init line — before any turn
          // onProgress fire below, since those only happen on later lines.
          onEarlySessionId?.(earlySessionId);
        }
        return;
      }

      // Tool-call counting and Skill/Agent attribution switches happen on
      // every line (deduped by tool_use id inside the accumulator), before
      // the usage guard — a tool_use-only line carries no `usage` yet.
      const dispatchesBefore = telemetry.dispatchCount;
      telemetry.observeContent(event.content);
      const newDispatch = telemetry.dispatchCount > dispatchesBefore;

      // Walk content for a progress phase BEFORE the usage guard below, so a
      // tool_use-only line (no usage yet) can still fire a phase update. Each
      // block that maps to a phase can fire its own onProgress call — but
      // repeated identical phases collapse to a single fire (only fires when
      // the phase differs from the last one fired this run), so e.g. two
      // consecutive Read blocks fire "reading" once.
      if (Array.isArray(event.content)) {
        for (const block of event.content) {
          const phase = phaseForBlock(block);
          if (phase === undefined || phase === lastFiredPhase) continue;
          lastFiredPhase = phase;
          onProgress?.(_snapshotUsage(accumulated), phase);
          perCallOnProgress?.(_snapshotUsage(accumulated), phase);
        }
      }

      const newUsage = accumulateUsage(event);

      // Fired after this line's usage is counted, so the snapshot includes it,
      // and before the token-only fire, so a debouncing consumer sends the
      // dispatch and the tokens together.
      if (newDispatch) {
        const fireDispatch = (callback?: TelemetryProgressCallback) =>
          callback?.(
            _snapshotUsage(accumulated),
            undefined,
            telemetry.snapshot(),
          );
        fireDispatch(onProgress);
        fireDispatch(perCallOnProgress);
      }

      if (!newUsage) return;

      // Fire both the construction-time-bound closure (kept for back-compat)
      // and the per-call callback (if provided), each with its own snapshot
      // so neither can mutate what the other observes.
      onProgress?.(_snapshotUsage(accumulated));
      perCallOnProgress?.(_snapshotUsage(accumulated));
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        raw += chunk;
        buffer += chunk;
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          handleLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
        }
      }
      const tail = decoder.decode();
      raw += tail;
      buffer += tail;
      handleLine(buffer); // trailing line without a newline
    } finally {
      reader.releaseLock();
    }

    return {
      result,
      modelUsage: accumulated,
      raw,
      sessionId: earlySessionId,
      telemetry: telemetry.snapshot(),
    };
  }

  async function _spawnOnce(
    args: string[],
    perCallOnProgress?: ProgressCallback,
    signal?: AbortSignal,
    extraEnv?: Record<string, string>,
    onEarlySessionId?: EarlySessionIdCallback,
  ): Promise<RunResult> {
    // buildChildEnv strips runtime-only vars (GitHub App key, Slack
    // signing/app secrets, voice keys, SENTRY_DSN, ...): the model's process
    // never needs them, and without SENTRY_DSN a spawned CLI session (and any
    // `bun test` it runs) can't construct a real Sentry client. This is not
    // the agent's own Sentry reporting, which runs in this parent process.
    // extraEnv is layered on last as a per-run override point.
    //
    // Every other variable is passed through: the CLI (and every install/build
    // it runs in turn) inherits the ambient environment, so operator-defined
    // vars and tooling cache vars like npm_config_cache / YARN_CACHE_FOLDER /
    // PIP_CACHE_DIR reach child install processes intact. See
    // plugins/shipwright/references/toolchain-patterns.md ("Environment
    // Passthrough to Install Children") for the one place that is NOT true — a
    // target repo whose task runner enforces a strict env allowlist.
    const spawnEnvironment = buildChildEnv(process.env, extraEnv);
    // Register as a running session (waits while a tool-cache clear is in
    // progress). Released when the CLI exits or the spawn throws.
    const releaseSession = await sessionActivity.beginSession();
    try {
      return await _spawnTracked(
        spawnEnvironment,
        args,
        perCallOnProgress,
        signal,
        onEarlySessionId,
      );
    } finally {
      releaseSession();
    }
  }

  async function _spawnTracked(
    spawnEnvironment: Record<string, string | undefined>,
    args: string[],
    perCallOnProgress?: ProgressCallback,
    signal?: AbortSignal,
    onEarlySessionId?: EarlySessionIdCallback,
  ): Promise<RunResult> {
    // Two literal option objects rather than one spread: the "pipe" literals
    // have to stay literal for Bun.spawn's overloads to type stdout/stderr as
    // readable streams rather than the widened number|stream|undefined union.
    // An adapter that feeds the prompt on stdin rewrites argv and names the
    // text to send; stdin stays unpiped (inherited default) for the rest.
    const prepared = adapter.prepareSpawn?.(args);
    const spawnArgs = prepared?.args ?? args;
    const stdin = prepared ? ("pipe" as const) : undefined;
    const spawnCli = (cgroup: string | undefined) =>
      cgroup === undefined
        ? spawner([adapter.binary, ...spawnArgs], {
            cwd: workspace,
            env: spawnEnvironment,
            stdin,
            stdout: "pipe",
            stderr: "pipe",
          })
        : spawner([adapter.binary, ...spawnArgs], {
            cwd: workspace,
            env: spawnEnvironment,
            stdin,
            stdout: "pipe",
            stderr: "pipe",
            cgroup,
          });

    // Put the CLI in its own cgroup when the container delegates cgroup v2,
    // so the timeout/abort path can kill it and every process it forked in
    // one atomic write. Returns undefined on the (common) read-only-cgroupfs
    // container, where killTree falls back to a procfs descendant walk
    // instead — see runtime/process-tree-kill.ts.
    let cgroupPath = createRunCgroup();
    let proc: ReturnType<typeof spawnCli>;
    try {
      proc = spawnCli(cgroupPath);
    } catch (err) {
      // Bun fails the spawn outright if the cgroup can't be joined (it was
      // removed underneath us, delegation was revoked mid-run, …). A
      // containment optimization must never cost us the run itself: drop the
      // cgroup, latch the mode off for later invocations, and spawn plainly.
      if (!cgroupPath) throw err;
      removeRunCgroup(cgroupPath);
      markCgroupUnavailable(`spawn with cgroup failed: ${errorMessage(err)}`);
      cgroupPath = undefined;
      proc = spawnCli(undefined);
    }

    if (prepared) {
      // Send the prompt and close stdin so the CLI does not wait for more.
      const sink = proc.stdin as
        | { write(d: string): unknown; end(): unknown }
        | undefined;
      sink?.write(prepared.stdin);
      sink?.end();
    }

    let timedOut = false;
    let aborted = false;
    let timeoutReason: RunTimeoutReason = "ceiling";
    let firedTimeoutMs = timeoutMs;

    // Cancel trigger: a third way to kill(), beside the two timeout timers. If
    // the signal is already aborted, kill immediately; otherwise arm a listener
    // that is REMOVED in the .finally() below (beside the two clearTimeouts) so
    // it can't leak on a long-lived, per-thread signal across a resume-retry.
    const onAbort = () => {
      aborted = true;
      killTree(proc, cgroupPath);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort);
    }

    // Hard ceiling: set once, never reset. Backstops a continuously-active
    // but never-converging session (idle timer alone would never fire).
    const ceilingTimer = setTimeout(() => {
      timedOut = true;
      timeoutReason = "ceiling";
      firedTimeoutMs = timeoutMs;
      killTree(proc, cgroupPath);
    }, timeoutMs);

    // Idle-reset timer: cleared/restarted on every stdout line. Fires when
    // the process goes silent, even with ceiling headroom remaining.
    let idleTimer: ReturnType<typeof setTimeout>;
    const resetIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        timeoutReason = "idle";
        firedTimeoutMs = idleTimeoutMs;
        killTree(proc, cgroupPath);
      }, idleTimeoutMs);
    };
    resetIdleTimer();

    const [
      {
        result,
        modelUsage,
        raw,
        sessionId: earlySessionId,
        telemetry: rawTelemetry,
      },
      stderr,
      exitCode,
    ] = await Promise.all([
      _consumeStream(
        proc.stdout,
        resetIdleTimer,
        perCallOnProgress,
        onEarlySessionId,
        adapter.createLineInterpreter?.(args),
      ),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).finally(() => {
      clearTimeout(ceilingTimer);
      clearTimeout(idleTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      // The CLI has exited by now, so this is also the point where any
      // descendant that outlived it becomes visible: removeRunCgroup kills
      // stragglers still inside before removing the directory. Best-effort —
      // it never throws.
      if (cgroupPath) removeRunCgroup(cgroupPath);
    });

    // A resumed session replays prior conversation into its first turn, so
    // that turn is not a cold always-loaded-context baseline. Keep the rest
    // of the telemetry (turns, tool calls, attribution) but drop the
    // baseline so the admin series only ever contains fresh-session numbers.
    const { firstTurn: _firstTurn, ...resumedTelemetry } = rawTelemetry;
    const telemetry: RunTelemetry = adapter.isResumeArgs(args)
      ? resumedTelemetry
      : rawTelemetry;

    // Aborted must be checked BEFORE timedOut and the exitCode checks: kill()
    // yields exit 143, which a non-zero-exit classification would otherwise
    // misclassify as a normal run failure.
    if (aborted) {
      throw new RunAbortedError(earlySessionId, modelUsage, telemetry);
    }

    if (timedOut) {
      throw new RunTimeoutError(
        firedTimeoutMs,
        timeoutReason,
        modelUsage,
        earlySessionId,
        telemetry,
      );
    }

    const failure = adapter.classifyFailure({
      exitCode,
      result,
      modelUsage,
      stderr,
      raw,
      earlySessionId,
      telemetry,
    });
    if (failure) throw failure;

    if (!result) {
      // Clean exit, but the stream ended without a terminal result event.
      // Surface the accumulated partial usage via a distinct return shape
      // instead of throwing everything away.
      return {
        result: "",
        sessionId: earlySessionId,
        modelUsage,
        streamIncomplete: true,
        telemetry,
      };
    }

    const {
      usage,
      totalCostUsd,
      modelUsage: resultModelUsage,
    } = adapter.normalizeResult(result);
    // Some runtimes (Codex) put token counts only on turn events, never on the
    // result, so fall back to the accumulated per-turn usage when the result
    // carries none. An empty accumulator stays undefined, as before.
    const hasAccumulated = Object.keys(modelUsage).length > 0;
    // Same fallback for cost: price the accumulated usage from the pricing
    // table so every reporter sees the same usage/modelUsage/cost shape.
    const priced =
      resultModelUsage === undefined && hasAccumulated
        ? _priceAccumulated(modelUsage)
        : undefined;
    return {
      result: result.result,
      sessionId: result.sessionId ?? earlySessionId,
      usage: usage ?? priced?.usage,
      totalCostUsd: totalCostUsd ?? priced?.totalCostUsd,
      modelUsage: resultModelUsage ?? priced?.modelUsage,
      telemetry,
    };
  }

  /**
   * Thin wrapper around `_spawnOnce` that retries exactly once on a failure
   * the adapter classifies as transient (`isTransientError`) — a network drop
   * between the CLI and its upstream API, external to this codebase. Human
   * decision (Dave, 2026-09-08): retry ONCE, discarding the partial response
   * and re-running the whole spawn from scratch (never resuming it) — no
   * further retries. Accepts the small duplicate-side-effect risk; logs the
   * retry via Sentry so it stays visible. Any other failure (including a
   * second transient error on the retry itself) propagates unchanged.
   */
  async function _spawn(
    args: string[],
    perCallOnProgress?: ProgressCallback,
    signal?: AbortSignal,
    extraEnv?: Record<string, string>,
    onEarlySessionId?: EarlySessionIdCallback,
  ): Promise<RunResult> {
    try {
      return await _spawnOnce(
        args,
        perCallOnProgress,
        signal,
        extraEnv,
        onEarlySessionId,
      );
    } catch (err) {
      if (!adapter.isTransientError(err)) throw err;
      sentryClient?.captureMessage?.(
        adapter.describeTransientRetry
          ? adapter.describeTransientRetry(err)
          : `${adapter.kind} spawn: transient error — retrying once (session ${
              _errorSessionId(err) ?? "unknown"
            })`,
      );
      return _spawnOnce(
        args,
        perCallOnProgress,
        signal,
        extraEnv,
        onEarlySessionId,
      );
    }
  }

  async function _saveSession(
    sessionKey: string | undefined,
    output: RunResult,
  ) {
    if (sessionKey && output.sessionId) {
      await sessions.set(sessionKey, output.sessionId);
    }
  }

  /**
   * Persist whatever session id a FAILED attempt still managed to capture.
   * RunError/RunTimeoutError/RunAbortedError can all carry a `sessionId` — the
   * CLI may have already created a real session (and transcript file) before
   * erroring or timing out. Without this, a first-message failure leaves
   * `sessions` empty even though a resumable session exists, so the next
   * reply on the same Slack thread starts a brand-new, context-free session
   * instead of resuming. Purely a side effect — never affects control flow.
   */
  async function _saveSessionFromError(
    sessionKey: string | undefined,
    err: unknown,
  ) {
    if (!sessionKey) return;
    const sessionId = _errorSessionId(err);
    if (sessionId) {
      await sessions.set(sessionKey, sessionId);
    }
  }

  async function _run(
    message: string,
    sessionKey: string | undefined,
    perCallOnProgress: ProgressCallback | undefined,
    signal: AbortSignal | undefined,
    extraEnv?: Record<string, string>,
    onEarlySessionId?: EarlySessionIdCallback,
  ): Promise<RunResult> {
    const existingSessionId = sessionKey
      ? await sessions.get(sessionKey)
      : undefined;

    const args = _buildArgs(message, existingSessionId);

    // A call that starts FRESH (no existingSessionId) can still capture a
    // session id mid-attempt — off the stream's leading session-init line,
    // well before any terminal result or thrown error. Track it here so the
    // retry gate below can resume with it even though the run didn't begin
    // as a resume. `??=` keeps first-write-wins, mirroring _consumeStream's
    // own earlySessionId semantics; the caller's own callback still fires on
    // every capture (including a retry attempt), not just the first.
    let capturedSessionId: string | undefined;
    const captureEarlySessionId: EarlySessionIdCallback = (sessionId) => {
      capturedSessionId ??= sessionId;
      onEarlySessionId?.(sessionId);
      // Persist immediately, not just at settle time (_saveSession /
      // _saveSessionFromError below). If the whole agent process dies before
      // this call settles (OOM, pod restart, redeploy) — not just the
      // spawned CLI child being killed — a settle-time-only write would leave
      // `sessions` empty even though the CLI already created a durably
      // resumable session. Fire-and-forget, failure swallowed — best-effort
      // persistence, same contract as _saveSessionFromError: a failed write
      // here must never mask or affect control flow. The redundant write this
      // causes at settle time is expected and safe — sessions.ts's per-key
      // enqueue() serializes same-key writes, last-write-wins.
      if (sessionKey) {
        try {
          Promise.resolve(sessions.set(sessionKey, sessionId)).catch(() => {});
        } catch {
          // Best-effort persistence — a synchronous throw from a misbehaving
          // store must never mask or affect control flow either, same as the
          // async-rejection case above.
        }
      }
    };

    try {
      const output = await _spawn(
        args,
        perCallOnProgress,
        signal,
        extraEnv,
        captureEarlySessionId,
      );
      await _saveSession(sessionKey, output);
      return output;
    } catch (err) {
      // The initial attempt failed — save whatever session id it captured
      // before deciding whether to retry, so even a non-retried (or
      // retry-ineligible) failure still leaves a resumable mapping behind.
      try {
        await _saveSessionFromError(sessionKey, err);
      } catch {
        // Best-effort persistence — a failed write here must never mask or
        // replace the original run error being handled in this catch block.
      }

      // A session id worth resuming with, in priority order: one already
      // known at call start (Slack-thread resume), one captured mid-attempt
      // off the init line even though this call started fresh, or one the
      // thrown error itself carries (RunError/RunTimeoutError/RunAbortedError
      // all expose `sessionId`). Without at least one of these there's
      // nothing to resume, so no retry.
      const retrySessionId =
        existingSessionId ?? capturedSessionId ?? _errorSessionId(err);

      // Retry once: transient blips (e.g. a socket close, or the hard
      // wall-clock ceiling firing on a session that was still legitimately
      // working) can self-heal on a second attempt without losing
      // conversation context. Do NOT retry RunAbortedError — the user asked
      // to cancel, so spawning a second process would defy that. Do NOT
      // retry an idle-reason RunTimeoutError — that means the session
      // genuinely hung, and we should surface the error rather than silently
      // spawning a second process that would also hang; a ceiling-reason
      // timeout is retried, since it's the expected "hit the hard cap while
      // still working" case, not a hang signal. If the retry also fails,
      // rethrow the ORIGINAL error and leave the session mapping untouched —
      // an error (even a burst of them) is never treated as proof the
      // session itself is corrupt.
      // Also exclude an adapter-transient failure: `_spawn` already gave it
      // its own dedicated single retry (see `_spawn`'s docstring — Dave,
      // 2026-09-08: retry ONCE, no further retries). That error usually
      // carries a `sessionId` like any other, so without this exclusion it
      // would qualify for a SECOND, stacked retry cycle here — silently
      // doubling the documented one-retry limit.
      // A rejected login fails the same way on every attempt, so it is not
      // retried either.
      const retryBlocked =
        err instanceof RunAbortedError ||
        (err instanceof RunTimeoutError && err.reason === "idle") ||
        isLoginRejectedError(err) ||
        adapter.isTransientError(err);

      if (retrySessionId && !retryBlocked) {
        const retryArgs = _buildArgs(message, retrySessionId);
        try {
          const output = await _spawn(
            retryArgs,
            perCallOnProgress,
            signal,
            extraEnv,
            captureEarlySessionId,
          );
          await _saveSession(sessionKey, output);
          return { ...output, recoveredFromError: true };
        } catch (retryErr) {
          // The retry also failed — overwrite with its own most-recently-known
          // session id (if any), then still rethrow the ORIGINAL error.
          try {
            await _saveSessionFromError(sessionKey, retryErr);
          } catch {
            // Best-effort persistence — a failed write here must never mask
            // the original error or prevent the Sentry capture/rethrow below.
          }
          sentryClient?.captureException(err);
          throw err;
        }
      }
      throw err;
    }
  }

  return async function run(
    message: string,
    sessionKey?: string,
    onProgress?: ProgressCallback,
    signal?: AbortSignal,
    extraEnv?: Record<string, string>,
    onEarlySessionId?: EarlySessionIdCallback,
  ): Promise<RunResult> {
    if (sessionKey)
      return _enqueue(sessionKey, () =>
        _run(
          message,
          sessionKey,
          onProgress,
          signal,
          extraEnv,
          onEarlySessionId,
        ),
      );
    return _run(
      message,
      undefined,
      onProgress,
      signal,
      extraEnv,
      onEarlySessionId,
    );
  };
}
