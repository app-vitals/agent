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
 * A run that throws is forgotten, so the next tick retries it.
 */

/** How often an unchanged bundle is re-installed to pick up plugin updates. */
export const PLUGIN_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

export interface PluginSyncGateOptions {
  refreshIntervalMs?: number;
  now?: () => number;
}

export interface PluginSyncGate {
  /**
   * Runs `install` when `desired` differs from the last completed run or the
   * refresh interval has passed. Resolves true when it ran, false when skipped.
   */
  run(desired: unknown, install: () => Promise<void>): Promise<boolean>;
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
      try {
        await install();
      } catch (err) {
        lastKey = null;
        throw err;
      }
      lastKey = key;
      lastRunAt = startedAt;
      return true;
    },
  };
}
