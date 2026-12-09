/**
 * admin/src/github-agent-installation-crawler.integration.test.ts
 * The agent-installation crawl end to end through the installer client that
 * backs the installation port (lazyInstallerClient -> GithubEnterpriseClient),
 * replaying hand-authored cassettes (fixtures/github-agent-installation-cassette.json;
 * nothing recorded live) through an INJECTED fetchFn (no global fetch
 * override, no mock.module()). The repo list pages are generated here; the
 * cassette carries routes, headers and status codes. Persistence is an
 * in-memory CrawlStore, except the per-app suite at the end, which crawls an
 * agent's table-backed Apps into the real repo cache (DATABASE_URL_ADMIN_TEST;
 * skips without it).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  crawlAgentInstallation,
  crawlAgentInstallations,
} from "./github-agent-installation-crawler.ts";
import { lazyInstallerClient } from "./github-installation-wiring.ts";
import {
  type CachedRepoInput,
  GitHubRepoCacheService,
  type SnapshotKey,
  type SnapshotProgress,
} from "./github-repo-cache.ts";
import type { CrawlSnapshot, CrawlStore } from "./github-repo-crawler.ts";
import { PrismaInstallationAgents } from "./installation-ports.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

interface CassetteEntry {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

const cassette: Record<string, CassetteEntry> = JSON.parse(
  readFileSync(
    new URL(
      "./fixtures/github-agent-installation-cassette.json",
      import.meta.url,
    ).pathname,
    "utf-8",
  ),
);

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const NOW = new Date("2026-11-20T12:00:00Z");
const clock = { now: () => new Date(NOW) };
const ENT = "/enterprises/acme-ent";
const REPOS_501 = `${ENT}/apps/organizations/acme-eng/installations/501/repositories`;
/** The other App's installation on acme-eng (app 111, "other-app"). */
const REPOS_900 = `${ENT}/apps/organizations/acme-eng/installations/900/repositories`;

class MemoryStore implements CrawlStore {
  snap: CrawlSnapshot | null = null;
  key: SnapshotKey | null = null;
  rows = new Map<number, { fullName: string; seenAt: Date }>();
  async getSnapshot(_k: SnapshotKey) {
    return this.snap ? { ...this.snap } : null;
  }
  async upsertSnapshot(k: SnapshotKey, p: SnapshotProgress = {}) {
    this.key = k;
    const next = {
      ...(this.snap ?? {
        id: "s1",
        crawlPage: 0,
        crawlStartedAt: null,
        completedAt: null,
        totalCount: null,
        lastError: null,
        attempts: 0,
        nextAttemptAt: null,
        rateLimitResetAt: null,
        lastTickAt: null,
      }),
    } as Record<string, unknown>;
    for (const [f, v] of Object.entries(p)) if (v !== undefined) next[f] = v;
    this.snap = next as unknown as CrawlSnapshot;
    return { ...this.snap };
  }
  async upsertRepos(_id: string, repos: CachedRepoInput[], seenAt: Date) {
    for (const r of repos) {
      this.rows.set(Number(r.githubId), { fullName: r.fullName, seenAt });
    }
    return repos.length;
  }
  async countReposSeenSince(_id: string, since: Date) {
    return [...this.rows.values()].filter((r) => r.seenAt >= since).length;
  }
  async sweepGeneration(_id: string) {
    const since = this.snap?.crawlStartedAt;
    let n = 0;
    for (const [id, r] of this.rows) {
      if (since && r.seenAt < since) {
        this.rows.delete(id);
        n++;
      }
    }
    return n;
  }
}

