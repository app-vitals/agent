/**
 * admin/src/reconcile-open-work.integration.test.ts
 * T-019: the OpenWorkPort contract driven through the real GithubSyncService
 * repo-removal reconcile, with the real cache and a real GitHubReconcileAudit
 * row in Postgres. Covers the repo-removal path (preview lists, apply blocks
 * per repo with the lost-access reason) and partial-failure behaviour (a port
 * failure becomes a warning, never an error; a failed apply blocks nothing).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { DEPLOYMENT_WIDE_ACCOUNT_KEY } from "./github-agent-installation-crawler.ts";
import { GitHubRepoCacheService } from "./github-repo-cache.ts";
import { GithubSyncService } from "./github-sync.ts";
import { PrismaInstallationAudit } from "./installation-ports.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { OpenWorkItem, OpenWorkPort } from "./reconcile-open-work.ts";
import { repoLostAccessBlockReason } from "./repo-removal-open-work.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const AGENT_ID = "oow-it-agent";
const ORG = "oow-eng";
const APP_ID = 888;
const KEEP = `${ORG}/keep`;
const GONE_A = `${ORG}/gone-a`;
const GONE_B = `${ORG}/gone-b`;
const ALL = [KEEP, GONE_A, GONE_B];

/** In-memory open-work port that records every call; `failOn` repos reject. */
function recordingPort(failOn: string[] = []) {
  const work: OpenWorkItem[] = ALL.map((repo) => ({
    id: `task-${repo.split("/")[1]}`,
    repo,
  }));
  const blocked: { repos: readonly string[]; reason: string }[] = [];
  const port: OpenWorkPort = {
    listOpenWork: async (_agent, repos) =>
      work.filter((w) => repos.includes(w.repo)),
    blockOpenWork: async (_agent, repos, reason) => {
      if (repos.some((r) => failOn.includes(r))) {
        throw new Error(`store down for ${repos.join(",")}`);
      }
      blocked.push({ repos, reason });
    },
  };
  return { port, blocked };
}

