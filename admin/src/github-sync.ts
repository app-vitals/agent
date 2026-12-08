/**
 * admin/src/github-sync.ts
 * GitHub Sync (IRM-3.1): one preview and one apply, per agent with a bound
 * GitHub username, that bring the agent App's installation and the agent's
 * own repos in line with what the bound user can push to.
 *
 * Preview computes three lists plus the open work the removals would block:
 *   1. APP adds: repos the user can push to, in orgs the agent App is
 *      installed on, that are not on the installation (no cap);
 *   2. APP removes: installation repos the user can no longer push to;
 *   3. AGENT removes: configured agent repos the user can no longer push to.
 * The agent's repos are only ever removed from, never added to.
 *
 * Apply takes the exact lists the admin confirmed and re-checks each against
 * the user's current access. The safety rules are the shared access rules
 * (accessSkipReason / orgSkipReason): unknown is never none, so an org whose
 * listing is missing, partial or failed, or whose lookup App is not installed
 * or selected-only, is skipped and reported (adds included); an unbound,
 * not-found or unverified user skips the whole call. More than
 * MAX_UNCONFIRMED_REMOVALS removals need confirmRemovals.
 *
 * An org whose agent installation is on "All repositories" (read from the
 * crawl cache; unknown is never "all") cannot take add/remove calls, and
 * switching it in-app fails on large orgs (GitHub HTTP 400, 100 implicit
 * removals max). Sync skips it with ALL_REPOS_INSTALLATION_REASON.
 *
 * An agent can have several Apps. Each org is routed to the App already
 * installed on it (the lowest-priority one when more than one is); adds and
 * removals on that org go through that App's installation. An org with no
 * installation of any of the agent's Apps is reported, never auto-routed.
 *
 * Order: installation adds, installation removals,
 * agent-repo removals, one audit entry, then the agent's open work on the
 * removed repos is blocked through the optional OpenWorkPort (a port failure is
 * a warning).
 */

import type { GithubAccessPreviewFn } from "./github-access-preview.ts";
import {
  DEPLOYMENT_WIDE_ACCOUNT_KEY,
  getAccessRowsAcrossKeys,
} from "./github-agent-installation-crawler.ts";
import {
  GITHUB_CAPABILITY_IDS,
  githubCapabilityRefusal,
} from "./github-apps-capabilities.ts";
import type {
  GithubAppsState,
  GithubAppsStateFn,
} from "./github-apps-state.ts";
import { DEFAULT_REFRESH_STALENESS_CAP_MS } from "./github-repo-refresher.ts";
import {
  buildCachedAccess,
  type CachedOrgInput,
} from "./github-sync-cached-access.ts";
import {
  type AgentAppRef,
  type AppIdentity,
  agentApps,
  type InstallationAgentRecord,
  type InstallationAgentsPort,
  type InstallationAuditPort,
  MAX_UNCONFIRMED_REMOVALS,
  MISSING_APP_ID_REASON,
} from "./installation-ports.ts";
import {
  type InstallationCachePort,
  type InstallationReposPort,
  identityOf,
  NO_INSTALLATION_REASON,
} from "./installation-repos-service.ts";
import type { OpenWorkItem, OpenWorkPort } from "./reconcile-open-work.ts";
import {
  accessSkipReason,
  type OrgSkip,
  orgSkipReason,
  repoOrg,
} from "./repo-access-rules.ts";
import {
  blockRepoRemovalWork,
  previewRepoRemovalWork,
  repoLostAccessBlockReason,
} from "./repo-removal-open-work.ts";
import type {
  OrgSkipDetail,
  UserRepoAccessResult,
} from "./user-repo-access-resolver.ts";

/** `planHash` of the audit row a sync apply writes. */
export const GITHUB_SYNC_AUDIT_PLAN_HASH: string = "sync:apply";

export const STILL_PUSHABLE_REASON: string =
  "the bound user can still push to this repo";
export const NOT_ADDABLE_REASON: string =
  "the bound user cannot push to this repo";
