import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TOOL_CACHE_DIRS,
  type ToolCacheEnv,
  runToolCacheStartup,
} from "./tool-cache-env.ts";

let home: string;
let env: ToolCacheEnv;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tool-cache-env-"));
  env = { PATH: "/usr/bin" };
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("TOOL_CACHE_DIRS", () => {
  // The contract: each tool whose default location is under the ephemeral
  // /home/bun, and where it lives on the persistent volume (relative to home).
  const expected: Record<string, [string, string]> = {
    "mise data": ["MISE_DATA_DIR", "mise"],
    "mise cache": ["MISE_CACHE_DIR", "mise/cache"],
    "xdg cache": ["XDG_CACHE_HOME", "cache"],
    go: ["GOPATH", "go"],
    "go modules": ["GOMODCACHE", "go/pkg/mod"],
    npm: ["npm_config_cache", "cache/npm"],
    bun: ["BUN_INSTALL_CACHE_DIR", "cache/bun"],
    yarn: ["YARN_CACHE_FOLDER", "cache/yarn"],
    "pnpm store": ["npm_config_store_dir", "cache/pnpm-store"],
    "pnpm home": ["PNPM_HOME", "pnpm"],
    cargo: ["CARGO_HOME", "cargo"],
    rustup: ["RUSTUP_HOME", "rustup"],
    gradle: ["GRADLE_USER_HOME", "cache/gradle"],
    "uv cache": ["UV_CACHE_DIR", "cache/uv"],
    "uv pythons": ["UV_PYTHON_INSTALL_DIR", "uv/python"],
    "uv tools": ["UV_TOOL_DIR", "uv/tools"],
    "uv tool bin": ["UV_TOOL_BIN_DIR", "uv/bin"],
    playwright: ["PLAYWRIGHT_BROWSERS_PATH", "playwright-browsers"],
  };

  it("lists every tool with its directory on the persistent volume", () => {
    const actual = Object.fromEntries(
      TOOL_CACHE_DIRS.map((d) => [d.tool, [d.envVar, d.relPath]]),
    );
    expect(actual).toEqual(expected);
  });

  it("sets each env var to its volume directory and creates it", () => {
    runToolCacheStartup(home, env);
    for (const [, [envVar, rel]] of Object.entries(expected)) {
      expect(env[envVar]).toBe(join(home, rel));
      expect(existsSync(join(home, rel))).toBe(true);
    }
  });

  it("keeps maven's local repository on the volume via MAVEN_OPTS", () => {
    runToolCacheStartup(home, env);
    expect(env.MAVEN_OPTS).toContain(
      `-Dmaven.repo.local=${join(home, "cache", "maven", "repository")}`,
    );
    expect(existsSync(join(home, "cache", "maven", "repository"))).toBe(true);
  });

  it("does not duplicate or override an existing maven.repo.local", () => {
    env.MAVEN_OPTS = "-Xmx1g -Dmaven.repo.local=/opt/m2";
    runToolCacheStartup(home, env);
    expect(env.MAVEN_OPTS).toBe("-Xmx1g -Dmaven.repo.local=/opt/m2");
  });

  it("is idempotent across the entrypoint and server passes", () => {
    runToolCacheStartup(home, env);
    const first = { ...env };
    runToolCacheStartup(home, env);
    expect(env).toEqual(first);
  });

  it("leaves a value the image already set for a respected tool", () => {
    env.MISE_DATA_DIR = "/opt/mise";
    env.CARGO_HOME = "/opt/cargo";
    runToolCacheStartup(home, env);
    expect(env.MISE_DATA_DIR).toBe("/opt/mise");
    expect(env.CARGO_HOME).toBe("/opt/cargo");
    expect(existsSync(join(home, "cargo"))).toBe(false);
  });

  it("puts volume tool bins on PATH once", () => {
    runToolCacheStartup(home, env);
    runToolCacheStartup(home, env);
    const parts = (env.PATH ?? "").split(":");
    expect(parts).toContain(join(home, "pnpm"));
    expect(parts).toContain(join(home, "uv", "bin"));
    expect(parts.filter((p) => p === join(home, "uv", "bin")).length).toBe(1);
  });

  it("never deletes anything already on the volume", () => {
    mkdirSync(join(home, "mise", "installs", "node"), { recursive: true });
    writeFileSync(join(home, "mise", "installs", "node", "keep"), "x");
    mkdirSync(join(home, "cargo"), { recursive: true });
    writeFileSync(join(home, "cargo", "keep"), "x");
    runToolCacheStartup(home, env);
    expect(existsSync(join(home, "mise", "installs", "node", "keep"))).toBe(
      true,
    );
    expect(existsSync(join(home, "cargo", "keep"))).toBe(true);
  });
});

describe("baked Playwright browsers", () => {
  it("keeps image-baked browsers visible from the volume path without copying", () => {
    const baked = join(home, "image-cache", "ms-playwright");
    mkdirSync(join(baked, "chromium_headless_shell-1234"), {
      recursive: true,
    });
    writeFileSync(join(baked, "chromium_headless_shell-1234", "bin"), "x");
    env.PLAYWRIGHT_BROWSERS_PATH = baked;

    runToolCacheStartup(home, env);

    const target = join(home, "playwright-browsers");
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe(target);
    const link = join(target, "chromium_headless_shell-1234");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(
      join(baked, "chromium_headless_shell-1234"),
    );
    expect(existsSync(join(link, "bin"))).toBe(true);
  });

  it("does not replace a project browser already downloaded to the volume", () => {
    const baked = join(home, "image-cache", "ms-playwright");
    mkdirSync(join(baked, "chromium-9"), { recursive: true });
    const target = join(home, "playwright-browsers");
    mkdirSync(join(target, "chromium-9"), { recursive: true });
    writeFileSync(join(target, "chromium-9", "mine"), "x");
    env.PLAYWRIGHT_BROWSERS_PATH = baked;

    runToolCacheStartup(home, env);

    expect(lstatSync(join(target, "chromium-9")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(target, "chromium-9", "mine"))).toBe(true);
  });

  it("works when the image sets no browsers path", () => {
    runToolCacheStartup(home, env);
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe(
      join(home, "playwright-browsers"),
    );
  });
});

describe("mise on-demand install behaviour", () => {
  it("auto-installs declared tools on first use and trusts the workspace", () => {
    runToolCacheStartup(home, env);
    expect(env.MISE_EXEC_AUTO_INSTALL).toBe("1");
    expect(env.MISE_AUTO_INSTALL).toBe("1");
    expect(env.MISE_TRUSTED_CONFIG_PATHS).toBe(join(home, "workspace"));
  });

  it("appends to an existing trusted path list and respects an explicit opt-out", () => {
    env.MISE_TRUSTED_CONFIG_PATHS = "/opt/trusted";
    env.MISE_EXEC_AUTO_INSTALL = "0";
    runToolCacheStartup(home, env);
    expect(env.MISE_TRUSTED_CONFIG_PATHS).toBe(
      `/opt/trusted:${join(home, "workspace")}`,
    );
    expect(env.MISE_EXEC_AUTO_INSTALL).toBe("0");
    runToolCacheStartup(home, env);
    expect(env.MISE_TRUSTED_CONFIG_PATHS).toBe(
      `/opt/trusted:${join(home, "workspace")}`,
    );
  });
});
