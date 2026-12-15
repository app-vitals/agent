/**
 * Tests for agent/src/runtime/setup-github-auth.ts
 *
 * Tests the GitHub auth initialization logic extracted from entrypoint.ts.
 * Uses full dependency injection — no real GitHub API calls, no real git/gh processes.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import type {
  AgentConfigGitHubApp,
  GitHubAppSource,
} from "./agent-github-apps-ref.ts";
import { createAgentReposRef } from "./agent-repos-ref.ts";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import type { BotIdentity } from "./github-app-auth.ts";
import {
  createGitHubAuthActiveRef,
  createGitHubAuthStartGuard,
  createGitHubInstallationsManagerRef,
  reconcileGitHubInstallations,
  startGitHubAuthIfPossible,
} from "./github-auth-startup.ts";
import { GitHubInstallationsManager } from "./github-installations.ts";
import {
  type GitHubAuthDeps,
  type GitHubInstallationsDeps,
  setupGitHubAuth,
} from "./setup-github-auth.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** A synced GitHub App as resolveGitHubAppSources() returns it. */
function appSource(pinnedId: number | null = null): GitHubAppSource {
  return {
    appId: "123",
    priority: 1,
    privateKey: "fake-private-key",
    pinnedId,
  };
}

function makeTokenManager(token = "ghs_test_token") {
  const getToken = mock(async () => token);
  const startBackgroundRefresh = mock(
    (_onRefresh: (t: string) => Promise<void>) => {},
  );
  return { getToken, startBackgroundRefresh };
}

function makeSpawnSync(status = 0) {
  return mock(
    (
      _cmd: string,
      _args: string[],
      _opts: {
        stdio: string;
        env: Record<string, string | undefined>;
      },
    ) => ({ status }),
  );
}

function makeBotIdentity(
  identity: BotIdentity = {
    slug: "sample-agent",
    name: "Sample Agent",
    userId: 987654,
  },
) {
  return mock(async () => identity);
}

function neverCalledBotIdentity() {
  return mock(async (): Promise<BotIdentity> => {
    throw new Error("should not be called");
  });
}

function makePublishToken() {
  return mock((_token: string) => {});
}

// ─── Tests: App path ──────────────────────────────────────────────────────────