/** `total` repos served in full pages of 100 with GitHub-style Link headers. */
function repoPage(total: number, page: number, idBase = 0): CassetteEntry {
  const start = (page - 1) * 100 + idBase;
  const n = Math.max(0, Math.min(100, total - (start - idBase)));
  const hasNext = start - idBase + 100 < total;
  return {
    status: 200,
    ...(hasNext
      ? {
          headers: {
            link: `<https://ghe.test/x?page=${page + 1}>; rel="next"`,
          },
        }
      : {}),
    body: Array.from({ length: n }, (_, i) => ({
      id: start + i + 1,
      name: `r${start + i + 1}`,
      full_name: `acme-eng/r${start + i + 1}`,
      archived: (start + i + 1) % 50 === 0,
    })),
  };
}

function setup(opts: {
  installs: string;
  total?: number;
  /** Repos on the other App's installation 900 (ids from 10001). */
  total900?: number;
  repoOverride?: (page: number) => CassetteEntry | undefined;
}) {
  const paths: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(input.toString());
    const method = init?.method ?? "GET";
    paths.push(`${method} ${u.pathname}${u.search}`);
    let entry: CassetteEntry | undefined;
    if (u.pathname === `${ENT}/installation`)
      entry = cassette.enterprise_installation;
    else if (u.pathname === "/app/installations/4242/access_tokens")
      entry = cassette.installer_token;
    else if (
      u.pathname === `${ENT}/apps/organizations/acme-eng/installations` ||
      u.pathname === `${ENT}/apps/organizations/beta-eng/installations`
    )
      entry = cassette[opts.installs];
    else if (u.pathname === REPOS_501) {
      const page = Number(u.searchParams.get("page"));
      entry = opts.repoOverride?.(page) ?? repoPage(opts.total ?? 0, page);
    } else if (u.pathname === REPOS_900) {
      const page = Number(u.searchParams.get("page"));
      entry = repoPage(opts.total900 ?? 0, page, 10_000);
    }
    if (!entry) throw new Error(`no route for ${method} ${u.pathname}`);
    return new Response(JSON.stringify(entry.body), {
      status: entry.status,
      headers: { "Content-Type": "application/json", ...(entry.headers ?? {}) },
    });
  }) as typeof fetch;
  const client = lazyInstallerClient({
    appService: {
      get: async () =>
        ({ appId: "12345", enterpriseSlug: "acme-ent" }) as never,
      getPrivateKey: async () => privateKey,
    },
    fetchFn,
    apiBase: "https://ghe.test",
    now: () => NOW,
  });
  return { client, paths, store: new MemoryStore() };
}

const agent = {
  accountId: "acc",
  appId: 777,
  clientId: "Iv1.agentapp0001",
  slug: "doc-agent",
};

