/**
 * agent/src/runtime/entrypoint.integration.test.ts
 *
 * Integration tests for the startup sequence in entrypoint.ts.
 * Uses RecordedAgentConfigClient (cassette-backed) — no real HTTP.
 * Isolation contract: no mock.module(), no global overrides.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfigResponse } from "@app-vitals/agent-admin";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import type { AgentConfigClient } from "./agent-config-client.ts";
import { RecordedAgentConfigClient } from "./agent-config-client.ts";
import { BUNDLE_ENV_HANDOFF_VAR } from "./bundle-env.ts";
import type { EntrypointDeps } from "./entrypoint.ts";
import { runEntrypoint } from "./entrypoint.ts";

// ─── Test fixtures ─────────────────────────────────────────────────────────────

const SAMPLE_CONFIG: AgentConfigResponse = {
  specialty: "coding",
  env: {
    ANTHROPIC_MODEL: "claude-sonnet-4-6",
    CUSTOM_VAR: "custom-value",
  },
  allowedTools: ["Read", "Write", "Bash"],
  plugins: [{ marketplace: "my-market", plugin: "my-plugin" }],
  repos: [],
  reviewAuthorAllowlist: [],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  memberEmails: [],
  autoPostReviews: true,
  allowSelfReview: false,
  minConfidence: 75,
  maxFindings: 5,
  cleanupMergedWorktrees: true,
  cleanupAfterDays: 14,
};

// ─── Temp dir helpers ──────────────────────────────────────────────────────────

const TMP_BASE = "/tmp/test-entrypoint-home";
let testHome: string;
let testClaudeTarget: string;

beforeEach(() => {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  testHome = `${TMP_BASE}-${id}`;
  testClaudeTarget = `${testHome}/dot-claude`;
  mkdirSync(testHome, { recursive: true });
  mkdirSync(testClaudeTarget, { recursive: true });
});

afterEach(() => {
  if (existsSync(testHome)) {
    rmSync(testHome, { recursive: true, force: true });
  }
});

// ─── Helpers ───────────────────────────────────────────────────────────────────

interface SpawnCall {
  cmd: string;
  args: string[];
}

interface SetupGitHubAuthCall {
  called: boolean;
}

function makeDeps(
  configClient: AgentConfigClient,
  overrides: Partial<EntrypointDeps> = {},
): {
  deps: EntrypointDeps;
  spawnCalls: SpawnCall[];
  appliedEnv: Record<string, string>;
  symlinkCalls: Array<{ target: string; linkPath: string }>;
  githubAuthCalled: SetupGitHubAuthCall;
  miseCalls: string[][];
  pluginCalls: string[];
  exitCodes: number[];
} {
  const spawnCalls: SpawnCall[] = [];
  const appliedEnv: Record<string, string> = {};
  const symlinkCalls: Array<{ target: string; linkPath: string }> = [];
  const githubAuthCalled: SetupGitHubAuthCall = { called: false };
  const miseCalls: string[][] = [];
  const pluginCalls: string[] = [];
  const exitCodes: number[] = [];

  const deps: EntrypointDeps = {
    agentId: "test-agent-id",
    apiUrl: "https://api.test.com",
    apiKey: "test-key",
    agentHome: testHome,
    configClient,
    applyEnv: (env: Record<string, string>) => {
      Object.assign(appliedEnv, env);
    },
    symlinkDotClaude: (target: string, linkPath: string) => {
      symlinkCalls.push({ target, linkPath });
    },
    setupGitHubAuth: async () => {
      githubAuthCalled.called = true;
    },
    runMiseStartup: async (_home: string, _execFn) => {
      miseCalls.push(["runMiseStartup", _home]);
      return Promise.resolve();
    },
    installPlugins: async (_execFn, _cwd, plugins) => {
      pluginCalls.push(...(plugins ?? []).map((p) => p.plugin));
      return Promise.resolve();
    },
    spawnAgentServer: (cmd: string, args: string[]) => {
      spawnCalls.push({ cmd, args });
    },
    exit: (code: number) => {
      exitCodes.push(code);
    },
    ...overrides,
  };

  return {
    deps,
    spawnCalls,
    appliedEnv,
    symlinkCalls,
    githubAuthCalled,
    miseCalls,
    pluginCalls,
    exitCodes,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("runEntrypoint — happy path", () => {
  it("exports the specialty to the server process when the config carries one (ARD-6.1)", async () => {
    const configClient = new RecordedAgentConfigClient({
      ...SAMPLE_CONFIG,
      specialty: "specialist",
    });
    const { deps, appliedEnv } = makeDeps(configClient);
    await runEntrypoint(deps);
    expect(appliedEnv.SHIPWRIGHT_AGENT_TYPE).toBe("specialist");
  });

  it("exports the default specialty from the config bundle (AGR-6.3: specialty is required)", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, appliedEnv } = makeDeps(configClient);
    await runEntrypoint(deps);
    expect(appliedEnv.SHIPWRIGHT_AGENT_TYPE).toBe("coding");
  });

  it("fetches config and applies env vars from the bundle", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, appliedEnv } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(appliedEnv.ANTHROPIC_MODEL).toBe("claude-sonnet-4-6");
    expect(appliedEnv.CUSTOM_VAR).toBe("custom-value");
  });

  it("never applies a bundle copy of a record-only credential", async () => {
    const configClient = new RecordedAgentConfigClient({
      ...SAMPLE_CONFIG,
      env: {
        ...SAMPLE_CONFIG.env,
        ...Object.fromEntries(
          RECORD_ONLY_CREDENTIAL_NAMES.map((n) => [n, "bundle-leftover"]),
        ),
      },
    });
    const { deps, appliedEnv } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(appliedEnv.CUSTOM_VAR).toBe("custom-value");
    for (const name of RECORD_ONLY_CREDENTIAL_NAMES) {
      expect(appliedEnv[name]).toBeUndefined();
    }
  });

  it("keeps a deployment GH_TOKEN when the bundle holds one too", async () => {
    const processEnv: Record<string, string | undefined> = {
      GH_TOKEN: "deploy-pat",
    };
    const { deps } = makeDeps(
      new RecordedAgentConfigClient({
        ...SAMPLE_CONFIG,
        env: { ...SAMPLE_CONFIG.env, GH_TOKEN: "bundle-pat" },
      }),
      {
        processEnv,
        applyEnv: (applied) => {
          Object.assign(processEnv, applied);
        },
      },
    );

    await runEntrypoint(deps);

    expect(processEnv.GH_TOKEN).toBe("deploy-pat");
  });

  it("symlinks ~/.claude to $AGENT_HOME/dot-claude", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, symlinkCalls } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(symlinkCalls.length).toBe(1);
    expect(symlinkCalls[0].target).toBe(join(testHome, "dot-claude"));
  });

  it("links ~/.codex to $AGENT_HOME/dot-codex and points CODEX_HOME at it", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, appliedEnv } = makeDeps(configClient);
    const codexCalls: Array<{ target: string; linkPath: string }> = [];
    deps.symlinkDotCodex = (target, linkPath) => {
      codexCalls.push({ target, linkPath });
    };

    await runEntrypoint(deps);

    expect(codexCalls.length).toBe(1);
    expect(codexCalls[0].target).toBe(join(testHome, "dot-codex"));
    expect(appliedEnv.CODEX_HOME).toBe(codexCalls[0].linkPath);
  });

  it("keeps an operator-set CODEX_HOME", async () => {
    const configClient = new RecordedAgentConfigClient({
      ...SAMPLE_CONFIG,
      env: { ...SAMPLE_CONFIG.env, CODEX_HOME: "/custom/codex" },
    });
    const { deps, appliedEnv } = makeDeps(configClient);
    deps.symlinkDotCodex = () => {};

    await runEntrypoint(deps);

    expect(appliedEnv.CODEX_HOME).toBe("/custom/codex");
  });

  it("calls setupGitHubAuth", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, githubAuthCalled } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(githubAuthCalled.called).toBe(true);
  });

  it("calls runMiseStartup with agentHome", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, miseCalls } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(miseCalls.length).toBe(1);
    expect(miseCalls[0][1]).toBe(testHome);
  });

  it("pins tool caches before mise startup", async () => {
    const order: string[] = [];
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps } = makeDeps(configClient, {
      runToolCacheStartup: (home: string) => {
        order.push(`cache:${home}`);
      },
      runMiseStartup: async (home: string) => {
        order.push(`mise:${home}`);
      },
    });

    await runEntrypoint(deps);

    expect(order).toEqual([`cache:${testHome}`, `mise:${testHome}`]);
  });

  it("calls installPlugins with plugins from config", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, pluginCalls } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(pluginCalls).toContain("my-plugin");
  });

  it("spawns the agent server after setup completes", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, spawnCalls } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(spawnCalls.length).toBe(1);
    expect(spawnCalls[0].args[1]).toContain("index.ts");
  });

  it("does not call exit on success", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, exitCodes } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(exitCodes.length).toBe(0);
  });
});

describe("runEntrypoint — bundle env handoff", () => {
  /** Deps whose applyEnv writes into a private process env, as production does. */
  function handoffDeps(
    env: Record<string, string>,
    processEnv: Record<string, string | undefined>,
  ) {
    const handoffSeenByInstall: Array<string | undefined> = [];
    let handoffAtSpawn: string | undefined;
    const { deps } = makeDeps(
      new RecordedAgentConfigClient({ ...SAMPLE_CONFIG, env }),
      {
        processEnv,
        applyEnv: (applied) => {
          Object.assign(processEnv, applied);
        },
        symlinkDotCodex: () => {},
        installPlugins: async () => {
          handoffSeenByInstall.push(processEnv[BUNDLE_ENV_HANDOFF_VAR]);
        },
        spawnAgentServer: () => {
          handoffAtSpawn = processEnv[BUNDLE_ENV_HANDOFF_VAR];
        },
      },
    );
    return {
      deps,
      handoffSeenByInstall,
      handoff: () => JSON.parse(handoffAtSpawn ?? "null"),
    };
  }

  it("hands the server the bundle-applied key names and the values they shadowed", async () => {
    const h = handoffDeps(
      { CUSTOM_VAR: "bundle-value", ADDED_VAR: "added" },
      { CUSTOM_VAR: "deployment-value", POD_ONLY: "pod" },
    );

    await runEntrypoint(h.deps);

    expect(h.handoff()).toEqual({
      keys: ["CUSTOM_VAR", "ADDED_VAR"],
      shadowed: { CUSTOM_VAR: "deployment-value" },
    });
  });

  it("does not list values set by the entrypoint itself or record-only names", async () => {
    const h = handoffDeps(
      {
        SHIPWRIGHT_AGENT_TYPE: "coding",
        ...Object.fromEntries(
          RECORD_ONLY_CREDENTIAL_NAMES.map((n) => [n, "bundle-leftover"]),
        ),
      },
      {},
    );

    await runEntrypoint(h.deps);

    expect(h.handoff()).toEqual({ keys: [], shadowed: {} });
  });

  it("keeps the handoff out of the startup steps' environment", async () => {
    const h = handoffDeps({ CUSTOM_VAR: "bundle-value" }, {});

    await runEntrypoint(h.deps);

    expect(h.handoffSeenByInstall).toEqual([undefined]);
    expect(h.handoff().keys).toEqual(["CUSTOM_VAR"]);
  });
});

