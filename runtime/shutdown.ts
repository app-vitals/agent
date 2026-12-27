/**
 * runtime/shutdown.ts
 *
 * Ordered, bounded shutdown of the agent server (wired in boot.ts):
 *  - a run gate, closed first, so no new model run starts;
 *  - a sequence that stops intake, waits for active runs, then stops the
 *    services those runs depend on. A failing or hanging step is logged and
 *    never blocks the exit.
 *
 * Dependency-injected and free of I/O: nothing here reads config, signals or
 * message content.
 */

import { type Clock, SystemClock } from "./clock.ts";

/** Longest one step may take before the sequence moves on. */
export const DEFAULT_SHUTDOWN_STEP_TIMEOUT_MS: number = 15_000;
/** Longest the sequence waits for active runs. */
export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS: number = 30_000;
/**
 * How long no run may be active before the drain is done, so that reply
 * delivery after the CLI exits, and an immediate retry, are not cut off.
 */
export const DEFAULT_SHUTDOWN_SETTLE_MS: number = 3_000;

const DRAIN_POLL_MS = 100;

// ─── Run gate ─────────────────────────────────────────────────────────────────

export interface RunGate {
  /** Refuses every run started from now on. */
  close(): void;
  isClosed(): boolean;
  /**
   * Wraps a runner. Once the gate is closed the wrapper never calls it and
   * returns a promise that never settles: no error reply reaches the user and
   * no failed run is recorded; the process exit ends it. Runs already past
   * the gate are untouched.
   */
  guard<TArgs extends unknown[], TResult>(
    run: (...args: TArgs) => Promise<TResult>,
  ): (...args: TArgs) => Promise<TResult>;
}

export interface RunGateOptions {
  log?: (message: string) => void;
}

export function createRunGate(options: RunGateOptions = {}): RunGate {
  const log = options.log ?? ((message: string) => console.log(message));
  let closed = false;
  return {
    close() {
      closed = true;
    },
    isClosed: () => closed,
    guard<TArgs extends unknown[], TResult>(
      run: (...args: TArgs) => Promise<TResult>,
    ) {
      return (...args: TArgs): Promise<TResult> => {
        if (!closed) return run(...args);
        log("[agent] shutting down: run not started");
        return new Promise<TResult>(() => {});
      };
    },
  };
}

// ─── Shutdown sequence ────────────────────────────────────────────────────────

export interface ShutdownStep {
  /** Names the step in failure logs. */
  name: string;
  run: () => unknown;
}

export interface ShutdownSequenceOptions {
  /** Stops whatever can start new work; run one after another. */
  stopIntake: readonly ShutdownStep[];
  /** Number of runs still active. */
  activeCount: () => number;
  /** Stops what active runs depend on, after the drain; one after another. */
  stopServices: readonly ShutdownStep[];
  stepTimeoutMs?: number;
  drainTimeoutMs?: number;
  settleMs?: number;
  pollMs?: number;
  clock?: Clock;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Runs one step, bounded by `timeoutMs`; never rejects. */
async function runStep(
  step: ShutdownStep,
  timeoutMs: number,
  log: (message: string) => void,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(step.run),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    log(
      `[agent] shutdown step "${step.name}" failed (continuing): ${errorMessage(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Waits until no run has been active for the settle window, or the limit. */
async function drain(
  opts: ShutdownSequenceOptions,
  log: (message: string) => void,
): Promise<void> {
  const {
    activeCount,
    drainTimeoutMs = DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
    settleMs = DEFAULT_SHUTDOWN_SETTLE_MS,
    pollMs = DRAIN_POLL_MS,
    clock = SystemClock(),
    sleep = (ms: number) => Bun.sleep(ms),
  } = opts;
  const now = () => clock.now().getTime();
  const startedAt = now();
  let idleSince: number | null = null;

  for (;;) {
    const at = now();
    const active = activeCount();
    if (active === 0) {
      idleSince ??= at;
      if (at - idleSince >= settleMs) return;
    } else {
      idleSince = null;
    }
    if (at - startedAt >= drainTimeoutMs) {
      log(
        `[agent] shutdown drain limit reached after ${drainTimeoutMs}ms with ${active} active run(s)`,
      );
      return;
    }
    await sleep(pollMs);
  }
}

export async function runShutdownSequence(
  opts: ShutdownSequenceOptions,
): Promise<void> {
  const {
    stopIntake,
    stopServices,
    stepTimeoutMs = DEFAULT_SHUTDOWN_STEP_TIMEOUT_MS,
    log = (message: string) => console.log(message),
  } = opts;

  for (const step of stopIntake) await runStep(step, stepTimeoutMs, log);

  try {
    await drain(opts, log);
  } catch (err) {
    log(`[agent] shutdown drain failed (continuing): ${errorMessage(err)}`);
  }

  for (const step of stopServices) await runStep(step, stepTimeoutMs, log);
}
