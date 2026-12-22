import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexPluginManager, isLocalMarketplaceSource } from "./codex.ts";
import { reconcilePlugins } from "./reconcile.ts";
import type { PluginExecFn } from "./types.ts";

interface Recorded {
  args: string[];
  env?: Record<string, string | undefined>;
}

let home: string;
let localMp: string;
let calls: Recorded[];
let responses: Map<string, { stdout: string; exitCode: number }>;

const exec: PluginExecFn = async (_cmd, args, opts) => {
  calls.push({ args, env: opts.env });
  const key = args.join(" ");
  for (const [prefix, res] of responses) {
    if (key.startsWith(prefix)) return res;
  }
  return { stdout: "{}", exitCode: 0 };
};

const cmds = () => calls.map((c) => c.args.join(" "));

function mkManager() {
  return createCodexPluginManager({ execFn: exec, cwd: "/", codexHome: home });
}

function writeConfig(toml: string) {
  writeFileSync(join(home, "config.toml"), toml);
}

function writeMarketplace(dir: string, plugin: Record<string, unknown>) {
  mkdirSync(join(dir, ".agents", "plugins"), { recursive: true });
  writeFileSync(
    join(dir, ".agents", "plugins", "marketplace.json"),
    JSON.stringify({ name: "mp", plugins: [plugin] }),
  );
}

function addResult(version: string, installedPath: string) {
  return {
    stdout: JSON.stringify({
      pluginId: "foo@mp",
      name: "foo",
      marketplaceName: "mp",
      version,
      installedPath,
    }),
    exitCode: 0,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "codex-pm-home-"));
  localMp = mkdtempSync(join(tmpdir(), "codex-pm-mp-"));
  calls = [];
  responses = new Map();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(localMp, { recursive: true, force: true });
});

describe("marketplace commands", () => {
  it("adds a local path without --ref, even when it is a git repository", async () => {
    mkdirSync(join(localMp, ".git"));
    await mkManager().addMarketplace(localMp);
    expect(cmds()).toEqual([`plugin marketplace add ${localMp} --json`]);
  });

  it("adds a Git source with --ref taken from source#ref", async () => {
    await mkManager().addMarketplace("owner/repo#v1");
    expect(cmds()).toEqual([
      "plugin marketplace add owner/repo --ref v1 --json",
    ]);
  });

  it("adds a Git source without a ref as-is", async () => {
    await mkManager().addMarketplace("https://github.com/owner/repo");
    expect(cmds()).toEqual([
      "plugin marketplace add https://github.com/owner/repo --json",
    ]);
  });

  it("never upgrades a local marketplace", async () => {
    writeConfig(
      `[marketplaces.mp]\nsource_type = "local"\nsource = "${localMp}"\n`,
    );
    const res = await mkManager().updateMarketplace("mp");
    expect(res.exitCode).toBe(0);
    expect(cmds()).toEqual([]);
  });

  it("upgrades a Git marketplace", async () => {
    writeConfig(
      `[marketplaces.mp]\nsource_type = "git"\nsource = "https://github.com/o/r"\nref = "v1"\n`,
    );
    await mkManager().updateMarketplace("mp");
    expect(cmds()).toEqual(["plugin marketplace upgrade mp --json"]);
  });

  it("removes a marketplace", async () => {
    await mkManager().removeMarketplace("mp");
    expect(cmds()).toEqual(["plugin marketplace remove mp --json"]);
  });

  it("reads the registry from config.toml", () => {
    writeConfig(
      `[marketplaces.a]\nsource_type = "local"\nsource = "/x"\n\n[marketplaces.b]\nsource_type = "git"\nsource = "https://h/r"\nref = "main"\n`,
    );
    const reg = mkManager().readMarketplaceRegistry();
    expect(reg.a).toEqual({ source: { path: "/x" }, installLocation: "/x" });
    expect(reg.b?.source).toEqual({ url: "https://h/r", ref: "main" });
  });

  it("returns an empty registry for a missing or invalid config", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(mkManager().readMarketplaceRegistry()).toEqual({});
    writeConfig("= not toml [");
    expect(mkManager().readMarketplaceRegistry()).toEqual({});
    warn.mockRestore();
  });
});

