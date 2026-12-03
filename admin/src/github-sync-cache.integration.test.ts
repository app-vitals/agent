import { describe, expect, it } from "bun:test";
import type { GitHubEnterpriseAppMetadata } from "./github-enterprise-apps.ts";
import {
  accessFor,
  envWith,
  fakePrisma,
  freshCache,
  withLookupSnapshots,
} from "./github-installation.fixtures.ts";
import {
  createGithubInstallationRepos,
  createGithubSync,
} from "./github-installation-wiring.ts";
import type { InstallationReposPort } from "./installation-repos-service.ts";

// Sync preview over the real cache service (fake prisma): complete, partial, stale.

const REPOS = ["acme/a", "acme/b", "acme/c"];
const PUSHABLE = ["acme/a"];
const HOUR = 3_600_000;

const port: InstallationReposPort = {
  listRepos: async () => ({ acme: REPOS }),
  listInstalled: async () => ({
    status: "found",
    orgs: [{ org: "acme", repos: REPOS }],
  }),
  addRepos: async () => {},
  removeRepos: async () => {},
};

// A deployment-wide lookup App exists, so cached rows under the deployment key apply.
const deploymentLookupApp = {
  get: async () =>
    ({ accountId: null }) as unknown as GitHubEnterpriseAppMetadata,
  getPrivateKey: async () => null,
};

function preview(cache: ReturnType<typeof freshCache>, now = new Date()) {
  const { prisma } = fakePrisma(REPOS, cache);
  const svc = createGithubSync({
    prisma,
    appService: deploymentLookupApp,
    access: accessFor([]), // the live resolver must not be consulted
    agentEnv: envWith({ GH_APP_ID: "42" }),
    installationRepos: port,
    now: () => now,
    syncOverrides: {
      lookupRepos: async () => [
        {
          org: "acme",
          completedAt: new Date(now.getTime() - 1000),
          repos: REPOS,
        },
      ],
    },
  });
  return svc.preview("a1");
}

describe("sync preview over the cache", () => {
  it("proposes removals from a complete, fresh org", async () => {
    const now = new Date();
    const r = await preview(freshCache("acme", REPOS, PUSHABLE, now), now);
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.appRemoves).toEqual(["acme/b", "acme/c"]);
    expect(r.plan.skippedOrgs).toEqual([]);
  });

  it("skips a partial org (a repo has no ok row) and says it is incomplete", async () => {
    const now = new Date();
    const cache = freshCache("acme", REPOS, PUSHABLE, now);
    cache.access = (cache.access as { repo: string }[]).filter(
      (r) => r.repo !== "c",
    );
    const r = await preview(cache, now);
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.removedRepos).toEqual([]);
    expect(r.plan.skippedOrgs).toMatchObject([
      { org: "acme", reason: "access data is incomplete" },
    ]);
  });

  it("skips an org whose crawl has not completed", async () => {
    const now = new Date();
    const cache = freshCache("acme", REPOS, PUSHABLE, now);
    (cache.snapshots as { completedAt: Date | null }[])[0]!.completedAt = null;
    const r = await preview(cache, now);
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.removedRepos).toEqual([]);
    expect(r.plan.skippedOrgs[0]?.reason).toBe("access data is incomplete");
  });

  it("skips a stale org and reports when it was checked", async () => {
    const now = new Date();
    const checked = new Date(now.getTime() - 7 * HOUR);
    const r = await preview(freshCache("acme", REPOS, PUSHABLE, checked), now);
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.removedRepos).toEqual([]);
    expect(r.plan.skippedOrgs[0]?.reason).toBe(
      `access data is stale (checked ${checked.toISOString()})`,
    );
    expect(r.warnings.join()).toContain("stale");
  });

  it("an errored access row makes the org incomplete, never 'no access'", async () => {
    const now = new Date();
    const cache = freshCache("acme", REPOS, PUSHABLE, now);
    (cache.access as { repo: string; status: string }[])[1]!.status = "error";
    const r = await preview(cache, now);
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.removedRepos).toEqual([]);
  });
});

describe("installation list access detail", () => {
  it("adds checkedAt, attempts and last error per repo", async () => {
    const now = new Date("2026-11-21T00:00:00.000Z");
    const cache = freshCache("acme", REPOS, PUSHABLE, now);
    Object.assign((cache.access as Record<string, unknown>[])[1] as object, {
      status: "error",
      attempts: 2,
      lastError: "boom",
    });
    const { prisma } = fakePrisma(REPOS, cache);
    const svc = createGithubInstallationRepos({
      prisma,
      appService: deploymentLookupApp,
      access: accessFor([]),
      agentEnv: envWith({ GH_APP_ID: "42" }),
      installationRepos: port,
    });
    const r = await svc.list("a1");
    if (r.status !== "ok") throw new Error(r.status);
    const repos = r.orgs[0]?.repos ?? [];
    expect(repos[0]?.accessCheckedAt).toBe(now.toISOString());
    expect(repos[1]).toMatchObject({
      accessAttempts: 2,
      accessError: "boom",
    });
    expect(repos[1]?.userCanPush).toBeUndefined();
  });
});

