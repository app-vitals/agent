/**
 * ConditionsReporter — reports the agent's current conditions to the admin
 * API: PUT /agents/:agentId/conditions (replace-all).
 *
 * Sends the full list when it changes and on a heartbeat. Same fire-and-forget
 * contract as the GitHub installations reporter: never throws, never blocks a
 * run. A failed send is repeated on the next tick, so an older admin without
 * the route only costs a request per tick. The payload is built from a fixed
 * allowlist of fields; the free-text `reason` is never sent, and neither is a
 * type the admin does not know (lib/agent-condition-types.ts).
 */

import {
  type AgentConditionType,
  isAgentConditionType,
} from "@app-vitals/agent-lib/agent-condition-types";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { AgentCondition, AgentConditions } from "./agent-conditions.ts";
import type { RuntimeKind } from "./agent-run/types.ts";
import { type Clock, SystemClock } from "./clock.ts";
import type { RestoredCondition } from "./condition-messages.ts";

export const CONDITIONS_HEARTBEAT_MS = 5 * 60 * 1000;
/** How often the list is read again: retries, heartbeat and end times. */
export const CONDITIONS_TICK_MS = 30 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface ConditionsReporter {
  /** Never throws; resolves once this list has been sent or given up on. */
  report(conditions: readonly AgentCondition[]): Promise<void>;
}

interface ReportedCondition {
  type: AgentConditionType;
  runtime?: RuntimeKind;
  startedAt: string;
  endsAt?: string;
}

function toReported(conditions: readonly AgentCondition[]) {
  const reported: ReportedCondition[] = [];
  for (const { type, runtime, startedAt, endsAt } of conditions) {
    if (!isAgentConditionType(type)) continue;
    reported.push({
      type,
      ...(runtime && { runtime }),
      startedAt: startedAt.toISOString(),
      ...(endsAt && { endsAt: endsAt.toISOString() }),
    });
  }
  return reported;
}

export interface HttpConditionsReporterOptions {
  apiUrl: string;
  agentId: string;
  apiKey: string;
  fetchFn?: typeof fetch;
  clock?: Clock;
  heartbeatMs?: number;
}

export class HttpConditionsReporter implements ConditionsReporter {
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly heartbeatMs: number;
  /** What the admin last accepted; null until then and after a failure. */
  private sent: string | null = null;
  private sentAt = 0;
  private failing = false;
  /** Sends run one after another, so an older list never lands last. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private opts: HttpConditionsReporterOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.clock = opts.clock ?? SystemClock();
    this.heartbeatMs = opts.heartbeatMs ?? CONDITIONS_HEARTBEAT_MS;
  }

  report(conditions: readonly AgentCondition[]): Promise<void> {
    this.queue = this.queue.then(() => this.send(conditions));
    return this.queue;
  }

  private async send(conditions: readonly AgentCondition[]): Promise<void> {
    try {
      const body = JSON.stringify({ conditions: toReported(conditions) });
      const nowMs = this.clock.now().getTime();
      if (body === this.sent && nowMs - this.sentAt < this.heartbeatMs) return;
      this.sent = null;
      const { apiUrl, agentId, apiKey } = this.opts;
      const res = await this.fetchFn(`${apiUrl}/agents/${agentId}/conditions`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`PUT returned ${res.status}`);
      this.sent = body;
      this.sentAt = nowMs;
      this.failing = false;
    } catch (err) {
      // Once per outage: this repeats every tick.
      if (!this.failing) {
        console.warn(
          `[conditions-reporter] report failed, will retry: ${errorMessage(err)}`,
        );
      }
      this.failing = true;
    }
  }
}

export interface FetchReportedConditionsOptions {
  apiUrl: string;
  agentId: string;
  apiKey: string;
  fetchFn?: typeof fetch;
}

interface ConditionsSnapshotResponse {
  snapshot: { conditions: ReportedCondition[] };
}

/**
 * Reads what was last reported, for condition-messages.ts after a restart.
 * Empty when nothing ever was; rejects when it cannot be read.
 */
export async function fetchReportedConditions(
  opts: FetchReportedConditionsOptions,
): Promise<RestoredCondition[]> {
  const { apiUrl, agentId, apiKey, fetchFn = fetch } = opts;
  const res = await fetchFn(`${apiUrl}/agents/${agentId}/conditions`, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`GET returned ${res.status}`);
  const { snapshot } = (await res.json()) as ConditionsSnapshotResponse;
  return snapshot.conditions.map(({ type, runtime, startedAt, endsAt }) => ({
    type,
    ...(runtime && { runtime }),
    startedAt: new Date(startedAt),
    ...(endsAt && { endsAt: new Date(endsAt) }),
  }));
}

export interface StartConditionsReportingOptions {
  setIntervalFn?: typeof setInterval;
  tickMs?: number;
}

/**
 * Reports each change as it happens and re-reads the list on a timer, which is
 * also what notices a passed end time. Returns the stop function.
 */
export function startConditionsReporting(
  reporter: ConditionsReporter,
  conditions: AgentConditions,
  opts: StartConditionsReportingOptions = {},
): () => void {
  const setIntervalFn = opts.setIntervalFn ?? setInterval;
  const unsubscribe = conditions.onChange((current) => {
    void reporter.report(current);
  });
  const timer = setIntervalFn(() => {
    void reporter.report(conditions.list());
  }, opts.tickMs ?? CONDITIONS_TICK_MS);
  return () => {
    unsubscribe();
    clearInterval(timer);
  };
}