describe("plugin commands", () => {
  it("installs and re-adds (update) with plugin add, recording version and path", async () => {
    const path = join(home, "plugins/cache/mp/foo/1.0.0");
    responses.set("plugin add", addResult("1.0.0", path));
    const m = mkManager();
    await m.installPlugin("foo@mp");
    await m.updatePlugin("foo@mp");
    expect(cmds()).toEqual([
      "plugin add foo@mp --json",
      "plugin add foo@mp --json",
    ]);
    expect(m.readInstalledState()?.plugins?.["foo@mp"]).toEqual([
      { installPath: path, version: "1.0.0" },
    ]);
  });

  it("removes a plugin and forgets its installed entry", async () => {
    responses.set("plugin add", addResult("1.0.0", join(home, "x")));
    const m = mkManager();
    await m.installPlugin("foo@mp");
    await m.uninstallPlugin("foo@mp");
    expect(cmds()[1]).toBe("plugin remove foo@mp --json");
    expect(m.readInstalledState()?.plugins?.["foo@mp"]).toBeUndefined();
  });

  it("keeps the entry when the remove fails", async () => {
    responses.set("plugin add", addResult("1.0.0", join(home, "x")));
    const m = mkManager();
    await m.installPlugin("foo@mp");
    responses.set("plugin remove", { stdout: "boom", exitCode: 1 });
    await m.uninstallPlugin("foo@mp");
    expect(m.readInstalledState()?.plugins?.["foo@mp"]).toHaveLength(1);
  });

  it("does not record state when add fails", async () => {
    responses.set("plugin add", { stdout: "nope", exitCode: 1 });
    const m = mkManager();
    await m.installPlugin("foo@mp");
    expect(m.readInstalledState()).toBeUndefined();
  });

  it("primes installed state from plugin list --json without clobbering add results", async () => {
    responses.set("plugin list", {
      stdout: JSON.stringify({
        installed: [
          { pluginId: "foo@mp", version: "1.0.0" },
          { pluginId: "bar@mp", version: "2.0.0" },
        ],
      }),
      exitCode: 0,
    });
    const m = mkManager();
    await m.primeInstalledState();
    expect(cmds()).toEqual(["plugin list --json"]);
    const plugins = m.readInstalledState()?.plugins;
    expect(plugins?.["bar@mp"]?.[0]).toEqual({
      installPath: join(home, "plugins/cache/mp/bar/2.0.0"),
      version: "2.0.0",
    });
  });

  it("keeps an add result when a later list reports an older version", async () => {
    const path = join(home, "plugins/cache/mp/foo/2.0.0");
    responses.set("plugin add", addResult("2.0.0", path));
    responses.set("plugin list", {
      stdout: JSON.stringify({
        installed: [{ pluginId: "foo@mp", version: "1.0.0" }],
      }),
      exitCode: 0,
    });
    const m = mkManager();
    await m.installPlugin("foo@mp");
    await m.primeInstalledState();
    expect(m.readInstalledState()?.plugins?.["foo@mp"]).toEqual([
      { installPath: path, version: "2.0.0" },
    ]);
  });
});

describe("stale version pruning", () => {
  it("deletes version dirs other than the installed path after an add", async () => {
    const base = join(home, "plugins/cache/mp/foo");
    for (const v of ["0.9.0", "1.0.0"])
      mkdirSync(join(base, v), { recursive: true });
    responses.set("plugin add", addResult("1.0.0", join(base, "1.0.0")));
    await mkManager().installPlugin("foo@mp");
    expect(existsSync(join(base, "0.9.0"))).toBe(false);
    expect(existsSync(join(base, "1.0.0"))).toBe(true);
  });

  it("leaves everything alone when the installed path is outside the cache layout", async () => {
    const other = join(home, "elsewhere/foo");
    mkdirSync(join(other, "0.9.0"), { recursive: true });
    mkdirSync(join(other, "1.0.0"), { recursive: true });
    responses.set("plugin add", addResult("1.0.0", join(other, "1.0.0")));
    await mkManager().installPlugin("foo@mp");
    expect(existsSync(join(other, "0.9.0"))).toBe(true);
  });
});

