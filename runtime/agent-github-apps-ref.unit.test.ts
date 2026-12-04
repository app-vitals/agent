import { describe, expect, it } from "bun:test";
import {
  type AgentConfigGitHubApp,
  createAgentGitHubAppsRef,
  resolveGitHubAppSources,
} from "./agent-github-apps-ref.ts";

const app = (
  over: Partial<AgentConfigGitHubApp> = {},
): AgentConfigGitHubApp => ({
  id: "row-1",
  appId: "100",
  slug: "sample-app",
  clientId: null,
  installationId: null,
  priority: 1,
  privateKey: "key-one",
  clientSecret: null,
  ...over,
});

describe("createAgentGitHubAppsRef", () => {
  it("is undefined until set, then holds the latest apps", () => {
    const ref = createAgentGitHubAppsRef();
    expect(ref.get()).toBeUndefined();
    ref.set([app()]);
    expect(ref.get()).toEqual([app()]);
    ref.set(undefined);
    expect(ref.get()).toBeUndefined();
  });
});

describe("resolveGitHubAppSources", () => {
  const env = {
    GH_APP_ID: "555",
    GH_APP_PRIVATE_KEY: "line1\\nline2",
    GH_APP_INSTALLATION_ID: "77",
  };

  it("uses the bundle apps in priority order, with their pins", () => {
    const r = resolveGitHubAppSources(
      [
        app({ id: "b", appId: "200", priority: 2, privateKey: "key-two" }),
        app({ id: "a", appId: "100", priority: 1, installationId: "42" }),
      ],
      env,
    );
    expect(r).toEqual([
      {
        appId: "100",
        fromConfig: true,
        priority: 1,
        privateKey: "key-one",
        pinnedId: 42,
      },
      {
        appId: "200",
        fromConfig: true,
        priority: 2,
        privateKey: "key-two",
        pinnedId: null,
      },
    ]);
  });

  it("falls back to GH_APP_* env when apps are absent", () => {
    expect(resolveGitHubAppSources(undefined, env)).toEqual([
      {
        appId: "555",
        fromConfig: false,
        priority: 0,
        privateKey: "line1\nline2",
        pinnedId: 77,
      },
    ]);
  });

  it("falls back to GH_APP_* env when apps are empty", () => {
    expect(resolveGitHubAppSources([], env)).toHaveLength(1);
    expect(resolveGitHubAppSources([], env)[0].fromConfig).toBe(false);
  });

  it("returns nothing with no apps and incomplete env", () => {
    expect(resolveGitHubAppSources([], { GH_APP_ID: "555" })).toEqual([]);
  });

  it("ignores a non-numeric or non-positive pin", () => {
    const r = resolveGitHubAppSources(
      [
        app({ installationId: "abc" }),
        app({ appId: "2", installationId: "0" }),
      ],
      {},
    );
    expect(r.map((s) => s.pinnedId)).toEqual([null, null]);
  });

  it("skips an app with no private key", () => {
    const r = resolveGitHubAppSources(
      [app({ privateKey: "" }), app({ appId: "200" })],
      {},
    );
    expect(r.map((s) => s.appId)).toEqual(["200"]);
  });
});
