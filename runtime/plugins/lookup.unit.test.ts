import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActivePluginManager } from "./active.ts";
import { createClaudePluginManager } from "./claude.ts";
import { createCodexPluginManager } from "./codex.ts";
import {
  findInstalledPlugin,
  installedPluginVersion,
  resolvePluginScript,
} from "./lookup.ts";
import type { PluginExecFn } from "./types.ts";

let root: string;
let installPath: string;

const noExec: PluginExecFn = async () => ({ stdout: "{}", exitCode: 0 });

function claudeManager() {
  const manifestPath = join(root, "installed_plugins.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 2,
      plugins: {
        "shipwright@mp": [{ installPath, version: "1.2.3" }],
      },
    }),
  );
  return createClaudePluginManager({ execFn: noExec, cwd: "/", manifestPath });
}

async function codexManager() {
  const exec: PluginExecFn = async () => ({
    stdout: JSON.stringify({
      installed: [
        {
          pluginId: "shipwright@mp",
          version: "4.5.6",
          installedPath: installPath,
        },
      ],
    }),
    exitCode: 0,
  });
  const m = createCodexPluginManager({
    execFn: exec,
    cwd: "/",
    codexHome: join(root, "codex"),
  });
  await m.primeInstalledState();
  return m;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plugin-lookup-"));
  installPath = join(root, "install");
  mkdirSync(join(installPath, "scripts"), { recursive: true });
  writeFileSync(join(installPath, "scripts", "check.ts"), "");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("plugin lookup under each manager", () => {
  const cases: Array<
    [string, () => Promise<ReturnType<typeof claudeManager>>]
  > = [
    ["claude", async () => claudeManager()],
    ["codex", codexManager],
  ];
  for (const [name, make] of cases) {
    describe(name, () => {
      it("resolves an installed script", async () => {
        const m = await make();
        expect(resolvePluginScript(m, "shipwright", "check.ts")).toBe(
          join(installPath, "scripts", "check.ts"),
        );
      });
      it("is undefined for a missing script or plugin", async () => {
        const m = await make();
        expect(resolvePluginScript(m, "shipwright", "nope.ts")).toBeUndefined();
        expect(resolvePluginScript(m, "other", "check.ts")).toBeUndefined();
        expect(findInstalledPlugin(m, "other")).toBeUndefined();
      });
      it("reports the installed version", async () => {
        const m = await make();
        expect(installedPluginVersion(m, "shipwright")).toBe(
          name === "claude" ? "1.2.3" : "4.5.6",
        );
        expect(installedPluginVersion(m, "other")).toBeNull();
      });
    });
  }

  it("is undefined and null when state is unavailable", () => {
    const m = createClaudePluginManager({
      execFn: noExec,
      cwd: "/",
      manifestPath: join(root, "missing.json"),
    });
    expect(resolvePluginScript(m, "shipwright", "check.ts")).toBeUndefined();
    expect(installedPluginVersion(m, "shipwright")).toBeNull();
  });
});

describe("createActivePluginManager", () => {
  it("selects the manager for the current runtime and primes codex", async () => {
    let kind: "claude" | "codex" = "claude";
    const exec: PluginExecFn = async () => ({
      stdout: JSON.stringify({
        installed: [
          {
            pluginId: "shipwright@mp",
            version: "9.9.9",
            installedPath: installPath,
          },
        ],
      }),
      exitCode: 0,
    });
    const active = createActivePluginManager({
      execFn: exec,
      cwd: "/",
      claudeManifestPath: join(root, "missing.json"),
      codexHome: join(root, "codex"),
      resolve: () => kind,
    });
    expect(active.current().runtime).toBe("claude");
    kind = "codex";
    await active.ready();
    expect(active.current().runtime).toBe("codex");
    expect(installedPluginVersion(active.current(), "shipwright")).toBe(
      "9.9.9",
    );
  });
});

describe("ActivePluginManager.refresh", () => {
  it("reloads codex installs made through another manager, keeping state on a failed list", async () => {
    let version = "1.0.0";
    let listFails = false;
    const exec: PluginExecFn = async () =>
      listFails
        ? { stdout: "", exitCode: 1 }
        : {
            stdout: JSON.stringify({
              installed: [
                {
                  pluginId: "shipwright@mp",
                  version,
                  installedPath: installPath,
                },
              ],
            }),
            exitCode: 0,
          };
    const active = createActivePluginManager({
      execFn: exec,
      cwd: "/",
      codexHome: join(root, "codex"),
      resolve: () => "codex",
    });
    await active.ready();
    expect(installedPluginVersion(active.current(), "shipwright")).toBe(
      "1.0.0",
    );

    // A reconcile elsewhere upgrades the plugin; ready() alone keeps the snapshot.
    version = "2.0.0";
    await active.ready();
    expect(installedPluginVersion(active.current(), "shipwright")).toBe(
      "1.0.0",
    );
    await active.refresh?.();
    expect(installedPluginVersion(active.current(), "shipwright")).toBe(
      "2.0.0",
    );

    version = "3.0.0";
    listFails = true;
    await active.refresh?.();
    expect(installedPluginVersion(active.current(), "shipwright")).toBe(
      "2.0.0",
    );
  });
});
