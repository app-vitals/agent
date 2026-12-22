/**
 * The cron preCheck `plugin:script` lookup resolves through the active
 * runtime's PluginManager, so it works for both claude and codex and fails
 * the same way when the plugin or script is missing.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebClient } from "@slack/web-api";
import { handleCronRequest } from "./cron-handler.ts";
import type { CronRunReporter } from "./cron-run-reporter.ts";
import { createActivePluginManager } from "./plugins/active.ts";
import type { PluginExecFn } from "./plugins/types.ts";

const slack = {
  chat: { postMessage: async () => ({ ok: true, ts: "1.1" }) },
  conversations: { open: async () => ({ channel: { id: "D" } }) },
} as unknown as WebClient;

let root: string;
let installPath: string;
let skipReasons: string[];
let warns: string[];
let origWarn: typeof console.warn;

const reporter: CronRunReporter = {
  async createRun() {
    return "run-1";
  },
  async completeRun() {},
  async skipRun(_c, _r, _t, reason) {
    skipReasons.push(reason);
  },
  async recordProgress() {},
  async recordSessionId() {},
};

function active(kind: "claude" | "codex", withPlugin: boolean) {
  const manifest = join(root, "installed_plugins.json");
  if (withPlugin) {
    writeFileSync(
      manifest,
      JSON.stringify({
        version: 2,
        plugins: { "shipwright@mp": [{ installPath }] },
      }),
    );
  }
  const exec: PluginExecFn = async () => ({
    stdout: JSON.stringify({
      installed: withPlugin
        ? [
            {
              pluginId: "shipwright@mp",
              version: "1.0.0",
              installedPath: installPath,
            },
          ]
        : [],
    }),
    exitCode: 0,
  });
  return createActivePluginManager({
    execFn: exec,
    cwd: root,
    claudeManifestPath: manifest,
    codexHome: join(root, "codex"),
    resolve: () => kind,
  });
}

function spawner() {
  return mock(() => ({
    stdout: new Response("precheck output\n").body,
    stderr: new Response("").body,
    exited: Promise.resolve(0),
    kill: () => {},
  })) as unknown as typeof Bun.spawn;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cron-plugins-"));
  installPath = join(root, "install");
  mkdirSync(join(installPath, "scripts"), { recursive: true });
  writeFileSync(join(installPath, "scripts", "check.ts"), "");
  skipReasons = [];
  warns = [];
  origWarn = console.warn;
  console.warn = (...a: unknown[]) => {
    warns.push(a.map(String).join(" "));
  };
});
afterEach(() => {
  console.warn = origWarn;
  rmSync(root, { recursive: true, force: true });
});

for (const kind of ["claude", "codex"] as const) {
  describe(`preCheck plugin lookup (${kind})`, () => {
    test("resolves an installed plugin script and runs it", async () => {
      const runner = mock(async () => ({ result: "ok [silent]" }));
      const spawn = spawner();
      await handleCronRequest(
        {
          jobId: "j",
          prompt: "p",
          silent: true,
          preCheck: "shipwright:check.ts",
        },
        {
          slack,
          runner,
          cronRunReporter: reporter,
          activePlugins: active(kind, true),
          spawner: spawn,
        },
      );
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(
        (spawn as unknown as { mock: { calls: unknown[][] } }).mock
          .calls[0]?.[0],
      ).toContain(join(installPath, "scripts", "check.ts"));
      expect(runner).toHaveBeenCalledTimes(1);
      expect(skipReasons).toEqual([]);
    });

    test.each([
      ["missing script", "shipwright:nope.ts", true],
      ["missing plugin", "other:check.ts", true],
      ["no plugins installed", "shipwright:check.ts", false],
    ])(
      "%s skips with preCheck:not-found and the shared warning",
      async (_n, preCheck, withPlugin) => {
        const runner = mock(async () => ({ result: "x" }));
        await handleCronRequest(
          { jobId: "j", prompt: "p", silent: true, preCheck },
          {
            slack,
            runner,
            cronRunReporter: reporter,
            activePlugins: active(kind, withPlugin),
            spawner: spawner(),
          },
        );
        expect(runner).not.toHaveBeenCalled();
        expect(skipReasons).toEqual(["preCheck:not-found"]);
        expect(warns).toContain(
          `[agent:cron] preCheck script not found for "${preCheck}" — skipping job "j"`,
        );
      },
    );
  });
}