export const ALREADY_INSTALLED_REASON: string =
  "already on the agent installation";
export const NOT_INSTALLED_ORG_REASON: string =
  "the agent App is not installed on this org";
export const REVERIFY_FAILED_REASON: string =
  "the live permission re-check failed, so the removal was dropped";
export const NOT_PRESENT_REASON: string =
  "not on the agent installation or in the agent's repos";
export const ARCHIVED_REASON: string =
  "the repo is archived (read-only), so it is not added to the installation";

/** Shown for an org whose agent installation is on All repositories. */
export const ALL_REPOS_INSTALLATION_REASON: string =
  "Sync does not work when the app has access to all repositories; uninstall the app and install again with selected repositories.";

export interface SyncLists {
  appAdds: readonly string[];
  appRemoves: readonly string[];
  agentRemoves: readonly string[];
}

export interface GithubSyncPlanInput {
  username: string | null | undefined;
  /** Null when the resolver was not run. */
  access: UserRepoAccessResult | null;
  agentRepos: readonly string[];
  /** Repos the agent App's installation covers, per org login it is installed on. */
  installationRepos: Readonly<Record<string, readonly string[]>>;
  /**
   * The agent installation's repository selection per org (any case); a
   * missing or null entry is unknown and is never treated as "all".
   */
  selections?: Readonly<Record<string, "all" | "selected" | null | undefined>>;
  /**
   * The lists the admin confirmed. When set, only these are candidates and
   * every one left alone is reported in `notApplied`; when unset (preview),
   * every eligible repo is a candidate.
   */
  requested?: SyncLists;
  /**
   * Archived repos (owner/repo). They are never an installation add: an
   * archived repo is read-only. An archived repo already on the installation
   * is still removed when the access answer says the user cannot push. The
   * agent's own repos are unaffected.
   */
  archivedRepos?: readonly string[];
}

export interface NotAppliedRepo {
  repo: string;
  reason: string;
}

export interface GithubSyncPlan {
  skipped: boolean;
  skipReason?: string;
  /** Set when the skip is because an App role is missing (additive). */
  appsState?: Exclude<GithubAppsState, "both">;
  appAdds: string[];
  appRemoves: string[];
  agentRemoves: string[];
  /** Every repo removed from either place, sorted. */
  removedRepos: string[];
  skippedOrgs: OrgSkip[];
  notApplied: NotAppliedRepo[];
  warnings: string[];
}

const lower = (s: string): string => s.toLowerCase();
const sorted = (xs: Iterable<string>): string[] => [...xs].sort();

function skippedPlan(reason: string): GithubSyncPlan {
  return {
    skipped: true,
    skipReason: reason,
    appAdds: [],
    appRemoves: [],
    agentRemoves: [],
    removedRepos: [],
    skippedOrgs: [],
    notApplied: [],
    warnings: [],
  };
}

