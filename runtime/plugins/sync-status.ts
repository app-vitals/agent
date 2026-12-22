/**
 * Outcome of the most recent plugin reconcile, kept in memory for /health.
 * Written by `reconcilePlugins`; read per request by the health server.
 */
export interface PluginSyncStatus {
  /** `ok` when the reconcile finished, `failed` when it threw. */
  status: "ok" | "failed";
  /** ISO timestamp the reconcile finished. */
  at: string;
}

export const pluginSyncState: { last: PluginSyncStatus | null } = {
  last: null,
};

export function recordPluginSync(status: PluginSyncStatus["status"]): void {
  pluginSyncState.last = { status, at: new Date().toISOString() };
}