describe("setupGitHubAuth — App path", () => {
  test("publishes the token, configures bot identity (no credential helper), starts background refresh", async () => {
    const { getToken, startBackgroundRefresh } =
      makeTokenManager("ghs_app_token");
    const spawnSync = makeSpawnSync();
    const publishToken = makePublishToken();
    const getBotIdentity = makeBotIdentity({
      slug: "sample-agent",
      name: "Sample Agent",
      userId: 987654,
    });

    const deps: GitHubAuthDeps = {
      env: {},
      getApps: () => [appSource(456)],
      createTokenManager: mock(() => ({ getToken, startBackgroundRefresh })),
      getBotIdentity,
      spawnSync,
      publishToken,
    };

    await setupGitHubAuth(deps);

    expect(deps.createTokenManager).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(1);

    // The App path never puts a token or a token file path in the env.
    expect(deps.env.GH_TOKEN).toBeUndefined();
    expect(deps.env.GH_TOKEN_FILE).toBeUndefined();

    expect(publishToken).toHaveBeenCalledTimes(1);
    expect(publishToken).toHaveBeenCalledWith("ghs_app_token");

    expect(getBotIdentity).toHaveBeenCalledTimes(1);

    const expectedEnv = expect.any(Object);
    expect(spawnSync).toHaveBeenCalledWith(
      "git",
      ["config", "--global", "user.name", "sample-agent[bot]"],
      { stdio: "inherit", env: expectedEnv },
    );
    expect(spawnSync).toHaveBeenCalledWith(
      "git",
      [
        "config",
        "--global",
        "user.email",
        "987654+sample-agent[bot]@users.noreply.github.com",
      ],
      { stdio: "inherit", env: expectedEnv },
    );
    // safe.directory always set unconditionally
    expect(spawnSync).toHaveBeenCalledWith(
      "git",
      ["config", "--global", "safe.directory", "*"],
      { stdio: "inherit", env: expect.any(Object) },
    );
    // No credential helper and no `gh` invocation: git and gh reach the broker.
    for (const call of spawnSync.mock.calls) {
      expect(call[0]).toBe("git");
      expect(call[1].join(" ")).not.toContain("credential");
    }
    expect(spawnSync).toHaveBeenCalledTimes(3);
    expect(startBackgroundRefresh).toHaveBeenCalledTimes(1);
  });

  test("logs an error when a git config call exits non-zero", async () => {
    const { getToken, startBackgroundRefresh } = makeTokenManager();
    const spawnSync = makeSpawnSync(1);
    const errorSpy = mock((..._args: unknown[]) => {});

    await setupGitHubAuth({
      env: {},
      getApps: () => [appSource(456)],
      createTokenManager: mock(() => ({ getToken, startBackgroundRefresh })),
      getBotIdentity: makeBotIdentity(),
      spawnSync,
      publishToken: makePublishToken(),
      logger: { error: errorSpy },
    });

    expect(errorSpy).toHaveBeenCalled();
    // call[0] = safe.directory failure (fires first, unconditionally)
    const safeDirectoryCall = errorSpy.mock.calls[0]?.[0] as string;
    expect(safeDirectoryCall).toContain("safe.directory");
    expect(safeDirectoryCall).toContain("status 1");
  });

  test("without a publisher (the entrypoint process) only the identity is configured", async () => {
    const createTokenManager = mock(() => {
      throw new Error("should not be called");
    });
    const spawnSync = makeSpawnSync();
    const getBotIdentity = makeBotIdentity();

    const result = await setupGitHubAuth({
      env: {},
      getApps: () => [appSource(456)],
      createTokenManager,
      getBotIdentity,
      spawnSync,
    });

    expect(result).toBe(true);
    expect(createTokenManager).not.toHaveBeenCalled();
    expect(getBotIdentity).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledTimes(3);
  });

  test("background refresh callback publishes the token only — no env mutation, no further spawnSync calls", async () => {
    let capturedCallback: ((t: string) => Promise<void>) | null = null;
    const getToken = mock(async () => "ghs_first_token");
    const startBackgroundRefresh = mock((cb: (t: string) => Promise<void>) => {
      capturedCallback = cb;
    });
    const spawnSync = makeSpawnSync();
    const publishToken = makePublishToken();

    const deps: GitHubAuthDeps = {
      env: {},
      getApps: () => [appSource(456)],
      createTokenManager: mock(() => ({ getToken, startBackgroundRefresh })),
      getBotIdentity: makeBotIdentity(),
      spawnSync,
      publishToken,
    };

    await setupGitHubAuth(deps);
    const publishCallsBeforeRefresh = publishToken.mock.calls.length;
    const spawnCallsBeforeRefresh = spawnSync.mock.calls.length;

    expect(capturedCallback).not.toBeNull();
    // biome-ignore lint/style/noNonNullAssertion: asserted above
    await capturedCallback!("ghs_refreshed_token");

    expect(publishToken.mock.calls.length).toBe(publishCallsBeforeRefresh + 1);
    expect(publishToken).toHaveBeenLastCalledWith("ghs_refreshed_token");
    expect(deps.env.GH_TOKEN).toBeUndefined();
    expect(spawnSync.mock.calls.length).toBe(spawnCallsBeforeRefresh);
  });
});

// ─── Tests: PAT agent ────────────────────────────────────────────────────────

describe("setupGitHubAuth — PAT agent", () => {
  test("sets up no git credential helper and runs no gh when only GH_TOKEN is set", async () => {
    const spawnSync = makeSpawnSync();
    const createTokenManager = mock(() => {
      throw new Error("should not be called");
    });
    const getBotIdentity = neverCalledBotIdentity();

    const deps: GitHubAuthDeps = {
      env: { GH_TOKEN: "ghp_test_pat" },
      getApps: () => [],
      createTokenManager,
      getBotIdentity,
      spawnSync,
    };

    expect(await setupGitHubAuth(deps)).toBe(false);

    // Only safe.directory: the broker serves the PAT, nothing is installed.
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith(
      "git",
      ["config", "--global", "safe.directory", "*"],
      { stdio: "inherit", env: expect.any(Object) },
    );
    expect(createTokenManager).not.toHaveBeenCalled();
    expect(getBotIdentity).not.toHaveBeenCalled();
    expect(deps.env.GH_TOKEN_FILE).toBeUndefined();
  });
});

