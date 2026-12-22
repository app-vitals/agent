/**
 * Drives the Codex plugin manager against the real `codex` CLI in an isolated
 * CODEX_HOME. Skipped unless CODEX_BIN names the binary, so it stays hermetic
 * locally and in the default integration run; the `codex-plugin-real-cli` CI
 * job sets it against the pinned @openai/codex version.
 *
 * Git marketplaces are served from a local bare repo over dumb HTTP, so the
 * suite needs no network.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexPluginManager } from "./codex.ts";
import type { PluginExecFn } from "./types.ts";

const CODEX_BIN = process.env.CODEX_BIN;
const suite = CODEX_BIN ? describe : describe.skip;

const exec: PluginExecFn = async (_cmd, args, opts) => {
  const proc = Bun.spawn([CODEX_BIN as string, ...args], {
    cwd: opts.cwd,
    env: opts.env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  return { stdout, exitCode: proc.exitCode ?? 1 };
};

function git(cwd: string, ...args: string[]): void {
  const res = Bun.spawnSync(
    ["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
    { cwd },
  );
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
  }
}

/** Writes a marketplace with a versioned plugin (`ver`) and a versionless one (`nover`). */
function writeMarketplace(dir: string, verVersion: string): void {
  const plugin = (name: string) => ({
    name,
    source: { source: "local", path: `./plugins/${name}` },
    policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
    category: "Coding",
  });
  mkdirSync(join(dir, ".agents", "plugins"), { recursive: true });
  writeFileSync(
    join(dir, ".agents", "plugins", "marketplace.json"),
    JSON.stringify({ name: "mp", plugins: [plugin("ver"), plugin("nover")] }),
  );
  for (const [name, version] of [
    ["ver", verVersion],
    ["nover", undefined],
  ] as const) {
    const manifestDir = join(dir, "plugins", name, ".codex-plugin");
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(
      join(manifestDir, "plugin.json"),
      JSON.stringify({
        name,
        description: "fixture",
        ...(version && { version }),
      }),
    );
  }
}

suite("Codex plugin manager against the real CLI", () => {
  let root: string;
  let savedHome: string | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let counter = 0;

  /** Fresh, isolated CODEX_HOME per scenario. */
  function newHome() {
    const home = join(root, `home-${counter++}`);
    mkdirSync(home, { recursive: true });
    process.env.CODEX_HOME = home;
    return {
      home,
      manager: createCodexPluginManager({
        execFn: exec,
        cwd: root,
        codexHome: home,
      }),
    };
  }

  const versionDirs = (home: string, plugin: string) => {
    const dir = join(home, "plugins", "cache", "mp", plugin);
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "codex-real-cli-"));
    savedHome = process.env.CODEX_HOME;
    const version = Bun.spawnSync([CODEX_BIN as string, "--version"]);
    console.log(`[codex-real-cli] ${version.stdout.toString().trim()}`);
  });

  afterAll(() => {
    server?.stop(true);
    if (savedHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("installs from a local marketplace, idempotently, with versioned and versionless plugins", async () => {
    const { home, manager } = newHome();
    const mp = join(root, "local-mp");
    writeMarketplace(mp, "1.0.0");

    expect((await manager.addMarketplace(mp)).exitCode).toBe(0);
    expect(manager.readMarketplaceRegistry().mp?.source).toEqual({ path: mp });

    for (let i = 0; i < 2; i++) {
      expect((await manager.installPlugin("ver@mp")).exitCode).toBe(0);
      expect((await manager.installPlugin("nover@mp")).exitCode).toBe(0);
    }
    expect(versionDirs(home, "ver")).toEqual(["1.0.0"]);
    expect(versionDirs(home, "nover")).toEqual(["local"]);
    const state = manager.readInstalledState();
    expect(state?.plugins?.["ver@mp"]?.[0]?.version).toBe("1.0.0");
    expect(state?.plugins?.["nover@mp"]?.[0]?.version).toBe("local");
    expect(manager.readMarketplacePluginVersion("ver", "mp")).toBe("1.0.0");
    expect(manager.readMarketplacePluginVersion("nover", "mp")).toBeUndefined();
  });

  it("re-adding after a source version bump installs the new version and prunes the old one", async () => {
    const { home, manager } = newHome();
    const mp = join(root, "bump-mp");
    writeMarketplace(mp, "1.0.0");
    await manager.addMarketplace(mp);
    await manager.installPlugin("ver@mp");
    expect(versionDirs(home, "ver")).toEqual(["1.0.0"]);

    writeMarketplace(mp, "1.1.0");
    // A local marketplace is never upgraded: the no-op must still succeed.
    expect((await manager.updateMarketplace("mp")).exitCode).toBe(0);
    expect((await manager.updatePlugin("ver@mp")).exitCode).toBe(0);
    expect(versionDirs(home, "ver")).toEqual(["1.1.0"]);
    expect(
      manager.readInstalledState()?.plugins?.["ver@mp"]?.[0]?.version,
    ).toBe("1.1.0");
  });

  it("removes a plugin and then its marketplace", async () => {
    const { manager } = newHome();
    const mp = join(root, "remove-mp");
    writeMarketplace(mp, "1.0.0");
    await manager.addMarketplace(mp);
    await manager.installPlugin("ver@mp");

    expect((await manager.uninstallPlugin("ver@mp")).exitCode).toBe(0);
    expect(manager.readInstalledState()?.plugins?.["ver@mp"]).toBeUndefined();
    expect((await manager.removeMarketplace("mp")).exitCode).toBe(0);
    expect(manager.readMarketplaceRegistry().mp).toBeUndefined();
  });

  it("adds and upgrades a Git marketplace", async () => {
    const { home, manager } = newHome();
    const work = join(root, "git-work");
    const bare = join(root, "served", "mp.git");
    writeMarketplace(work, "1.0.0");
    git(work, "init", "-q", "-b", "main");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "one");
    mkdirSync(join(root, "served"), { recursive: true });
    git(root, "clone", "-q", "--bare", work, bare);
    const publish = () => git(bare, "update-server-info");
    publish();
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const file = Bun.file(join(root, "served", new URL(req.url).pathname));
        return (await file.exists())
          ? new Response(file)
          : new Response("not found", { status: 404 });
      },
    });
    const url = `http://127.0.0.1:${server.port}/mp.git`;

    expect((await manager.addMarketplace(url)).exitCode).toBe(0);
    expect(manager.readMarketplaceRegistry().mp?.source?.url).toContain(
      "/mp.git",
    );
    expect((await manager.installPlugin("ver@mp")).exitCode).toBe(0);
    expect(versionDirs(home, "ver")).toEqual(["1.0.0"]);

    writeMarketplace(work, "2.0.0");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "two");
    git(bare, "fetch", "-q", work, "main:main");
    publish();

    expect((await manager.updateMarketplace("mp")).exitCode).toBe(0);
    expect((await manager.updatePlugin("ver@mp")).exitCode).toBe(0);
    expect(versionDirs(home, "ver")).toEqual(["2.0.0"]);
  });

  it("reports failure exits for unknown plugins, marketplaces and sources", async () => {
    const { manager } = newHome();
    const mp = join(root, "fail-mp");
    writeMarketplace(mp, "1.0.0");
    await manager.addMarketplace(mp);

    expect((await manager.installPlugin("nope@mp")).exitCode).not.toBe(0);
    expect((await manager.removeMarketplace("unknown")).exitCode).not.toBe(0);
    expect(
      (await manager.addMarketplace(join(root, "does-not-exist"))).exitCode,
    ).not.toBe(0);
  });
});