describe("runEntrypoint — missing required vars", () => {
  it("exits non-zero when agentId is missing", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, exitCodes } = makeDeps(configClient, { agentId: undefined });

    await runEntrypoint(deps);

    expect(exitCodes.length).toBe(1);
    expect(exitCodes[0]).not.toBe(0);
  });

  it("exits non-zero when apiUrl is missing", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, exitCodes } = makeDeps(configClient, { apiUrl: undefined });

    await runEntrypoint(deps);

    expect(exitCodes.length).toBe(1);
    expect(exitCodes[0]).not.toBe(0);
  });

  it("exits non-zero when apiKey is missing", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    const { deps, exitCodes } = makeDeps(configClient, { apiKey: undefined });

    await runEntrypoint(deps);

    expect(exitCodes.length).toBe(1);
    expect(exitCodes[0]).not.toBe(0);
  });

  it("does not fetch config when required vars are missing", async () => {
    const configClient = new RecordedAgentConfigClient(SAMPLE_CONFIG);
    let fetchCalled = false;
    const trackingClient: AgentConfigClient = {
      getConfig: async (agentId: string) => {
        fetchCalled = true;
        return configClient.getConfig(agentId);
      },
    };
    const { deps } = makeDeps(trackingClient, { agentId: undefined });

    await runEntrypoint(deps);

    expect(fetchCalled).toBe(false);
  });
});

