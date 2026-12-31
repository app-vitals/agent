/**
 * runtime/agent-conditions.ts
 *
 * The agent's current conditions: a short in-process list of reasons not to
 * start scheduled runs right now (a rejected model login, or whatever an
 * extension starts through `AgentExtensionContext.conditions`), and the one
 * check boot.ts makes before every scheduled run. Direct messages, chat and
 * "Run now" never go through the check.
 *
 * No condition can pause an agent for good: one without an end time lets a
 * single scheduled run through each hour, to find out whether the problem is
 * gone. Whoever started a condition ends it once it is.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { CronDispatchKind } from "./agent-extension.ts";
import type { RuntimeKind } from "./agent-run/types.ts";
import type { Clock } from "./clock.ts";

const TRY_INTERVAL_MS = 60 * 60_000;

/** What a condition pauses: every scheduled run, or only the loop. */
export type ConditionPauses = "all" | "loop";

export interface StartConditionInput {
  /** Short stable slug, e.g. `model-login-rejected`. */
  type: string;
  pauses: ConditionPauses;
  /** One plain sentence for the run history. Never a secret. */
  reason: string;
  /**
   * When the condition ends by itself. With an end time there is no hourly
   * try; without one, the condition lasts until `end()`.
   */
  endsAt?: Date;
  /** Limits the condition to runs that use this runtime. */
  runtime?: RuntimeKind;
}

export interface AgentCondition extends StartConditionInput {
  startedAt: Date;
}

export type ConditionsListener = (current: readonly AgentCondition[]) => void;

/** What extensions get. There is one condition per type and runtime. */
export interface AgentConditions {
  /** Starts a condition. If it is current already, updates it in place. */
  start(input: StartConditionInput): void;
  /** Ends a condition; a no-op when it is not current. */
  end(type: string, runtime?: RuntimeKind): void;
  list(): readonly AgentCondition[];
  /**
   * Calls `listener` after each change; returns the unsubscribe function. A
   * passed end time is noticed on the next read or check, not by a timer.
   */
  onChange(listener: ConditionsListener): () => void;
}

export interface ScheduledRunInfo {
  dispatch: CronDispatchKind;
  runtime: RuntimeKind;
}

export interface ScheduledRunAdmission {
  admitted: boolean;
  /** Conditions that paused a run for the first time since they started. */
  toRecord: readonly AgentCondition[];
  /** Gives back an hourly try that never reached the model. */
  release(): void;
}

export interface ConditionList extends AgentConditions {
  /**
   * Decides whether a scheduled run may start. Synchronous, and claims the
   * hourly try as it decides, so two runs can never both get it.
   */
  admit(run: ScheduledRunInfo): ScheduledRunAdmission;
}

export interface ConditionListOptions {
  clock: Clock;
  /** Called on every `end()`, also when the condition was not current. */
  onEnd?: (type: string, runtime?: RuntimeKind) => void;
}

interface Entry {
  condition: AgentCondition;
  /** Epoch ms from which one run may try. Unused with an end time. */
  nextTryAt: number;
  recorded: boolean;
}

/** Identifies a condition in the list, the logs and the skip reason. */
export const conditionKey = (type: string, runtime?: RuntimeKind): string =>
  runtime ? `${type}:${runtime}` : type;