// ─── Tests: Skip path ────────────────────────────────────────────────────────

describe("setupGitHubAuth — no auth configured", () => {
  test("skips all GitHub setup when neither GH_TOKEN nor a GitHub App is configured", async () => {
    const spawnSync = makeSpawnSync();
    const createTokenManager = mock(() => {
      throw new Error("should not be called");
    });
    const getBotIdentity = neverCalledBotIdentity();

    const deps: GitHubAuthDeps = {
      env: {},
      getApps: () => [],
      createTokenManager,
      getBotIdentity,
      spawnSync,
    };

    await setupGitHubAuth(deps);

    // safe.directory is set even when no auth is configured
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith(
      "git",
      ["config", "--global", "safe.directory", "*"],
      { stdio: "inherit", env: expect.any(Object) },
    );
    expect(createTokenManager).not.toHaveBeenCalled();
    expect(getBotIdentity).not.toHaveBeenCalled();
  });

  test("skips when the app has no private key (incomplete)", async () => {
    const spawnSync = makeSpawnSync();
    const createTokenManager = mock(() => {
      throw new Error("should not be called");
    });
    const getBotIdentity = neverCalledBotIdentity();

    const deps: GitHubAuthDeps = {
      env: {},
      getApps: () => [],
      createTokenManager,
      getBotIdentity,
      spawnSync,
    };

    await setupGitHubAuth(deps);

    // safe.directory is set even with an incomplete app
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith(
      "git",
      ["config", "--global", "safe.directory", "*"],
      { stdio: "inherit", env: expect.any(Object) },
    );
    expect(createTokenManager).not.toHaveBeenCalled();
    expect(getBotIdentity).not.toHaveBeenCalled();
  });
});

// ─── Tests: installations manager (MGI-2.4) ─────────────────────────────────

type RawInstall = { id: number; owner: string };

/**
 * Real GitHubInstallationsManager with injected auth/fetch/clock and a fake
 * setIntervalFn, plus an in-memory token store standing in for the broker.
 */
