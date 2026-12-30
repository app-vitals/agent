import { DEFAULT_ANTHROPIC_MODEL } from "@app-vitals/agent-lib/default-agent-env";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import { reportRunError } from "./agent-run/report.ts";
import {
  createRunSupervisor,
  type RunSessionStore,
} from "./agent-run/supervisor.ts";
import {
  RunAbortedError as ClaudeAbortedError,
  RunError as ClaudeRunError,
  type RunResult as ClaudeRunResult,
  RunTimeoutError as ClaudeTimeoutError,
  type EarlySessionIdCallback,
  type ModelUsage,
  type ProgressCallback,
} from "./agent-run/types.ts";
import { claudeAdapter } from "./claude-adapter.ts";

export type { RunTelemetry } from "./run-telemetry.ts";

interface LiveClaudeConfig {
  model: string;
  fallbackModel?: string;
  effortLevel?: string;
  allowedTools: string[];
}

/**
 * Live Claude configuration — reads from process.env directly.
 * Updated at runtime by setLiveClaudeConfig (e.g. from agent config polling).
 */
export const liveClaudeConfig: LiveClaudeConfig = {
  model: process.env.ANTHROPIC_MODEL ?? DEFAULT_ANTHROPIC_MODEL,
  fallbackModel: process.env.ANTHROPIC_FALLBACK_MODEL,
  effortLevel: process.env.ANTHROPIC_EFFORT_LEVEL,
  allowedTools: process.env.AGENT_ALLOWED_TOOLS
    ? JSON.parse(process.env.AGENT_ALLOWED_TOOLS)
    : [],
};

export function setLiveClaudeConfig(patch: Partial<LiveClaudeConfig>): void {
  Object.assign(liveClaudeConfig, patch);
}

/**
 * The unconditional tool floor granted to every Claude session, regardless of
 * what's seeded in the AgentTool DB table. These are file-access, search,
 * task-tracking and skill tools, and they are permanently non-revocable. The
 * floor is not read-only: Write and Edit change files.
 *
 * Bash, WebSearch, WebFetch, Agent and Monitor are deliberately NOT included
 * here: they now flow entirely through `liveClaudeConfig.allowedTools` /
 * `extraAllowedTools`, sourced from the AgentTool DB table (seeded at agent
 * creation from the type's `tools` in lib/specialist-type.ts — see
 * admin/src/agents.ts — and backfilled for existing agents). This is the
 * capability-narrowing step: an agent with no AgentTool rows (or a 404'd
 * config bundle) no longer gets Bash/WebSearch/WebFetch/Agent/Monitor for free.
 */
export const FLOOR_TOOLS: readonly string[] = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "TodoWrite",
  "Skill",
];

// The run result, usage, callback and error types are defined runtime-
// neutrally in ./agent-run/types.ts; the Claude names below are aliases of the
// SAME types and classes (instanceof-compatible), kept so no export is lost.
export type {
  EarlySessionIdCallback,
  ModelUsage,
  ProgressCallback,
  RunResult as ClaudeRunResult,
  TelemetryProgressCallback,
  TokenUsage,
} from "./agent-run/types.ts";
export { ClaudeAbortedError, ClaudeRunError, ClaudeTimeoutError };

/**
 * Returns the model name with the highest outputTokens from the CLI's
 * modelUsage map. Returns undefined when the map is empty.
 */
export function dominantModel(modelUsage: ModelUsage): string | undefined {
  let best: string | undefined;
  let bestTokens = -1;
  for (const [model, usage] of Object.entries(modelUsage)) {
    if (usage.outputTokens > bestTokens) {
      bestTokens = usage.outputTokens;
      best = model;
    }
  }
  return best;
}

/**
 * Reports an error to Sentry, downgrading an expected-ceiling
 * `ClaudeTimeoutError` — the intentional 1hr hard-ceiling backstop firing on
 * a legitimately long-running session, not a defect — to a `captureMessage`
 * so it stays visible without creating an actionable Sentry Issue (VITALS-
 * OS-46: this previously kept re-triggering error-patrol as "regressed" even
 * though nothing was broken). A `reason: "idle"` timeout (a genuine hang) and
 * any other error are reported unchanged via `captureException`. A rejected
 * login (401) is not reported (see `reportRunError`).
 *
 * Every call site that can receive a thrown `ClaudeTimeoutError` should
 * report through this helper instead of calling `captureException` directly.
 */
export function reportClaudeError(
  sentryClient: ErrorCapturingClient | undefined,
  err: unknown,
): void {
  reportRunError(
    sentryClient,
    err,
    (e) =>
      `Claude session hit ceiling timeout after ${
        e.timeoutMs / 1000
      }s (expected backstop, not a bug)`,
  );
}

type ClaudeSessionStore = RunSessionStore;

/**
 * Create a claude CLI runner.
 *
 * Default parameter values:
 *  - workspace: process.cwd() — caller should inject the real workspace path
 *  - sessions: no-op store — caller should inject a real createFileSessionStore instance
 *  - model: undefined — falls back to liveClaudeConfig.model
 */
export function createRunClaude(
  spawner: typeof Bun.spawn = Bun.spawn,
  sessions: ClaudeSessionStore = { get: () => undefined, set: () => {} },
  model: string | undefined = undefined,
  workspace: string = process.cwd(),
  sentryClient?: ErrorCapturingClient,
  extraAllowedTools: string[] | undefined = undefined,
  fallbackModel: string | undefined = undefined,
  effortLevel: string | undefined = undefined,
  timeoutMs: number = 30 * 60 * 1000,
  /**
   * Idle-reset timeout: cleared and restarted on every stdout line. Fires
   * when the process goes silent for this long, even if `timeoutMs` (the
   * hard ceiling) hasn't elapsed yet. Default 25min.
   */
  idleTimeoutMs: number = 25 * 60 * 1000,
  onProgress: ProgressCallback | undefined = undefined,
): (
  message: string,
  sessionKey?: string,
  onProgress?: ProgressCallback,
  signal?: AbortSignal,
  extraEnv?: Record<string, string>,
  onEarlySessionId?: EarlySessionIdCallback,
) => Promise<ClaudeRunResult> {
  return createRunSupervisor({
    adapter: claudeAdapter,
    spawner,
    sessions,
    workspace,
    sentryClient,
    timeoutMs,
    idleTimeoutMs,
    onProgress,
    resolveArgsConfig: () => {
      const resolvedExtraAllowedTools =
        extraAllowedTools ?? liveClaudeConfig.allowedTools;
      return {
        model: model ?? liveClaudeConfig.model,
        fallbackModel: fallbackModel ?? liveClaudeConfig.fallbackModel,
        effortLevel: effortLevel ?? liveClaudeConfig.effortLevel,
        // Deduplicate tools: Set preserves insertion order, so first-occurrence wins
        allowedTools: [
          ...new Set([...FLOOR_TOOLS, ...resolvedExtraAllowedTools]),
        ],
      };
    },
  });
}
