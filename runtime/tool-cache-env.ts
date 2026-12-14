/**
 * runtime/tool-cache-env.ts
 *
 * Startup step that keeps tool caches and data directories on the persistent
 * volume. It is independent of mise: it always runs, so dropping the boot-time
 * `mise install` cannot lose these settings.
 *
 * `$HOME` (/home/bun) is not on the volume, so every tool that defaults to a
 * directory under it is repointed here. Content baked into the image stays
 * visible: a value the image (or an account image) already set is kept for
 * tools that may ship baked content, and baked Playwright browsers are linked
 * into the volume directory instead of being downloaded again.
 *
 * Mise on-demand behaviour: startup never runs `mise install`. A tool declared
 * in a mise.toml is installed on first use through the shims (mise exec
 * auto-install), or explicitly with `mise install`. Trusting the workspace is
 * set here so the first use never stops at an interactive trust prompt.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  lstatSync,
} from "node:fs";
import { delimiter, join } from "node:path";

export type ToolCacheEnv = Record<string, string | undefined>;

/** One tool's directory on the persistent volume. */
export interface ToolCacheDir {
  /** Human-readable tool name. */
  tool: string;
  /** Environment variable the tool reads. */
  envVar: string;
  /** Directory relative to the agent home (the persistent volume). */
  relPath: string;
  /**
   * Keep a value that is already set (an image or account image that bakes
   * content there). Without it the volume path always wins.
   */
  respectPreset?: boolean;
  /** Also put this directory on PATH (tools that install binaries there). */
  onPath?: boolean;
}

/** Every tool cache or data directory pinned to the persistent volume. */
export const TOOL_CACHE_DIRS: readonly ToolCacheDir[] = [
  {
    tool: "mise data",
    envVar: "MISE_DATA_DIR",
    relPath: "mise",
    respectPreset: true,
  },
  {
    tool: "mise cache",
    envVar: "MISE_CACHE_DIR",
    relPath: "mise/cache",
    respectPreset: true,
  },
  { tool: "xdg cache", envVar: "XDG_CACHE_HOME", relPath: "cache" },
  { tool: "go", envVar: "GOPATH", relPath: "go" },
  { tool: "go modules", envVar: "GOMODCACHE", relPath: "go/pkg/mod" },
  { tool: "npm", envVar: "npm_config_cache", relPath: "cache/npm" },
  { tool: "bun", envVar: "BUN_INSTALL_CACHE_DIR", relPath: "cache/bun" },
  {
    tool: "yarn",
    envVar: "YARN_CACHE_FOLDER",
    relPath: "cache/yarn",
    respectPreset: true,
  },
  {
    tool: "pnpm store",
    envVar: "npm_config_store_dir",
    relPath: "cache/pnpm-store",
    respectPreset: true,
  },
  {
    tool: "pnpm home",
    envVar: "PNPM_HOME",
    relPath: "pnpm",
    respectPreset: true,
    onPath: true,
  },
  {
    tool: "cargo",
    envVar: "CARGO_HOME",
    relPath: "cargo",
    respectPreset: true,
  },
  {
    tool: "rustup",
    envVar: "RUSTUP_HOME",
    relPath: "rustup",
    respectPreset: true,
  },
  {
    tool: "gradle",
    envVar: "GRADLE_USER_HOME",
    relPath: "cache/gradle",
    respectPreset: true,
  },
  {
    tool: "uv cache",
    envVar: "UV_CACHE_DIR",
    relPath: "cache/uv",
    respectPreset: true,
  },
  {
    tool: "uv pythons",
    envVar: "UV_PYTHON_INSTALL_DIR",
    relPath: "uv/python",
    respectPreset: true,
  },
  {
    tool: "uv tools",
    envVar: "UV_TOOL_DIR",
    relPath: "uv/tools",
    respectPreset: true,
  },
  {
    tool: "uv tool bin",
    envVar: "UV_TOOL_BIN_DIR",
    relPath: "uv/bin",
    respectPreset: true,
    onPath: true,
  },
  // Not under cache/: the cache cap clears directories there, which would
  // drop the links to the browsers baked into the image.
  {
    tool: "playwright",
    envVar: "PLAYWRIGHT_BROWSERS_PATH",
    relPath: "playwright-browsers",
  },
];

/** Maven has no directory env var; its local repository is a JVM property. */
const MAVEN_REPO_REL_PATH = "cache/maven/repository";
const MAVEN_REPO_PROPERTY = "maven.repo.local";

function prependPath(env: ToolCacheEnv, dir: string): void {
  const parts = (env.PATH ?? "").split(delimiter).filter(Boolean);
  if (parts.includes(dir)) return;
  env.PATH = [dir, ...parts].join(delimiter);
}

/**
 * Link every entry of the image's browser directory into the volume directory
 * so baked browsers stay visible without being copied or downloaded again.
 * An entry already on the volume (a project's own download) is left alone.
 */
function linkBakedBrowsers(bakedDir: string | undefined, target: string): void {
  if (!bakedDir || bakedDir === target || !existsSync(bakedDir)) return;
  for (const name of readdirSync(bakedDir)) {
    const link = join(target, name);
    try {
      lstatSync(link);
      continue; // already present: keep it
    } catch {
      // absent: link it
    }
    try {
      symlinkSync(join(bakedDir, name), link);
    } catch (err) {
      console.warn(
        `[agent] could not link baked browser ${name}: ${(err as Error).message}`,
      );
    }
  }
}

/**
 * Pin each tool in TOOL_CACHE_DIRS to the persistent volume, create the
 * directories and set the mise on-demand variables. Idempotent: the entrypoint
 * and the server both call it. Never removes anything on the volume.
 */
export function runToolCacheStartup(
  home: string,
  env: ToolCacheEnv = process.env,
): void {
  const bakedBrowsers =
    env.PLAYWRIGHT_BROWSERS_PATH ??
    (env.HOME ? join(env.HOME, ".cache", "ms-playwright") : undefined);

  for (const dir of TOOL_CACHE_DIRS) {
    const preset = env[dir.envVar];
    if (dir.respectPreset && preset) {
      if (dir.onPath) prependPath(env, preset);
      continue;
    }
    const path = join(home, dir.relPath);
    env[dir.envVar] = path;
    mkdirSync(path, { recursive: true });
    if (dir.onPath) prependPath(env, path);
    if (dir.envVar === "PLAYWRIGHT_BROWSERS_PATH") {
      linkBakedBrowsers(bakedBrowsers, path);
    }
  }

  const mavenRepo = join(home, MAVEN_REPO_REL_PATH);
  if (!env.MAVEN_OPTS?.includes(MAVEN_REPO_PROPERTY)) {
    mkdirSync(mavenRepo, { recursive: true });
    env.MAVEN_OPTS = [env.MAVEN_OPTS, `-D${MAVEN_REPO_PROPERTY}=${mavenRepo}`]
      .filter(Boolean)
      .join(" ");
  }

  // On-demand mise installs: first use through a shim installs a declared
  // tool; the workspace (and the repos under it) are trusted so that never
  // stops at a prompt. An explicit value from the image or config wins.
  env.MISE_EXEC_AUTO_INSTALL ??= "1";
  env.MISE_AUTO_INSTALL ??= "1";
  const workspace = join(home, "workspace");
  const trusted = (env.MISE_TRUSTED_CONFIG_PATHS ?? "")
    .split(delimiter)
    .filter(Boolean);
  if (!trusted.includes(workspace)) trusted.push(workspace);
  env.MISE_TRUSTED_CONFIG_PATHS = trusted.join(delimiter);
}