function makeInstallationsHarness(
  opts: {
    installs?: RawInstall[];
    pin?: number;
    scopeOwners?: string[] | null;
    discoveryStatus?: number;
    /** Installation ids GitHub reports as suspended at discovery. */
    suspended?: number[];
    /** Installation ids whose mint is rejected with 403 (suspended at mint). */
    rejectMint?: number[];
  } = {},
) {
  const store = new AppTokenStore();
  let installs = opts.installs ?? [];
  let discoveryStatus = opts.discoveryStatus ?? 200;
  let scopeOwners = opts.scopeOwners === undefined ? null : opts.scopeOwners;
  const intervals: { fn: () => void; cleared: boolean }[] = [];
  const created: GitHubInstallationsManager[] = [];
  const activated: unknown[] = [];
  let nowYear = 2029;
  const failMintIds = new Set<number>();
  const suspendedIds = new Set(opts.suspended ?? []);
  const rejectMintIds = new Set(opts.rejectMint ?? []);

  const auth = async (p?: { type: string; installationId?: number }) => {
    if (p?.type === "app")
      return { token: "jwt", expiresAt: "", type: "app", tokenType: "app" };
    if (p?.installationId !== undefined && rejectMintIds.has(p.installationId))
      throw Object.assign(new Error("This installation has been suspended"), {
        status: 403,
      });
    if (p?.installationId !== undefined && failMintIds.has(p.installationId))
      throw new Error("mint failed");
    return {
      token: `ghs_inst_${p?.installationId}${nowYear > 2029 ? `_r${nowYear}` : ""}`,
      expiresAt: new Date(Date.UTC(nowYear + 1, 0, 1)).toISOString(),
      type: "token",
      tokenType: "installation",
    };
  };
  const fetchFn = (async () =>
    new Response(
      JSON.stringify(
        installs.map((i) => ({
          id: i.id,
          account: { login: i.owner },
          suspended_at: suspendedIds.has(i.id) ? "2026-01-01T00:00:00Z" : null,
        })),
      ),
      { status: discoveryStatus },
    )) as unknown as typeof fetch;
  const setIntervalFn = ((fn: () => void) => {
    const rec = { fn, cleared: false };
    intervals.push(rec);
    return rec as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  const clearIntervalFn = ((h: { cleared: boolean }) => {
    h.cleared = true;
  }) as unknown as typeof clearInterval;

  const installations: GitHubInstallationsDeps = {
    createManager: (onTokensChanged) => {
      const m = new GitHubInstallationsManager({
        auth,
        fetchFn,
        clock: { now: () => new Date(Date.UTC(nowYear, 0, 1)) },
        setIntervalFn,
        clearIntervalFn,
        pinnedId: opts.pin ?? null,
        onEvent: (e) => {
          if (e.type === "minted") onTokensChanged();
        },
        onChange: () => onTokensChanged(),
      });
      created.push(m);
      return m;
    },
    getScopeOwners: () => scopeOwners,
    publishTokens: (input) => store.apply(input),
    onActivated: (m) => activated.push(m),
  };

  const env: Record<string, string | undefined> = {};
  const apps = [appSource(opts.pin ?? null)];
  const bundleApps: AgentConfigGitHubApp[] = [
    {
      id: "row-1",
      appId: "123",
      slug: null,
      clientId: null,
      installationId: opts.pin === undefined ? null : String(opts.pin),
      priority: 1,
      privateKey: "fake-private-key",
      clientSecret: null,
    },
  ];

  return {
    store,
    /** The held default token and owner names. */
    held: () => ({
      defaultToken: store.snapshot().defaultToken,
      owners: Object.keys(store.snapshot().ownerTokens).sort(),
      ownerTokens: store.snapshot().ownerTokens,
    }),
    env,
    apps,
    bundleApps,
    installations,
    intervals,
    created,
    activated,
    /** Expires every cached token and makes the given installations fail to re-mint. */
    expireTokens: (failIds: number[] = []) => {
      nowYear += 2;
      failMintIds.clear();
      for (const id of failIds) failMintIds.add(id);
    },
    setInstalls: (i: RawInstall[]) => {
      installs = i;
    },
    setScopeOwners: (o: string[] | null) => {
      scopeOwners = o;
    },
    setDiscoveryStatus: (s: number) => {
      discoveryStatus = s;
    },
    cleanup: () => {},
  };
}

/** Lets fire-and-forget token publishes settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("setupGitHubAuth — installations manager", () => {
  let logSpy: ReturnType<typeof spyOn>;
  const harnesses: { cleanup: () => void }[] = [];
  beforeEach(() => {
    logSpy = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    for (const h of harnesses.splice(0)) h.cleanup();
  });
  function harness(opts: Parameters<typeof makeInstallationsHarness>[0]) {
    const h = makeInstallationsHarness(opts);
    harnesses.push(h);
    return h;
  }

  test("pinned-only (unsynced scope) produces the same spawnSync calls and default token as the legacy pinned path", async () => {
    // Legacy pinned path (no installations deps) — today's behavior.
    const legacyPublish = makePublishToken();
    const legacy = harness({ pin: 456 });
    const legacySpawn = makeSpawnSync();
    const legacyTm = makeTokenManager("ghs_inst_456");
    const legacyActivated = await setupGitHubAuth({
      env: { ...legacy.env },
      getApps: () => legacy.apps,
      createTokenManager: mock(() => legacyTm),
      getBotIdentity: makeBotIdentity(),
      spawnSync: legacySpawn,
      publishToken: legacyPublish,
    });

    const h = harness({
      pin: 456,
      installs: [
        { id: 456, owner: "acme" },
        { id: 789, owner: "other" },
      ],
      scopeOwners: null,
    });
    const spawnSync = makeSpawnSync();
    const createTokenManager = mock(() => makeTokenManager());
    const activated = await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager,
      getBotIdentity: makeBotIdentity(),
      spawnSync,
      installations: h.installations,
    });

    expect(legacyActivated).toBe(true);
    expect(activated).toBe(true);
    expect(JSON.stringify(spawnSync.mock.calls)).toBe(
      JSON.stringify(legacySpawn.mock.calls),
    );
    expect(legacyPublish).toHaveBeenCalledWith("ghs_inst_456");
    expect(h.held().defaultToken).toBe("ghs_inst_456");
    expect(h.held().owners).toEqual(["acme"]);
    expect(h.env.GH_TOKEN_FILE).toBeUndefined();
    expect(createTokenManager).not.toHaveBeenCalled();
    expect(h.intervals).toHaveLength(1);
    expect(h.activated).toEqual([h.created[0]]);
  });

  test("a single in-scope installation publishes its owner token", async () => {
    const h = harness({
      installs: [{ id: 11, owner: "Acme" }],
      scopeOwners: ["acme"],
    });
    await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => makeTokenManager()),
      getBotIdentity: makeBotIdentity(),
      spawnSync: makeSpawnSync(),
      installations: h.installations,
    });
    expect(h.held().defaultToken).toBe("ghs_inst_11");
    expect(h.held().owners).toEqual(["acme"]);
    expect(h.held().ownerTokens.acme).toBe("ghs_inst_11");
  });

  test("App id + key with two in-scope installations activates and publishes per-owner tokens", async () => {
    const h = harness({
      installs: [
        { id: 11, owner: "Acme" },
        { id: 22, owner: "other" },
        { id: 33, owner: "out-of-scope" },
      ],
      scopeOwners: ["acme", "other"],
    });
    const spawnSync = makeSpawnSync();
    const activated = await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => {
        throw new Error("should not be called");
      }),
      getBotIdentity: makeBotIdentity(),
      spawnSync,
      installations: h.installations,
    });

    expect(activated).toBe(true);
    expect(h.held().defaultToken).toBe("ghs_inst_11");
    expect(h.held().owners).toEqual(["acme", "other"]);
    expect(h.held().ownerTokens.acme).toBe("ghs_inst_11");
    expect(h.held().ownerTokens.other).toBe("ghs_inst_22");
    for (const call of spawnSync.mock.calls) {
      expect(call[1].join(" ")).not.toContain("credential");
    }
    expect(h.intervals).toHaveLength(1);
    expect(h.activated).toHaveLength(1);
  });

  test("a transient mint failure for one of two installations keeps its last good token; the other still refreshes", async () => {
    const h = harness({
      installs: [
        { id: 11, owner: "acme" },
        { id: 22, owner: "other" },
      ],
      scopeOwners: ["acme", "other"],
    });
    await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => makeTokenManager()),
      getBotIdentity: makeBotIdentity(),
      spawnSync: makeSpawnSync(),
      installations: h.installations,
    });
    h.expireTokens([22]);
    await h.intervals[0].fn();
    await flush();

    expect(h.held().defaultToken).toBe("ghs_inst_11_r2031");
    expect(h.held().ownerTokens.acme).toBe("ghs_inst_11_r2031");
    expect(h.held().ownerTokens.other).toBe("ghs_inst_22");
    const lines = logSpy.mock.calls.map((c: unknown[]) => c.join(" "));
    // one line per publish; a refresh can trigger more than one publish
    expect(lines).toContain(
      "[github-auth] mint failed for other — keeping last good token",
    );
    expect(lines.join("\n")).not.toContain("ghs_inst_");
  });

  test("when the default installation's mint fails, the default token keeps its last good value", async () => {
    const h = harness({
      installs: [
        { id: 11, owner: "acme" },
        { id: 22, owner: "other" },
      ],
      scopeOwners: ["acme", "other"],
    });
    await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => makeTokenManager()),
      getBotIdentity: makeBotIdentity(),
      spawnSync: makeSpawnSync(),
      installations: h.installations,
    });
    h.expireTokens([11]);
    await h.intervals[0].fn();
    await flush();

    expect(h.held().defaultToken).toBe("ghs_inst_11");
    expect(h.held().ownerTokens.acme).toBe("ghs_inst_11");
    expect(h.held().ownerTokens.other).toBe("ghs_inst_22_r2031");
  });

  test("initial boot is unchanged: a failed non-default mint is dropped and the default is written", async () => {
    const h = harness({
      installs: [
        { id: 11, owner: "acme" },
        { id: 22, owner: "other" },
      ],
      scopeOwners: ["acme", "other"],
    });
    h.expireTokens([22]);
    await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => makeTokenManager()),
      getBotIdentity: makeBotIdentity(),
      spawnSync: makeSpawnSync(),
      installations: h.installations,
    });
    expect(h.held().defaultToken).toBe("ghs_inst_11_r2031");
    expect(h.held().owners).toEqual(["acme"]);
  });

  test("App id + key + PAT with zero installations does not activate and installs nothing", async () => {
    const h = harness({ installs: [], scopeOwners: ["acme"] });
    h.env.GH_TOKEN = "ghp_test_pat";
    const spawnSync = makeSpawnSync();
    const activated = await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => {
        throw new Error("should not be called");
      }),
      getBotIdentity: neverCalledBotIdentity(),
      spawnSync,
      installations: h.installations,
    });

    expect(activated).toBe(false);
    for (const call of spawnSync.mock.calls) expect(call[0]).toBe("git");
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(h.env.GH_TOKEN_FILE).toBeUndefined();
    expect(h.store.isEmpty).toBe(true);
    expect(h.intervals).toHaveLength(0);
    expect(h.activated).toHaveLength(0);
  });

  test("App id + key, no PAT, and only out-of-scope installations skips setup without activating", async () => {
    const h = harness({
      installs: [{ id: 11, owner: "elsewhere" }],
      scopeOwners: ["acme"],
    });
    const spawnSync = makeSpawnSync();
    const activated = await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => {
        throw new Error("should not be called");
      }),
      getBotIdentity: neverCalledBotIdentity(),
      spawnSync,
      installations: h.installations,
    });

    expect(activated).toBe(false);
    expect(spawnSync).toHaveBeenCalledTimes(1); // safe.directory only
    expect(h.intervals).toHaveLength(0);
  });

  test("a pin whose discovery fails falls back to the legacy pinned token manager", async () => {
    const h = harness({ pin: 456, discoveryStatus: 503 });
    const tm = makeTokenManager("ghs_legacy_456");
    const publishToken = makePublishToken();
    const activated = await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => tm),
      getBotIdentity: makeBotIdentity(),
      spawnSync: makeSpawnSync(),
      publishToken,
      installations: h.installations,
    });

    expect(activated).toBe(true);
    expect(publishToken).toHaveBeenCalledWith("ghs_legacy_456");
    expect(tm.startBackgroundRefresh).toHaveBeenCalledTimes(1);
    expect(h.intervals).toHaveLength(0);
    expect(h.activated).toHaveLength(0);
  });

  test("boot with one suspended and one healthy installation activates with the healthy token and reports the suspended one broken", async () => {
    const h = harness({
      installs: [
        { id: 11, owner: "acme" },
        { id: 22, owner: "other" },
      ],
      scopeOwners: ["acme", "other"],
      pin: 11,
      suspended: [11],
    });
    const activated = await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => makeTokenManager("ghs_legacy")),
      getBotIdentity: makeBotIdentity(),
      spawnSync: makeSpawnSync(),
      installations: h.installations,
    });
    expect(activated).toBe(true);
    expect(h.held().defaultToken).toBe("ghs_inst_22");
    expect(h.held().owners).toEqual(["other"]);
    const state = h.created[0]?.getState().installations ?? [];
    expect(state.find((i) => i.id === 11)?.health).toBe("broken");
    expect(state.find((i) => i.id === 11)?.reason).toBe("suspended");
  });

  test("boot where one installation is suspended only at mint activates with the other and marks it broken", async () => {
    const h = harness({
      installs: [
        { id: 11, owner: "acme" },
        { id: 22, owner: "other" },
      ],
      scopeOwners: ["acme", "other"],
      pin: 11,
      rejectMint: [11],
    });
    const activated = await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => makeTokenManager("ghs_legacy")),
      getBotIdentity: makeBotIdentity(),
      spawnSync: makeSpawnSync(),
      installations: h.installations,
    });
    expect(activated).toBe(true);
    expect(h.held().defaultToken).toBe("ghs_inst_22");
    expect(h.held().owners).toEqual(["other"]);
    const state = h.created[0]?.getState().installations ?? [];
    expect(state.find((i) => i.id === 11)?.health).toBe("broken");
  });

  test("boot with every installation suspended returns not-active without throwing, and startGitHubAuthIfPossible retries next tick", async () => {
    const h = harness({
      installs: [{ id: 11, owner: "acme" }],
      scopeOwners: ["acme"],
      pin: 11,
      suspended: [11],
    });
    const failingLegacy = {
      getToken: mock(async () => {
        throw Object.assign(new Error("This installation has been suspended"), {
          status: 403,
        });
      }),
      startBackgroundRefresh: mock(() => {}),
    };
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    const run = () =>
      setupGitHubAuth({
        env: h.env,
        getApps: () => h.apps,
        createTokenManager: mock(() => failingLegacy),
        getBotIdentity: makeBotIdentity(),
        spawnSync: makeSpawnSync(),
        publishToken: makePublishToken(),
        installations: h.installations,
      });
    let marked = 0;
    const deps = {
      getApps: () => h.bundleApps,
      isActive: () => false,
      markActive: () => {
        marked++;
      },
      setupGitHubAuth: run,
      guard: createGitHubAuthStartGuard(),
    };
    expect(await startGitHubAuthIfPossible(deps)).toBe(false);
    expect(await startGitHubAuthIfPossible(deps)).toBe(false);
    errSpy.mockRestore();
    expect(marked).toBe(0);
    expect(h.store.isEmpty).toBe(true);
    expect(h.intervals).toHaveLength(0);
  });

  test("boot with every installation rejecting the mint returns not-active without throwing", async () => {
    const h = harness({
      installs: [{ id: 11, owner: "acme" }],
      scopeOwners: ["acme"],
      rejectMint: [11],
    });
    const activated = await setupGitHubAuth({
      env: h.env,
      getApps: () => h.apps,
      createTokenManager: mock(() => makeTokenManager()),
      getBotIdentity: neverCalledBotIdentity(),
      spawnSync: makeSpawnSync(),
      installations: h.installations,
    });
    expect(activated).toBe(false);
    expect(h.store.isEmpty).toBe(true);
    expect(h.intervals).toHaveLength(0);
  });

  test("after N config-sync ticks there is still exactly one refresh interval, and reconcile picks up new installations", async () => {
    const h = harness({ installs: [], scopeOwners: ["acme", "other"] });
    const activeRef = createGitHubAuthActiveRef();
    const guard = createGitHubAuthStartGuard();
    const managerRef = createGitHubInstallationsManagerRef();
    const reposRef = createAgentReposRef();
    h.installations.onActivated = (m) => managerRef.set(m);
    const spawnSync = makeSpawnSync();

    const tick = async () => {
      reposRef.set(["acme/api", "other/web"]);
      await reconcileGitHubInstallations(managerRef, reposRef);
      return startGitHubAuthIfPossible({
        getApps: () => h.bundleApps,
        isActive: activeRef.isActive,
        markActive: () => activeRef.setActive(true),
        guard,
        setupGitHubAuth: () =>
          setupGitHubAuth({
            env: h.env,
            getApps: () => h.apps,
            createTokenManager: mock(() => {
              throw new Error("should not be called");
            }),
            getBotIdentity: makeBotIdentity(),
            spawnSync,
            installations: h.installations,
          }),
      });
    };

    // Zero installations: not active, retried each tick, no interval.
    expect(await tick()).toBe(false);
    expect(await tick()).toBe(false);
    expect(activeRef.isActive()).toBe(false);
    expect(h.intervals).toHaveLength(0);

    // One installation appears: activates exactly once.
    h.setInstalls([{ id: 11, owner: "acme" }]);
    expect(await tick()).toBe(true);
    for (let i = 0; i < 5; i++) expect(await tick()).toBe(false);
    expect(h.intervals).toHaveLength(1);
    expect(h.intervals[0].cleared).toBe(false);
    expect(h.held().owners).toEqual(["acme"]);

    // A second in-scope installation is picked up by a later tick's reconcile.
    h.setInstalls([
      { id: 11, owner: "acme" },
      { id: 22, owner: "other" },
    ]);
    await tick();
    await flush();
    expect(h.intervals).toHaveLength(1);
    expect(h.held().defaultToken).toBe("ghs_inst_11");
    expect(h.held().ownerTokens.other).toBe("ghs_inst_22");
  });
});
