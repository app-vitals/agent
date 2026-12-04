import { describe, expect, it } from "bun:test";
import { GithubSyncService } from "./github-sync.ts";
import type { InstallationAgentRecord } from "./installation-ports.ts";
import type { UserRepoAccessResult } from "./user-repo-access-resolver.ts";

const orgAccess = (org: string, repos: Record<string, boolean>) => ({
  org,
  status: "ok" as const,
  unresolved: 0,
  repos: Object.entries(repos).map(([n, canPush]) => ({
    fullName: `${org}/${n}`,
    level: canPush ? ("write" as const) : ("read" as const),
    canPush,
  })),
});

const ACCESS: UserRepoAccessResult = {
  username: "octo",
  outcome: "ok",
  userVerified: true,
  orgs: [
    orgAccess("alpha", { a: true, b: false, c: true }),
    orgAccess("beta", { x: true, y: false, z: true }),
    orgAccess("gamma", { q: true }),
  ],
  unresolved: 0,
  complete: true,
  checkedAt: "2026-11-11T00:00:00.000Z",
};

type Install = Record<number, { org: string; repos: string[] }[]>;

function harness(installs: Install, apps = [{ appId: 1 }, { appId: 2 }]) {
  const calls: unknown[][] = [];
  const agent: InstallationAgentRecord = {
    id: "ag",
    githubUsername: "octo",
    appId: 1,
    apps,
    repos: [],
  };
  const svc = new GithubSyncService({
    agents: { get: async () => agent, setRepos: async () => {} },
    access: async () => ({ status: "ok", access: ACCESS }),
    installation: {
      listInstalled: async (appId) => {
        const orgs = installs[appId];
        return orgs ? { status: "found", orgs } : { status: "none" };
      },
      addRepos: async (appId, org, repos) => {
        calls.push(["add", appId, org, [...repos]]);
      },
      removeRepos: async (appId, org, repos) => {
        calls.push(["remove", appId, org, [...repos]]);
      },
    },
    audit: { write: async () => "audit-1" },
  });
  return { svc, calls };
}

const lists = (over: object) => ({
  agentId: "ag",
  caller: "root",
  appAdds: [],
  appRemoves: [],
  agentRemoves: [],
  ...over,
});

const MIXED: Install = {
  1: [{ org: "alpha", repos: ["alpha/a", "alpha/b"] }],
  2: [{ org: "beta", repos: ["beta/x", "beta/y"] }],
};

describe("GithubSyncService with several Apps", () => {
  it("previews adds and removes for orgs on different Apps", async () => {
    const r = await harness(MIXED).svc.preview("ag");
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.appAdds).toEqual(["alpha/c", "beta/z"]);
    expect(r.plan.appRemoves).toEqual(["alpha/b", "beta/y"]);
  });

  it("routes each org's changes through the App installed on it", async () => {
    const { svc, calls } = harness(MIXED);
    const r = await svc.apply(
      lists({
        appAdds: ["alpha/c", "beta/z"],
        appRemoves: ["alpha/b", "beta/y"],
      }),
    );
    expect(r.status).toBe("applied");
    expect(calls).toEqual([
      ["add", 1, "alpha", ["alpha/c"]],
      ["add", 2, "beta", ["beta/z"]],
      ["remove", 1, "alpha", ["alpha/b"]],
      ["remove", 2, "beta", ["beta/y"]],
    ]);
  });

  it("uses the lowest-priority App when two are installed on one org", async () => {
    const { svc, calls } = harness({
      1: [{ org: "alpha", repos: ["alpha/a"] }],
      2: [{ org: "alpha", repos: ["alpha/a", "alpha/b"] }],
    });
    await svc.apply(lists({ appAdds: ["alpha/c"] }));
    expect(calls).toEqual([["add", 1, "alpha", ["alpha/c"]]]);
  });

  it("reports an org with no installation instead of routing it", async () => {
    const { svc, calls } = harness(MIXED);
    const r = await svc.apply(lists({ appAdds: ["gamma/q"] }));
    expect(r.status).toBe("noop");
    if (r.status !== "noop") return;
    expect(r.plan.notApplied).toEqual([
      expect.objectContaining({ repo: "gamma/q" }),
    ]);
    expect(calls).toEqual([]);
  });

  it("still caps unconfirmed removals across Apps", async () => {
    const many = (org: string) =>
      Array.from({ length: 6 }, (_, i) => `${org}/r${i}`);
    const access: UserRepoAccessResult = {
      ...ACCESS,
      orgs: [
        orgAccess(
          "alpha",
          Object.fromEntries(many("alpha").map((r) => [r.slice(6), false])),
        ),
        orgAccess(
          "beta",
          Object.fromEntries(many("beta").map((r) => [r.slice(5), false])),
        ),
      ],
    };
    const { svc } = harness({
      1: [{ org: "alpha", repos: many("alpha") }],
      2: [{ org: "beta", repos: many("beta") }],
    });
    // Reuse the harness service with a different access answer.
    const capped = new GithubSyncService({
      ...(
        svc as unknown as {
          deps: ConstructorParameters<typeof GithubSyncService>[0];
        }
      ).deps,
      access: async () => ({ status: "ok", access }),
    });
    const input = lists({ appRemoves: [...many("alpha"), ...many("beta")] });
    expect((await capped.apply(input)).status).toBe("removal_cap");
    expect(
      (await capped.apply({ ...input, confirmRemovals: true })).status,
    ).toBe("applied");
  });
});
