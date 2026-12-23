import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudePluginManager } from "./claude.ts";
import { reconcilePlugins } from "./reconcile.ts";
import { pluginSyncState } from "./sync-status.ts";
import {
  type InstalledPluginsState,
  type PluginCommandResult,
  type PluginManager,
  pluginLedgerFilename,
  type RegisteredMarketplace,
} from "./types.ts";

interface FakeOptions {
  stateDir: string;
  failing?: Set<string>;
  registry?: Record<string, RegisteredMarketplace | null>;
  installed?: InstalledPluginsState;
  manifestDirs?: Set<string>;
}

function fakeManager(opts: FakeOptions): {
  manager: PluginManager;
  calls: string[];
} {
  const calls: string[] = [];
  const run = async (
    verb: string,
    target: string,
  ): Promise<PluginCommandResult> => {
    calls.push(`${verb} ${target}`);
    const failed = opts.failing?.has(`${verb} ${target}`) ?? false;
    return { verb, target, exitCode: failed ? 1 : 0, stdout: "out" };
  };
  const manager: PluginManager = {
    runtime: "codex",
    stateDir: opts.stateDir,
    ledgerFilename: pluginLedgerFilename("codex"),
    marketplaceManifestPath: (dir) => join(dir, "manifest.json"),
    addMarketplace: (t) => run("mp add", t),
    removeMarketplace: (t) => run("mp remove", t),
    updateMarketplace: (t) => run("mp update", t),
    readMarketplaceRegistry: () => opts.registry ?? {},
    installPlugin: (t) => run("install", t),
    uninstallPlugin: (t) => run("uninstall", t),
    updatePlugin: (t) => run("update", t),
    readInstalledState: () => opts.installed,
    readMarketplacePluginVersion: () => undefined,
    childEnv: () => ({}),
  };
  return { manager, calls };
}

let dir: string;
let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reconcile-"));
  warn = spyOn(console, "warn").mockImplementation(() => {});
  spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  warn.mockRestore();
});

const ledgerFile = () => join(dir, pluginLedgerFilename("codex"));
const readLedger = () => JSON.parse(readFileSync(ledgerFile(), "utf8"));
const rows = (...specs: string[]) =>
  specs.map((s) => ({ plugin: s.split("@")[0], marketplace: s.split("@")[1] }));

describe("reconcilePlugins (fake manager)", () => {
  it("orders baked adds, builtin add, remote add/update, install, update", async () => {
    const builtin = join(dir, "builtin");
    mkdirSync(builtin);
    writeFileSync(join(builtin, "manifest.json"), '{"name":"builtin-mp"}');
    const { manager, calls } = fakeManager({ stateDir: dir });
    await reconcilePlugins({
      manager,
      extraDirs: ["/baked/one"],
      builtinRoot: builtin,
      agentPlugins: rows("a@m"),
      remoteMarketplaces: [{ name: "r", source: "owner/r" }],
    });
    expect(calls).toEqual([
      "mp add /baked/one",
      `mp add ${builtin}`,
      "mp add owner/r",
      "mp update r",
      "install a@m",
      "update a@m",
    ]);
  });

  it("uninstalls ledger plugins no longer wanted, then removes ledger marketplaces", async () => {
    writeFileSync(
      ledgerFile(),
      JSON.stringify({ plugins: ["old@m"], marketplaces: ["gone"] }),
    );
    const { manager, calls } = fakeManager({ stateDir: dir });
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: [],
      remoteMarketplaces: [],
    });
    expect(calls).toEqual(["uninstall old@m", "mp remove gone"]);
    expect(readLedger()).toEqual({ plugins: [], marketplaces: [] });
  });

  it("records installs and remote marketplaces in the ledger", async () => {
    const { manager } = fakeManager({ stateDir: dir });
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: rows("a@m"),
      remoteMarketplaces: [{ name: "r", source: "owner/r" }],
    });
    expect(readLedger()).toEqual({ plugins: ["a@m"], marketplaces: ["r"] });
  });

  it("keeps a plugin in the ledger when its uninstall fails", async () => {
    writeFileSync(
      ledgerFile(),
      JSON.stringify({ plugins: ["old@m"], marketplaces: [] }),
    );
    const { manager } = fakeManager({
      stateDir: dir,
      failing: new Set(["uninstall old@m"]),
    });
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: [],
    });
    expect(readLedger().plugins).toEqual(["old@m"]);
    expect(warn.mock.calls.join("\n")).toContain("retrying next sync");
  });

  it("a baked marketplace of the same name wins over a remote row", async () => {
    const { manager, calls } = fakeManager({ stateDir: dir });
    await reconcilePlugins({
      manager,
      extraDirs: ["/baked/shared"],
      builtinRoot: join(dir, "none"),
      remoteMarketplaces: [{ name: "shared", source: "owner/shared" }],
    });
    expect(calls).toEqual(["mp add /baked/shared"]);
  });

  it("skips install and update for a stale spec whose uninstall failed", async () => {
    const { manager, calls } = fakeManager({
      stateDir: dir,
      installed: { plugins: { "a@m": [{ installPath: "/does/not/exist" }] } },
      failing: new Set(["uninstall a@m"]),
    });
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: rows("a@m", "b@m"),
    });
    expect(calls).toEqual(["uninstall a@m", "install b@m", "update b@m"]);
  });

  it("is non-fatal when the manager throws", async () => {
    const { manager } = fakeManager({ stateDir: dir });
    manager.installPlugin = async () => {
      throw new Error("boom");
    };
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: rows("a@m"),
    });
    expect(warn.mock.calls.join("\n")).toContain(
      "plugin install failed (non-fatal): boom",
    );
  });

  it("records the sync outcome: ok when the reconcile finishes, failed when it throws", async () => {
    pluginSyncState.last = null;
    const lastSyncStatus = () => pluginSyncState.last?.status;
    const { manager } = fakeManager({ stateDir: dir });
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: rows("a@m"),
    });
    expect(lastSyncStatus()).toBe("ok");

    manager.installPlugin = async () => {
      throw new Error("boom");
    };
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: rows("b@m"),
    });
    expect(lastSyncStatus()).toBe("failed");
  });

  it("does not touch the ledger when nothing changed", async () => {
    const { manager } = fakeManager({ stateDir: dir });
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
    });
    expect(existsSync(ledgerFile())).toBe(false);
  });
});