/** Pure: the installation adds and removes and agent-repo removes to sync. */
export function planGithubSync(input: GithubSyncPlanInput): GithubSyncPlan {
  const skip = accessSkipReason(input.username, input.access);
  if (skip) return skippedPlan(skip);
  const access = input.access as UserRepoAccessResult;

  const orgResults = new Map(access.orgs.map((o) => [lower(o.org), o]));
  const pushable = new Map<string, string>();
  for (const o of access.orgs) {
    for (const r of o.repos)
      if (r.canPush) pushable.set(lower(r.fullName), r.fullName);
  }
  // Keyed by lower-case name; values keep the stored spelling.
  const installed = new Map<string, string>();
  const installedOrgs = new Set<string>();
  for (const [org, repos] of Object.entries(input.installationRepos)) {
    installedOrgs.add(lower(org));
    for (const r of repos) installed.set(lower(r), r);
  }
  const configured = new Map(input.agentRepos.map((r) => [lower(r), r]));

  const requested = input.requested;
  const addCandidates = requested
    ? requested.appAdds
    : [...pushable.values()].filter((r) =>
        installedOrgs.has(lower(repoOrg(r))),
      );
  const appRemoveCandidates = requested
    ? requested.appRemoves
    : [...installed.values()];
  const agentRemoveCandidates = requested
    ? requested.agentRemoves
    : [...configured.values()];

  const skipReasons = new Map<string, string>();
  // Orgs whose installation is on "all" (unknown is never "all"): always reported.
  const selections = new Map(
    Object.entries(input.selections ?? {}).map(([o, v]) => [lower(o), v]),
  );
  const allOrgs = new Map<string, string>();
  for (const org of Object.keys(input.installationRepos)) {
    if (selections.get(lower(org)) !== "all") continue;
    allOrgs.set(lower(org), org);
    skipReasons.set(org, ALL_REPOS_INSTALLATION_REASON);
  }
  const skipDetails = new Map<string, OrgSkipDetail>();
  const notApplied = new Map<string, NotAppliedRepo>();
  const leave = (repo: string, reason: string) => {
    if (requested)
      notApplied.set(`${lower(repo)}\0${reason}`, { repo, reason });
  };
  // Unknown is never none: false (with the reason recorded) for a skipped org.
  const orgUsable = (repo: string): boolean => {
    const org = repoOrg(repo);
    const allOrg = allOrgs.get(lower(org));
    if (allOrg !== undefined) {
      leave(repo, `skipped for org: ${ALL_REPOS_INSTALLATION_REASON}`);
      return false;
    }
    const result = orgResults.get(lower(org));
    const reason = orgSkipReason(result);
    if (!reason) return true;
    skipReasons.set(org, reason);
    if (result?.detail) skipDetails.set(org, result.detail);
    leave(repo, `skipped for org: ${reason}`);
    return false;
  };

  const archived = new Set((input.archivedRepos ?? []).map(lower));
  // Adds only; checked before orgUsable, so an archived repo never reports its
  // org skipped. Removals of installed archived repos take the normal path.
  const isArchived = (repo: string): boolean => {
    if (!archived.has(lower(repo))) return false;
    leave(repo, ARCHIVED_REASON);
    return true;
  };

  const appAdds = new Set<string>();
  for (const repo of new Set(addCandidates)) {
    if (isArchived(repo)) continue;
    if (!orgUsable(repo)) continue;
    if (!installedOrgs.has(lower(repoOrg(repo)))) {
      leave(repo, NOT_INSTALLED_ORG_REASON);
      continue;
    }
    const name = pushable.get(lower(repo));
    if (!name) {
      leave(repo, NOT_ADDABLE_REASON);
      continue;
    }
    if (installed.has(lower(repo))) {
      leave(repo, ALREADY_INSTALLED_REASON);
      continue;
    }
    appAdds.add(name);
  }
  // Removal candidates must be present in the place they come out of and
  // not pushable by the user.
  const removable = (
    repos: Iterable<string>,
    present: Map<string, string>,
  ): Set<string> => {
    const out = new Set<string>();
    for (const repo of new Set(repos)) {
      if (!orgUsable(repo)) continue;
      if (pushable.has(lower(repo))) {
        leave(repo, STILL_PUSHABLE_REASON);
        continue;
      }
      const stored = present.get(lower(repo));
      if (!stored) {
        leave(repo, NOT_PRESENT_REASON);
        continue;
      }
      out.add(stored);
    }
    return out;
  };
  // An archived repo still on the installation is removed like any other once
  // the user lacks push (least privilege); only adds skip archived repos.
  const confirmedAppRemoves = removable(appRemoveCandidates, installed);
  const agentRemoves = removable(agentRemoveCandidates, configured);

  const appRemoves = confirmedAppRemoves;

  const skippedOrgs = sorted(skipReasons.keys()).map((org) => ({
    org,
    reason: skipReasons.get(org) as string,
    ...(skipDetails.has(org) ? { detail: skipDetails.get(org) } : {}),
  }));
  return {
    skipped: false,
    appAdds: sorted(appAdds),
    appRemoves: sorted(appRemoves),
    agentRemoves: sorted(agentRemoves),
    removedRepos: sorted(new Set([...appRemoves, ...agentRemoves])),
    skippedOrgs,
    notApplied: [...notApplied.values()].sort((a, b) =>
      a.repo.localeCompare(b.repo),
    ),
    warnings: skippedOrgs.map((s) => `${s.org}: skipped (${s.reason})`),
  };
}

