/**
 * Integration tests for multi-app discovery: GitHubInstallationsManager with
 * several apps (each its own injected auth) behind one injected fetchFn that
 * answers GET /app/installations per app JWT, plus setupGitHubAuth writing
 * real token files into a temp agent home. No real network or timers.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTokenFiles } from "./gh-token-files.ts";
import {
  GitHubInstallationsManager,
  type InstallationEvent,
  type ManagedGitHubApp,
} from "./github-installations.ts";
import { setupGitHubAuth } from "./setup-github-auth.ts";

type Raw = { id: number; owner: string };

function makeMultiAppHarness() {
  const installsByApp = new Map<string, Raw[]>();
  const failingDiscovery = new Set<string>();
  const mintCalls: { appId: string; installationId: number }[] = [];
  const events: InstallationEvent[] = [];
  const intervals: unknown[] = [];

  const authFor =
    (appId: string): ManagedGitHubApp["auth"] =>
    async (p?: { type: string; installationId?: number }) => {
      if (p?.type === "app")
        return {
          token: `jwt-${appId}`,
          expiresAt: "",
          type: "app",
          tokenType: "app",
        };
      const installationId = p?.installationId as number;
      mintCalls.push({ appId, installationId });
      return {
        token: `ghs_${appId}_${installationId}`,
        expiresAt: new Date(Date.UTC(2030, 0, 1)).toISOString(),
        type: "token",
        tokenType: "installation",
      };
    };

  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const authz = new Headers(init?.headers).get("Authorization") ?? "";
    const appId = authz.replace("Bearer jwt-", "");
    if (failingDiscovery.has(appId))
      return new Response("[]", { status: 500, statusText: "boom" });
    return new Response(
      JSON.stringify(
        (installsByApp.get(appId) ?? []).map((i) => ({
          id: i.id,
          account: { login: i.owner },
          suspended_at: null,
        })),
      ),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  let apps: ManagedGitHubApp[] = [];
  const newManager = (onTokensChanged: () => void = () => {}) =>
    new GitHubInstallationsManager({
      getApps: () => apps,
      fetchFn,
      clock: { now: () => new Date(Date.UTC(2029, 0, 1)) },
      setIntervalFn: ((fn: () => void) => {
        intervals.push(fn);
        return fn as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval,
      clearIntervalFn: (() => {}) as unknown as typeof clearInterval,
      onEvent: (e) => {
        events.push(e);
        if (e.type === "minted") onTokensChanged();
      },
      onChange: () => onTokensChanged(),
    });

  return {
    authFor,
    newManager,
    mintCalls,
    events,
    intervals,
    setApps: (next: ManagedGitHubApp[]) => {
      apps = next;
    },
    setInstalls: (appId: string, installs: Raw[]) => {
      installsByApp.set(appId, installs);
    },
    failDiscovery: (appId: string, fail = true) => {
      if (fail) failingDiscovery.add(appId);
      else failingDiscovery.delete(appId);
    },
  };
}

describe("GitHubInstallationsManager — multiple apps", () => {
  let logSpy: ReturnType<typeof spyOn>;
  let errSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    errSpy = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("two apps on the same owner: the lower priority number wins, the other is shadowed and never minted", async () => {
    const h = makeMultiAppHarness();
    h.setApps([
      { appId: "200", priority: 2, auth: h.authFor("200") },
      { appId: "100", priority: 1, auth: h.authFor("100") },
    ]);
    h.setInstalls("100", [{ id: 50, owner: "acme" }]);
    h.setInstalls("200", [
      { id: 10, owner: "Acme" },
      { id: 60, owner: "beta" },
    ]);
    const m = h.newManager();

    await m.reconcile(["acme", "beta"]);
    await m.refresh();

    const state = m.getState();
    expect(state.installations).toEqual([
      {
        id: 10,
        owner: "Acme",
        pinned: false,
        health: "unknown",
        reason: null,
        appId: "200",
        shadowed: true,
      },
      {
        id: 50,
        owner: "acme",
        pinned: false,
        health: "ok",
        reason: null,
        appId: "100",
      },
      {
        id: 60,
        owner: "beta",
        pinned: false,
        health: "ok",
        reason: null,
        appId: "200",
      },
    ]);
    // Default: lowest id of the highest-priority app (100), not 10 or 60.
    expect(state.defaultId).toBe(50);
    // Each installation is minted by its own app; the shadowed one never.
    expect(
      h.mintCalls.sort((a, b) => a.installationId - b.installationId),
    ).toEqual([
      { appId: "100", installationId: 50 },
      { appId: "200", installationId: 60 },
    ]);
    await expect(m.getToken(10)).rejects.toThrow("unknown installation 10");
  });

  it("one app's discovery failure keeps its last known installations; the other app still updates", async () => {
    const h = makeMultiAppHarness();
    h.setApps([
      { appId: "100", priority: 1, auth: h.authFor("100") },
      { appId: "200", priority: 2, auth: h.authFor("200") },
    ]);
    h.setInstalls("100", [{ id: 50, owner: "acme" }]);
    h.setInstalls("200", [{ id: 60, owner: "beta" }]);
    const m = h.newManager();
    await m.reconcile(["acme", "beta", "gamma"]);

    h.failDiscovery("100");
    h.setInstalls("200", [
      { id: 60, owner: "beta" },
      { id: 70, owner: "gamma" },
    ]);
    await m.reconcile(["acme", "beta", "gamma"]);

    expect(m.getState().installations.map((i) => i.id)).toEqual([50, 60, 70]);
    expect(h.events).toContainEqual({ type: "discovery_failed" });
    expect(h.events).not.toContainEqual({
      type: "removed",
      installationId: 50,
    });
  });

  it("raising the other app's priority flips which installation is shadowed", async () => {
    const h = makeMultiAppHarness();
    h.setInstalls("100", [{ id: 50, owner: "acme" }]);
    h.setInstalls("200", [{ id: 10, owner: "acme" }]);
    h.setApps([
      { appId: "100", priority: 1, auth: h.authFor("100") },
      { appId: "200", priority: 2, auth: h.authFor("200") },
    ]);
    const m = h.newManager();
    await m.reconcile(["acme"]);
    expect(m.getState().installations.find((i) => !i.shadowed)?.id).toBe(50);

    h.setApps([
      { appId: "100", priority: 3, auth: h.authFor("100") },
      { appId: "200", priority: 2, auth: h.authFor("200") },
    ]);
    await m.reconcile(["acme"]);
    const state = m.getState();
    expect(state.installations.find((i) => !i.shadowed)?.id).toBe(10);
    expect(state.installations.find((i) => i.shadowed)?.id).toBe(50);
    expect(state.defaultId).toBe(10);
    expect(h.events).toContainEqual({ type: "removed", installationId: 50 });
  });
});

describe("setupGitHubAuth — multiple apps", () => {
  let logSpy: ReturnType<typeof spyOn>;
  let errSpy: ReturnType<typeof spyOn>;
  let home: string;
  beforeEach(() => {
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    errSpy = spyOn(console, "error").mockImplementation(() => {});
    home = mkdtempSync(join(tmpdir(), "multi-app-"));
  });
  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    rmSync(home, { recursive: true, force: true });
  });

  it("writes the winning app's token to gh-token.d/<owner> and nothing for the shadowed installation", async () => {
    const h = makeMultiAppHarness();
    h.setApps([
      { appId: "100", priority: 1, auth: h.authFor("100") },
      { appId: "200", priority: 2, auth: h.authFor("200") },
    ]);
    h.setInstalls("100", [{ id: 50, owner: "acme" }]);
    h.setInstalls("200", [
      { id: 10, owner: "acme" },
      { id: 60, owner: "beta" },
    ]);

    const activated = await setupGitHubAuth({
      env: {},
      getApps: () => [
        {
          appId: "100",
          priority: 1,
          privateKey: "fake-private-key",
          pinnedId: null,
        },
      ],
      createTokenManager: () => {
        throw new Error("should not be called");
      },
      getBotIdentity: async () => ({
        slug: "sample-agent",
        name: "Sample Agent",
        userId: 1,
      }),
      spawnSync: () => ({ status: 0 }),
      writeToken: () => {
        throw new Error("should not be called");
      },
      tokenPath: join(home, "gh-token"),
      credentialHelperPath: "/tmp/test-bin/git-credential-sample.sh",
      installations: {
        createManager: (onTokensChanged) => h.newManager(onTokensChanged),
        getScopeOwners: () => ["acme", "beta"],
        writeTokenFiles: (input) => writeTokenFiles(home, input),
      },
    });

    expect(activated).toBe(true);
    expect(readFileSync(join(home, "gh-token"), "utf8")).toBe("ghs_100_50");
    expect(readdirSync(join(home, "gh-token.d")).sort()).toEqual([
      "acme",
      "beta",
    ]);
    expect(readFileSync(join(home, "gh-token.d", "acme"), "utf8")).toBe(
      "ghs_100_50",
    );
    expect(readFileSync(join(home, "gh-token.d", "beta"), "utf8")).toBe(
      "ghs_200_60",
    );
    expect(h.mintCalls.some((c) => c.installationId === 10)).toBe(false);
  });
});