describe("crawlAgentInstallation through the installer client (integration)", () => {
  it("crawls a multi-page installation to a complete snapshot", async () => {
    const { client, store, paths } = setup({
      installs: "org_installations_agent",
      total: 230,
    });
    const res = await crawlAgentInstallation({
      agent,
      org: "acme-eng",
      client,
      store,
      clock,
    });
    expect(res).toMatchObject({ outcome: "complete", pagesFetched: 3 });
    expect(store.rows.size).toBe(230);
    expect(store.snap).toMatchObject({ totalCount: 230, lastError: null });
    expect(store.snap?.completedAt).toEqual(NOW);
    expect(store.key).toEqual({
      accountId: "acc",
      appKind: "agent",
      appRef: "777",
      org: "acme-eng",
    });
    expect(paths.filter((p) => p.includes("/repositories"))).toEqual([
      `GET ${REPOS_501}?per_page=100&page=1`,
      `GET ${REPOS_501}?per_page=100&page=2`,
      `GET ${REPOS_501}?per_page=100&page=3`,
    ]);
  });

  it("handles an exact multiple of the page size (last page full, no next)", async () => {
    const { client, store } = setup({
      installs: "org_installations_agent",
      total: 200,
    });
    const res = await crawlAgentInstallation({
      agent,
      org: "acme-eng",
      client,
      store,
      clock,
    });
    expect(res.outcome).toBe("complete");
    expect(store.rows.size).toBe(200);
  });

  it("records an org without the agent App as not installed, sweeping stale rows", async () => {
    const { client, store, paths } = setup({
      installs: "org_installations_no_agent",
    });
    store.rows.set(1, { fullName: "beta-eng/old", seenAt: new Date(0) });
    const res = await crawlAgentInstallation({
      agent,
      org: "beta-eng",
      client,
      store,
      clock,
    });
    expect(res).toEqual({
      outcome: "not_installed",
      pagesFetched: 0,
      swept: 1,
    });
    expect(store.snap?.lastError).toBeNull();
    expect(store.snap?.completedAt).toEqual(NOW);
    expect(paths.some((p) => p.includes("/repositories"))).toBe(false);
  });

  it("never crawls an agent without a GitHub App", async () => {
    const { client, store, paths } = setup({
      installs: "org_installations_agent",
    });
    const res = await crawlAgentInstallation({
      agent: { accountId: "acc" },
      org: "acme-eng",
      client,
      store,
      clock,
    });
    expect(res.outcome).toBe("skipped_no_app_id");
    expect(paths).toEqual([]);
    expect(store.snap).toBeNull();
  });

  it("never crawls an agent without an account, and files nothing under a deployment key", async () => {
    const { client, store, paths } = setup({
      installs: "org_installations_agent",
    });
    const res = await crawlAgentInstallation({
      agent: { accountId: null, appId: 777, clientId: "Iv1.agentapp0001" },
      org: "acme-eng",
      client,
      store,
      clock,
    });
    expect(res).toEqual({ outcome: "skipped_no_account", pagesFetched: 0 });
    expect(paths).toEqual([]);
    expect(store.key).toBeNull();
    expect(store.snap).toBeNull();
  });

  it("ends the run on a 429 with the retry-after reset recorded", async () => {
    const { client, store } = setup({
      installs: "org_installations_agent",
      total: 230,
      repoOverride: (page) =>
        page === 2 ? cassette.repos_rate_limited : undefined,
    });
    const res = await crawlAgentInstallation({
      agent,
      org: "acme-eng",
      client,
      store,
      clock,
    });
    expect(res.outcome).toBe("rate_limited");
    expect(res.pagesFetched).toBe(1);
    expect(store.snap?.rateLimitResetAt).toEqual(
      new Date(NOW.getTime() + 30_000),
    );
    expect(store.snap?.attempts).toBe(0);
    expect(store.snap?.completedAt).toBeNull();
  });
});

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip(
  "crawlAgentInstallations: every agent App into the real repo cache (integration)",
  () => {
    let prisma: PrismaClient;
    let cache: GitHubRepoCacheService;
    const agentIds: string[] = [];
    const accountIds: string[] = [];
    const noEnv = { getConfigBundle: async () => ({ env: {} }) } as never;

    beforeEach(async () => {
      prisma = createAdminPrismaClient(TEST_DB as string);
      await prisma.gitHubRepoAccess.deleteMany();
      await prisma.gitHubCachedRepo.deleteMany();
      await prisma.gitHubRepoSnapshot.deleteMany();
      cache = new GitHubRepoCacheService(prisma, clock);
    });

    afterEach(async () => {
      await prisma.gitHubCachedRepo.deleteMany();
      await prisma.gitHubRepoSnapshot.deleteMany();
      if (agentIds.length > 0) {
        await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
        agentIds.length = 0;
      }
      if (accountIds.length > 0) {
        await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
        accountIds.length = 0;
      }
      await prisma.$disconnect();
    });

    /** An agent of its own account whose AgentGitHubApp rows are the given apps (priority = index). */
    async function agentWithApps(
      apps: { appId: string; slug?: string; clientId?: string }[],
    ) {
      const account = await prisma.account.create({
        data: { name: `crawl-acct-${accountIds.length}` },
      });
      accountIds.push(account.id);
      const agent = await prisma.agent.create({
        data: {
          name: `per-app-${agentIds.length}`,
          repos: [],
          accountId: account.id,
        },
      });
      agentIds.push(agent.id);
      for (const [priority, app] of apps.entries()) {
        await prisma.agentGitHubApp.create({
          data: {
            agentId: agent.id,
            appId: app.appId,
            slug: app.slug ?? null,
            clientId: app.clientId ?? null,
            privateKeyEncrypted: "ciphertext",
            priority,
          },
        });
      }
      const rec = await new PrismaInstallationAgents(prisma).get(agent.id);
      if (!rec) throw new Error("agent not found");
      return rec;
    }

    const snapshots = (
      accountId: string | null | undefined,
      appRef: string,
    ) => {
      if (!accountId) throw new Error("agent has no account");
      return cache.listAgentSnapshots(accountId, appRef);
    };

    it("records each App's installation, repos and repository selection in its own snapshot", async () => {
      const agent = await agentWithApps([
        { appId: "777", clientId: "Iv1.agentapp0001", slug: "doc-agent" },
        { appId: "111", slug: "other-app" },
        { appId: "333", slug: "absent-app" },
      ]);
      const { client } = setup({
        installs: "org_installations_agent",
        total: 3,
        total900: 2,
      });
      const results = await crawlAgentInstallations({
        agent,
        org: "acme-eng",
        client,
        store: cache,
        clock,
      });
      expect(results.map((r) => [r.appId, r.result.outcome])).toEqual([
        [777, "complete"],
        [111, "complete"],
        [333, "not_installed"],
      ]);

      const [first] = await snapshots(agent.accountId, "777");
      expect(first).toMatchObject({
        org: "acme-eng",
        repositorySelection: "selected",
        totalCount: 3,
        lastError: null,
      });
      expect(first?.repos).toHaveLength(3);

      const [second] = await snapshots(agent.accountId, "111");
      expect(second).toMatchObject({
        org: "acme-eng",
        repositorySelection: "all",
        totalCount: 2,
      });
      expect(second?.repos.map((r) => r.fullName).sort()).toEqual([
        "acme-eng/r10001",
        "acme-eng/r10002",
      ]);

      const [absent] = await snapshots(agent.accountId, "333");
      expect(
        await prisma.gitHubRepoSnapshot.count({
          where: { accountId: "deployment" },
        }),
      ).toBe(0);
      expect(absent).toMatchObject({
        repositorySelection: null,
        totalCount: 0,
        repos: [],
      });
      expect(absent?.completedAt).toEqual(NOW);
    });

    it("an agent with one App writes the same cache rows as the single-App crawl", async () => {
      const agent = await agentWithApps([
        { appId: "777", clientId: "Iv1.agentapp0001", slug: "doc-agent" },
      ]);
      const shape = async () =>
        (await snapshots(agent.accountId, "777")).map((s) => ({
          org: s.org,
          completedAt: s.completedAt,
          totalCount: s.totalCount,
          repositorySelection: s.repositorySelection,
          repos: s.repos.map((r) => r.fullName).sort(),
        }));

      await crawlAgentInstallations({
        agent,
        org: "acme-eng",
        client: setup({ installs: "org_installations_agent", total: 3 }).client,
        store: cache,
        clock,
      });
      const viaApps = await shape();

      await prisma.gitHubCachedRepo.deleteMany();
      await prisma.gitHubRepoSnapshot.deleteMany();
      await crawlAgentInstallation({
        agent: {
          accountId: agent.accountId,
          appId: 777,
          clientId: "Iv1.agentapp0001",
          slug: "doc-agent",
        },
        org: "acme-eng",
        client: setup({ installs: "org_installations_agent", total: 3 }).client,
        store: cache,
        clock,
      });
      expect(viaApps).toEqual(await shape());
      expect(viaApps).toHaveLength(1);
    });
  },
);
