/**
 * Decides whether a config-sync tick needs to run the plugin install.
 *
 * The install spawns a `claude plugin …` subprocess per marketplace and per
 * plugin, which costs seconds of CPU even when nothing changed. Running it on
 * every 60s tick kept agents busy re-installing identical plugins and, on a
 * CPU-starved node, pushed a tick past the interval. The gate runs the install
 * when the bundle's plugins or marketplaces change, and otherwise only once per
 * refresh interval so new plugin versions on a remote marketplace still land.
 *
 * A run that throws or reports failure is forgotten, so the next tick retries
 * it. `installPlugins` swallows its own errors (a non-zero `claude plugin` exit
 * only warns), so callers detect failure with `trackExecFailures`.
 */

/** How often an unchanged bundle is re-installed to pick up plugin updates. */
export const PLUGIN_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Gate input that includes the active runtime, so switching runtimes between
 * ticks changes the key and re-runs the sync.
 */
export function pluginSyncDesired<T extends object>(
  runtime: string,
  desired: T,
): T & { runtime: string } {
  return { ...desired, runtime };
}

export interface PluginSyncGateOptions {
  refreshIntervalMs?: number;
  now?: () => number;
}

export interface PluginSyncGate {
  /**
   * Runs `install` when `desired` differs from the last successful run or the
   * refresh interval has passed. `install` resolves false to report a failed
   * run. Resolves true when it ran, false when skipped.
   */
  run(desired: unknown, install: () => Promise<boolean>): Promise<boolean>;
}

export function createPluginSyncGate(
  options: PluginSyncGateOptions = {},
): PluginSyncGate {
  const refreshIntervalMs =
    options.refreshIntervalMs ?? PLUGIN_REFRESH_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let lastKey: string | null = null;
  let lastRunAt = 0;

  return {
    async run(desired, install) {
      const key = JSON.stringify(desired) ?? "";
      const startedAt = now();
      const unchanged = key === lastKey;
      if (unchanged && startedAt - lastRunAt < refreshIntervalMs) return false;
      let succeeded = false;
      try {
        succeeded = await install();
      } finally {
        if (succeeded) {
          lastKey = key;
          lastRunAt = startedAt;
        } else {
          lastKey = null;
        }
      }
      return true;
    },
  };
}

type Exec<A extends unknown[]> = (
  ...args: A
) => Promise<{ stdout: string; exitCode: number }>;

/**
 * Wraps a subprocess runner so a caller can tell afterwards whether any command
 * exited non-zero or threw. The wrapped runner behaves exactly like `exec`.
 */
export function trackExecFailures<A extends unknown[]>(
  exec: Exec<A>,
): { exec: Exec<A>; failed: () => boolean } {
  let failed = false;
  return {
    exec: async (...args) => {
      try {
        const result = await exec(...args);
        if (result.exitCode !== 0) failed = true;
        return result;
      } catch (err) {
        failed = true;
        throw err;
      }
    },
    failed: () => failed,
  };
}
