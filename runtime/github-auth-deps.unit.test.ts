import { describe, expect, it, spyOn } from "bun:test";
import {
  type AgentConfigGitHubApp,
  createAgentGitHubAppsRef,
} from "./agent-github-apps-ref.ts";
import { agentMarketplaceSourcesRef } from "./agent-marketplace-sources-ref.ts";
import { createGitHubTokenManager } from "./github-app-auth.ts";
import { githubInstallationsManagerRef } from "./github-auth-startup.ts";
import {
  buildGitHubAuthDeps,
  createManagedAppsProvider,
  createPatBrokerPublisher,
  patHiddenFor,
  shouldHidePat,
  syncBrokerPatHiding,
} from "./github-auth-deps.ts";

const app = (
  over: Partial<AgentConfigGitHubApp> = {},
): AgentConfigGitHubApp => ({
  id: "row-1",
  appId: "100",
  slug: null,
  clientId: null,
  installationId: null,
  priority: 1,
  privateKey: "key-one",
  clientSecret: null,
  ...over,
});

function fakeAuthFactory() {
  const made: string[] = [];
  const makeAuth = (s: { appId: string; privateKey: string }) => {
    made.push(`${s.appId}:${s.privateKey}`);
    return (async () => ({ token: s.appId })) as never;
  };
  return { made, makeAuth };
}

describe("createManagedAppsProvider", () => {
  it("uses bundle apps (with appId) in priority order", () => {
    const ref = createAgentGitHubAppsRef();
    ref.set([
      app({ appId: "200", priority: 2 }),
      app({ appId: "100", priority: 1, installationId: "9" }),
    ]);
    const { makeAuth } = fakeAuthFactory();
    const apps = createManagedAppsProvider(ref, makeAuth)();
    expect(apps.map((a) => [a.appId, a.priority, a.pinnedId])).toEqual([
      ["100", 1, 9],
      ["200", 2, null],
    ]);
  });

  it("reuses an unchanged app's auth across calls and rebuilds it on key rotation", () => {
    const ref = createAgentGitHubAppsRef();
    ref.set([app()]);
    const { made, makeAuth } = fakeAuthFactory();
    const provide = createManagedAppsProvider(ref, makeAuth);
    const first = provide()[0].auth;
    expect(provide()[0].auth).toBe(first);
    ref.set([app({ privateKey: "key-two" })]);
    expect(provide()[0].auth).not.toBe(first);
    expect(made).toEqual(["100:key-one", "100:key-two"]);
  });
});

describe("buildGitHubAuthDeps publishToken (pinned single installation)", () => {
  it("publishes the default token to the sink", () => {
    const published: unknown[] = [];
    buildGitHubAuthDeps({
      appTokenSink: { publish: (i) => published.push(i) },
    }).publishToken?.("unit-pinned-tok");
    expect(published).toEqual([{ defaultToken: "unit-pinned-tok" }]);
  });

  it("has no token path without a sink (the entrypoint process)", () => {
    const deps = buildGitHubAuthDeps();
    expect(deps.publishToken).toBeUndefined();
    expect(deps.installations).toBeUndefined();
  });
});

describe("buildGitHubAuthDeps repo limit (pinned single installation)", () => {
  it("reads the live repo limit on every call", () => {
    const before = agentMarketplaceSourcesRef.get();
    const deps = buildGitHubAuthDeps();
    try {
      agentMarketplaceSourcesRef.set(["acme/plugins"]);
      expect(deps.getRepoLimits?.()?.byOwner.get("acme")).toContain("plugins");
      agentMarketplaceSourcesRef.set(["acme/tools"]);
      expect(deps.getRepoLimits?.()?.byOwner.get("acme")).toContain("tools");
    } finally {
      agentMarketplaceSourcesRef.set(before);
    }
  });

  it("offers no token manager without a repo limit", () => {
    expect(() =>
      buildGitHubAuthDeps().createTokenManager({
        appId: "100",
        priority: 1,
        privateKey: "key-one",
        pinnedId: 1,
      }),
    ).toThrow(/no repo limit/);
  });

  it("builds the pinned manager with the limit-aware factory", () => {
    expect(buildGitHubAuthDeps().createLimitedTokenManager).toBe(
      createGitHubTokenManager,
    );
  });

  it("refuses to look up an owner without a pinned installation", async () => {
    await expect(
      buildGitHubAuthDeps().getInstallationOwner?.({
        appId: "100",
        priority: 1,
        privateKey: "key-one",
        pinnedId: null,
      }),
    ).rejects.toThrow(/pinned installation/);
  });

  it("clears the default token through the sink", () => {
    const published: unknown[] = [];
    buildGitHubAuthDeps({
      appTokenSink: { publish: (i) => published.push(i) },
    }).clearToken?.();
    expect(published).toEqual([{ clearDefault: true }]);
    expect(buildGitHubAuthDeps().clearToken).toBeUndefined();
  });

  it("hands the pinned re-check to the config-sync tick's manager ref", () => {
    const before = githubInstallationsManagerRef.get();
    const handle = { reconcile: async () => {}, refresh: async () => {} };
    try {
      buildGitHubAuthDeps({
        appTokenSink: { publish: () => {} },
      }).onPinnedActivated?.(handle);
      expect(githubInstallationsManagerRef.get()).toBe(handle);
      expect(buildGitHubAuthDeps().onPinnedActivated).toBeUndefined();
    } finally {
      githubInstallationsManagerRef.set(before);
    }
  });
});

