/**
 * The Codex runner: the shared run supervisor driven by the Codex adapter.
 * Registered next to the Claude runner in the dispatching runner at boot.
 */
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import {
  createRunSupervisor,
  type RunSessionStore,
} from "./agent-run/supervisor.ts";
import { codexAdapter } from "./codex.ts";
import {
  type DispatchableRunner,
  RuntimeUnavailableError,
} from "./dispatching-runner.ts";

export interface CodexRunnerOptions {
  spawner?: typeof Bun.spawn;
  sessions: RunSessionStore;
  workspace: string;
  sentryClient?: ErrorCapturingClient;
  timeoutMs: number;
  idleTimeoutMs: number;
  /** Whether the Codex CLI is installed. Defaults to a PATH lookup per call. */
  hasBinary?: () => boolean;
}

/**
 * Create a Codex CLI runner. A missing CLI fails the call with
 * `RuntimeUnavailableError`; every other failure is the supervisor's.
 */
export function createRunCodex(opts: CodexRunnerOptions): DispatchableRunner {
  const hasBinary =
    opts.hasBinary ?? (() => Bun.which(codexAdapter.binary) !== null);
  const run = createRunSupervisor({
    adapter: codexAdapter,
    spawner: opts.spawner ?? Bun.spawn,
    sessions: opts.sessions,
    workspace: opts.workspace,
    sentryClient: opts.sentryClient,
    timeoutMs: opts.timeoutMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    resolveArgsConfig: () => ({ model: "", allowedTools: [] }),
  });
  return ((...args: Parameters<DispatchableRunner>) => {
    if (!hasBinary())
      return Promise.reject(new RuntimeUnavailableError("codex"));
    return run(...args);
  }) as DispatchableRunner;
}
