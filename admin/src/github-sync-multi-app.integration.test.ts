import { describe, expect, it } from "bun:test";
import { GithubSyncService } from "./github-sync.ts";
import type { InstallationAgentRecord } from "./installation-ports.ts";
import type { InstallationCachePort } from "./installation-repos-service.ts";

// Sync over the cached path with two Apps: each org's snapshot comes from the
// App routed to it, and apply goes through that App's installation.

const NOW = new Date("2026-12-01T00:00:00.000Z");
const ORGS: Record<
  string,
  { repos: string[]; pushable: string[]; app: number }
> = {
  alpha: { repos: ["a", "b"], pushable: ["a"], app: 1 },
  beta: { repos: ["x", "y"], pushable: ["x"], app: 2 },
};

const snapshot = (org: string, selection: "all" | "selected") => ({
  org,
  completedAt: NOW,
  totalCount: ORGS[org]?.repos.length ?? 0,
  lastError: null,
  rateLimitResetAt: null,
  repositorySelection: selection,
  repos: (ORGS[org]?.repos ?? []).map((r) => ({ fullName: `${org}/${r}` })),
});

function setup(selections: Record<number, "all" | "selected"> = {}) {
  const calls: unknown[][] = [];
  const cache: InstallationCachePort = {
    // Every App records a snapshot for every org it was crawled on; only the
    // installed one carries repos.
    listAgentSnapshots: async (_acct, appRef) =>
      Object.entries(ORGS).map(([org, o]) =>
        o.app === Number(appRef)
          ? snapshot(org, selections[o.app] ?? "selected")
          : {
              ...snapshot(org, "selected"),
              repositorySelection: null,
              repos: [],
              totalCount: 0,
            },
      ),
    getAccessRows: async ({ org, repos }) =>
      repos.map((repo) => ({
        repo,
        status: "ok",
        canPush: ORGS[org]?.pushable.includes(repo) ?? false,
        checkedAt: NOW,
      })),
  };
  const agent: InstallationAgentRecord = {
    id: "ag",
    accountId: "acct",
    githubUsername: "octo",
    appId: 1,
    apps: [{ appId: 1 }, { appId: 2 }],
    repos: [],
  };
  const svc = new GithubSyncService({
    agents: { get: async () => agent, setRepos: async () => {} },
    access: async () => ({ status: "unconfigured" }),
    cache,
    lookupRepos: async () =>
      Object.entries(ORGS).map(([org, o]) => ({
        org,
        completedAt: NOW,
        repos: o.repos.map((r) => `${org}/${r}`).concat(`${org}/new`),
      })),
    now: () => NOW,
    installation: {
      listInstalled: async (appId) => {
        const orgs = Object.entries(ORGS)
          .filter(([, o]) => o.app === appId)
          .map(([org, o]) => ({
            org,
            repos: o.repos.map((r) => `${org}/${r}`),
          }));
        return orgs.length ? { status: "found", orgs } : { status: "none" };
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

describe("sync over the cache with two Apps", () => {
  it("plans removals per org from each org's own App snapshot", async () => {
    const r = await setup().svc.preview("ag");
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.appRemoves).toEqual(["alpha/b", "beta/y"]);
    expect(r.plan.skippedOrgs).toEqual([]);
  });

  it("applies each org's removals through its own App", async () => {
    const { svc, calls } = setup();
    const r = await svc.apply({
      agentId: "ag",
      caller: "root",
      appAdds: [],
      appRemoves: ["alpha/b", "beta/y"],
      agentRemoves: [],
    });
    expect(r.status).toBe("applied");
    expect(calls).toEqual([
      ["remove", 1, "alpha", ["alpha/b"]],
      ["remove", 2, "beta", ["beta/y"]],
    ]);
  });

  it("skips only the org whose App is on All repositories", async () => {
    const r = await setup({ 2: "all" }).svc.preview("ag");
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.appRemoves).toEqual(["alpha/b"]);
    expect(r.plan.skippedOrgs.map((s) => s.org)).toEqual(["beta"]);
  });
});
