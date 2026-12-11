import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentConfigGitHubApp,
  createAgentGitHubAppsRef,
} from "./agent-github-apps-ref.ts";
import { writeTokenFiles } from "./gh-token-files.ts";
import {
  buildGitHubAuthDeps,
  createManagedAppsProvider,
  createPatBrokerPublisher,
  createTokenWriter,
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

describe("createTokenWriter", () => {
  const input = {
    defaultToken: "unit-default-tok",
    ownerTokens: { acme: "unit-acme-tok" },
  };
  const files = (home: string) => readdirSync(home);

  it("writes the token files for an unrouted agent (no sink or not routed)", () => {
    const home = mkdtempSync(join(tmpdir(), "tw-"));
    try {
      createTokenWriter(home)(input);
      expect(readFileSync(join(home, "gh-token"), "utf8")).toBe(
        "unit-default-tok",
      );
      expect(readFileSync(join(home, "gh-token.d", "acme"), "utf8")).toBe(
        "unit-acme-tok",
      );
      const published: unknown[] = [];
      createTokenWriter(home, {
        isRouted: () => false,
        publish: (i) => published.push(i),
      })(input);
      expect(published).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("publishes to the sink and removes earlier files for a routed agent", () => {
    const home = mkdtempSync(join(tmpdir(), "tw-"));
    try {
      createTokenWriter(home)(input);
      const published: unknown[] = [];
      createTokenWriter(home, {
        isRouted: () => true,
        publish: (i) => published.push(i),
      })(input);
      expect(published).toEqual([input]);
      expect(files(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("buildGitHubAuthDeps writeToken (pinned single installation)", () => {
  it("writes gh-token for an unrouted agent", () => {
    const home = mkdtempSync(join(tmpdir(), "wt-"));
    try {
      const published: unknown[] = [];
      buildGitHubAuthDeps(home, "/unit/bin", {
        appTokenSink: {
          isRouted: () => false,
          publish: (i) => published.push(i),
        },
      }).writeToken("unit-pinned-tok");
      expect(readFileSync(join(home, "gh-token"), "utf8")).toBe(
        "unit-pinned-tok",
      );
      expect(published).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("publishes the default token and removes earlier files for a routed agent", () => {
    const home = mkdtempSync(join(tmpdir(), "wt-"));
    try {
      writeTokenFiles(home, {
        defaultToken: "unit-old-default",
        ownerTokens: { acme: "unit-old-acme" },
      });
      const published: unknown[] = [];
      buildGitHubAuthDeps(home, "/unit/bin", {
        appTokenSink: {
          isRouted: () => true,
          publish: (i) => published.push(i),
        },
      }).writeToken("unit-pinned-tok");
      expect(published).toEqual([{ defaultToken: "unit-pinned-tok" }]);
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("createPatBrokerPublisher", () => {
  function setup(routed: boolean, pat: string | undefined) {
    const published: unknown[] = [];
    const state = { routed, appActive: false };
    const env: Record<string, string | undefined> = { GH_TOKEN: pat };
    const sync = createPatBrokerPublisher({
      sink: {
        isRouted: () => state.routed,
        publish: (i) => published.push(i),
      },
      env,
      isAppActive: () => state.appActive,
    });
    return { published, state, env, sync };
  }

  it("publishes the PAT once as the default token and reports it hidden", () => {
    const { published, sync } = setup(true, "unit-pat");
    expect(sync()).toBe(true);
    expect(sync()).toBe(true);
    expect(published).toEqual([{ defaultToken: "unit-pat" }]);
  });

  it("publishes a rotated PAT", () => {
    const { published, env, sync } = setup(true, "unit-pat");
    sync();
    env.GH_TOKEN = "unit-pat-2";
    sync();
    expect(published).toEqual([
      { defaultToken: "unit-pat" },
      { defaultToken: "unit-pat-2" },
    ]);
  });

  it("does nothing for an unrouted agent", () => {
    const { published, sync } = setup(false, "unit-pat");
    expect(sync()).toBe(false);
    expect(published).toEqual([]);
  });

  it("clears the default when routing turns off or the PAT goes away", () => {
    const { published, state, sync } = setup(true, "unit-pat");
    sync();
    state.routed = false;
    expect(sync()).toBe(false);
    expect(published).toEqual([
      { defaultToken: "unit-pat" },
      { clearDefault: true },
    ]);
  });

  it("leaves an App agent's tokens alone", () => {
    const { published, state, sync } = setup(true, "unit-pat");
    state.appActive = true;
    expect(sync()).toBe(false);
    state.routed = false;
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

  it("keeps the real PAT while a gh route is not served yet", () => {
    // Broker down or socket not ready: gh would call GitHub with the placeholder.
    expect(shouldHidePat({ ...base, ghRouted: false })).toBe(false);
  });

  it("hides the PAT for a git-only agent once git is rewritten to the broker", () => {
    expect(
      shouldHidePat({ ...base, ghRouteEnabled: false, ghRouted: false }),
    ).toBe(true);
    expect(
      shouldHidePat({
        ...base,
        ghRouteEnabled: false,
        ghRouted: false,
        gitRouted: false,
      }),
    ).toBe(false);
  });

  it("never hides a PAT the broker does not hold", () => {
    expect(shouldHidePat({ ...base, patPublished: false })).toBe(false);
  });
});

describe("syncBrokerPatHiding", () => {
  function setup() {
    const hidden: boolean[] = [];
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
      });
    return { hidden, errors, ghCalls, state, tick };
  }

  it("hides the PAT after a served tick and unhides it when refresh throws", async () => {
    const { hidden, errors, state, tick } = setup();
    await tick();
    expect(hidden).toEqual([true]);
    state.fail = true;
    await tick();
    expect(hidden.at(-1)).toBe(false);
    expect(errors).toHaveLength(1);
  });

  it("decides from the served gh routing, not just the enabled route", async () => {
    const { hidden, ghCalls, state, tick } = setup();
    state.plan = { ghRouteEnabled: true, ghRouteName: null, gitRouteName: "g" };
    await tick();
    expect(ghCalls).toEqual([null]);
    expect(hidden).toEqual([false]);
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
    const { hidden, ghCalls, state, tick } = setup();
    await tick();
    state.plan = null;
    await tick();
    expect(hidden).toEqual([true]);
    expect(ghCalls).toHaveLength(1);
  });

  it("never hides a PAT the broker does not hold", async () => {
    const { hidden, state, tick } = setup();
    state.patPublished = false;
    await tick();
    expect(hidden).toEqual([false]);
  });
});