/** One org's lookup-App crawl from the cache (adds are drawn from it). */
export interface CachedLookupOrg {
  org: string;
  completedAt: Date | null;
  /** The org's non-archived repos (owner/repo). */
  repos: readonly string[];
  /**
   * The org's archived repos (owner/repo), kept out of `repos`. GitHub Sync
   * never adds or removes them and needs no access answer for them, except
   * for one the agent has configured.
   */
  archivedRepos?: readonly string[];
  lastError?: string | null;
  rateLimitResetAt?: Date | null;
}

/** Default freshness bound: the refresher's staleness cap (the longest data is left unrefreshed). */
export const DEFAULT_SYNC_MAX_AGE_MS = DEFAULT_REFRESH_STALENESS_CAP_MS;

export interface GithubSyncDeps {
  agents: InstallationAgentsPort;
  /** Live resolver; used only when no `cache` is given. */
  access: GithubAccessPreviewFn;
  /**
   * The repo/access cache (GLC-2.3). When set, access is built from cached
   * rows and an org is used only while its data is complete and fresh.
   */
  cache?: InstallationCachePort;
  /** Cached lookup-App crawl per org, the source of installation adds. */
  lookupRepos?: (
    accountId: string | null | undefined,
  ) => Promise<CachedLookupOrg[]>;
  /** Freshness bound for cached data, ms. Default DEFAULT_SYNC_MAX_AGE_MS. */
  maxAgeMs?: number;
  now?: () => Date;
  /**
   * One live permission call for a removal candidate: true = the user can
   * still push, false = definitively cannot, undefined = could not tell.
   * Apply drops every candidate that is not definitively false.
   */
  verifyPush?: (
    username: string,
    repo: string,
    accountId?: string | null,
  ) => Promise<boolean | undefined>;
  installation: Pick<
    InstallationReposPort,
    "listInstalled" | "addRepos" | "removeRepos"
  >;
  audit: InstallationAuditPort;
  /** Optional: with none, nothing is listed or blocked. */
  openWork?: OpenWorkPort;
  /** Optional: which Apps are usable; without both, Sync is skipped with a specific reason. */
  appsState?: GithubAppsStateFn;
  /**
   * Optional: re-crawl one org's agent-App snapshot (the cache the admin UI
   * lists). Called after apply for each org it changed; errors are logged and
   * never fail the apply.
   */
  refreshAgentSnapshot?: (
    agent: InstallationAgentRecord,
    org: string,
  ) => Promise<void>;
}

export type GithubSyncPreviewResult =
  | { status: "agent_not_found" }
  | {
      status: "skipped";
      reason: string;
      appsState?: Exclude<GithubAppsState, "both">;
    }
  | {
      status: "previewed";
      plan: GithubSyncPlan;
      openWork: OpenWorkItem[];
      warnings: string[];
    };

export interface GithubSyncApplyInput extends SyncLists {
  agentId: string;
  /** Who asked (audit trail). */
  caller: string;
  confirmRemovals?: boolean;
}

export type GithubSyncApplyResult =
  | { status: "agent_not_found" }
  | {
      status: "skipped";
      reason: string;
      appsState?: Exclude<GithubAppsState, "both">;
    }
  | { status: "noop"; plan: GithubSyncPlan }
  | { status: "removal_cap"; plan: GithubSyncPlan; removals: number }
  | {
      status: "applied";
      plan: GithubSyncPlan;
      auditId: string;
      warnings: string[];
    }
  | { status: "failed"; plan: GithubSyncPlan; auditId: string; error: string };

