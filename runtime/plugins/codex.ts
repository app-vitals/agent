/**
 * Plugin manager for the Codex CLI: `codex plugin ... --json` commands plus the
 * config.toml marketplace registry and the cache layout under CODEX_HOME.
 *
 * Differences from the Claude manager that the reconcile never sees:
 * - `plugin add` is both install and update, and its JSON result is the only
 *   source of the installed version and path, so results are kept in memory.
 * - `marketplace upgrade` only works on Git marketplaces; a local one is never
 *   upgraded (the call is a no-op success).
 * - `--ref` is only valid for Git sources; a local path is local even when it
 *   is a git repository.
 * - Old version directories under `cache/<marketplace>/<plugin>/` are never
 *   cleaned up by Codex, so they are pruned after each add.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pluginEnv } from "./env.ts";
import {
  type InstalledPluginEntry,
  type InstalledPluginsState,
  type PluginCommandResult,
  type PluginExecFn,
  type PluginManager,
  pluginLedgerFilename,
  type RegisteredMarketplace,
} from "./types.ts";

export interface CodexPluginManagerOptions {
  execFn: PluginExecFn;
  cwd: string;
  /** Codex home directory (`CODEX_HOME`); config.toml, the cache and the ledger live under it. */
  codexHome: string;
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Parses a command's stdout as JSON, tolerating leading non-JSON noise. */
function parseJson(stdout: string): unknown {
  const start = stdout.search(/[{[]/);
  if (start < 0) return undefined;
  try {
    return JSON.parse(stdout.slice(start));
  } catch {
    return undefined;
  }
}

/** A marketplace source is local when it is a filesystem path, whatever is at that path. */
export function isLocalMarketplaceSource(source: string): boolean {
  return (
    source.startsWith("/") ||
    source.startsWith("./") ||
    source.startsWith("../") ||
    source.startsWith("~") ||
    existsSync(source)
  );
}

/** Splits `source#ref`. Only a Git source carries a ref. */
function splitSourceRef(spec: string): { source: string; ref?: string } {
  if (isLocalMarketplaceSource(spec)) return { source: spec };
  const hash = spec.lastIndexOf("#");
  if (hash <= 0) return { source: spec };
  const ref = spec.slice(hash + 1);
  return ref
    ? { source: spec.slice(0, hash), ref }
    : { source: spec.slice(0, hash) };
}

interface CodexMarketplaceConfig {
  source_type?: unknown;
  source?: unknown;
  ref?: unknown;
}

export function createCodexPluginManager(
  opts: CodexPluginManagerOptions,
): PluginManager & {
  /** Loads installed state from `codex plugin list --json` (the sync reader serves it afterwards). */
  primeInstalledState(): Promise<void>;
} {
  const { execFn, cwd, codexHome } = opts;
  const configPath = join(codexHome, "config.toml");
  const cacheRoot = join(codexHome, "plugins", "cache");
  const env = () => pluginEnv({}, "codex");

  /** Installed state from add results and the last list; keyed by spec. */
  const installed = new Map<string, InstalledPluginEntry[]>();
  let primed = false;

  const run = async (
    verb: string,
    args: string[],
    target: string,
  ): Promise<PluginCommandResult> => {
    const result = await execFn("codex", args, { cwd, env: env() });
    return { verb, target, ...result };
  };

  /** Registry from config.toml `[marketplaces.<name>]` tables. */
  const readMarketplaceRegistry = (): Record<
    string,
    RegisteredMarketplace | null
  > => {
    if (!existsSync(configPath)) return {};
    try {
      const config = Bun.TOML.parse(readFileSync(configPath, "utf8")) as {
        marketplaces?: Record<string, CodexMarketplaceConfig>;
      };
      const out: Record<string, RegisteredMarketplace | null> = {};
      for (const [name, m] of Object.entries(config.marketplaces ?? {})) {
        const source = typeof m?.source === "string" ? m.source : undefined;
        const isGit = m?.source_type === "git";
        const ref = typeof m?.ref === "string" ? m.ref : undefined;
        out[name] = {
          source: {
            ...(source !== undefined &&
              (isGit ? { url: source } : { path: source })),
            ...(ref !== undefined && { ref }),
          },
          // A local marketplace is read in place; a Git one is cloned under the
          // home's marketplaces directory.
          installLocation: isGit
            ? join(codexHome, ".tmp", "marketplaces", name)
            : source,
        };
      }
      return out;
    } catch (err) {
      console.warn(
        `[agent] could not read ${configPath} (nothing to heal): ${(err as Error).message}`,
      );
      return {};
    }
  };

  const isGitMarketplace = (name: string): boolean => {
    const url = readMarketplaceRegistry()[name]?.source?.url;
    return typeof url === "string";
  };

  /** Deletes version directories other than the installed one. Never throws. */
  const pruneStaleVersions = (
    marketplace: string,
    plugin: string,
    installedPath: string,
  ): void => {
    const pluginDir = join(cacheRoot, marketplace, plugin);
    // Only ever delete inside the cache layout Codex documents.
    if (dirname(installedPath) !== pluginDir || !existsSync(pluginDir)) return;
    try {
      for (const entry of readdirSync(pluginDir)) {
        if (entry === basename(installedPath)) continue;
        rmSync(join(pluginDir, entry), { recursive: true, force: true });
      }
    } catch (err) {
      console.warn(
        `[agent] could not prune old versions of ${plugin}@${marketplace} (non-fatal): ${(err as Error).message}`,
      );
    }
  };

  const add = async (spec: string): Promise<PluginCommandResult> => {
    const result = await run(
      "codex plugin add",
      ["plugin", "add", spec, "--json"],
      spec,
    );
    if (result.exitCode !== 0) return result;
    const json = parseJson(result.stdout) as
      | {
          name?: unknown;
          marketplaceName?: unknown;
          version?: unknown;
          installedPath?: unknown;
        }
      | undefined;
    if (typeof json?.installedPath === "string") {
      installed.set(spec, [
        {
          installPath: json.installedPath,
          ...(typeof json.version === "string" && { version: json.version }),
        },
      ]);
      if (
        typeof json.name === "string" &&
        typeof json.marketplaceName === "string"
      ) {
        pruneStaleVersions(json.marketplaceName, json.name, json.installedPath);
      }
    }
    return result;
  };

  const marketplaceManifestPath = (dir: string) =>
    join(dir, ".agents", "plugins", "marketplace.json");

  return {
    runtime: "codex",
    stateDir: codexHome,
    ledgerFilename: pluginLedgerFilename("codex"),
    marketplaceManifestPath,
    addMarketplace: (spec) => {
      const { source, ref } = splitSourceRef(spec);
      return run(
        "codex plugin marketplace add",
        [
          "plugin",
          "marketplace",
          "add",
          source,
          ...(ref !== undefined ? ["--ref", ref] : []),
          "--json",
        ],
        spec,
      );
    },
    removeMarketplace: (name) =>
      run(
        "codex plugin marketplace remove",
        ["plugin", "marketplace", "remove", name, "--json"],
        name,
      ),
    updateMarketplace: async (name) => {
      // Codex refuses to upgrade a local marketplace; it is read in place, so
      // there is nothing to refresh.
      if (!isGitMarketplace(name)) {
        return {
          verb: "codex plugin marketplace upgrade",
          target: name,
          exitCode: 0,
          stdout: "",
        };
      }
      return run(
        "codex plugin marketplace upgrade",
        ["plugin", "marketplace", "upgrade", name, "--json"],
        name,
      );
    },
    readMarketplaceRegistry,
    installPlugin: add,
    uninstallPlugin: async (spec) => {
      const result = await run(
        "codex plugin remove",
        ["plugin", "remove", spec, "--json"],
        spec,
      );
      if (result.exitCode === 0) installed.delete(spec);
      return result;
    },
    updatePlugin: add,
    readInstalledState: () => {
      if (!primed && installed.size === 0) return undefined;
      const state: InstalledPluginsState = {
        plugins: Object.fromEntries(installed),
      };
      return state;
    },
    primeInstalledState: async () => {
      const result = await run(
        "codex plugin list",
        ["plugin", "list", "--json"],
        "",
      );
      if (result.exitCode !== 0) return;
      const json = parseJson(result.stdout) as
        | {
            installed?: Array<{
              pluginId?: unknown;
              version?: unknown;
              installedPath?: unknown;
            }>;
          }
        | undefined;
      if (!Array.isArray(json?.installed)) return;
      primed = true;
      for (const p of json.installed) {
        if (typeof p?.pluginId !== "string" || installed.has(p.pluginId))
          continue;
        const [name, marketplace] = p.pluginId.split("@");
        const version = typeof p.version === "string" ? p.version : undefined;
        const installPath =
          typeof p.installedPath === "string"
            ? p.installedPath
            : name && marketplace && version
              ? join(cacheRoot, marketplace, name, version)
              : undefined;
        installed.set(p.pluginId, [
          {
            ...(installPath !== undefined && { installPath }),
            ...(version !== undefined && { version }),
          },
        ]);
      }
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
      const src = entry.source;
      const rel =
        typeof src === "string"
          ? src
          : (src as { path?: unknown } | undefined)?.path;
      if (typeof rel === "string" && rel.startsWith(".")) {
        const own = readJsonFile(
          join(location, rel, ".codex-plugin", "plugin.json"),
        ) as { version?: unknown } | undefined;
        if (typeof own?.version === "string") return own.version;
      }
      return undefined;
    },
    childEnv: env,
  };
}
