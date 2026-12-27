/**
 * agent/src/entrypoint-main.ts
 *
 * Production CLI entry point — invoked by the Dockerfile ENTRYPOINT.
 *
 * Wires all real dependencies and calls runEntrypoint().
 * Run via: bun run agent/src/entrypoint-main.ts [--agent-id X] [--api-url Y] [--api-key Z]
 *
 * The agent server (index.ts) runs as a subprocess (spawnAgentServer) and owns
 * the single health server. Do NOT start a health server here too — index.ts
 * binds the same port, so a second listener would fail with EADDRINUSE and crash
 * the agent on startup.
 */

import { constants } from "node:os";
import { join } from "node:path";
import { agentGitHubAppsRef } from "@app-vitals/agent-runtime/agent-github-apps-ref";
import { applyEnvToProcess } from "@app-vitals/agent-runtime/anthropic-federation-guard";
import { parseCliArgs } from "@app-vitals/agent-runtime/cli-args";
import { runEntrypoint } from "@app-vitals/agent-runtime/entrypoint";
import { buildGitHubAuthDeps } from "@app-vitals/agent-runtime/github-auth-deps";
import { makeProcessNonDumpable } from "@app-vitals/agent-runtime/process-hardening";
import {
  ensureDotClaudeSymlink,
  ensureDotCodexSymlink,
  installPlugins,
  runMiseStartup,
} from "@app-vitals/agent-runtime/setup";
import { setupGitHubAuth } from "@app-vitals/agent-runtime/setup-github-auth";
import { HttpShipwrightRuntimeClient } from "@app-vitals/agent-runtime/shipwright-runtime-client";
import { runToolCacheStartup } from "@app-vitals/agent-runtime/tool-cache-env";

// Before any config or secret is read. Static imports above evaluate first,
// but none of them load config or secrets at module scope.
makeProcessNonDumpable();

const { agentId, apiUrl, apiKey } = parseCliArgs(
  process.argv.slice(2),
  process.env as Record<string, string | undefined>,
);

const agentHome =
  process.env.AGENT_HOME ??
  join(process.env.HOME ?? "/root", ".shipwright-agent");

const runtimeClient = new HttpShipwrightRuntimeClient({
  apiUrl: apiUrl ?? "",
  apiKey: apiKey ?? "",
});
const configClient = {
  getConfig: async (id: string) => {
    const bundle = await runtimeClient.getAgentConfigBundle(id);
    // Step 5's GitHub auth reads the synced Apps from this process-local ref.
    agentGitHubAppsRef.set(bundle.apps);
    return bundle;
  },
};

// This process is PID 1: a stop signal reaches only it, and one left at its
// default disposition is ignored. Forward it to the agent server, which shuts
// down and whose exit status is passed on below. Before the server exists
// there is nothing to drain, so exit as a signal death would.
let serverProc: ReturnType<typeof Bun.spawn> | undefined;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (serverProc) serverProc.kill(signal);
    else process.exit(128 + constants.signals[signal]);
  });
}

await runEntrypoint({
  agentId,
  apiUrl,
  apiKey,
  agentHome,
  configClient,
  // WIF-2.1: skips the Anthropic credential keys when federation is active.
  applyEnv: (env: Record<string, string>) => applyEnvToProcess(env),
  symlinkDotClaude: ensureDotClaudeSymlink,
  symlinkDotCodex: ensureDotCodexSymlink,
  setupGitHubAuth: async () => {
    await setupGitHubAuth(buildGitHubAuthDeps());
  },
  runMiseStartup,
  runToolCacheStartup: (home: string) => runToolCacheStartup(home),
  installPlugins,
  spawnAgentServer: (cmd: string, args: string[]) => {
    // Detach — let the agent server run as the main process
    const proc = Bun.spawn([cmd, ...args], {
      stdio: ["inherit", "inherit", "inherit"],
      env: process.env as Record<string, string>,
    });
    serverProc = proc;
    // Transfer control — wait for the server process to exit
    proc.exited.then((code) => {
      process.exit(code ?? 0);
    });
  },
  exit: (code: number) => {
    process.exit(code);
  },
  startupTimeoutMs: (() => {
    const ms = Number(process.env.SHIPWRIGHT_STARTUP_TIMEOUT_MS);
    return Number.isFinite(ms) ? ms : undefined;
  })(),
});
