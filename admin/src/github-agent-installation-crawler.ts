/**
 * admin/src/github-agent-installation-crawler.ts
 * Crawl each agent App's own installation repos into the repo cache (GLC-1.5).
 *
 * A PageSource over the installer client's single-page installation listing,
 * fed through the same resumable engine (crawlRepos) and completeness check as
 * the lookup crawl, under appKind "agent" and appRef = the App's id. An agent
 * with several Apps is crawled once per App (crawlAgentInstallations), each
 * into its own snapshot with its own repository selection.
 * Scheduling lives in github-repo-refresher.ts (GLC-1.4).
 */

import type { Clock } from "./clock.ts";
import type { SnapshotKey } from "./github-repo-cache.ts";
import {
  type CrawlResult,
  type CrawlStore,
  crawlRepos,
  type PageSource,
  type RepoPage,
} from "./github-repo-crawler.ts";
import {
  type AppIdentity,
  AppNotInstalledError,
  agentApps,
  type InstallationAgentRecord,
  type InstallationRepoClient,
  matchInstallation,
} from "./installation-ports.ts";
import { identityOf } from "./installation-repos-service.ts";

/**
 * SnapshotKey.accountId for an agent with no account (the deployment-wide
 * installer/App pair). The cache requires a non-empty accountId.
 */
export const DEPLOYMENT_WIDE_ACCOUNT_KEY: string = "deployment";

/**
 * The SnapshotKey.accountId values a lookup reads for an agent: its own
 * account (when it has one) plus DEPLOYMENT_WIDE_ACCOUNT_KEY, where the
 * crawler files deployment-wide App snapshots. A null/empty account reads only
 * the deployment key. Note: a real account literally named "deployment" would
 * collide with this fallback key; that is known and deliberately not fixed.
 */
export function lookupAccountKeys(accountId?: string | null): string[] {
  return accountId
    ? [accountId, DEPLOYMENT_WIDE_ACCOUNT_KEY]
    : [DEPLOYMENT_WIDE_ACCOUNT_KEY];
}

export interface LookupKeysForAppOptions {
  accountId?: string | null;
}

/**
 * lookupAccountKeys for an agent whose lookup App resolved to `app`. The
 * deployment key holds snapshots of the deployment-wide App only, so it is
 * left out when the agent uses its own account's App and no deployment-wide
 * lookup App exists any more (a removed App's cache must not leak to accounts).
 * `hasDeploymentApp` is asked only in that case.
 */
export async function lookupKeysForApp(
  app: LookupKeysForAppOptions,
  accountId: string | null | undefined,
  hasDeploymentApp: () => Promise<boolean>,
): Promise<string[]> {
  if (app.accountId && !(await hasDeploymentApp())) return [app.accountId];
  return lookupAccountKeys(accountId);
}

export interface GetAccessRowsAcrossKeysQuery {
  accountId?: string | null;
  org: string;
  username: string;
  repos: string[];
}

export interface GetAccessRowsAcrossKeysStore<R> {
  getAccessRows(query: {
    accountId: string;
    org: string;
    username: string;
    repos: string[];
  }): Promise<R[]>;
}

/**
 * Reads per-user access rows under every key in lookupAccountKeys(accountId)
 * and merges them. The writer files rows under the resolved lookup App's scope
 * key, which is DEPLOYMENT_WIDE_ACCOUNT_KEY when an account's agent falls back
 * to a deployment-wide lookup App, so a single-key read under the agent's own
 * account finds nothing. For the same repo the agent's own account row wins
 * over the deployment row. Read-side only; the store keeps its single-key shape.
 */
