/**
 * Picks the plugin manager for a runtime. Every plugin sync call site goes
 * through here so the active runtime (see `resolveRuntime`) decides whether
 * plugins are installed with the Claude or the Codex CLI.
 */
import { join } from "node:path";
import type { RuntimeKind } from "../agent-run/types.ts";
import { resolveRuntime } from "../dispatching-runner.ts";
import { createClaudePluginManager } from "./claude.ts";
import { createCodexPluginManager } from "./codex.ts";
import type { PluginExecFn, PluginManager } from "./types.ts";

export interface PluginManagerFactoryOptions {
  execFn: PluginExecFn;
  cwd: string;
  /** Claude only: path of `installed_plugins.json`. Defaults under `$HOME/.claude`. */
  manifestPath?: string;
  env?: Record<string, string | undefined>;
}

/** Builds the manager for `runtime`; a seam so tests can inject fakes. */
export type PluginManagerFactory = (
  runtime: RuntimeKind,
  opts: PluginManagerFactoryOptions,
) => PluginManager;

export const createPluginManagerForRuntime: PluginManagerFactory = (
  runtime,
  { execFn, cwd, manifestPath, env = process.env },
) => {
  const home = env.HOME ?? "/root";
  if (runtime === "codex") {
    return createCodexPluginManager({
      execFn,
      cwd,
      codexHome: env.CODEX_HOME || join(home, ".codex"),
    });
  }
  return createClaudePluginManager({
    execFn,
    cwd,
    manifestPath:
      manifestPath ??
      join(home, ".claude", "plugins", "installed_plugins.json"),
  });
};

/** Resolves the live runtime from `env` (unset or unknown is Claude) and builds its manager. */
export function resolvePluginManager(
  opts: PluginManagerFactoryOptions,
  factory: PluginManagerFactory = createPluginManagerForRuntime,
): PluginManager {
  return factory(resolveRuntime(opts.env ?? process.env), opts);
}
