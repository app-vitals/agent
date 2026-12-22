/**
 * Plugin manager for the Claude CLI: `claude plugin ...` commands plus its
 * known-marketplaces registry and installed-plugins state files.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pluginEnv } from "./env.ts";
import {
  type InstalledPluginsState,
  type PluginCommandResult,
  type PluginExecFn,
  type PluginManager,
  pluginLedgerFilename,
  type RegisteredMarketplace,
} from "./types.ts";

export interface ClaudePluginManagerOptions {
  execFn: PluginExecFn;
  cwd: string;
  /** Path of `installed_plugins.json`; the registry and ledger sit beside it. */
  manifestPath: string;
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function createClaudePluginManager(
  opts: ClaudePluginManagerOptions,
): PluginManager {
  const { execFn, cwd, manifestPath } = opts;
  const stateDir = dirname(manifestPath);
  const registryPath = join(stateDir, "known_marketplaces.json");

  const run = async (
    verb: string,
    args: string[],
    target: string,
  ): Promise<PluginCommandResult> => {
    const result = await execFn("claude", args, { cwd, env: pluginEnv() });
    return { verb, target, ...result };
  };
  const marketplaceCmd = (sub: string, target: string) =>
    run(
      `claude plugin marketplace ${sub}`,
      ["plugin", "marketplace", sub, target],
      target,
    );
  const pluginCmd = (sub: string, spec: string) =>
    run(`claude plugin ${sub}`, ["plugin", sub, spec], spec);

  /**
   * Reads the CLI's known-marketplaces registry. Defensive: returns an empty
   * registry for a missing or unparsable file, and warns when the file exists
   * but cannot be read.
   */
  const readMarketplaceRegistry = (): Record<
    string,
    RegisteredMarketplace | null
  > => {
    if (!existsSync(registryPath)) return {};
    try {
      const registry = JSON.parse(readFileSync(registryPath, "utf8"));
      return registry && typeof registry === "object" ? registry : {};
    } catch (err) {
      console.warn(
        `[agent] could not read ${registryPath} (nothing to heal): ${(err as Error).message}`,
      );
      return {};
    }
  };

  const marketplaceManifestPath = (dir: string) =>
    join(dir, ".claude-plugin", "marketplace.json");

  return {
    runtime: "claude",
    stateDir,
    ledgerFilename: pluginLedgerFilename("claude"),
    marketplaceManifestPath,
    addMarketplace: (source) => marketplaceCmd("add", source),
    removeMarketplace: (name) => marketplaceCmd("remove", name),
    updateMarketplace: (name) => marketplaceCmd("update", name),
    readMarketplaceRegistry,
    installPlugin: (spec) => pluginCmd("install", spec),
    uninstallPlugin: (spec) => pluginCmd("uninstall", spec),
    updatePlugin: (spec) => pluginCmd("update", spec),
    readInstalledState: () => {
      if (!existsSync(manifestPath)) return undefined;
      const state = readJsonFile(manifestPath);
      return state && typeof state === "object"
        ? (state as InstalledPluginsState)
        : undefined;
    },
    readMarketplacePluginVersion: (plugin, marketplace) => {
      const location = readMarketplaceRegistry()[marketplace]?.installLocation;
      if (typeof location !== "string") return undefined;
      const manifest = readJsonFile(marketplaceManifestPath(location)) as
        | {
            plugins?: Array<{
              name?: string;
              version?: unknown;
              source?: unknown;
            }>;
          }
        | undefined;
      const entry = manifest?.plugins?.find((p) => p?.name === plugin);
      if (!entry) return undefined;
      if (typeof entry.version === "string") return entry.version;
      if (typeof entry.source === "string" && entry.source.startsWith(".")) {
        const own = readJsonFile(
          join(location, entry.source, ".claude-plugin", "plugin.json"),
        ) as { version?: unknown } | undefined;
        if (typeof own?.version === "string") return own.version;
      }
      return undefined;
    },
    childEnv: () => pluginEnv(),
  };
}
