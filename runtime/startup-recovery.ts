/**
 * runtime/startup-recovery.ts
 *
 * Gives every kind of work a restart interrupted the same handling and log
 * format. A source lists its interrupted items and resumes them; this layer
 * only drives it and logs. It holds no storage and knows nothing about what a
 * source does. See docs/observability.md for the log lines.
 *
 * Nothing here blocks or fails startup, and no line carries content: ids,
 * names and numbers only.
 */

import type { components } from "@app-vitals/agent-lib/admin-types";
import { errorMessage } from "@app-vitals/agent-lib/error-message";

/** How long startup waits for the admin call, and for each start-line count. */
const DEFAULT_RECOVERY_TIMEOUT_MS = 10_000;

/** One piece of work a restart cut off. */
export interface RecoveryItem {
  /** Identifiers only: it is logged. */
  id: string;
  /** Which try this is, from 1. */
  attempt: number;
  /** True when there are no more tries: it is logged, not resumed. */
  gaveUp?: boolean;
}

export type RecoveryResumeResult = "finished" | "interrupted_again";

export type RecoveryResult =
  | "interrupted"
  | "resumed"
  | RecoveryResumeResult
  | "gave_up";

/** A kind of work that can be recovered. It keeps its own storage. */
export interface RecoverySource<T extends RecoveryItem = RecoveryItem> {
  /** Logged as `source=`. */
  name: string;
  /** The items to recover now; it hands out each one only once. */
  interrupted(): Promise<T[]>;
  /** Resolves when the resumed work has ended, one way or the other. */
  resume(item: T): Promise<RecoveryResumeResult>;
}

/** An extra `field=N` on the start line. */
export interface RecoveryStartCount {
  field: string;
  count: () => Promise<number>;
}

export interface StartupRecoveryOptions {
  /** When this process started: only work begun before it was cut off. */
  startedAt: Date;
  /** Marks the cut-off cron runs and returns their ids. */
  markInterruptedRuns?: (
    startedBefore: Date,
    signal: AbortSignal,
  ) => Promise<string[]>;
  counts?: readonly RecoveryStartCount[];
  timeoutMs?: number;
}

export interface StartupRecovery {
  /** Writes the start line, once. Never rejects. */
  start(): Promise<void>;
  /** Recovers each source on its own. Never rejects; nothing need await it. */
  recover(sources: readonly RecoverySource[]): Promise<void>;
}

export interface MarkInterruptedCronRunsOptions {
  apiUrl: string;
  agentId: string;
  apiKey: string;
  startedBefore: Date;
  signal: AbortSignal;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/** POST /agents/{id}/cron-runs/interrupted; returns the marked run ids. */
export async function markInterruptedCronRuns(
  options: MarkInterruptedCronRunsOptions,
): Promise<string[]> {
  const { apiUrl, agentId, apiKey, startedBefore, signal } = options;
  const send = options.fetch ?? fetch;
  const res = await send(`${apiUrl}/agents/${agentId}/cron-runs/interrupted`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ startedBefore: startedBefore.toISOString() }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data =
    (await res.json()) as components["schemas"]["InterruptedCronRuns"];
  return data.runs.map((run) => run.id);
}

function logResult(
  source: string,
  item: RecoveryItem,
  result: RecoveryResult,
): void {
  console.log(
    `[recovery] source=${source} item=${item.id} attempt=${item.attempt} result=${result}`,
  );
}

/** The error's class only: a source's error message could quote content. */
function logSourceError(source: string, err: unknown): void {
  const name = (err as Error | undefined)?.name ?? "unknown";
  console.error(`[recovery] event=error source=${source} error=${name}`);
}

async function resumeItem<T extends RecoveryItem>(
  source: RecoverySource<T>,
  item: T,
): Promise<void> {
  logResult(source.name, item, "resumed");
  let result: RecoveryResumeResult = "interrupted_again";
  try {
    result = await source.resume(item);
  } catch (err) {
    logSourceError(source.name, err);
  }
  logResult(source.name, item, result);
}

/** Lists a source's items and resumes them together. Never rejects. */
export async function recoverFromSource<T extends RecoveryItem>(
  source: RecoverySource<T>,
): Promise<void> {
  try {
    const items = await source.interrupted();
    await Promise.all(
      items.map(async (item) => {
        if (item.gaveUp) {
          logResult(source.name, item, "gave_up");
          return;
        }
        logResult(source.name, item, "interrupted");
        await resumeItem(source, item);
      }),
    );
  } catch (err) {
    logSourceError(source.name, err);
  }
}

/** `work`, or a rejection once `timeoutMs` has passed (which aborts it). */
async function withTimeLimit<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function createStartupRecovery(
  options: StartupRecoveryOptions,
): StartupRecovery {
  const {
    startedAt,
    markInterruptedRuns,
    counts = [],
    timeoutMs = DEFAULT_RECOVERY_TIMEOUT_MS,
  } = options;
  let started: Promise<void> | undefined;

  /** `fallback` when the work fails or is too slow: the line is still due. */
  async function attempt<T>(
    source: string,
    work: (signal: AbortSignal) => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      return await withTimeLimit(work, timeoutMs);
    } catch (err) {
      console.error(
        `[recovery] event=error source=${source} error=${errorMessage(err)}`,
      );
      return fallback;
    }
  }

  async function writeStart(): Promise<void> {
    const [runs, ...totals] = await Promise.all([
      attempt<string[]>(
        "cron",
        async (signal) =>
          (await markInterruptedRuns?.(startedAt, signal)) ?? [],
        [],
      ),
      ...counts.map(async ({ field, count }) => {
        const total = await attempt(field, () => count(), 0);
        return `${field}=${total}`;
      }),
    ]);
    console.log(
      [
        `[recovery] event=start interrupted_runs=${runs.length}`,
        ...totals,
      ].join(" "),
    );
    for (const id of runs) {
      logResult("cron", { id, attempt: 1 }, "interrupted");
    }
  }

  return {
    start: () => {
      started ??= writeStart();
      return started;
    },
    recover: async (sources) => {
      await Promise.all(sources.map((source) => recoverFromSource(source)));
    },
  };
}