describe("child env", () => {
  it("keeps CODEX_HOME and CODEX_API_KEY and strips Anthropic and runtime-only vars", async () => {
    const saved = { ...process.env };
    process.env.CODEX_HOME = "/h";
    process.env.CODEX_API_KEY = "k";
    process.env.ANTHROPIC_API_KEY = "a";
    process.env.SLACK_BOT_TOKEN = "s";
    try {
      await mkManager().installPlugin("foo@mp");
      const env = calls[0]?.env;
      expect(env?.CODEX_HOME).toBe("/h");
      expect(env?.CODEX_API_KEY).toBe("k");
      expect(env?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env?.SLACK_BOT_TOKEN).toBeUndefined();
    } finally {
      process.env = saved;
    }
  });
});

describe("isLocalMarketplaceSource", () => {
  it("treats paths as local and owner/repo and URLs as Git", () => {
    expect(isLocalMarketplaceSource("/a/b")).toBe(true);
    expect(isLocalMarketplaceSource("./a")).toBe(true);
    expect(isLocalMarketplaceSource("owner/repo")).toBe(false);
    expect(isLocalMarketplaceSource("https://github.com/o/r")).toBe(false);
  });
});

describe("marketplace plugin version", () => {
  it("reads the version from the marketplace entry", () => {
    writeConfig(
      `[marketplaces.mp]\nsource_type = "local"\nsource = "${localMp}"\n`,
    );
    writeMarketplace(localMp, { name: "foo", version: "3.0.0" });
    expect(mkManager().readMarketplacePluginVersion("foo", "mp")).toBe("3.0.0");
  });

  it("reads a Git marketplace from its clone under the home", () => {
    writeConfig(
      `[marketplaces.mp]\nsource_type = "git"\nsource = "https://github.com/o/r"\n`,
    );
    const clone = join(home, ".tmp", "marketplaces", "mp");
    writeMarketplace(clone, { name: "foo", version: "5.0.0" });
    const m = mkManager();
    expect(m.readMarketplaceRegistry().mp?.installLocation).toBe(clone);
    expect(m.readMarketplacePluginVersion("foo", "mp")).toBe("5.0.0");
  });

  it("falls back to the plugin manifest version", () => {
    writeConfig(
      `[marketplaces.mp]\nsource_type = "local"\nsource = "${localMp}"\n`,
    );
    writeMarketplace(localMp, {
      name: "foo",
      source: { source: "local", path: "./plugins/foo" },
    });
    mkdirSync(join(localMp, "plugins/foo/.codex-plugin"), { recursive: true });
    writeFileSync(
      join(localMp, "plugins/foo/.codex-plugin/plugin.json"),
      JSON.stringify({ name: "foo", version: "4.0.0" }),
    );
    expect(mkManager().readMarketplacePluginVersion("foo", "mp")).toBe("4.0.0");
  });

  it("is undefined when unknown", () => {
    expect(
      mkManager().readMarketplacePluginVersion("foo", "mp"),
    ).toBeUndefined();
    writeConfig(
      `[marketplaces.mp]\nsource_type = "local"\nsource = "${localMp}"\n`,
    );
    writeMarketplace(localMp, { name: "foo" });
    expect(
      mkManager().readMarketplacePluginVersion("foo", "mp"),
    ).toBeUndefined();
  });
});

