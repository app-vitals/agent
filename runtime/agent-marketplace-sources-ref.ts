/**
 * runtime/agent-marketplace-sources-ref.ts
 *
 * A tiny mutable box holding the plugin marketplace sources from the most
 * recently synced config bundle (`bundle.marketplaces[].source`), so the
 * routed-agent repo limit (github-token-repo-limits.ts) reads a live view
 * when it mints. Mirrors agent-repos-ref.ts.
 */

export interface AgentMarketplaceSourcesRef {
  get(): string[];
  set(sources: string[]): void;
}

export function createAgentMarketplaceSourcesRef(): AgentMarketplaceSourcesRef {
  let current: string[] = [];
  return {
    get: () => current,
    set(sources) {
      current = sources;
    },
  };
}

/** Process-wide ref written by boot's syncConfig() on every successful tick. */
export const agentMarketplaceSourcesRef: AgentMarketplaceSourcesRef =
  createAgentMarketplaceSourcesRef();