/** A plan plus the installation context it was computed from. */
interface PlannedSync {
  plan: GithubSyncPlan;
  installationRepos: Record<string, string[]>;
  /** The App routed to each installed org (key: lower-case org login). */
  orgApps: Map<string, AgentAppRef>;
  selections?: Record<string, "all" | "selected" | null>;
}

function groupByOrg(repos: readonly string[]): Map<string, string[]> {
  const byOrg = new Map<string, string[]>();
  for (const r of repos) {
    const org = repoOrg(r);
    byOrg.set(org, [...(byOrg.get(org) ?? []), r]);
  }
  return byOrg;
}

export class GithubSyncService {
  constructor(private readonly deps: GithubSyncDeps) {}

  /**
   * Repo names (not owner/name) the bound user can push to, per org, for the
   * org Install picker. Cache only: it never calls GitHub. An org with no
   * completed cached crawl, or no ok push row, is absent (unknown is never
   * none). Returns {} when there is no cache, lookup source or bound user.
   */
  async installRepoChoices(
    agentId: string,
    orgs: readonly string[],
  ): Promise<Record<string, string[]>> {
    const { cache, lookupRepos } = this.deps;
    if (!cache || !lookupRepos) return {};
    const agent = await this.deps.agents.get(agentId);
    const username = agent?.githubUsername?.trim();
    if (!agent || !username) return {};
    const lookup = await lookupRepos(agent.accountId);
    const out: Record<string, string[]> = {};
    for (const org of orgs) {
      const lk = lookup.filter(
        (l) => l.org.toLowerCase() === org.toLowerCase() && l.completedAt,
      );
      const names = [
        ...new Set(
          lk.flatMap((l) => l.repos).map((r) => r.slice(r.indexOf("/") + 1)),
        ),
      ];
      if (names.length === 0) continue;
      const rows = await getAccessRowsAcrossKeys(cache, {
        accountId: agent.accountId,
        org,
        username,
        repos: names,
      });
      const pushable = new Set(
        rows
          .filter((r) => r.status === "ok" && r.canPush)
          .map((r) => r.repo.toLowerCase()),
      );
      const picked = names.filter((n) => pushable.has(n.toLowerCase()));
      if (picked.length > 0) out[org] = picked.sort();
    }
    return out;
  }

  /** Read-only: what would change and the open work the removals would block. */
  async preview(agentId: string): Promise<GithubSyncPreviewResult> {
    const agent = await this.deps.agents.get(agentId);
    if (!agent) return { status: "agent_not_found" };
    const { plan } = await this.planFor(agent);
    if (plan.skipped) {
      return {
        status: "skipped",
        reason: plan.skipReason ?? "skipped",
        ...(plan.appsState ? { appsState: plan.appsState } : {}),
      };
    }
    const work = await previewRepoRemovalWork(
      this.deps.openWork,
      agentId,
      plan.removedRepos,
    );
    return {
      status: "previewed",
      plan,
      openWork: work.openWork,
      warnings: [...plan.warnings, ...work.warnings],
    };
  }

