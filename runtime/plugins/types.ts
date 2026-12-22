/**
 * The contract between the shared plugin reconcile (reconcile.ts) and one
 * runtime's plugin CLI. The reconcile decides what to add, remove, install,
 * uninstall and update; a manager only knows how to do each of those for its
 * runtime and where that runtime keeps its state.
 */
import type { RuntimeKind } from "../agent-run/types.ts";

/** Injectable subprocess runner (see `defaultExec` in setup.ts). */
export type PluginExecFn = (
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  },
) => Promise<{ stdout: string; exitCode: number }>;

/** Outcome of one manager command. `verb` + `target` is the logged command. */
export interface PluginCommandResult {
  /** The command without its target, e.g. `<cli> plugin uninstall`. */
  verb: string;
  /** The spec, name or source the command acted on. */
  target: string;
  exitCode: number;
  stdout: string;
}

/** Where a registered marketplace was added from. */
export interface RegisteredMarketplaceSource {
  repo?: unknown;
  url?: unknown;
  path?: unknown;
  ref?: unknown;
}

/** One entry of a runtime's known-marketplaces registry. */
export interface RegisteredMarketplace {
  source?: RegisteredMarketplaceSource;
  installLocation?: unknown;
}

/** One recorded install of a plugin. */
export interface InstalledPluginEntry {
  installPath?: string;
  version?: unknown;
}

/** A runtime's installed-plugins state, keyed by `plugin@marketplace`. */
export interface InstalledPluginsState {
  plugins?: Record<string, InstalledPluginEntry[]>;
}

export interface PluginManager {
  /** Which runtime this manager drives. */
  readonly runtime: RuntimeKind;
  /** Directory holding the runtime's plugin state (registry, installed state, ledger). */
  readonly stateDir: string;
  /** Ledger file name inside `stateDir`; see `pluginLedgerFilename`. */
  readonly ledgerFilename: string;
  /** Path of the marketplace manifest inside a marketplace directory. */
  marketplaceManifestPath(marketplaceDir: string): string;
  addMarketplace(source: string): Promise<PluginCommandResult>;
  removeMarketplace(name: string): Promise<PluginCommandResult>;
  updateMarketplace(name: string): Promise<PluginCommandResult>;
  /** Registered marketplaces by name; empty for a missing or unreadable registry. */
  readMarketplaceRegistry(): Record<string, RegisteredMarketplace | null>;
  installPlugin(spec: string): Promise<PluginCommandResult>;
  uninstallPlugin(spec: string): Promise<PluginCommandResult>;
  updatePlugin(spec: string): Promise<PluginCommandResult>;
  /** Installed state, or undefined when missing or unreadable. */
  readInstalledState(): InstalledPluginsState | undefined;
  /** The version the marketplace advertises for `plugin`, if determinable. */
  readMarketplacePluginVersion(
    plugin: string,
    marketplace: string,
  ): string | undefined;
  /** Spawn env for this manager's commands. */
  childEnv(): Record<string, string | undefined>;
}

/**
 * Ledger file name for a runtime. The first runtime keeps its original name so
 * existing ledgers stay valid; every other runtime gets its own file.
 */
export function pluginLedgerFilename(runtime: RuntimeKind): string {
  return runtime === "claude"
    ? "agent_plugin_ledger.json"
    : `agent_plugin_ledger.${runtime}.json`;
}
