/**
 * The plugin manager for the runtime selected right now. The runtime is
 * re-resolved on every call (a config sync can switch it live), so this hands
 * out the manager for the current setting and caches one per runtime.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { RuntimeKind } from "../agent-run/types.ts";
import { resolveRuntime } from "../dispatching-runner.ts";
import { createClaudePluginManager } from "./claude.ts";
import { createCodexPluginManager } from "./codex.ts";
import type { PluginExecFn, PluginManager } from "./types.ts";

export interface ActivePluginManager {
  /** Manager for the runtime selected at call time. */
  current(): PluginManager;
  /**
   * Loads state the manager only has after an async read (Codex lists its
   * installs from the CLI). Never throws.
   */
  ready(): Promise<void>;
}

export interface ActivePluginManagerOptions {
  execFn: PluginExecFn;
  cwd: string;
  env?: Record<string, string | undefined>;
  /** Path of Claude's `installed_plugins.json`. */
  claudeManifestPath?: string;
  /** Codex home; defaults to `$CODEX_HOME`, then `~/.codex`. */
  codexHome?: string;
  /** Overrides runtime selection (tests). */
  resolve?: () => RuntimeKind;
}

interface Primable {
  primeInstalledState(): Promise<void>;
}

export function createActivePluginManager(
  opts: ActivePluginManagerOptions,
): ActivePluginManager {
  const env = opts.env ?? process.env;
  const resolve = opts.resolve ?? (() => resolveRuntime(env));
  const cache = new Map<RuntimeKind, PluginManager>();
  const current = (): PluginManager => {
    const kind = resolve();
    let manager = cache.get(kind);
    if (!manager) {
      manager =
        kind === "codex"
          ? createCodexPluginManager({
              execFn: opts.execFn,
              cwd: opts.cwd,
              codexHome:
                opts.codexHome ?? env.CODEX_HOME ?? join(homedir(), ".codex"),
            })
          : createClaudePluginManager({
              execFn: opts.execFn,
              cwd: opts.cwd,
              manifestPath:
                opts.claudeManifestPath ??
                join(homedir(), ".claude", "plugins", "installed_plugins.json"),
            });
      cache.set(kind, manager);
    }
    return manager;
  };
  return {
    current,
    ready: async () => {
      try {
        const manager = current();
        if (manager.readInstalledState() === undefined) {
          await (manager as Partial<Primable>).primeInstalledState?.();
        }
      } catch (err) {
        console.warn(`[agent:plugins] could not load installed state: ${err}`);
      }
    },
  };
}
