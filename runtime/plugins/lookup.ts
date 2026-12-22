/**
 * Runtime-neutral lookups over a PluginManager's installed state: where an
 * installed plugin's script lives and which version is installed. Both
 * runtimes record `plugin@marketplace` -> installPath/version through
 * `readInstalledState()`, so callers never read a runtime's state file.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstalledPluginEntry, PluginManager } from "./types.ts";

/** The first recorded install of `plugin` (any marketplace), if any. */
export function findInstalledPlugin(
  manager: PluginManager,
  plugin: string,
): InstalledPluginEntry | undefined {
  let state: ReturnType<PluginManager["readInstalledState"]>;
  try {
    state = manager.readInstalledState();
  } catch {
    return undefined;
  }
  const plugins = state?.plugins;
  if (!plugins) return undefined;
  const key = Object.keys(plugins).find((k) => k.startsWith(`${plugin}@`));
  return key ? plugins[key]?.[0] : undefined;
}

/** Absolute path of `<installPath>/scripts/<script>` when it exists on disk. */
export function resolvePluginScript(
  manager: PluginManager,
  plugin: string,
  script: string,
): string | undefined {
  const installPath = findInstalledPlugin(manager, plugin)?.installPath;
  if (!installPath) return undefined;
  const candidate = join(installPath, "scripts", script);
  return existsSync(candidate) ? candidate : undefined;
}

/** The installed version of `plugin`, or null when unknown. Never throws. */
export function installedPluginVersion(
  manager: PluginManager,
  plugin: string,
): string | null {
  const version = findInstalledPlugin(manager, plugin)?.version;
  return typeof version === "string" && version.length > 0 ? version : null;
}