describe("runEntrypoint — config with empty env", () => {
  it("handles config with no env vars gracefully", async () => {
    const emptyConfig: AgentConfigResponse = {
      specialty: "coding",
      env: {},
      allowedTools: [],
      plugins: [],
      repos: [],
      reviewAuthorAllowlist: [],
      patchAuthorAllowlist: [],
      restrictSlackToMembers: false,
      memberEmails: [],
      autoPostReviews: true,
      allowSelfReview: false,
      minConfidence: 75,
      maxFindings: 5,
      cleanupMergedWorktrees: true,
      cleanupAfterDays: 14,
    };
    const configClient = new RecordedAgentConfigClient(emptyConfig);
    const { deps, exitCodes, spawnCalls } = makeDeps(configClient);

    await runEntrypoint(deps);

    expect(exitCodes.length).toBe(0);
    expect(spawnCalls.length).toBe(1);
    expect(spawnCalls[0].args[1]).toContain("index.ts");
  });
});

describe("runEntrypoint — startup timeout", () => {
  it("exits non-zero when startup exceeds startupTimeoutMs", async () => {
    const hangingClient: AgentConfigClient = {
      getConfig: () => new Promise(() => {}), // never resolves
    };
    const { deps, exitCodes } = makeDeps(hangingClient, {
      startupTimeoutMs: 50, // 50ms for fast test
    });

    await runEntrypoint(deps);

    expect(exitCodes.length).toBe(1);
    expect(exitCodes[0]).not.toBe(0);
  });
});