export function createConditionList(opts: ConditionListOptions): ConditionList {
  const { clock } = opts;
  const entries = new Map<string, Entry>();
  const listeners = new Set<ConditionsListener>();

  const snapshot = () =>
    [...entries.values()].map((entry) => ({ ...entry.condition }));

  function changed(): void {
    for (const listener of [...listeners]) {
      try {
        listener(snapshot());
      } catch (err) {
        console.error("[conditions] listener failed:", errorMessage(err));
      }
    }
  }

  function remove(key: string): void {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    console.log(
      `[conditions] ended ${conditionKey(entry.condition.type, entry.condition.runtime)}`,
    );
    changed();
  }

  /** Drops what has passed its end time; returns the current time. */
  function expire(): Date {
    const now = clock.now();
    for (const [key, { condition }] of [...entries]) {
      if (condition.endsAt && condition.endsAt <= now) remove(key);
    }
    return now;
  }

  return {
    start(input) {
      const now = expire();
      const key = conditionKey(input.type, input.runtime);
      const { endsAt, ...rest } = input;
      const existing = entries.get(key);
      const condition: AgentCondition = {
        ...rest,
        startedAt: existing?.condition.startedAt ?? now,
        // An invalid date would never pass and never allow a try.
        ...(endsAt && !Number.isNaN(endsAt.getTime()) && { endsAt }),
      };
      if (existing) {
        const before = JSON.stringify(existing.condition);
        existing.condition = condition;
        if (JSON.stringify(condition) !== before) changed();
        return;
      }
      entries.set(key, {
        condition,
        nextTryAt: now.getTime() + TRY_INTERVAL_MS,
        recorded: false,
      });
      console.warn(`[conditions] started ${key}`);
      changed();
    },

    end(type, runtime) {
      remove(conditionKey(type, runtime));
      try {
        opts.onEnd?.(type, runtime);
      } catch (err) {
        console.error("[conditions] onEnd failed:", errorMessage(err));
      }
    },

    list() {
      expire();
      return snapshot();
    },

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    admit(run) {
      const now = expire().getTime();
      const pausing = [...entries.values()].filter(
        ({ condition: c }) =>
          (c.pauses === "all" || run.dispatch === "loop") &&
          (c.runtime === undefined || c.runtime === run.runtime),
      );

      const tryDue = pausing.every(
        (entry) => !entry.condition.endsAt && entry.nextTryAt <= now,
      );
      if (!tryDue) {
        const first = pausing.filter((entry) => !entry.recorded);
        for (const entry of first) entry.recorded = true;
        return {
          admitted: false,
          toRecord: first.map((entry) => ({ ...entry.condition })),
          release: () => {},
        };
      }

      const next = now + TRY_INTERVAL_MS;
      for (const entry of pausing) entry.nextTryAt = next;
      return {
        admitted: true,
        toRecord: [],
        release() {
          // Only a runtime's condition is tested by a model run. For any other
          // one the run itself was the try, whether or not it used the model.
          for (const entry of pausing) {
            if (entry.condition.runtime && entry.nextTryAt === next) {
              entry.nextTryAt = now;
            }
          }
        },
      };
    },
  };
}

// ─── The check before a scheduled run ─────────────────────────────────────────

export interface ConditionMetricOptions {
  attributes?: Record<string, string>;
}

/** The slice of `Sentry.metrics` used here. */
export interface ConditionMetrics {
  count(name: string, value: number, options?: ConditionMetricOptions): void;
}

/** The slice of `CronRunReporter` used here. */
export interface SkippedRunReporter {
  createRun(cronId: string, startedAt: Date): Promise<string | null>;
  skipRun(
    cronId: string,
    runId: string | null,
    completedAt: Date,
    skipReason: string,
    opts?: SkippedRunDetail,
  ): Promise<void>;
}

export interface SkippedRunDetail {
  error?: string;
}

export interface ScheduledRunGateOptions {
  conditions: ConditionList;
  /** The runtime a run started now would use. */
  resolveRuntime: () => RuntimeKind;
  /** Model runs started so far, to tell whether an hourly try used one. */
  modelRunsStarted: () => number;
  cronRunReporter?: SkippedRunReporter;
  metrics?: ConditionMetrics;
  clock: Clock;
}

export interface ScheduledRun {
  jobId: string;
  dispatch: CronDispatchKind;
}

/** Runs `run` unless a current condition pauses it. Rejects only as `run` does. */
export type ScheduledRunGate = (
  scheduled: ScheduledRun,
  run: () => Promise<void>,
) => Promise<void>;

export function createScheduledRunGate(
  opts: ScheduledRunGateOptions,
): ScheduledRunGate {
  const { conditions, resolveRuntime, modelRunsStarted, clock } = opts;

  /** One skipped run and one metric count per outage, best effort. */
  async function record(
    jobId: string,
    paused: readonly AgentCondition[],
  ): Promise<void> {
    if (paused.length === 0) return;
    const labels = paused.map((c) => conditionKey(c.type, c.runtime)).join(",");
    console.warn(`[cron] job ${jobId} not started: paused by ${labels}`);
    try {
      for (const { type, runtime } of paused) {
        opts.metrics?.count("agent_condition_paused", 1, {
          attributes: { type, ...(runtime && { runtime }) },
        });
      }
      const now = clock.now();
      const runId = await opts.cronRunReporter?.createRun(jobId, now);
      await opts.cronRunReporter?.skipRun(
        jobId,
        runId ?? null,
        now,
        `condition:paused:${labels}`,
        { error: paused.map((c) => c.reason).join(" ") },
      );
    } catch (err) {
      console.error(
        "[conditions] could not record a paused run:",
        errorMessage(err),
      );
    }
  }

  return async ({ jobId, dispatch }, run) => {
    let admission: ScheduledRunAdmission | undefined;
    try {
      admission = conditions.admit({ dispatch, runtime: resolveRuntime() });
    } catch (err) {
      console.error(
        "[conditions]",
        `check failed, starting job ${jobId}:`,
        errorMessage(err),
      );
    }
    if (admission && !admission.admitted) {
      await record(jobId, admission.toRecord);
      return;
    }
    const startedBefore = modelRunsStarted();
    try {
      await run();
    } finally {
      if (modelRunsStarted() === startedBefore) admission?.release();
    }
  };
}