export async function getAccessRowsAcrossKeys<R extends { repo: string }>(
  store: GetAccessRowsAcrossKeysStore<R>,
  query: GetAccessRowsAcrossKeysQuery,
): Promise<R[]> {
  const merged = new Map<string, R>();
  for (const accountId of lookupAccountKeys(query.accountId)) {
    const rows = await store.getAccessRows({
      accountId,
      org: query.org,
      username: query.username,
      repos: query.repos,
    });
    for (const row of rows) {
      if (!merged.has(row.repo)) merged.set(row.repo, row);
    }
  }
  return [...merged.values()];
}

/** The slice of the installer client the crawl needs. */
export interface AgentInstallationClient {
  listOrgInstallations: InstallationRepoClient["listOrgInstallations"];
  listInstallationRepositoriesPage: NonNullable<
    InstallationRepoClient["listInstallationRepositoriesPage"]
  >;
}

export interface AgentInstallationPageSource extends PageSource {
  /** The agent App's installation id on the org; throws AppNotInstalledError. Cached. */
  resolveInstallationId(): Promise<number>;
  /** The installation's repository selection ('all' | 'selected'); null if unknown. Resolves like resolveInstallationId. */
  resolveRepositorySelection?(): Promise<"all" | "selected" | null>;
}

export interface AgentInstallationSourceOptions {
  client: AgentInstallationClient;
  org: string;
  appId: number;
  identity?: AppIdentity;
}

/**
 * PageSource over the agent App's installation repositories on `org`. The
 * installation id is resolved lazily, once per source.
 *
 * The enterprise endpoint returns a bare array without total_count, so
 * totalCount is (page - 1) * perPage + repos.length: exact on the last page
 * because every earlier page is full. If rows duplicated or shifted between
 * pages, the engine sees fewer distinct rows than this total and marks the
 * crawl incomplete.
 */
export function agentInstallationPageSource(
  opts: AgentInstallationSourceOptions,
): AgentInstallationPageSource {
  const { client, org, appId, identity } = opts;
  let installation:
    | Promise<{ id: number; selection: "all" | "selected" | null }>
    | undefined;
  const resolveInstallation = () => {
    installation ??= client
      .listOrgInstallations(org, identity?.accountId)
      .then((installs) => {
        const found = matchInstallation(installs, appId, identity);
        if (!found) throw new AppNotInstalledError(appId, org);
        const sel = found.repositorySelection;
        return {
          id: found.id,
          // "none" or an absent value is unknown, never "all".
          selection: sel === "all" || sel === "selected" ? sel : null,
        };
      });
    // Do not cache a failure: a later page or run may succeed.
    installation.catch(() => {
      installation = undefined;
    });
    return installation;
  };
  const resolveInstallationId = async (): Promise<number> =>
    (await resolveInstallation()).id;
  return {
    resolveInstallationId,
    resolveRepositorySelection: async () =>
      (await resolveInstallation()).selection,
    async fetchPage(page: number): Promise<RepoPage> {
      const id = await resolveInstallationId();
      const res = await client.listInstallationRepositoriesPage(
        org,
        id,
        page,
        identity?.accountId,
      );
      return {
        repos: res.repos.map((r) => ({
          githubId: r.id,
          fullName: r.fullName,
          archived: r.archived,
        })),
        totalCount: (page - 1) * res.perPage + res.repos.length,
        hasNext: res.hasNext,
      };
    },
  };
}

export type AgentInstallationCrawlResult =
  | CrawlResult
  /** The agent App has no installation on the org; recorded as an empty, complete snapshot. */
  | { outcome: "not_installed"; pagesFetched: 0; swept: number }
  /** The agent has no GitHub App; nothing was read or written. */
  | { outcome: "skipped_no_app_id"; pagesFetched: 0 };

export interface CrawlAgentInstallationOptions {
  agent: Pick<
    InstallationAgentRecord,
    "accountId" | "appId" | "clientId" | "slug"
  >;
  org: string;
  client: AgentInstallationClient;
  store: CrawlStore;
  clock: Clock;
  maxPages?: number;
  backoffMs?: (attempts: number) => number;
  /** Passed to the engine: checked before every page after the first. */
  shouldStop?: () => boolean;
}