// A null-account agent: the lookup App's crawl is filed under the deployment-wide key.
describe("sync preview for a null-account agent over the real lookup read", () => {
  it("is not skipped and proposes the expected adds from a complete, fresh cache", async () => {
    const now = new Date();
    const pushable = ["acme/a", "acme/b"];
    const cache = freshCache("acme", REPOS, pushable, now);
    const { prisma, state } = fakePrisma(REPOS, cache);
    withLookupSnapshots(prisma, [
      {
        accountId: "deployment",
        appRef: "77",
        org: "acme",
        completedAt: new Date(now.getTime() - 1000),
        repos: REPOS.map((fullName) => ({ fullName })),
      },
    ]);
    const svc = createGithubSync({
      prisma,
      appService: {
        get: async () =>
          ({
            accountId: null,
            appId: "77",
            updatedAt: now,
          }) as unknown as GitHubEnterpriseAppMetadata,
        getPrivateKey: async () => "test-key",
      },
      access: accessFor([]), // the live resolver must not be consulted
      agentEnv: envWith({ GH_APP_ID: "42" }),
      // The agent App has only acme/a installed; acme/b is pushable but not added yet.
      installationRepos: {
        listRepos: async () => ({ acme: ["acme/a"] }),
        listInstalled: async () => ({
          status: "found",
          orgs: [{ org: "acme", repos: ["acme/a"] }],
        }),
        addRepos: async () => {},
        removeRepos: async () => {},
      },
      now: () => now,
    });
    const r = await svc.preview("a1");
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.skippedOrgs).toEqual([]);
    expect(r.plan.appAdds).toEqual(["acme/b"]);
    const lookupQueries = state.snapshotQueries.filter(
      (q) => (q as { where: { appKind?: string } }).where.appKind === "lookup",
    );
    expect(lookupQueries).toMatchObject([
      { where: { accountId: { in: ["deployment"] } } },
    ]);
  });
});

// The refresher checks an archived repo only when an agent configured it or it
// is on the installation, so the sync must not require a row for any other
// archived repo, nor treat a missing row as no access.
describe("sync preview with archived repos over the real lookup read", () => {
  it("never adds archived repos, removes an installed one the user cannot push, and still uses the org", async () => {
    const now = new Date();
    // Rows exist for the non-archived repos and the installed archived acme/old
    // (not pushable); acme/frozen is archived and not installed: no row.
    const cache = freshCache(
      "acme",
      ["acme/a", "acme/b", "acme/old"],
      ["acme/a", "acme/b"],
      now,
    );
    const { prisma } = fakePrisma(["acme/a"], cache);
    withLookupSnapshots(prisma, [
      {
        accountId: "deployment",
        appRef: "77",
        org: "acme",
        completedAt: new Date(now.getTime() - 1000),
        repos: [
          { fullName: "acme/a" },
          { fullName: "acme/b" },
          { fullName: "acme/old", archived: true },
          { fullName: "acme/frozen", archived: true },
        ],
      },
    ]);
    const svc = createGithubSync({
      prisma,
      appService: {
        get: async () =>
          ({
            accountId: null,
            appId: "77",
            updatedAt: now,
          }) as unknown as GitHubEnterpriseAppMetadata,
        getPrivateKey: async () => "test-key",
      },
      access: accessFor([]), // the live resolver must not be consulted
      agentEnv: envWith({ GH_APP_ID: "42" }),
      // acme/old is archived and already on the installation.
      installationRepos: {
        listRepos: async () => ({ acme: ["acme/a", "acme/old"] }),
        listInstalled: async () => ({
          status: "found",
          orgs: [{ org: "acme", repos: ["acme/a", "acme/old"] }],
        }),
        addRepos: async () => {},
        removeRepos: async () => {},
      },
      now: () => now,
    });
    const r = await svc.preview("a1");
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.skippedOrgs).toEqual([]);
    expect(r.plan.appAdds).toEqual(["acme/b"]);
    expect(r.plan.appRemoves).toEqual(["acme/old"]);
    expect(r.plan.removedRepos).toEqual(["acme/old"]);
  });
});
