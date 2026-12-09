/**
 * admin/src/github-sync-snapshot-refresh.unit.test.ts
 * After a Sync apply the cached agent-App snapshot (what the admin UI lists)
 * is refreshed for each org apply changed. Root cause of the "second Sync says
 * up to date" report: the plan reads the LIVE installation (listInstalled), so
 * once apply lands it is already in sync, while the UI list reads the cached
 * snapshot, which stayed stale until the background tick.
 */

import { describe, expect, it } from "bun:test";
import { type GithubSyncDeps, GithubSyncService } from "./github-sync.ts";
import type { InstallationReposPort } from "./installation-repos-service.ts";

const NOW = new Date("2026-11-25T12:00:00.000Z");

function setup(opts: { refreshFails?: boolean; noRefresh?: boolean } = {}) {
  let live = ["acme/a", "acme/b", "acme/c"];
  let snapshot = [...live];
  const refreshed: [number | undefined, string, string | null | undefined][] =
    [];
  const port: InstallationReposPort = {
    listRepos: async () => ({ acme: live }),
    listInstalled: async () => ({
      status: "found",
      orgs: [{ org: "acme", repos: live }],
    }),
    addRepos: async (_a, _o, repos) => {
      live = [...live, ...repos];
    },
    removeRepos: async (_a, _o, repos) => {
      live = live.filter((r) => !repos.includes(r));
    },
  };
  const deps = {
    agents: {
      get: async () => ({
        id: "ag",
        accountId: "acct",
        githubUsername: "octo",
        appId: 7,
        repos: [] as string[],
      }),
      setRepos: async () => {},
    },
    access: async () => {
      throw new Error("live resolver must not be used");
    },
    cache: {
      listAgentSnapshots: async () => [
        {
          org: "acme",
          completedAt: new Date(NOW.getTime() - 1000),
          totalCount: snapshot.length,
          lastError: null,
          rateLimitResetAt: null,
          repositorySelection: "selected" as const,
          repos: snapshot.map((fullName) => ({ fullName })),
        },
      ],
      getAccessRows: async () =>
        ["a", "b", "c"].map((repo) => ({
          repo,
          status: "ok",
          canPush: repo === "a",
          checkedAt: new Date(NOW.getTime() - 1000),
        })),
    },
    lookupRepos: async () => [
      {
        org: "acme",
        completedAt: new Date(NOW.getTime() - 1000),
        repos: ["acme/a", "acme/b", "acme/c"],
      },
    ],
    now: () => NOW,
    verifyPush: async (_u: string, repo: string) => repo === "acme/a",
    installation: port,
    audit: { write: async () => "audit-1" },
    ...(opts.noRefresh
      ? {}
      : {
          refreshAgentSnapshot: async (
            agent: { appId?: number; accountId?: string | null },
            org: string,
          ) => {
            refreshed.push([agent.appId, org, agent.accountId]);
            if (opts.refreshFails) throw new Error("github down");
            snapshot = [...live];
          },
        }),
  };
  const svc = new GithubSyncService(deps as unknown as GithubSyncDeps);
  const snap = async () =>
    (await deps.cache.listAgentSnapshots()).flatMap((s) =>
      s.repos.map((r) => r.fullName),
    );
  return { svc, snap, refreshed, live: () => live };
}

const lists = {
  agentId: "ag",
  caller: "root",
  appAdds: [] as string[],
  appRemoves: ["acme/b", "acme/c"],
  agentRemoves: [] as string[],
};

describe("Sync apply refreshes the agent snapshot", () => {
  it("snapshot reflects the removes right after apply, and a second Sync is a noop", async () => {
    const { svc, snap, live } = setup();
    const r = await svc.apply(lists);
    expect(r.status).toBe("applied");
    expect(live()).toEqual(["acme/a"]);
    // The UI list (snapshot) must match the live installation, not lag it.
    expect(await snap()).toEqual(["acme/a"]);
    const second = await svc.apply(lists);
    expect(second.status).toBe("noop");
  });

  it("refreshes only the changed org, once", async () => {
    const { svc, refreshed } = setup();
    await svc.apply(lists);
    expect(refreshed).toEqual([[7, "acme", "acct"]]);
  });

  it("does not refresh on a noop", async () => {
    const { svc, refreshed } = setup();
    await svc.apply(lists);
    refreshed.length = 0;
    await svc.apply(lists);
    expect(refreshed).toEqual([]);
  });

  it("a failed refresh does not fail the apply result", async () => {
    const { svc, refreshed } = setup({ refreshFails: true });
    const r = await svc.apply(lists);
    expect(refreshed).toHaveLength(1);
    expect(r.status).toBe("applied");
  });

  it("works without the optional dep", async () => {
    const { svc } = setup({ noRefresh: true });
    expect((await svc.apply(lists)).status).toBe("applied");
  });
});