  async apply(input: GithubSyncApplyInput): Promise<GithubSyncApplyResult> {
    const agent = await this.deps.agents.get(input.agentId);
    if (!agent) return { status: "agent_not_found" };
    const planned = await this.planFor(agent, input);
    let plan = planned.plan;
    if (plan.skipped) {
      return {
        status: "skipped",
        reason: plan.skipReason ?? "skipped",
        ...(plan.appsState ? { appsState: plan.appsState } : {}),
      };
    }
    plan = await this.reverifyRemovals(plan, agent);
    if (plan.appAdds.length + plan.removedRepos.length === 0) {
      return { status: "noop", plan };
    }
    const removals = plan.removedRepos.length;
    if (removals > MAX_UNCONFIRMED_REMOVALS && !input.confirmRemovals) {
      return { status: "removal_cap", plan, removals };
    }

    const route = (org: string): { appId: number; identity: AppIdentity } => {
      const app = planned.orgApps.get(lower(org));
      if (!app) throw new Error(`no agent App is installed on org ${org}`);
      return {
        appId: app.appId,
        identity: identityOf({ ...app, accountId: agent.accountId }),
      };
    };
    const added: string[] = [];
    const removed: string[] = [];
    let configDone = false;
    let error: string | undefined;
    try {
      for (const [org, repos] of groupByOrg(plan.appAdds)) {
        const { appId, identity } = route(org);
        await this.deps.installation.addRepos(appId, org, repos, identity);
        added.push(...repos);
      }
      for (const [org, repos] of groupByOrg(plan.appRemoves)) {
        const { appId, identity } = route(org);
        await this.deps.installation.removeRepos(appId, org, repos, identity);
        removed.push(...repos);
      }
      if (plan.agentRemoves.length > 0) {
        const drop = new Set(plan.agentRemoves);
        await this.deps.agents.setRepos(
          agent.id,
          agent.repos.filter((r) => !drop.has(r)),
        );
      }
      configDone = true;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    // Record what actually changed; on failure, only what landed.
    const auditId = await this.deps.audit.write({
      agentId: input.agentId,
      caller: input.caller,
      planHash: GITHUB_SYNC_AUDIT_PLAN_HASH,
      diff: {
        installationAdds: added,
        installationRemoves: removed,
        configAdds: [],
        configRemoves: configDone ? plan.agentRemoves : [],
      },
      result:
        error === undefined
          ? { status: "applied" }
          : { status: "failed", error },
    });
    // Refresh the cached snapshot for every org that changed, even after a
    // partial failure (some changes may have landed).
    await this.refreshChangedOrgs(agent, [...added, ...removed]);
    if (error !== undefined) {
      return { status: "failed", plan, auditId, error };
    }
    const warnings = await blockRepoRemovalWork(
      this.deps.openWork,
      input.agentId,
      plan.removedRepos,
      repoLostAccessBlockReason,
    );
    return { status: "applied", plan, auditId, warnings };
  }

  /** Targeted per-org snapshot refresh; a failure is logged, never thrown. */
  private async refreshChangedOrgs(
    agent: InstallationAgentRecord,
    repos: readonly string[],
  ): Promise<void> {
    const refresh = this.deps.refreshAgentSnapshot;
    if (!refresh) return;
    const orgs = new Map<string, string>();
    for (const r of repos) orgs.set(lower(repoOrg(r)), repoOrg(r));
    for (const org of orgs.values()) {
      try {
        await refresh(agent, org);
      } catch (err) {
        console.error(
          `[github-sync] snapshot refresh for ${org} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** Drops every removal the live permission call does not confirm (unknown is never none). */
  private async reverifyRemovals(
    plan: GithubSyncPlan,
    agent: InstallationAgentRecord,
  ): Promise<GithubSyncPlan> {
    const verify = this.deps.verifyPush;
    const username = agent.githubUsername?.trim();
    if (!verify || !username || plan.removedRepos.length === 0) return plan;
    const dropped = new Map<string, string>();
    for (const repo of plan.removedRepos) {
      let pushable: boolean | undefined;
      try {
        pushable = await verify(username, repo, agent.accountId);
      } catch {
        pushable = undefined;
      }
      if (pushable === false) continue;
      dropped.set(
        repo,
        pushable === true ? STILL_PUSHABLE_REASON : REVERIFY_FAILED_REASON,
      );
    }
    if (dropped.size === 0) return plan;
    const keep = (repos: string[]) => repos.filter((r) => !dropped.has(r));
    const appRemoves = keep(plan.appRemoves);
    const agentRemoves = keep(plan.agentRemoves);
    return {
      ...plan,
      appRemoves,
      agentRemoves,
      removedRepos: sorted(new Set([...appRemoves, ...agentRemoves])),
      notApplied: [
        ...plan.notApplied,
        ...[...dropped].map(([repo, reason]) => ({ repo, reason })),
      ].sort((a, b) => a.repo.localeCompare(b.repo)),
    };
  }

  /**
   * Access from the cache (complete and fresh orgs only), with the installed
   * orgs, plus the archived repos the lookup crawl reported. An archived repo
   * is left out of an org's required access rows unless the agent has it
   * configured or it is on the installation (the refresher probes those so a
   * removal has an answer), since it does not check the others.
   */
  private async cachedAccess(
    agent: InstallationAgentRecord,
    username: string,
    installed: { org: string; repos: string[] }[],
    orgApps: ReadonlyMap<string, AgentAppRef>,
  ): Promise<{
    access: UserRepoAccessResult;
    archivedRepos: string[];
    selections: Record<string, "all" | "selected" | null>;
  }> {
    const cache = this.deps.cache as InstallationCachePort;
    const accountId = agent.accountId || DEPLOYMENT_WIDE_ACCOUNT_KEY;
    const now = (this.deps.now ?? (() => new Date()))();
    const maxAgeMs = this.deps.maxAgeMs ?? DEFAULT_SYNC_MAX_AGE_MS;
    // Each org's snapshot is the one crawled for the App routed to it.
    const agentSnaps: Awaited<
      ReturnType<InstallationCachePort["listAgentSnapshots"]>
    > = [];
    let lookup: CachedLookupOrg[] = [];
    let readFailed = false;
    try {
      for (const app of agentApps(agent)) {
        const snaps = await cache.listAgentSnapshots(
          accountId,
          String(app.appId),
        );
        agentSnaps.push(
          ...snaps.filter(
            (s) => orgApps.get(s.org.toLowerCase())?.appId === app.appId,
          ),
        );
      }
      if (this.deps.lookupRepos)
        lookup = await this.deps.lookupRepos(agent.accountId);
    } catch {
      readFailed = true;
    }
    const key = (s: string) => s.toLowerCase();
    const archivedRepos = lookup.flatMap((l) => l.archivedRepos ?? []);
    const archived = new Set(archivedRepos.map(key));
    const configuredKeys = new Set(agent.repos.map(key));
    const installedKeys = new Set(installed.flatMap((i) => i.repos.map(key)));
    const orgNames = new Map<string, string>();
    for (const i of installed) orgNames.set(key(i.org), i.org);
    for (const r of agent.repos) {
      const o = repoOrg(r);
      if (o && !orgNames.has(key(o))) orgNames.set(key(o), o);
    }
    const inputs: CachedOrgInput[] = [];
    for (const [k, org] of orgNames) {
      const inst = installed.find((i) => key(i.org) === k);
      const snap = agentSnaps.find((s) => key(s.org) === k);
      const lk = lookup.filter((l) => key(l.org) === k);
      const repos = new Map<string, string>();
      for (const r of [
        ...(inst?.repos ?? []),
        ...agent.repos.filter((r) => key(repoOrg(r)) === k),
        ...lk.flatMap((l) => l.repos),
      ]) {
        if (
          archived.has(key(r)) &&
          !configuredKeys.has(key(r)) &&
          !installedKeys.has(key(r))
        )
          continue;
        repos.set(key(r), r);
      }
      const crawls = [
        ...(inst && snap
          ? [
              {
                completedAt: snap.completedAt,
                lastError: snap.lastError,
                rateLimitResetAt: snap.rateLimitResetAt,
              },
            ]
          : []),
        ...lk.map((l) => ({
          completedAt: l.completedAt,
          ...(l.lastError === undefined ? {} : { lastError: l.lastError }),
          ...(l.rateLimitResetAt === undefined
            ? {}
            : { rateLimitResetAt: l.rateLimitResetAt }),
        })),
      ];
      let rows: Awaited<ReturnType<InstallationCachePort["getAccessRows"]>> =
        [];
      let failed = readFailed;
      if (!failed && repos.size > 0) {
        try {
          rows = await getAccessRowsAcrossKeys(cache, {
            accountId: agent.accountId,
            org,
            username,
            repos: [...repos.values()].map((f) => f.slice(f.indexOf("/") + 1)),
          });
        } catch {
          failed = true;
        }
      }
      inputs.push({
        org,
        crawls,
        ...(this.deps.lookupRepos !== undefined
          ? { lookupSnapshotFound: lk.length > 0 }
          : {}),
        // A read failure, an installed org with no crawl, or a lookup source with no crawl of this org.
        crawlMissing:
          failed ||
          (inst !== undefined && !snap) ||
          (this.deps.lookupRepos !== undefined && lk.length === 0),
        repos: [...repos.values()],
        rows,
      });
    }
    // Unknown (a read failure, no crawl, no recorded value) is never "all".
    const selections: Record<string, "all" | "selected" | null> = {};
    for (const s of agentSnaps) {
      selections[s.org] = s.repositorySelection ?? null;
    }
    return {
      access: buildCachedAccess({ username, now, maxAgeMs, orgs: inputs }),
      archivedRepos,
      selections,
    };
  }

  private async planFor(
    agent: InstallationAgentRecord,
    requested?: SyncLists,
  ): Promise<PlannedSync> {
    const none = (plan: GithubSyncPlan): PlannedSync => ({
      plan,
      installationRepos: {},
      orgApps: new Map(),
    });
    const username = agent.githubUsername?.trim();
    if (!username) {
      return none(skippedPlan(accessSkipReason(username, null) as string));
    }
    if (this.deps.appsState) {
      const state = await this.deps.appsState(agent.accountId);
      const refusal = githubCapabilityRefusal(
        GITHUB_CAPABILITY_IDS.sync,
        state,
      );
      if (refusal) {
        return none({
          ...skippedPlan(refusal.reason),
          appsState: refusal.state,
        });
      }
    }
    let liveAccess: UserRepoAccessResult | null = null;
    if (!this.deps.cache) {
      const preview = await this.deps.access(username, agent.accountId);
      if (preview.status === "unconfigured") {
        return none(skippedPlan("GitHub Apps are not configured"));
      }
      // Whole-call skips need no installation calls.
      const skip = accessSkipReason(username, preview.access);
      if (skip) return none(skippedPlan(skip));
      liveAccess = preview.access;
    }
    const apps = agentApps(agent);
    if (apps.length === 0) {
      return none(skippedPlan(MISSING_APP_ID_REASON));
    }
    // Route each org to the first (lowest-priority) App installed on it.
    const orgApps = new Map<string, AgentAppRef>();
    const installedOrgs = new Map<string, { org: string; repos: string[] }>();
    let anyFound = false;
    for (const app of apps) {
      const found = await this.deps.installation.listInstalled(
        app.appId,
        identityOf({ ...app, accountId: agent.accountId }),
      );
      if (found.status === "none") continue;
      anyFound = true;
      for (const o of found.orgs) {
        const k = lower(o.org);
        if (orgApps.has(k)) continue;
        orgApps.set(k, app);
        installedOrgs.set(k, { org: o.org, repos: o.repos });
      }
    }
    if (!anyFound) {
      return none(skippedPlan(NO_INSTALLATION_REASON));
    }
    const installed = { orgs: [...installedOrgs.values()] };
    // The live resolver reports no archived flag, so only the cached path
    // leaves archived repos alone.
    const cached = liveAccess
      ? undefined
      : await this.cachedAccess(agent, username, installed.orgs, orgApps);
    // The live path never reads the crawl cache, so every selection is unknown.
    const selections = cached?.selections;
    const installationRepos = Object.fromEntries(
      installed.orgs.map(({ org, repos }) => [org, repos]),
    );
    const plan = planGithubSync({
      username,
      access: liveAccess ?? (cached?.access as UserRepoAccessResult),
      ...(cached && cached.archivedRepos.length > 0
        ? { archivedRepos: cached.archivedRepos }
        : {}),
      agentRepos: agent.repos,
      installationRepos,
      ...(selections ? { selections } : {}),
      ...(requested
        ? {
            requested: {
              appAdds: requested.appAdds,
              appRemoves: requested.appRemoves,
              agentRemoves: requested.agentRemoves,
            },
          }
        : {}),
    });
    return {
      plan,
      installationRepos,
      orgApps,
      ...(selections ? { selections } : {}),
    };
  }
}