/** Crawl one agent App's installation repos on one org into the cache. */
export async function crawlAgentInstallation(
  opts: CrawlAgentInstallationOptions,
): Promise<AgentInstallationCrawlResult> {
  const { agent, org, client, store, clock } = opts;
  if (agent.appId === undefined) {
    return { outcome: "skipped_no_app_id", pagesFetched: 0 };
  }
  const key: SnapshotKey = {
    accountId: agent.accountId || DEPLOYMENT_WIDE_ACCOUNT_KEY,
    appKind: "agent",
    appRef: String(agent.appId),
    org,
  };
  const source = agentInstallationPageSource({
    client,
    org,
    appId: agent.appId,
    identity: identityOf(agent),
  });
  let selection: "all" | "selected" | null;
  try {
    selection = (await source.resolveRepositorySelection?.()) ?? null;
    if (!source.resolveRepositorySelection)
      await source.resolveInstallationId();
  } catch (err) {
    if (!(err instanceof AppNotInstalledError)) {
      // Let the engine record GitHub failures and rate limits on the snapshot.
      return crawlRepos({ ...engineOpts(), key, source });
    }
    // Not installed: an empty, complete snapshot (stale rows swept), no error.
    const now = clock.now();
    const snap = await store.upsertSnapshot(key, {
      crawlStartedAt: now,
      crawlPage: 0,
      completedAt: now,
      totalCount: 0,
      lastError: null,
      attempts: 0,
      nextAttemptAt: null,
      rateLimitResetAt: null,
      lastTickAt: now,
      repositorySelection: null,
    });
    const swept = await store.sweepGeneration(snap.id);
    return { outcome: "not_installed", pagesFetched: 0, swept };
  }
  // Record the selection on every crawl; null clears a stale value. A GitHub
  // failure above returns early and leaves the previous value untouched.
  await store.upsertSnapshot(key, { repositorySelection: selection });
  return crawlRepos({ ...engineOpts(), key, source });

  function engineOpts() {
    return {
      store,
      clock,
      ...(opts.maxPages === undefined ? {} : { maxPages: opts.maxPages }),
      ...(opts.backoffMs === undefined ? {} : { backoffMs: opts.backoffMs }),
      ...(opts.shouldStop === undefined ? {} : { shouldStop: opts.shouldStop }),
    };
  }
}

export interface CrawlAgentInstallationsOptions {
  org: CrawlAgentInstallationOptions["org"];
  client: CrawlAgentInstallationOptions["client"];
  store: CrawlAgentInstallationOptions["store"];
  clock: CrawlAgentInstallationOptions["clock"];
  maxPages?: CrawlAgentInstallationOptions["maxPages"];
  backoffMs?: CrawlAgentInstallationOptions["backoffMs"];
  shouldStop?: CrawlAgentInstallationOptions["shouldStop"];
  agent: Pick<
    InstallationAgentRecord,
    "accountId" | "appId" | "clientId" | "slug" | "apps"
  >;
}

/** One App's crawl result from crawlAgentInstallations. */
export interface AgentAppCrawlResult {
  appId: number;
  result: AgentInstallationCrawlResult;
}

/**
 * Crawl every App of the agent (agentApps, priority order) on one org, one
 * crawlAgentInstallation per App, so each App's installation and repository
 * selection land in its own snapshot (appRef = that App's id). An agent with
 * no App crawls nothing.
 */
export async function crawlAgentInstallations(
  opts: CrawlAgentInstallationsOptions,
): Promise<AgentAppCrawlResult[]> {
  const { agent, ...rest } = opts;
  const out: AgentAppCrawlResult[] = [];
  for (const app of agentApps(agent)) {
    out.push({
      appId: app.appId,
      result: await crawlAgentInstallation({
        ...rest,
        agent: { accountId: agent.accountId, ...app },
      }),
    });
  }
  return out;
}
