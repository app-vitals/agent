/**
 * agent/src/runtime/entrypoint.ts
 *
 * Container startup sequence for the Shipwright agent.
 *
 * Sequence:
 *   1. Validate required env vars (fail fast with clear log on missing)
 *   2. Fetch agent config from GET /agents/:id/config
 *   3. Apply env vars from config bundle to process.env (minus record-only
 *      credentials, which come from the runtime credential record); the
 *      server is told which keys were applied (bundle-env.ts) at step 8
 *   4. Symlink ~/.claude → $AGENT_HOME/dot-claude
 *   5. Setup GitHub auth
 *   6. Pin tool caches to the volume, then mise startup (shims, no install)
 *   7. Install plugins from config
 *   8. Spawn the agent server process
 *
 * Dependency-injected for testability — pass real deps in production,
 * doubles in tests.
 */

import { join } from "node:path";
import type { AgentPlugin } from "@app-vitals/agent-admin";
import { withoutRecordOnlyCredentials } from "@app-vitals/agent-lib/credential-source";
import type { AgentConfigClient } from "./agent-config-client.ts";
import {
  BUNDLE_ENV_HANDOFF_VAR,
  encodeBundleEnvHandoff,
} from "./bundle-env.ts";
import type { RemoteMarketplace } from "./setup.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

type ExecFn = (
  cmd: string,
  args: string[],
  opts: { cwd: string },
) => Promise<{ stdout: string; exitCode: number }>;

export interface EntrypointDeps {
  agentId: string | undefined;
  apiUrl: string | undefined;
  apiKey: string | undefined;
  agentHome: string;
  configClient: AgentConfigClient;
  applyEnv: (env: Record<string, string>) => void;
  symlinkDotClaude: (target: string, linkPath: string) => void;
  /** Persists ~/.codex on the volume; optional so older wiring still boots. */
  symlinkDotCodex?: (target: string, linkPath: string) => void;
  setupGitHubAuth: () => Promise<void>;
  runMiseStartup: (home: string, execFn?: ExecFn) => Promise<void>;
  /** Pins tool caches and data dirs to the volume; independent of mise. */
  runToolCacheStartup?: (home: string) => void;
  installPlugins: (
    execFn?: ExecFn,
    cwd?: string,
    plugins?: AgentPlugin[],
    shipwrightRepoRootOverride?: string,
    pluginManifestPath?: string,
    extraMarketplaceDirs?: string[],
    extraMarketplacesRoot?: string,
    env?: Record<string, string | undefined>,
    remoteMarketplaces?: RemoteMarketplace[],
  ) => Promise<void>;
  spawnAgentServer: (cmd: string, args: string[]) => void;
  exit: (code: number) => void;
  startupTimeoutMs?: number;
  /** The env applyEnv writes to. Defaults to `process.env`. */
  processEnv?: Record<string, string | undefined>;
}

// ─── Main entrypoint ──────────────────────────────────────────────────────────

// 120s: startup no longer installs tools (config fetch, GitHub auth and plugin
// registration remain), but plugin install can still take a while on a cold or
// contended node. Overridable per-agent via SHIPWRIGHT_STARTUP_TIMEOUT_MS. Keep
// this aligned with the manifest startupProbe grace window in
// admin/src/agent-manifest.ts.
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;

