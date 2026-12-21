/**
 * A runner that picks its adapter on every call from the live
 * `SHIPWRIGHT_AGENT_RUNTIME` setting, so a config sync switches runtimes
 * without a restart. Unset or unknown values run Claude (unknown logs a
 * warning). A runtime with no adapter registered yet fails with a clear error.
 */
import type { RuntimeKind } from "./agent-run/types.ts";
import type { createRunClaude } from "./claude.ts";

/** Structurally a neutral run function: a runner from any adapter fits. */
export type DispatchableRunner = ReturnType<typeof createRunClaude>;

export const RUNTIME_ENV_KEY: string = "SHIPWRIGHT_AGENT_RUNTIME";

export const DEFAULT_RUNTIME: RuntimeKind = "claude";

const KNOWN_RUNTIMES: readonly RuntimeKind[] = ["claude", "codex"];

/** Thrown when the selected runtime has no adapter registered. */
export class RuntimeUnavailableError extends Error {
  constructor(readonly runtime: RuntimeKind) {
    super(
      `${RUNTIME_ENV_KEY}=${runtime} is selected but no ${runtime} adapter is available in this build`,
    );
    this.name = "RuntimeUnavailableError";
  }
}

const warnedValues = new Set<string>();

/** Resolve the runtime from the live setting; unset or unknown is claude. */
export function resolveRuntime(
  env: Record<string, string | undefined> = process.env,
): RuntimeKind {
  const raw = env[RUNTIME_ENV_KEY]?.trim().toLowerCase();
  if (!raw) return DEFAULT_RUNTIME;
  const match = KNOWN_RUNTIMES.find((k) => k === raw);
  if (match) return match;
  if (!warnedValues.has(raw)) {
    warnedValues.add(raw);
    console.warn(
      `[runtime] unknown ${RUNTIME_ENV_KEY} value "${raw}"; using ${DEFAULT_RUNTIME}`,
    );
  }
  return DEFAULT_RUNTIME;
}

/**
 * applyEnvToProcess only ever sets keys, so a runtime setting removed from the
 * bundle would linger in process.env until restart. When the previous sync's
 * bundle supplied it and this one does not, restore the pre-sync `baseline`
 * value (the pod env) or delete it. Returns the key when reverted.
 */
export function revertRemovedRuntimeEnv(
  previouslyInBundle: boolean,
  bundleEnv: Record<string, string>,
  baseline: Record<string, string | undefined>,
  processEnv: Record<string, string | undefined> = process.env,
): string[] {
  if (!previouslyInBundle || RUNTIME_ENV_KEY in bundleEnv) return [];
  const base = baseline[RUNTIME_ENV_KEY];
  if (base === undefined) delete processEnv[RUNTIME_ENV_KEY];
  else processEnv[RUNTIME_ENV_KEY] = base;
  return [RUNTIME_ENV_KEY];
}

export interface DispatchingRunnerOptions {
  /** Adapter runners by runtime. A runtime with no entry fails when selected. */
  runners: Partial<Record<RuntimeKind, DispatchableRunner>>;
  /** Reads the live setting on each call. Defaults to `process.env`. */
  getEnv?: () => Record<string, string | undefined>;
}

export function createDispatchingRunner(
  opts: DispatchingRunnerOptions,
): DispatchableRunner {
  const getEnv = opts.getEnv ?? (() => process.env);
  return (...args) => {
    const runtime = resolveRuntime(getEnv());
    const runner = opts.runners[runtime];
    if (!runner) return Promise.reject(new RuntimeUnavailableError(runtime));
    return runner(...args);
  };
}