describeOrSkip("reconcile-open-work (integration)", () => {
  let prisma: PrismaClient;
  let cache: GitHubRepoCacheService;
  const checkedAt = new Date(Date.now() - 60_000);

  const clean = async () => {
    await prisma.gitHubReconcileAudit.deleteMany({
      where: { agentId: AGENT_ID },
    });
    await prisma.gitHubRepoAccess.deleteMany({
      where: { accountId: DEPLOYMENT_WIDE_ACCOUNT_KEY, org: ORG },
    });
    await prisma.gitHubCachedRepo.deleteMany();
    await prisma.gitHubRepoSnapshot.deleteMany();
  };

  async function seed() {
    const snap = await cache.upsertSnapshot(
      {
        accountId: DEPLOYMENT_WIDE_ACCOUNT_KEY,
        appKind: "agent" as const,
        appRef: String(APP_ID),
        org: ORG,
      },
      {
        completedAt: checkedAt,
        totalCount: ALL.length,
        repositorySelection: "selected",
        lastError: null,
      },
    );
    await cache.upsertRepos(
      snap.id,
      ALL.map((fullName, i) => ({ githubId: i + 1, fullName })),
      checkedAt,
    );
    for (const full of ALL) {
      const canPush = full === KEEP;
      await prisma.gitHubRepoAccess.create({
        data: {
          accountId: DEPLOYMENT_WIDE_ACCOUNT_KEY,
          org: ORG,
          repo: full.split("/")[1] as string,
          username: "dev",
          canPush,
          level: canPush ? "write" : "read",
          checkedAt,
          status: "ok",
        },
      });
    }
  }

  function service(openWork: OpenWorkPort | undefined, removeFails = false) {
    const calls: string[] = [];
    let repos = [...ALL];
    const svc = new GithubSyncService({
      agents: {
        get: async () => ({
          id: AGENT_ID,
          githubUsername: "dev",
          appId: APP_ID,
          repos,
        }),
        setRepos: async (_id, next) => {
          calls.push("setRepos");
          repos = next;
        },
      },
      access: async () => {
        throw new Error("live resolver must not be used");
      },
      cache,
      lookupRepos: async () => [
        { org: ORG, completedAt: checkedAt, repos: ALL },
      ],
      verifyPush: async (_u, repo) => repo === KEEP,
      installation: {
        listInstalled: async () => ({
          status: "found",
          orgs: [{ org: ORG, repos: ALL }],
        }),
        addRepos: async () => {},
        removeRepos: async () => {
          calls.push("removeRepos");
          if (removeFails) throw new Error("installation PATCH failed");
        },
        setRepositorySelection: async () => {},
      },
      audit: new PrismaInstallationAudit(prisma),
      ...(openWork ? { openWork } : {}),
    });
    return { svc, calls };
  }

  const removeBoth = {
    agentId: AGENT_ID,
    caller: "root",
    appAdds: [],
    appRemoves: [GONE_A, GONE_B],
    agentRemoves: [GONE_A, GONE_B],
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    cache = new GitHubRepoCacheService(prisma);
    await clean();
    await seed();
  });
  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it("preview lists the open work on exactly the repos the reconcile would remove", async () => {
    const { port, blocked } = recordingPort();
    const { svc } = service(port);
    const r = await svc.preview(AGENT_ID);
    if (r.status !== "previewed") throw new Error(r.status);
    expect(r.plan.removedRepos.sort()).toEqual([GONE_A, GONE_B]);
    expect(r.openWork.map((w) => w.repo).sort()).toEqual([GONE_A, GONE_B]);
    expect(r.warnings).toEqual([]);
    expect(blocked).toEqual([]); // preview is read-only
  });

  it("apply blocks each removed repo's work separately with the lost-access reason", async () => {
    const { port, blocked } = recordingPort();
    const { svc, calls } = service(port);
    const r = await svc.apply(removeBoth);
    if (r.status !== "applied") throw new Error(r.status);
    expect(r.warnings).toEqual([]);
    expect(calls).toEqual(["removeRepos", "setRepos"]);
    expect(blocked).toEqual([
      { repos: [GONE_A], reason: repoLostAccessBlockReason(GONE_A) },
      { repos: [GONE_B], reason: repoLostAccessBlockReason(GONE_B) },
    ]);
    const rows = await prisma.gitHubReconcileAudit.findMany({
      where: { agentId: AGENT_ID },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.result).toEqual({ status: "applied" });
  });

  it("a port failure on one repo is a warning; the other repo is still blocked and the apply still succeeds", async () => {
    const { port, blocked } = recordingPort([GONE_A]);
    const { svc } = service(port);
    const r = await svc.apply(removeBoth);
    if (r.status !== "applied") throw new Error(r.status);
    expect(r.warnings).toEqual([
      `open work for ${GONE_A} was not blocked: store down for ${GONE_A}`,
    ]);
    expect(blocked.map((b) => b.repos)).toEqual([[GONE_B]]);
    const rows = await prisma.gitHubReconcileAudit.findMany({
      where: { agentId: AGENT_ID },
    });
    expect(rows[0]?.result).toEqual({ status: "applied" });
  });

  it("a failed apply blocks no work and records the failure in the audit row", async () => {
    const { port, blocked } = recordingPort();
    const { svc, calls } = service(port, true);
    const r = await svc.apply(removeBoth);
    if (r.status !== "failed") throw new Error(r.status);
    expect(r.error).toBe("installation PATCH failed");
    expect(calls).toEqual(["removeRepos"]);
    expect(blocked).toEqual([]);
    const rows = await prisma.gitHubReconcileAudit.findMany({
      where: { agentId: AGENT_ID },
    });
    expect(rows[0]?.result).toEqual({
      status: "failed",
      error: "installation PATCH failed",
    });
  });

  it("without a port the reconcile still applies and reports no open work or warnings", async () => {
    const { svc } = service(undefined);
    const p = await svc.preview(AGENT_ID);
    if (p.status !== "previewed") throw new Error(p.status);
    expect(p.openWork).toEqual([]);
    const r = await svc.apply(removeBoth);
    if (r.status !== "applied") throw new Error(r.status);
    expect(r.warnings).toEqual([]);
  });
});