export async function runEntrypoint(deps: EntrypointDeps): Promise<void> {
  const {
    agentId,
    apiUrl,
    apiKey,
    agentHome,
    configClient,
    applyEnv,
    symlinkDotClaude,
    symlinkDotCodex,
    setupGitHubAuth,
    runMiseStartup,
    runToolCacheStartup,
    installPlugins,
    spawnAgentServer,
    exit,
    startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    processEnv = process.env,
  } = deps;

  // ─── Step 1: Validate required vars ─────────────────────────────────────────

  const missing: string[] = [];
  if (!agentId) missing.push("SHIPWRIGHT_AGENT_ID (or --agent-id)");
  if (!apiUrl) missing.push("SHIPWRIGHT_API_URL (or --api-url)");
  if (!apiKey) missing.push("SHIPWRIGHT_AGENT_API_KEY (or --api-key)");

  if (missing.length > 0) {
    for (const m of missing) {
      console.error(`[entrypoint] FATAL: missing required variable: ${m}`);
    }
    exit(1);
    return;
  }

  // ─── Steps 2–8: run startup sequence with a hard deadline ────────────────────

  const timeoutError = new Error(
    `[entrypoint] FATAL: startup sequence did not complete within ${startupTimeoutMs}ms`,
  );

  const startup = async () => {
    // Step 2: Fetch config from Shipwright API
    let config: Awaited<ReturnType<AgentConfigClient["getConfig"]>>;
    try {
      config = await configClient.getConfig(agentId as string);
      console.log(
        `[entrypoint] fetched config for agent ${agentId}: ${Object.keys(config.env).length} env vars, ${config.plugins.length} plugins`,
      );
    } catch (err) {
      console.error(
        `[entrypoint] FATAL: failed to fetch agent config: ${(err as Error).message}`,
      );
      exit(1);
      return;
    }

    // Step 3: Apply env vars. A bundle copy of a record-only credential
    // (RECORD_ONLY_CREDENTIAL_NAMES) never reaches process.env: the server
    // reads those from the runtime credential record only.
    const podEnv = { ...processEnv };
    const bundleEnv = withoutRecordOnlyCredentials(config.env);
    applyEnv(bundleEnv);
    // What the bundle set, so the server's config sync can undo it later.
    // SHIPWRIGHT_AGENT_TYPE is left out: the specialty below owns it.
    const { SHIPWRIGHT_AGENT_TYPE: _, ...handedOver } = bundleEnv;
    const handoff = encodeBundleEnvHandoff({
      before: podEnv,
      bundleEnv: handedOver,
      after: processEnv,
    });
    // ARD-6.1: hand the specialty to the server process (inherits our env) so
    // ensureAgentHome() can pick type-specific workspace templates.
    applyEnv({ SHIPWRIGHT_AGENT_TYPE: config.specialty });

    // Step 4: Symlink ~/.claude → $AGENT_HOME/dot-claude
    const dotClaudeTarget = join(agentHome, "dot-claude");
    const dotClaudeLinkPath = join(process.env.HOME ?? "/root", ".claude");
    symlinkDotClaude(dotClaudeTarget, dotClaudeLinkPath);

    // Codex state lives on the volume too; an operator-set CODEX_HOME wins.
    if (symlinkDotCodex) {
      const dotCodexLinkPath = join(process.env.HOME ?? "/root", ".codex");
      symlinkDotCodex(join(agentHome, "dot-codex"), dotCodexLinkPath);
      if (!config.env.CODEX_HOME) applyEnv({ CODEX_HOME: dotCodexLinkPath });
    }

    // Step 5: GitHub auth
    await setupGitHubAuth();

    // Step 6: Tool caches on the volume (always), then mise shims (no install)
    runToolCacheStartup?.(agentHome);
    await runMiseStartup(agentHome);

    // Step 7: Install plugins
    await installPlugins(
      undefined,
      undefined,
      config.plugins,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      config.marketplaces,
    );

    // Step 8: Spawn agent server. The handoff is set only now, so no startup
    // step's subprocess inherits it.
    applyEnv({ [BUNDLE_ENV_HANDOFF_VAR]: handoff });
    spawnAgentServer("bun", ["run", join(import.meta.dir, "..", "index.ts")]);
  };

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => reject(timeoutError), startupTimeoutMs);
  });

  try {
    await Promise.race([startup(), deadline]);
  } catch (err) {
    console.error((err as Error).message);
    exit(1);
  } finally {
    clearTimeout(deadlineTimer);
  }
}
