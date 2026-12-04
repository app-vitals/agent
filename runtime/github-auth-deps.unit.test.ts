import { describe, expect, it } from "bun:test";
import {
  type AgentConfigGitHubApp,
  createAgentGitHubAppsRef,
} from "./agent-github-apps-ref.ts";
import { createManagedAppsProvider } from "./github-auth-deps.ts";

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
    const apps = createManagedAppsProvider(ref, {}, makeAuth)();
    expect(apps.map((a) => [a.appId, a.priority, a.pinnedId])).toEqual([
      ["100", 1, 9],
      ["200", 2, null],
    ]);
  });

  it("falls back to the GH_APP_* env app with a null appId", () => {
    const { makeAuth } = fakeAuthFactory();
    const apps = createManagedAppsProvider(
      createAgentGitHubAppsRef(),
      {
        GH_APP_ID: "555",
        GH_APP_PRIVATE_KEY: "k",
        GH_APP_INSTALLATION_ID: "7",
      },
      makeAuth,
    )();
    expect(apps.map((a) => [a.appId, a.pinnedId])).toEqual([[null, 7]]);
  });

  it("reuses an unchanged app's auth across calls and rebuilds it on key rotation", () => {
    const ref = createAgentGitHubAppsRef();
    ref.set([app()]);
    const { made, makeAuth } = fakeAuthFactory();
    const provide = createManagedAppsProvider(ref, {}, makeAuth);
    const first = provide()[0].auth;
    expect(provide()[0].auth).toBe(first);
    ref.set([app({ privateKey: "key-two" })]);
    expect(provide()[0].auth).not.toBe(first);
    expect(made).toEqual(["100:key-one", "100:key-two"]);
  });
});
