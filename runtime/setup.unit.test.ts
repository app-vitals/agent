/**
 * Unit tests for agent/src/runtime/setup.ts — installPlugins local marketplace seam
 *
 * Pure logic tests: no I/O, no real binaries, injected exec doubles only.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RUNTIME_ONLY_ENV_VARS,
  RUNTIME_SCOPED_ENV_VARS,
} from "@app-vitals/agent-lib/child-env";
import {
  defaultExec,
  discoverBakedMarketplaces,
  installPlugins,
  pluginEnv,
  resolveShipwrightRepoRoot,
  resolveTemplatesDir,
} from "./setup.ts";
import { createClaudePluginManager } from "./plugins/claude.ts";
import { resolvePluginManager } from "./plugins/resolve.ts";
import type { PluginManager } from "./plugins/types.ts";

// Explicit empty extra-marketplace list — every call in this describe block
// must pass this (or an intentional array) instead of omitting the arg.
// Omitting it falls through to discoverBakedMarketplaces(BAKED_MARKETPLACES_ROOT),
// which reads the REAL /opt/shipwright/marketplaces directory on disk and makes
// these tests depend on ambient sandbox/image state.
const NO_EXTRA_MARKETPLACES: string[] = [];

const SHIPWRIGHT_ROW = { plugin: "shipwright", marketplace: "shipwright" };

// A repo root that carries a local marketplace (a coding image); the platform
// image has none.
const makeMarketplaceRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "mkt-root-"));
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  writeFileSync(join(root, ".claude-plugin", "marketplace.json"), "{}");
  return root;
};

const recordCalls = () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const exec = async (cmd: string, args: string[], _opts: { cwd: string }) => {
    calls.push({ cmd, args });
    return { stdout: "", exitCode: 0 };
  };
  return { calls, exec };
};

describe("installPlugins — local marketplace", () => {
  let root: string;
  beforeEach(() => {
    root = makeMarketplaceRoot();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (
    exec: ReturnType<typeof recordCalls>["exec"],
    plugins: Array<{ plugin: string; marketplace: string }>,
    repoRoot = root,
    extra: string[] = NO_EXTRA_MARKETPLACES,
  ) =>
    installPlugins(
      exec,
      "/tmp/cwd",
      plugins,
      repoRoot,
      join(mkdtempSync(join(tmpdir(), "manifest-")), "installed_plugins.json"),
      extra,
    );

  it("registers the marketplace before installing plugins", async () => {
    const { calls, exec } = recordCalls();
    await run(exec, [SHIPWRIGHT_ROW]);
    expect(calls[0].args).toEqual(["plugin", "marketplace", "add", root]);
  });

  it("installs nothing when the agent has no plugin rows", async () => {
    const { calls, exec } = recordCalls();
    await run(exec, []);
    expect(calls.filter((c) => c.args[1] === "install")).toEqual([]);
    expect(calls.filter((c) => c.args[1] === "update")).toEqual([]);
  });

  it("installs and updates shipwright@shipwright for a coding agent's shipwright row", async () => {
    const { calls, exec } = recordCalls();
    await run(exec, [SHIPWRIGHT_ROW]);
    // marketplace add + install + update = 3 calls
    expect(calls).toHaveLength(3);
    expect(calls[1].args).toEqual([
      "plugin",
      "install",
      "shipwright@shipwright",
    ]);
    expect(calls[2].args).toEqual([
      "plugin",
      "update",
      "shipwright@shipwright",
    ]);
  });

  it("agent plugins use their own marketplace, not the local one", async () => {
    const { calls, exec } = recordCalls();
    await run(exec, [
      SHIPWRIGHT_ROW,
      { plugin: "my-plugin", marketplace: "org/my-marketplace" },
    ]);
    // marketplace add + 2 installs + 2 updates = 5 calls
    expect(calls).toHaveLength(5);
    expect(calls.slice(1).map((c) => c.args[2])).toEqual([
      "shipwright@shipwright",
      "my-plugin@org/my-marketplace",
      "shipwright@shipwright",
      "my-plugin@org/my-marketplace",
    ]);
  });

  it("skips the local marketplace add when the repo root has no marketplace", async () => {
    const { calls, exec } = recordCalls();
    await run(exec, [], "/repo/root");
    expect(calls).toEqual([]);
  });

  it("registers extra marketplaces before the local marketplace", async () => {
    const { calls, exec } = recordCalls();
    await run(exec, [], root, ["/opt/shipwright/marketplaces/my-marketplace"]);
    const addCalls = calls.filter((c) => c.args[1] === "marketplace");
    expect(addCalls[0].args[3]).toBe(
      "/opt/shipwright/marketplaces/my-marketplace",
    );
    expect(addCalls[1].args[3]).toBe(root);
  });

  it("never reads the real BAKED_MARKETPLACES_ROOT when extraMarketplaceDirs is injected (isolation regression)", async () => {
    // The injected empty array must win over real fs discovery of
    // /opt/shipwright/marketplaces, whatever the sandbox has baked there.
    const { calls, exec } = recordCalls();
    await run(exec, [SHIPWRIGHT_ROW]);
    const addCalls = calls.filter((c) => c.args[1] === "marketplace");
    expect(addCalls).toHaveLength(1);
    expect(addCalls[0].args[3]).toBe(root);
    expect(calls).toHaveLength(3);
  });
});

describe("discoverBakedMarketplaces", () => {
  it("returns dirs that have .claude-plugin/marketplace.json", () => {
    // Since discoverBakedMarketplaces uses real fs, we test with a known-absent path
    // The actual fs-based tests live in setup.integration.test.ts.
    // This unit test verifies the function is exported and handles absent roots.
    const result = discoverBakedMarketplaces(
      "/tmp/nonexistent-convention-root-abc123",
    );
    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(0);
  });

  it("returns empty array when conventionRoot is absent (empty string)", () => {
    const result = discoverBakedMarketplaces("");
    expect(result).toEqual([]);
  });

  it("returns empty array when conventionRoot does not exist", () => {
    const result = discoverBakedMarketplaces("/opt/does-not-exist-xyz987");
    expect(result).toEqual([]);
  });
});

describe("discoverBakedMarketplaces — manifest layout", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "baked-layout-"));
    mkdirSync(join(root, "claude-mkt", ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(root, "claude-mkt", ".claude-plugin", "marketplace.json"),
      "{}",
    );
    mkdirSync(join(root, "codex-mkt", ".agents", "plugins"), {
      recursive: true,
    });
    writeFileSync(
      join(root, "codex-mkt", ".agents", "plugins", "marketplace.json"),
      "{}",
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("defaults to the Claude layout", () => {
    expect(discoverBakedMarketplaces(root)).toEqual([join(root, "claude-mkt")]);
  });

  it("uses the given manifest path so a runtime sees only its own layout", () => {
    expect(
      discoverBakedMarketplaces(root, (dir) =>
        join(dir, ".agents", "plugins", "marketplace.json"),
      ),
    ).toEqual([join(root, "codex-mkt")]);
  });
});

describe("discoverBakedMarketplaces — dual-manifest dir under each runtime", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "baked-dual-"));
    mkdirSync(join(root, "dual", ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(root, "dual", ".claude-plugin", "marketplace.json"),
      "{}",
    );
    mkdirSync(join(root, "dual", ".agents", "plugins"), { recursive: true });
    writeFileSync(
      join(root, "dual", ".agents", "plugins", "marketplace.json"),
      "{}",
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const exec = async () => ({ stdout: "", exitCode: 0 });

  it("installPlugins registers the dual dir with `claude` under the Claude runtime", async () => {
    const { calls, exec: rec } = recordCalls();
    await installPlugins(
      rec,
      "/tmp/cwd",
      [],
      "/tmp/no-such-repo-root",
      join(root, "installed_plugins.json"),
      undefined,
      root,
      { SHIPWRIGHT_AGENT_RUNTIME: "claude", HOME: root },
    );
    const adds = calls.filter((c) =>
      c.args.join(" ").includes("marketplace add"),
    );
    expect(adds.map((c) => c.cmd)).toEqual(["claude"]);
    expect(adds[0].args).toContain(join(root, "dual"));
  });

  it("installPlugins registers the dual dir with `codex` under the Codex runtime", async () => {
    const { calls, exec: rec } = recordCalls();
    await installPlugins(
      rec,
      "/tmp/cwd",
      [],
      "/tmp/no-such-repo-root",
      join(root, "installed_plugins.json"),
      undefined,
      root,
      { SHIPWRIGHT_AGENT_RUNTIME: "codex", HOME: root },
    );
    const adds = calls.filter((c) =>
      c.args.join(" ").includes("marketplace add"),
    );
    expect(adds.map((c) => c.cmd)).toEqual(["codex"]);
    expect(adds[0].args).toContain(join(root, "dual"));
  });

  it("each manager's manifest path finds the dual dir", () => {
    for (const rt of ["claude", "codex"] as const) {
      const m = resolvePluginManager({
        execFn: exec,
        cwd: "/tmp",
        env: { SHIPWRIGHT_AGENT_RUNTIME: rt, HOME: root },
      });
      expect(
        discoverBakedMarketplaces(root, (d) => m.marketplaceManifestPath(d)),
      ).toEqual([join(root, "dual")]);
    }
  });
});

describe("installPlugins — manager prime and baked discovery", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prime-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const baseManager = (
    exec: ReturnType<typeof recordCalls>["exec"],
  ): PluginManager =>
    createClaudePluginManager({
      execFn: exec,
      cwd: "/tmp/cwd",
      manifestPath: join(dir, "installed_plugins.json"),
    });

  const run = (
    exec: ReturnType<typeof recordCalls>["exec"],
    manager: PluginManager,
    // Set to scan this root instead of passing an explicit (empty) dir list.
    bakedRoot?: string,
  ) =>
    installPlugins(
      exec,
      "/tmp/cwd",
      [{ plugin: "a", marketplace: "m" }],
      "/tmp/no-such-repo-root",
      join(dir, "installed_plugins.json"),
      bakedRoot === undefined ? NO_EXTRA_MARKETPLACES : undefined,
      bakedRoot,
      {},
      undefined,
      manager,
    );

  it("primes installed state before the reconcile runs", async () => {
    const { calls, exec } = recordCalls();
    const manager = {
      ...baseManager(exec),
      primeInstalledState: async () => {
        calls.push({ cmd: "prime", args: [] });
      },
    };
    await run(exec, manager);
    expect(calls[0].cmd).toBe("prime");
    expect(calls.some((c) => c.args[1] === "install")).toBe(true);
  });

  it("continues to reconcile when the prime rejects (non-fatal)", async () => {
    const { calls, exec } = recordCalls();
    const manager = {
      ...baseManager(exec),
      primeInstalledState: async () => {
        throw new Error("codex: command not found");
      },
    };
    await expect(run(exec, manager)).resolves.toBeUndefined();
    expect(calls.filter((c) => c.args[1] === "install")).toHaveLength(1);
    expect(calls.find((c) => c.args[1] === "install")?.args[2]).toBe("a@m");
  });

  it("defaults to the Codex manager when SHIPWRIGHT_AGENT_RUNTIME=codex", async () => {
    const { calls, exec } = recordCalls();
    // No manager argument: the entrypoint relies on this default alone.
    await installPlugins(
      exec,
      "/tmp/cwd",
      [{ plugin: "a", marketplace: "m" }],
      "/tmp/no-such-repo-root",
      join(dir, "installed_plugins.json"),
      NO_EXTRA_MARKETPLACES,
      undefined,
      { SHIPWRIGHT_AGENT_RUNTIME: "codex", CODEX_HOME: dir },
    );
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.cmd === "codex")).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.args[0] === "plugin" && c.args[1] === "add" && c.args[2] === "a@m",
      ),
    ).toBe(true);
    expect(calls.some((c) => c.args[1] === "install")).toBe(false);
  });

  it("discovers baked marketplaces with the manager's manifest layout", async () => {
    const baked = join(dir, "baked");
    mkdirSync(join(baked, "claude-mkt", ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(baked, "claude-mkt", ".claude-plugin", "marketplace.json"),
      "{}",
    );
    mkdirSync(join(baked, "codex-mkt", ".agents", "plugins"), {
      recursive: true,
    });
    writeFileSync(
      join(baked, "codex-mkt", ".agents", "plugins", "marketplace.json"),
      "{}",
    );
    const { calls, exec } = recordCalls();
    const manager: PluginManager = {
      ...baseManager(exec),
      marketplaceManifestPath: (d) =>
        join(d, ".agents", "plugins", "marketplace.json"),
    };
    await run(exec, manager, baked);
    const adds = calls
      .filter((c) => c.args[1] === "marketplace" && c.args[2] === "add")
      .map((c) => c.args[3]);
    expect(adds).toEqual([join(baked, "codex-mkt")]);
  });
});

describe("resolveTemplatesDir option resolution (AEP-1.2)", () => {
  it("resolves the shipped specialist type to agent-types/specialist/templates/ with no warning (SAI-1.2)", async () => {
    const { resolveTemplatesDir } = await import("./setup.ts");
    const repoRoot = join(import.meta.dir, "..");
    const warnings: string[] = [];
    const dir = resolveTemplatesDir(
      "specialist",
      repoRoot,
      (m) => warnings.push(m),
      { SHIPWRIGHT_SPECIALTIES_DIR: join(repoRoot, "agent-types") },
    );
    expect(dir).toBe(join(repoRoot, "agent-types", "specialist", "templates"));
    expect(warnings).toEqual([]);
  });

  it("resolves an absent type as the shipped specialist type with no env and no warning", async () => {
    const { resolveTemplatesDir } = await import("./setup.ts");
    const warnings: string[] = [];
    const dir = resolveTemplatesDir(
      undefined,
      join(import.meta.dir, ".."),
      (m) => warnings.push(m),
      {},
    );
    expect(warnings).toEqual([]);
    expect(dir).toBe(
      join(import.meta.dir, "..", "agent-types", "specialist", "templates"),
    );
  });

  it("warns and falls back to the default type's templates for an unknown requested type", async () => {
    const { resolveTemplatesDir } = await import("./setup.ts");
    const warnings: string[] = [];
    const dir = resolveTemplatesDir(
      "renamed-type",
      join(import.meta.dir, ".."),
      (m) => warnings.push(m),
      {},
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"renamed-type"');
    expect(warnings[0]).toContain('"specialist"');
    expect(dir).toBe(
      join(import.meta.dir, "..", "agent-types", "specialist", "templates"),
    );
  });

  it("falls back to the built-in templates when the default type cannot load either", async () => {
    const { resolveTemplatesDir } = await import("./setup.ts");
    const warnings: string[] = [];
    const dir = resolveTemplatesDir(
      "renamed-type",
      "/nonexistent",
      (m) => warnings.push(m),
      { SHIPWRIGHT_SPECIALTIES_DIR: "/nonexistent/types" },
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("built-in");
    expect(dir).toMatch(/workspace$/);
  });

  it("looks up SHIPWRIGHT_DEFAULT_AGENT_TYPE under SHIPWRIGHT_SPECIALTIES_DIR for an absent type", async () => {
    const { resolveTemplatesDir } = await import("./setup.ts");
    const warnings: string[] = [];
    const dir = resolveTemplatesDir(
      undefined,
      "/nonexistent",
      (m) => warnings.push(m),
      {
        SHIPWRIGHT_DEFAULT_AGENT_TYPE: "base",
        SHIPWRIGHT_SPECIALTIES_DIR: "/fixture/types",
      },
    );
    // Missing fixture templates dir → warns naming the type, falls back built-in.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"base"');
    expect(warnings[0]).toContain("/fixture/types/base/templates");
    expect(dir).toMatch(/workspace$/);
  });
});

describe("SHIPWRIGHT_REPO_ROOT override (PCB-1.1)", () => {
  const recordExec = () => {
    const calls: string[][] = [];
    const exec = async (_cmd: string, args: string[]) => {
      calls.push(args);
      return { stdout: "", exitCode: 0 };
    };
    return { calls, exec };
  };
  const registerRoot = async (env: Record<string, string | undefined>) => {
    const { calls, exec } = recordExec();
    await installPlugins(
      exec,
      "/tmp/cwd",
      [],
      undefined,
      join(mkdtempSync(join(tmpdir(), "manifest-")), "installed_plugins.json"),
      NO_EXTRA_MARKETPLACES,
      "/tmp/nonexistent-baked-root",
      env,
    );
    return calls[0]?.[3];
  };

  it("installPlugins registers the marketplace from SHIPWRIGHT_REPO_ROOT when set", async () => {
    const custom = makeMarketplaceRoot();
    try {
      expect(await registerRoot({ SHIPWRIGHT_REPO_ROOT: custom })).toBe(custom);
    } finally {
      rmSync(custom, { recursive: true, force: true });
    }
  });

  it("installPlugins keeps the computed default when unset or empty", async () => {
    const unset = await registerRoot({});
    // Only registered when the computed default root carries a marketplace.
    expect(unset === undefined || unset === resolveShipwrightRepoRoot({})).toBe(
      true,
    );
    expect(await registerRoot({ SHIPWRIGHT_REPO_ROOT: "" })).toBe(unset);
  });

  describe("resolveTemplatesDir", () => {
    const makeRoot = () => {
      const root = mkdtempSync(join(tmpdir(), "repo-root-"));
      const dir = join(root, "types", "foo");
      mkdirSync(join(dir, "templates"), { recursive: true });
      for (const f of [
        "CLAUDE.md.template",
        "SOUL.md.template",
        "IDENTITY.md.template",
      ]) {
        writeFileSync(join(dir, "templates", f), "x");
      }
      return { root, tpl: join(dir, "templates") };
    };

    it("resolves a type's templates/ under SHIPWRIGHT_SPECIALTIES_DIR when SHIPWRIGHT_REPO_ROOT is set", () => {
      const { root, tpl } = makeRoot();
      try {
        const warnings: string[] = [];
        const dir = resolveTemplatesDir(
          "foo",
          undefined,
          (m) => warnings.push(m),
          {
            SHIPWRIGHT_REPO_ROOT: root,
            SHIPWRIGHT_SPECIALTIES_DIR: join(root, "types"),
          },
        );
        expect(warnings).toEqual([]);
        expect(dir).toBe(tpl);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("does not use the override when unset or empty", () => {
      const { root, tpl } = makeRoot();
      try {
        for (const env of [{}, { SHIPWRIGHT_REPO_ROOT: "" }]) {
          const warnings: string[] = [];
          const dir = resolveTemplatesDir(
            "foo",
            undefined,
            (m) => warnings.push(m),
            env,
          );
          expect(dir).not.toBe(tpl);
          expect(warnings).toHaveLength(1);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("installPlugins — ledger reconciliation (PUI-1.1)", () => {
  let dir: string;
  let manifest: string;
  const ledgerPath = () => join(dir, "agent_plugin_ledger.json");
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ledger-"));
    manifest = join(dir, "installed_plugins.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (
    exec: ReturnType<typeof recordCalls>["exec"],
    plugins?: Array<{ plugin: string; marketplace: string }>,
    marketplaces?: Array<{ name: string; source: string; ref: string | null }>,
  ) =>
    installPlugins(
      exec,
      "/tmp/cwd",
      plugins,
      "/tmp/no-such-repo-root",
      manifest,
      NO_EXTRA_MARKETPLACES,
      "/tmp/nonexistent-baked-root",
      {},
      marketplaces,
    );
  const writeLedger = (plugins: string[], marketplaces: string[] = []) =>
    writeFileSync(ledgerPath(), JSON.stringify({ plugins, marketplaces }));
  const uninstalls = (calls: Array<{ args: string[] }>) =>
    calls.filter((c) => c.args[1] === "uninstall").map((c) => c.args[2]);

  it("records installed specs in the ledger", async () => {
    const { exec } = recordCalls();
    await run(exec, [{ plugin: "a", marketplace: "m" }]);
    expect(JSON.parse(readFileSync(ledgerPath(), "utf8")).plugins).toEqual([
      "a@m",
    ]);
  });

  it("uninstalls a ledger spec that is absent from the bundle (removed or disabled)", async () => {
    writeLedger(["a@m", "b@m"]);
    const { calls, exec } = recordCalls();
    await run(exec, [{ plugin: "a", marketplace: "m" }]);
    expect(uninstalls(calls)).toEqual(["b@m"]);
    expect(JSON.parse(readFileSync(ledgerPath(), "utf8")).plugins).toEqual([
      "a@m",
    ]);
  });

  it("reconciles when the last plugin is removed (empty bundle)", async () => {
    writeLedger(["a@m"]);
    const { calls, exec } = recordCalls();
    await run(exec, [], []);
    expect(uninstalls(calls)).toEqual(["a@m"]);
    expect(JSON.parse(readFileSync(ledgerPath(), "utf8")).plugins).toEqual([]);
  });

  it("never uninstalls specs that are not in the ledger", async () => {
    writeLedger([]);
    const { calls, exec } = recordCalls();
    await run(exec, []);
    expect(uninstalls(calls)).toEqual([]);
  });

  it("skips plugin reconciliation when agentPlugins is omitted (boot default)", async () => {
    writeLedger(["a@m"], ["mk"]);
    const { calls, exec } = recordCalls();
    await run(exec, undefined, undefined);
    expect(uninstalls(calls)).toEqual([]);
    expect(calls.some((c) => c.args[2] === "remove")).toBe(false);
  });

  it("keeps a failed uninstall in the ledger and does not throw", async () => {
    writeLedger(["b@m"]);
    const exec = async (_c: string, args: string[]) => ({
      stdout: "boom",
      exitCode: args[1] === "uninstall" ? 1 : 0,
    });
    await run(exec, []);
    expect(JSON.parse(readFileSync(ledgerPath(), "utf8")).plugins).toEqual([
      "b@m",
    ]);
  });

  it("removes a ledger marketplace whose row was removed", async () => {
    writeLedger([], ["gone", "kept"]);
    const { calls, exec } = recordCalls();
    await run(exec, [], [{ name: "kept", source: "o/kept", ref: null }]);
    const removes = calls
      .filter((c) => c.args[2] === "remove")
      .map((c) => c.args[3]);
    expect(removes).toEqual(["gone"]);
    expect(JSON.parse(readFileSync(ledgerPath(), "utf8")).marketplaces).toEqual(
      ["kept"],
    );
  });

  it("does not record a failed install", async () => {
    const exec = async (_c: string, args: string[]) => ({
      stdout: "",
      exitCode: args[1] === "install" ? 1 : 0,
    });
    await run(exec, [{ plugin: "a", marketplace: "m" }]);
    expect(existsSync(ledgerPath())).toBe(false);
  });
});

describe("installPlugins — remote marketplace env", () => {
  let dir: string;
  let manifest: string;
  let ambientOwner: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "owner-hint-"));
    manifest = join(dir, "installed_plugins.json");
    // Hermetic: an ambient value would hide a regression.
    ambientOwner = process.env.SHIPWRIGHT_GH_OWNER;
    delete process.env.SHIPWRIGHT_GH_OWNER;
  });
  afterEach(() => {
    if (ambientOwner !== undefined)
      process.env.SHIPWRIGHT_GH_OWNER = ambientOwner;
    rmSync(dir, { recursive: true, force: true });
  });

  type Call = {
    args: string[];
    env: Record<string, string | undefined> | undefined;
  };
  const recordEnv = (failOn: (args: string[]) => boolean = () => false) => {
    const calls: Call[] = [];
    const exec = async (
      _c: string,
      args: string[],
      opts: { cwd: string; env?: Record<string, string | undefined> },
    ) => {
      calls.push({ args, env: opts.env });
      return failOn(args)
        ? { stdout: "fatal: auth", exitCode: 1 }
        : { stdout: "", exitCode: 0 };
    };
    return { calls, exec };
  };
  const run = (
    exec: ReturnType<typeof recordEnv>["exec"],
    marketplaces: Array<{ name: string; source: string; ref: string | null }>,
    extra: string[] = [],
  ) =>
    installPlugins(
      exec,
      "/tmp/cwd",
      [],
      "/tmp/no-such-repo-root",
      manifest,
      extra,
      "/tmp/nonexistent-baked-root",
      {},
      marketplaces,
    );
  const sub = (calls: Call[], verb: string) =>
    calls.filter((c) => c.args[2] === verb);

  it("passes no owner hint for add and update of an owner/repo source", async () => {
    const { calls, exec } = recordEnv();
    await run(exec, [
      { name: "priv", source: "example-org/private-plugins", ref: null },
    ]);
    const add = sub(calls, "add");
    const update = sub(calls, "update");
    expect(add).toHaveLength(1);
    expect(update).toHaveLength(1);
    expect(add[0]?.env?.SHIPWRIGHT_GH_OWNER).toBeUndefined();
    expect(update[0]?.env?.SHIPWRIGHT_GH_OWNER).toBeUndefined();
  });

  it("adds a github https .git URL source with no owner hint", async () => {
    const { calls, exec } = recordEnv();
    await run(exec, [
      {
        name: "priv",
        source: "https://github.com/example-org/private-plugins.git",
        ref: null,
      },
    ]);
    expect(sub(calls, "add")).toHaveLength(1);
    expect(sub(calls, "add")[0]?.env?.SHIPWRIGHT_GH_OWNER).toBeUndefined();
  });

  it("passes no owner hint for a non-GitHub source", async () => {
    const { calls, exec } = recordEnv();
    await run(exec, [
      { name: "x", source: "https://gitlab.example.test/a/b.git", ref: null },
    ]);
    expect(sub(calls, "add")[0]?.env?.SHIPWRIGHT_GH_OWNER).toBeUndefined();
    expect(sub(calls, "update")[0]?.env?.SHIPWRIGHT_GH_OWNER).toBeUndefined();
  });

  it("passes no owner hint for remove or baked adds", async () => {
    // Registered under a different source, so reconcile removes then re-adds.
    const registry = join(dir, "known_marketplaces.json");
    mkdirSync(join(dir, "mk", ".claude-plugin"), { recursive: true });
    writeFileSync(join(dir, "mk", ".claude-plugin", "marketplace.json"), "{}");
    writeFileSync(
      registry,
      JSON.stringify({
        priv: {
          source: { source: "github", repo: "example-org/other" },
          installLocation: join(dir, "mk"),
        },
      }),
    );
    const { calls, exec } = recordEnv();
    await run(
      exec,
      [{ name: "priv", source: "example-org/private-plugins", ref: null }],
      ["/opt/shipwright/marketplaces/baked"],
    );
    const bakedAdd = calls.find(
      (c) => c.args[2] === "add" && c.args[3]?.startsWith("/opt/"),
    );
    expect(bakedAdd).toBeDefined();
    expect(bakedAdd?.env?.SHIPWRIGHT_GH_OWNER).toBeUndefined();
    const removes = sub(calls, "remove");
    expect(removes.length).toBeGreaterThan(0);
    for (const c of removes) expect(c.env?.SHIPWRIGHT_GH_OWNER).toBeUndefined();
  });

  for (const verb of ["add", "update"]) {
    it(`logs exactly one remediation warning when ${verb} fails, and carries on`, async () => {
      const { calls, exec } = recordEnv(
        (args) =>
          args[2] === verb &&
          args[3] !== "second" &&
          args[3] !== "example-org/second",
      );
      const warns: string[] = [];
      const orig = console.warn;
      console.warn = (...a: unknown[]) => {
        warns.push(a.join(" "));
      };
      try {
        await run(exec, [
          { name: "priv", source: "example-org/private-plugins", ref: null },
          { name: "second", source: "example-org/second", ref: null },
        ]);
      } finally {
        console.warn = orig;
      }
      const failing = warns.filter((w) => w.includes("priv"));
      expect(failing).toHaveLength(1);
      expect(failing[0]).toContain("priv");
      expect(failing[0]).toContain("example-org/private-plugins");
      expect(failing[0]).toContain("GitHub App");
      expect(failing[0]).toContain("PAT");
      expect(
        calls.some(
          (c) => c.args[2] === "add" && c.args[3] === "example-org/second",
        ),
      ).toBe(true);
    });
  }
});

describe("defaultExec timeout", () => {
  it("kills a hung subprocess and returns a nonzero exit code", async () => {
    const start = Date.now();
    const res = await defaultExec("sleep", ["30"], {
      cwd: tmpdir(),
      timeoutMs: 100,
    });
    expect(res.exitCode).not.toBe(0);
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it("returns stdout and exit code for a fast command", async () => {
    const res = await defaultExec("echo", ["hi"], { cwd: tmpdir() });
    expect(res).toEqual({ stdout: "hi\n", exitCode: 0 });
  });
});

describe("claude plugin subprocess env", () => {
  const SECRETS = [
    ...RUNTIME_ONLY_ENV_VARS,
    "SHIPWRIGHT_AGENT_API_KEY",
    "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
    ...RUNTIME_SCOPED_ENV_VARS.codex,
  ];
  const KEEP = {
    PATH: "/usr/bin",
    HOME: "/home/x",
    GH_CONFIG_DIR: "/tmp/gh-config",
  };
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "plugin-env-"));
    for (const k of [...SECRETS, ...Object.keys(KEEP), "SHIPWRIGHT_GH_OWNER"])
      saved[k] = process.env[k];
    delete process.env.SHIPWRIGHT_GH_OWNER;
    for (const k of SECRETS) process.env[k] = `secret-${k}`;
    for (const [k, v] of Object.entries(KEEP)) process.env[k] = v;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("pluginEnv strips secrets, keeps required vars, layers extra last", () => {
    const env = pluginEnv({ EXTRA_FLAG: "acme" });
    for (const k of SECRETS) expect(env[k]).toBeUndefined();
    expect(env.PATH).toBe(KEEP.PATH);
    expect(env.HOME).toBe(KEEP.HOME);
    expect(env.GH_CONFIG_DIR).toBe(KEEP.GH_CONFIG_DIR);
    expect(env.EXTRA_FLAG).toBe("acme");
  });

  it("pluginEnv strips the Codex key and home", () => {
    const env = pluginEnv();
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect(env.CODEX_HOME).toBeUndefined();
  });

  it("every claude plugin call gets the filtered env", async () => {
    const calls: Array<{
      cmd: string;
      args: string[];
      env?: Record<string, string | undefined>;
    }> = [];
    const exec = async (
      cmd: string,
      args: string[],
      opts: { cwd: string; env?: Record<string, string | undefined> },
    ) => {
      calls.push({ cmd, args, env: opts.env });
      return { stdout: "", exitCode: 0 };
    };
    const manifest = join(dir, "installed_plugins.json");
    const extraDir = join(dir, "extra");
    mkdirSync(extraDir);
    const repoRoot = makeMarketplaceRoot();
    writeFileSync(
      join(dir, "plugin-ledger.json"),
      JSON.stringify({ plugins: ["old@gone"], marketplaces: ["oldmkt"] }),
    );
    await installPlugins(
      exec,
      "/tmp/cwd",
      [SHIPWRIGHT_ROW],
      repoRoot,
      manifest,
      [extraDir],
      "/tmp/nonexistent-baked-root",
      {},
      [{ name: "priv", source: "acme/private", ref: null }],
    );
    const plugin = calls.filter((c) => c.cmd === "claude");
    const verbs = new Set(plugin.map((c) => c.args[1] + ":" + c.args[2]));
    expect(verbs.has("install:shipwright@shipwright")).toBe(true);
    expect(plugin.length).toBeGreaterThan(4);
    for (const c of plugin) {
      expect(c.env).toBeDefined();
      for (const k of SECRETS) expect(c.env?.[k]).toBeUndefined();
      expect(c.env?.PATH).toBe(KEEP.PATH);
      expect(c.env?.HOME).toBe(KEEP.HOME);
      expect(c.env?.GH_CONFIG_DIR).toBe(KEEP.GH_CONFIG_DIR);
    }
    const mkt = plugin.filter(
      (c) =>
        c.args[1] === "marketplace" &&
        c.args[2] === "add" &&
        c.args[3] === "acme/private",
    );
    expect(mkt[0]?.env?.SHIPWRIGHT_GH_OWNER).toBeUndefined();
    rmSync(repoRoot, { recursive: true, force: true });
  });
});

describe("installPlugins — post-update version readback", () => {
  let dir: string;
  let manifest: string;
  let warnings: string[];
  let origWarn: typeof console.warn;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "readback-"));
    manifest = join(dir, "installed_plugins.json");
    warnings = [];
    origWarn = console.warn;
    console.warn = (...a: unknown[]) => {
      warnings.push(a.join(" "));
    };
  });
  afterEach(() => {
    console.warn = origWarn;
    rmSync(dir, { recursive: true, force: true });
  });

  const setup = (installed: unknown, marketplaceVersion: string | null) => {
    const mkt = join(dir, "mkt");
    mkdirSync(join(mkt, ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(mkt, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          {
            name: "a",
            source: "./a",
            ...(marketplaceVersion ? { version: marketplaceVersion } : {}),
          },
        ],
      }),
    );
    writeFileSync(
      join(dir, "known_marketplaces.json"),
      JSON.stringify({ m: { installLocation: mkt } }),
    );
    writeFileSync(manifest, JSON.stringify({ version: 2, plugins: installed }));
  };
  const run = (exec: ReturnType<typeof recordCalls>["exec"]) =>
    installPlugins(
      exec,
      "/tmp/cwd",
      [{ plugin: "a", marketplace: "m" }],
      "/tmp/no-such-repo-root",
      manifest,
      NO_EXTRA_MARKETPLACES,
      "/tmp/nonexistent-baked-root",
      {},
      [],
    );
  const verifyWarnings = () => warnings.filter((w) => w.includes("a@m"));

  it("stays quiet when installed matches marketplace", async () => {
    setup({ "a@m": [{ version: "1.2.0", installPath: "/x" }] }, "1.2.0");
    await run(recordCalls().exec);
    expect(verifyWarnings()).toEqual([]);
  });

  it("warns naming spec and both versions on mismatch", async () => {
    setup({ "a@m": [{ version: "1.1.0", installPath: "/x" }] }, "1.2.0");
    await run(recordCalls().exec);
    const w = verifyWarnings().join("\n");
    expect(w).toContain("1.1.0");
    expect(w).toContain("1.2.0");
  });

  it("warns when the installed entry is missing", async () => {
    setup({}, "1.2.0");
    await run(recordCalls().exec);
    expect(verifyWarnings().join("\n")).toContain("no installed entry");
  });

  it("falls back to the plugin's own plugin.json version", async () => {
    setup({ "a@m": [{ version: "0.9.0" }] }, null);
    mkdirSync(join(dir, "mkt", "a", ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(dir, "mkt", "a", ".claude-plugin", "plugin.json"),
      JSON.stringify({ version: "1.0.0" }),
    );
    await run(recordCalls().exec);
    expect(verifyWarnings().join("\n")).toContain("1.0.0");
  });

  it("skips quietly when the marketplace version is unknown", async () => {
    setup({}, null);
    await run(recordCalls().exec);
    expect(verifyWarnings()).toEqual([]);
  });

  it("keeps the update-failure warning and does not verify", async () => {
    setup({ "a@m": [{ version: "1.1.0" }] }, "1.2.0");
    const exec = async (_c: string, args: string[]) => ({
      stdout: "boom",
      exitCode: args[1] === "update" ? 1 : 0,
    });
    await run(exec);
    const w = verifyWarnings().join("\n");
    expect(w).toContain("claude plugin update a@m exited 1");
    expect(w).not.toContain("differs");
  });
});
