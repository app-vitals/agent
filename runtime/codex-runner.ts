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
import { runtimeSessionStore } from "./runtime-sessions.ts";

/** Env key holding the Codex model; read live on every argv build. */
export const CODEX_MODEL_ENV_KEY: string = "CODEX_MODEL";

export interface CodexRunnerOptions {
  spawner?: typeof Bun.spawn;
  /**
   * The shared session store. The runner reads and writes only its own
   * `codex:`-prefixed keys, so a Claude session id is never resumed by Codex.
   */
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
 *
 * The model is the live `CODEX_MODEL` (passed as `-m`). When it is unset the
 * CLI picks its own default, the turn records under model `unknown` and is
 * priced at 0, so a one-time warning names the missing setting.
 */
export function createRunCodex(opts: CodexRunnerOptions): DispatchableRunner {
  const hasBinary =
    opts.hasBinary ?? (() => Bun.which(codexAdapter.binary) !== null);
  let warnedNoModel = false;
  const resolveModel = (): string => {
    const model = process.env[CODEX_MODEL_ENV_KEY]?.trim() ?? "";
    if (!model && !warnedNoModel) {
      warnedNoModel = true;
      console.warn(
        `[codex] ${CODEX_MODEL_ENV_KEY} is not set; the CLI default model runs and usage is recorded as "unknown" at $0`,
      );
    }
    return model;
  };
  const run = createRunSupervisor({
    adapter: codexAdapter,
    spawner: opts.spawner ?? Bun.spawn,
    sessions: runtimeSessionStore(opts.sessions, "codex"),
    workspace: opts.workspace,
    sentryClient: opts.sentryClient,
    timeoutMs: opts.timeoutMs,
    idleTimeoutMs: opts.idleTimeoutMs,
    resolveArgsConfig: () => ({ model: resolveModel(), allowedTools: [] }),
  });
  return ((...args: Parameters<DispatchableRunner>) => {
    if (!hasBinary())
      return Promise.reject(new RuntimeUnavailableError("codex"));
    return run(...args);
  }) as DispatchableRunner;
}