describe("reconcile read-back with the Codex manager", () => {
  let warn: ReturnType<typeof spyOn<Console, "warn">>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => {});
    spyOn(console, "log").mockImplementation(() => {});
    writeConfig(
      `[marketplaces.mp]\nsource_type = "local"\nsource = "${localMp}"\n`,
    );
  });
  afterEach(() => warn.mockRestore());

  const reconcile = (m = mkManager()) =>
    reconcilePlugins({
      manager: m,
      extraDirs: [],
      builtinRoot: join(home, "none"),
      agentPlugins: [{ plugin: "foo", marketplace: "mp" }],
    });
  const warned = () => warn.mock.calls.map((c) => String(c[0]));

  it("stays quiet when installed matches the marketplace", async () => {
    writeMarketplace(localMp, { name: "foo", version: "1.0.0" });
    responses.set("plugin add", addResult("1.0.0", join(home, "x")));
    await reconcile();
    expect(warned()).toEqual([]);
  });

  it("warns naming the spec and both versions on mismatch", async () => {
    writeMarketplace(localMp, { name: "foo", version: "2.0.0" });
    responses.set("plugin add", addResult("1.0.0", join(home, "x")));
    await reconcile();
    const w = warned().join("\n");
    expect(w).toContain("foo@mp");
    expect(w).toContain("1.0.0");
    expect(w).toContain("2.0.0");
  });

  it("warns when the installed entry is missing", async () => {
    writeMarketplace(localMp, { name: "foo", version: "2.0.0" });
    responses.set("plugin add", { stdout: "{}", exitCode: 0 });
    await reconcile();
    expect(warned().join("\n")).toContain("no installed entry");
  });

  it("skips the check when the marketplace version is unknown", async () => {
    writeMarketplace(localMp, { name: "foo" });
    responses.set("plugin add", addResult("1.0.0", join(home, "x")));
    await reconcile();
    expect(warned()).toEqual([]);
  });

  it("keeps the update-failure warning without verifying", async () => {
    writeMarketplace(localMp, { name: "foo", version: "2.0.0" });
    let n = 0;
    const flaky: PluginExecFn = async (cmd, args, opts) => {
      if (args[1] === "add" && ++n === 2)
        return { stdout: "boom", exitCode: 1 };
      return exec(cmd, args, opts);
    };
    responses.set("plugin add", addResult("1.0.0", join(home, "x")));
    await reconcile(
      createCodexPluginManager({ execFn: flaky, cwd: "/", codexHome: home }),
    );
    const w = warned();
    expect(
      w.some((l) => l.includes("plugin add foo@mp") && l.includes("exited 1")),
    ).toBe(true);
    expect(w.some((l) => l.includes("differs from marketplace"))).toBe(false);
  });
});

describe("reconcile command sequences", () => {
  beforeEach(() => {
    spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "warn").mockImplementation(() => {});
  });

  it("new local marketplace + plugin: add, add, add (no upgrade)", async () => {
    writeConfig(
      `[marketplaces.mp]\nsource_type = "local"\nsource = "${localMp}"\n`,
    );
    writeMarketplace(localMp, { name: "foo", version: "1.0.0" });
    responses.set("plugin add", addResult("1.0.0", join(home, "x")));
    await reconcilePlugins({
      manager: mkManager(),
      extraDirs: [],
      builtinRoot: join(home, "none"),
      agentPlugins: [{ plugin: "foo", marketplace: "mp" }],
    });
    expect(cmds()).toEqual([
      "plugin add foo@mp --json",
      "plugin add foo@mp --json",
    ]);
    expect(cmds().some((c) => c.includes("upgrade"))).toBe(false);
  });

  it("source change: remove then add, then upgrade the Git marketplace", async () => {
    writeConfig(
      `[marketplaces.mp]\nsource_type = "git"\nsource = "https://github.com/o/old"\n`,
    );
    mkdirSync(join(home, ".tmp", "marketplaces", "mp", ".agents", "plugins"), {
      recursive: true,
    });
    writeFileSync(
      join(home, ".tmp/marketplaces/mp/.agents/plugins/marketplace.json"),
      "{}",
    );
    await reconcilePlugins({
      manager: mkManager(),
      extraDirs: [],
      builtinRoot: join(home, "none"),
      remoteMarketplaces: [{ name: "mp", source: "o/new", ref: "v2" }],
    });
    expect(cmds()).toEqual([
      "plugin marketplace remove mp --json",
      "plugin marketplace add o/new --ref v2 --json",
      "plugin marketplace upgrade mp --json",
    ]);
  });

  it("plugin removed from the bundle: plugin remove", async () => {
    writeFileSync(
      join(home, "agent_plugin_ledger.codex.json"),
      JSON.stringify({ plugins: ["foo@mp"], marketplaces: [] }),
    );
    await reconcilePlugins({
      manager: mkManager(),
      extraDirs: [],
      builtinRoot: join(home, "none"),
      agentPlugins: [],
    });
    expect(cmds()).toEqual(["plugin remove foo@mp --json"]);
  });
});
