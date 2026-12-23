/**
 * Real-mise check of the documented on-demand behaviour: with the env set by
 * runToolCacheStartup, mise itself reports auto-install on and the workspace
 * trusted, and a tool declared in workspace/mise.toml but not installed is
 * listed as missing (never silently absent). Skipped when mise is not on PATH.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runToolCacheStartup } from "./tool-cache-env.ts";

const hasMise = Bun.which("mise") !== null;

describe.skipIf(!hasMise)("on-demand mise tools (real mise)", () => {
  let home: string;
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tool-cache-mise-"));
    env = { PATH: process.env.PATH, HOME: home };
    mkdirSync(join(home, "workspace"), { recursive: true });
    runToolCacheStartup(home, env);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const mise = (args: string[], cwd = join(home, "workspace")) => {
    const proc = Bun.spawnSync(["mise", ...args], {
      cwd,
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString().trim(),
      stderr: proc.stderr.toString(),
    };
  };

  it("enables auto-install and trusts the workspace", () => {
    expect(mise(["settings", "get", "exec_auto_install"]).stdout).toBe("true");
    expect(mise(["settings", "get", "auto_install"]).stdout).toBe("true");
    expect(mise(["settings", "get", "trusted_config_paths"]).stdout).toContain(
      join(home, "workspace"),
    );
  });

  it("lists a declared but uninstalled tool as missing, from the volume data dir", () => {
    writeFileSync(
      join(home, "workspace", "mise.toml"),
      '[tools]\nnode = "22.0.0"\n',
    );
    const out = mise(["ls", "--missing"]);
    expect(out.exitCode, out.stderr).toBe(0);
    expect(out.stdout).toContain("node");
    expect(
      mise(["settings", "get", "data_dir"]).stdout || env.MISE_DATA_DIR,
    ).toContain(join(home, "mise"));
  });
  it("installs a declared tool on first use and serves it from the volume afterwards", () => {
    writeFileSync(
      join(home, "workspace", "mise.toml"),
      '[tools]\njq = "1.7.1"\n',
    );
    expect(mise(["ls", "--missing"]).stdout).toContain("jq");

    const first = mise(["exec", "--", "jq", "--version"]);
    expect(first.exitCode, first.stderr).toBe(0);
    expect(first.stdout).toContain("jq-1.7.1");

    // "Restart": a fresh process on the same volume needs no download.
    const second = mise(["exec", "--", "jq", "--version"]);
    expect(second.exitCode, second.stderr).toBe(0);
    expect(mise(["ls", "--missing"]).stdout).toBe("");
  }, 180_000);
});
