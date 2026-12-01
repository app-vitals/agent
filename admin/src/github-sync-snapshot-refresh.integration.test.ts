/**
 * admin/src/github-sync-snapshot-refresh.integration.test.ts
 * Real-database test: after Sync apply, the cached agent-App snapshot (what the
 * admin UI lists) for the changed org matches the installation right away,
 * using the same targeted crawl the wiring runs (crawlAgentInstallation).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  type AgentInstallationClient,
  crawlAgentInstallation,
  DEPLOYMENT_WIDE_ACCOUNT_KEY,
} from "./github-agent-installation-crawler.ts";
import { GitHubRepoCacheService } from "./github-repo-cache.ts";
import { GithubSyncService, type GithubSyncDeps } from "./github-sync.ts";
import type { InstallationReposPort } from "./installation-repos-service.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const T0 = new Date("2026-11-25T12:00:00Z");
// Advances 1s per read so a later crawl starts after the earlier one's rows.
let tick = 0;
const clock = { now: () => new Date(T0.getTime() + tick++ * 1000) };
const APP_ID = 4243;

describeOrSkip("Sync apply refreshes the agent snapshot (integration)", () => {
  let prisma: PrismaClient;
  let cache: GitHubRepoCacheService;
  let live: string[];

  const clean = async () => {
    await prisma.gitHubRepoAccess.deleteMany();
    await prisma.gitHubCachedRepo.deleteMany();
    await prisma.gitHubRepoSnapshot.deleteMany();
  };
  const installer = (): AgentInstallationClient => ({
    async listOrgInstallations() {
      return [{ id: 900, appId: APP_ID, repositorySelection: "selected" }];
    },
    async listInstallationRepositoriesPage() {
      return {
        repos: live.map((fullName, i) => ({ id: i + 1, fullName })),
        hasNext: false,
        perPage: 10,
      };
    },
  });
  const crawl = () =>
    crawlAgentInstallation({
      agent: { accountId: null, appId: APP_ID },
      org: "acme",
      client: installer(),
      store: cache,
      clock,
    });
  const listed = async () =>
    (
      await cache.listAgentSnapshots(
        DEPLOYMENT_WIDE_ACCOUNT_KEY,
        String(APP_ID),
      )
    )[0]?.repos
      .map((r) => r.fullName)
      .sort();

  function service(withRefresh: boolean) {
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
          githubUsername: "octo",
          appId: APP_ID,
          repos: [] as string[],
        }),
        setRepos: async () => {},
      },
      access: async () => {
        throw new Error("live resolver must not be used");
      },
      cache,
      lookupRepos: async () => [
        {
          org: "acme",
          completedAt: new Date(T0.getTime() - 1000),
          repos: ["acme/a", "acme/b", "acme/c"],
        },
      ],
      now: () => T0,
      verifyPush: async (_u: string, repo: string) => repo === "acme/a",
      installation: port,
      audit: { write: async () => "audit-1" },
      ...(withRefresh
        ? { refreshAgentSnapshot: async () => void (await crawl()) }
        : {}),
    };
    return new GithubSyncService(deps as unknown as GithubSyncDeps);
  }

  const lists = {
    agentId: "ag",
    caller: "root",
    appAdds: [] as string[],
    appRemoves: ["acme/b", "acme/c"],
    agentRemoves: [] as string[],
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    tick = 0;
    cache = new GitHubRepoCacheService(prisma, clock);
    await clean();
    live = ["acme/a", "acme/b", "acme/c"];
    await crawl();
    // Access rows so the plan can propose removals (a pushable, b/c not).
    for (const repo of ["a", "b", "c"]) {
      await cache.upsertAccess({
        accountId: DEPLOYMENT_WIDE_ACCOUNT_KEY,
        org: "acme",
        repo,
        username: "octo",
        canPush: repo === "a",
        level: repo === "a" ? "write" : "read",
        status: "ok",
      });
    }
    const snap = (
      await cache.listAgentSnapshots(
        DEPLOYMENT_WIDE_ACCOUNT_KEY,
        String(APP_ID),
      )
    )[0];
    expect(snap?.repos).toHaveLength(3);
  });
  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it("the snapshot lists the removed repos' absence right after apply", async () => {
    const r = await service(true).apply(lists);
    expect(r.status).toBe("applied");
    expect(live).toEqual(["acme/a"]);
    expect(await listed()).toEqual(["acme/a"]);
  });

  it("without the refresh the snapshot stays stale (the bug)", async () => {
    await service(false).apply(lists);
    expect(await listed()).toEqual(["acme/a", "acme/b", "acme/c"]);
  });
});