describe("createPatBrokerPublisher", () => {
  function setup(pat: string | undefined) {
    const published: unknown[] = [];
    const state = { appActive: false };
    const env: Record<string, string | undefined> = { GH_TOKEN: pat };
    const sync = createPatBrokerPublisher({
      sink: { publish: (i) => published.push(i) },
      env,
      isAppActive: () => state.appActive,
    });
    return { published, state, env, sync };
  }

  it("publishes the PAT once as the default token and reports it hidden", () => {
    const { published, sync } = setup("unit-pat");
    expect(sync()).toBe(true);
    expect(sync()).toBe(true);
    expect(published).toEqual([{ defaultToken: "unit-pat" }]);
  });

  it("publishes a rotated PAT", () => {
    const { published, env, sync } = setup("unit-pat");
    sync();
    env.GH_TOKEN = "unit-pat-2";
    sync();
    expect(published).toEqual([
      { defaultToken: "unit-pat" },
      { defaultToken: "unit-pat-2" },
    ]);
  });

  it("clears the default when the PAT goes away", () => {
    const { published, env, sync } = setup("unit-pat");
    sync();
    env.GH_TOKEN = undefined;
    expect(sync()).toBe(false);
    expect(published).toEqual([
      { defaultToken: "unit-pat" },
      { clearDefault: true },
    ]);
  });

  it("reads the PAT from getPat (the record) instead of the env", () => {
    const published: unknown[] = [];
    let pat: string | undefined = "record-pat";
    const sync = createPatBrokerPublisher({
      sink: { publish: (i) => published.push(i) },
      env: { GH_TOKEN: "env-pat" },
      isAppActive: () => false,
      getPat: () => pat,
    });
    expect(sync()).toBe(true);
    pat = "record-pat-2";
    sync();
    pat = undefined;
    expect(sync()).toBe(false);
    expect(published).toEqual([
      { defaultToken: "record-pat" },
      { defaultToken: "record-pat-2" },
      { clearDefault: true },
    ]);
  });

  it("leaves an App agent's tokens alone", () => {
    const { published, state, sync } = setup("unit-pat");
    state.appActive = true;
    expect(sync()).toBe(false);
    expect(published).toEqual([]);
  });
});

describe("shouldHidePat", () => {
  const base = {
    patPublished: true,
    ghRouteEnabled: true,
    ghRouted: true,
    gitRouted: true,
  };

  it("hides the PAT while gh is routed through the broker", () => {
    expect(shouldHidePat(base)).toBe(true);
  });

  it("keeps the PAT hidden while a gh route is not served yet", () => {
    // Broker down or socket not ready: gh fails rather than see the PAT.
    expect(shouldHidePat({ ...base, ghRouted: false })).toBe(true);
  });

  it("hides the PAT for a git-only agent, served or not", () => {
    const gitOnly = { ...base, ghRouteEnabled: false, ghRouted: false };
    expect(shouldHidePat(gitOnly)).toBe(true);
    expect(
      shouldHidePat({ ...gitOnly, gitRouted: false, gitRouteEnabled: true }),
    ).toBe(true);
  });

  it("passes the PAT through for an agent with no gh or git route", () => {
    expect(
      shouldHidePat({
        ...base,
        ghRouteEnabled: false,
        ghRouted: false,
        gitRouted: false,
        gitRouteEnabled: false,
      }),
    ).toBe(false);
  });

  it("never hides a PAT the broker does not hold", () => {
    expect(shouldHidePat({ ...base, patPublished: false })).toBe(false);
  });
});

