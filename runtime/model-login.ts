/**
 * runtime/model-login.ts
 *
 * Watches every model run (scheduled, direct message, chat, run-now) for a
 * rejected login. A 401 starts the `model-login-rejected` condition for the
 * runtime that ran; a successful run on that runtime, or a config sync that
 * changed its login or switched the agent to another runtime, ends it.
 *
 * Logins are compared in memory only: never logged, never in a condition.
 */

import { RUNTIME_SCOPED_ENV_VARS } from "@app-vitals/agent-lib/child-env";
import type { AgentConditions } from "./agent-conditions.ts";
import { isLoginRejectedError, type RuntimeKind } from "./agent-run/types.ts";
import type { DispatchableRunner } from "./dispatching-runner.ts";

const CONDITION_TYPE = "model-login-rejected";

/** The vars that decide who a runtime signs in as, and where. */
const LOGIN_ENV_VARS: Record<RuntimeKind, readonly string[]> = {
  claude: [...RUNTIME_SCOPED_ENV_VARS.claude, "ANTHROPIC_BASE_URL"],
  codex: RUNTIME_SCOPED_ENV_VARS.codex,
};

const REASONS: Record<RuntimeKind, string> = {
  claude:
    "The Claude login was rejected (401). Scheduled runs are paused until it is replaced or works again.",
  codex:
    "The Codex login was rejected (401). Scheduled runs are paused until it is replaced or works again.",
};

export interface ModelLoginWatchOptions {
  conditions: AgentConditions;
  /** Reads the live env on each call. Defaults to `process.env`. */
  getEnv?: () => Record<string, string | undefined>;
  /**
   * Called before the condition of the runtime in use ends because its login
   * changed: no run has shown yet that the new one works.
   */
  onLoginReplaced?: (type: string, runtime: RuntimeKind) => void;
}

export interface ModelLoginWatch {
  /** Wraps one runtime's runner; results and errors pass through unchanged. */
  watch(runtime: RuntimeKind, runner: DispatchableRunner): DispatchableRunner;
  /** Call after a config sync applied its env, with the runtime now in use. */
  onConfigSync(inUse: RuntimeKind): void;
  /** Runs started through the wrapped runners so far. */
  runsStarted(): number;
}

export function createModelLoginWatch(
  opts: ModelLoginWatchOptions,
): ModelLoginWatch {
  const { conditions, getEnv = () => process.env } = opts;
  const rejected = new Map<RuntimeKind, string>();
  let started = 0;

  const loginOf = (runtime: RuntimeKind): string => {
    const env = getEnv();
    return JSON.stringify(LOGIN_ENV_VARS[runtime].map((k) => env[k] ?? null));
  };

  return {
    watch: (runtime, runner) =>
      (async (...args) => {
        started++;
        // A run that outlives its login says nothing about the new one.
        const login = loginOf(runtime);
        try {
          const result = await runner(...args);
          if (!result.streamIncomplete && loginOf(runtime) === login) {
            conditions.end(CONDITION_TYPE, runtime);
          }
          return result;
        } catch (err) {
          if (isLoginRejectedError(err) && loginOf(runtime) === login) {
            rejected.set(runtime, login);
            conditions.start({
              type: CONDITION_TYPE,
              pauses: "all",
              runtime,
              reason: REASONS[runtime],
            });
          }
          throw err;
        }
      }) as DispatchableRunner,

    onConfigSync(inUse) {
      for (const [runtime, login] of [...rejected]) {
        // No run would end the condition of a runtime no longer in use. After a
        // switch back, a login that is still broken starts it again.
        if (runtime === inUse && loginOf(runtime) === login) continue;
        rejected.delete(runtime);
        if (runtime === inUse) opts.onLoginReplaced?.(CONDITION_TYPE, runtime);
        conditions.end(CONDITION_TYPE, runtime);
      }
    },

    runsStarted: () => started,
  };
}