describe("reconcilePlugins sync status on command failure", () => {
  const run = async (failing: string[], extra = {}) => {
    pluginSyncState.last = null;
    const { manager } = fakeManager({
      stateDir: dir,
      failing: new Set(failing),
    });
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: rows("a@m"),
      ...extra,
    });
    return (pluginSyncState.last as { status: string } | null)?.status;
  };

  it("records ok when every command exits 0", async () => {
    expect(await run([])).toBe("ok");
  });

  it("records failed when an install exits non-zero, without throwing", async () => {
    expect(await run(["install a@m"])).toBe("failed");
  });

  it("records failed when an update exits non-zero", async () => {
    expect(await run(["update a@m"])).toBe("failed");
  });

  it("records failed when a remote marketplace add exits non-zero", async () => {
    expect(
      await run(["mp add owner/r"], {
        remoteMarketplaces: [{ name: "r", source: "owner/r" }],
      }),
    ).toBe("failed");
  });

  it("records failed when an uninstall of a removed row exits non-zero", async () => {
    writeFileSync(
      ledgerFile(),
      JSON.stringify({ plugins: ["old@m"], marketplaces: [] }),
    );
    expect(await run(["uninstall old@m"])).toBe("failed");
  });
});

describe("per-runtime ledger file name", () => {
  it("keeps the original name for claude and keys the rest by runtime", () => {
    expect(pluginLedgerFilename("claude")).toBe("agent_plugin_ledger.json");
    expect(pluginLedgerFilename("codex")).toBe(
      "agent_plugin_ledger.codex.json",
    );
  });

  it("the claude manager uses the legacy ledger name", () => {
    const m = createClaudePluginManager({
      execFn: async () => ({ stdout: "", exitCode: 0 }),
      cwd: dir,
      manifestPath: join(dir, "installed_plugins.json"),
    });
    expect(m.ledgerFilename).toBe("agent_plugin_ledger.json");
    expect(m.stateDir).toBe(dir);
  });

  it("two runtimes write distinct ledgers in one state dir", async () => {
    const { manager } = fakeManager({ stateDir: dir });
    await reconcilePlugins({
      manager,
      extraDirs: [],
      builtinRoot: join(dir, "none"),
      agentPlugins: rows("a@m"),
    });
    expect(readdirSync(dir)).toEqual(["agent_plugin_ledger.codex.json"]);
  });
});

describe("reconcile.ts is runtime-neutral", () => {
  it("names no provider", () => {
    const src = readFileSync(join(import.meta.dir, "reconcile.ts"), "utf8");
    expect(src).not.toMatch(/claude|codex/i);
  });
});