describe("patHiddenFor", () => {
  it("hides a held PAT unless the agent is known to have no route", () => {
    expect(patHiddenFor(true, "unknown")).toBe(true);
    expect(patHiddenFor(true, "routed")).toBe(true);
    expect(patHiddenFor(true, "unrouted")).toBe(false);
    expect(patHiddenFor(false, "routed")).toBe(false);
  });
});

describe("syncBrokerPatHiding", () => {
  function setup() {
    const hidden: boolean[] = [];
    const routeStates: string[] = [];
    const errors: unknown[] = [];
    const ghCalls: (string | null)[] = [];
    const state = {
      fail: false,
      plan: {
        ghRouteEnabled: true,
        ghRouteName: "gh-route" as string | null,
        gitRouteName: "git-route" as string | null,
      } as {
        ghRouteEnabled: boolean;
        ghRouteName: string | null;
        gitRouteName: string | null;
      } | null,
      patPublished: true,
    };
    const tick = () =>
      syncBrokerPatHiding({
        refresh: async () => {
          if (state.fail) throw new Error("broker down");
          return state.plan;
        },
        applyGhRouting: (name) => {
          ghCalls.push(name);
          return name !== null;
        },
        applyGitRouting: (name) => name !== null,
        isPatPublished: () => state.patPublished,
        setPatHidden: (h) => hidden.push(h),
        onError: (err) => errors.push(err),
        setRouteState: (s) => routeStates.push(s),
      });
    return { hidden, routeStates, errors, ghCalls, state, tick };
  }

  it("hides the PAT after a served tick and keeps it hidden when refresh throws", async () => {
    const { hidden, routeStates, errors, state, tick } = setup();
    await tick();
    expect(hidden).toEqual([true]);
    state.fail = true;
    await tick();
    expect(hidden).toEqual([true]);
    expect(routeStates).toEqual(["routed"]);
    expect(errors).toHaveLength(1);
  });

  it("keeps the PAT hidden while an enabled gh route is not served", async () => {
    const { hidden, ghCalls, state, tick } = setup();
    state.plan = {
      ghRouteEnabled: true,
      ghRouteName: null,
      gitRouteName: null,
    };
    await tick();
    expect(ghCalls).toEqual([null]);
    expect(hidden).toEqual([true]);
  });

  it("reports an agent with no gh or git route as unrouted", async () => {
    const { hidden, routeStates, state, tick } = setup();
    state.plan = {
      ghRouteEnabled: false,
      ghRouteName: null,
      gitRouteName: null,
    };
    await tick();
    expect(hidden).toEqual([false]);
    expect(routeStates).toEqual(["unrouted"]);
  });

  it("uses git routing for an agent with no gh route", async () => {
    const { hidden, state, tick } = setup();
    state.plan = {
      ghRouteEnabled: false,
      ghRouteName: null,
      gitRouteName: "g",
    };
    await tick();
    state.plan = {
      ghRouteEnabled: false,
      ghRouteName: null,
      gitRouteName: null,
    };
    await tick();
    expect(hidden).toEqual([true, false]);
  });

  it("keeps the current hiding when the broker's answer is unknown", async () => {
    const { hidden, routeStates, ghCalls, state, tick } = setup();
    await tick();
    state.plan = null;
    await tick();
    expect(hidden).toEqual([true]);
    expect(routeStates).toEqual(["routed"]);
    expect(ghCalls).toHaveLength(1);
  });

  it("never hides a PAT the broker does not hold", async () => {
    const { hidden, state, tick } = setup();
    state.patPublished = false;
    await tick();
    expect(hidden).toEqual([false]);
  });
});

describe("buildGitHubAuthDeps installations heartbeat", () => {
  it("keeps one heartbeat running across repeated setup attempts", () => {
    const setSpy = spyOn(globalThis, "setInterval");
    const clearSpy = spyOn(globalThis, "clearInterval");
    try {
      const attempt = () =>
        buildGitHubAuthDeps({
          withInstallations: true,
          appTokenSink: { publish: () => {} },
        }).installations?.createManager(() => {});
      attempt();
      const first = setSpy.mock.results.at(-1)?.value;
      attempt();
      attempt();
      const second = setSpy.mock.results.at(-2)?.value;
      const cleared: unknown[] = clearSpy.mock.calls.map((c) => c[0]);
      expect(cleared).toContain(first);
      expect(cleared).toContain(second);
      expect(cleared).not.toContain(setSpy.mock.results.at(-1)?.value);
    } finally {
      for (const r of setSpy.mock.results) {
        clearInterval(r.value as ReturnType<typeof setInterval>);
      }
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});
