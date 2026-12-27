/**
 * admin/src/github-app-checks.ts
 * One check for a GitHub App being added to an agent: is the key accepted, are
 * the permissions there, is it installed, does it reach the agent's repos.
 * It warns and never blocks: checkGithubApp() reports gaps, never throws, and
 * logs nothing. It takes plain credentials, so it can be re-run at any time
 * from a stored App.
 */

import { githubRepoSlugOfSource } from "@app-vitals/agent-runtime/gh-helpers";
import type { AgentMarketplaceService } from "./agent-marketplaces.ts";
import type { AgentService } from "./agents.ts";
import { fetchAuthenticatedApp } from "./github-app-api.ts";
import { signGithubAppJwt } from "./github-app-jwt.ts";
import { buildAgentAppManifest } from "./github-app-provisioning-client.ts";
import { GithubEnterpriseError } from "./github-enterprise-client.ts";
import { GithubLookupClient } from "./github-lookup-client.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

export type GithubAppPermissionLevel = "read" | "write";

export type GithubAppGap =
  | { kind: "bad_key" }
  | {
      kind: "missing_permission";
      permission: string;
      required: GithubAppPermissionLevel;
    }
  | { kind: "uncovered_repo"; repo: string }
  | { kind: "not_installed" }
  | { kind: "could_not_check" };

/** One usable (not suspended) installation of the App. */
export interface GithubAppInstallationFacts {
  id: string;
  account: string;
  /** Full names it reaches that matter here; null when they could not be listed. */
  repositories: string[] | null;
}

/** What was learnt about an App. A null member could not be read. */
export interface GithubAppFacts {
  keyRejected?: boolean;
  permissions: Record<string, string> | null;
  installations: GithubAppInstallationFacts[] | null;
  /** "owner/name" repos the App should reach. */
  requiredRepos: string[] | null;
  /** The installation id supplied with the App, if any. */
  installationId?: string | null;
}

export interface GithubAppCredentialsToCheck {
  appId: string;
  privateKey: string;
  installationId?: string | null;
}

export interface CheckGithubAppOptions extends GithubAppCredentialsToCheck {
  requiredRepos: () => Promise<string[]>;
  fetchFn?: typeof fetch;
  apiBase?: string;
  /** Deadline for the whole check. Default 15s. */
  timeoutMs?: number;
}

/** Where an agent's required repos come from. */
export interface GithubAppRepoSources {
  agentService: Pick<AgentService, "getDetail">;
  agentMarketplaceService?: Pick<AgentMarketplaceService, "list">;
}

export interface GithubAppCheckerOptions extends GithubAppRepoSources {
  fetchFn?: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
}

export type GithubAppChecker = (
  agentId: string,
  app: GithubAppCredentialsToCheck,
) => Promise<GithubAppGap[]>;

export const DEFAULT_GITHUB_APP_CHECK_TIMEOUT_MS: number = 15_000;

// ─── Gap calculation ──────────────────────────────────────────────────────────

const LEVEL_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

/** The default agent manifest's permissions; optional ones are not in it. */
function requiredPermissions(): [string, GithubAppPermissionLevel][] {
  return Object.entries(buildAgentAppManifest("").default_permissions) as [
    string,
    GithubAppPermissionLevel,
  ][];
}

function ownerOf(repo: string): string {
  return (repo.split("/")[0] ?? "").toLowerCase();
}

export function computeGithubAppGaps(facts: GithubAppFacts): GithubAppGap[] {
  if (facts.keyRejected) return [{ kind: "bad_key" }];
  const gaps: GithubAppGap[] = [];
  const { permissions, installations, requiredRepos, installationId } = facts;

  if (permissions) {
    for (const [permission, required] of requiredPermissions()) {
      const granted = LEVEL_RANK[permissions[permission] ?? ""] ?? 0;
      if (granted < (LEVEL_RANK[required] ?? 0)) {
        gaps.push({ kind: "missing_permission", permission, required });
      }
    }
  }

  let unknown =
    permissions === null || installations === null || requiredRepos === null;

  if (installations) {
    if (
      installations.length === 0 ||
      (installationId && !installations.some((i) => i.id === installationId))
    ) {
      gaps.push({ kind: "not_installed" });
    }
    // With nothing installed, listing every repo as uncovered adds nothing.
    if (installations.length > 0) {
      const reached = new Set(
        installations.flatMap((i) =>
          (i.repositories ?? []).map((r) => r.toLowerCase()),
        ),
      );
      const unlisted = new Set(
        installations
          .filter((i) => i.repositories === null)
          .map((i) => i.account.toLowerCase()),
      );
      const seen = new Set<string>();
      for (const repo of requiredRepos ?? []) {
        const key = repo.toLowerCase();
        if (seen.has(key) || reached.has(key)) continue;
        seen.add(key);
        if (unlisted.has(ownerOf(repo))) unknown = true;
        else gaps.push({ kind: "uncovered_repo", repo });
      }
    }
  }

  if (unknown) gaps.push({ kind: "could_not_check" });
  return gaps;
}

// ─── Gathering the facts ──────────────────────────────────────────────────────

/** Fills `facts` as it goes, so whatever was read survives a later failure. */
async function gatherFacts(
  opts: CheckGithubAppOptions,
  fetchFn: typeof fetch,
  facts: GithubAppFacts,
): Promise<void> {
  // Stored keys may carry escaped newlines; the runtime accepts them.
  const app = {
    appId: opts.appId,
    privateKey: opts.privateKey.replace(/\\n/g, "\n"),
  };
  try {
    signGithubAppJwt(app);
  } catch {
    facts.keyRejected = true;
    return;
  }

  const github = {
    ...app,
    fetchFn,
    ...(opts.apiBase ? { apiBase: opts.apiBase } : {}),
  };
  try {
    facts.permissions = (await fetchAuthenticatedApp(github)).permissions;
  } catch (err) {
    facts.keyRejected =
      err instanceof GithubEnterpriseError &&
      (err.kind === "unauthorized" || err.kind === "not_found");
    return;
  }

  // Unknown required repos still leave "is it installed" answerable.
  facts.requiredRepos = await opts.requiredRepos().catch(() => null);
  const owners = new Set((facts.requiredRepos ?? []).map(ownerOf));

  const client = new GithubLookupClient(github);
  const installed = (await client.listAllInstallations()).filter(
    (i) => !i.suspended,
  );
  const pending: Promise<void>[] = [];
  facts.installations = installed.map(({ id, login }) => {
    const needed = owners.has(login.toLowerCase());
    const entry: GithubAppInstallationFacts = {
      id: String(id),
      account: login,
      repositories: needed ? null : [],
    };
    if (needed) {
      pending.push(
        client.listRepositoriesForInstallation(id).then(
          (repos) => {
            entry.repositories = repos.map((r) => r.fullName);
          },
          () => {},
        ),
      );
    }
    return entry;
  });
  await Promise.all(pending);
}

export async function checkGithubApp(
  opts: CheckGithubAppOptions,
): Promise<GithubAppGap[]> {
  const facts: GithubAppFacts = {
    permissions: null,
    installations: null,
    requiredRepos: null,
    installationId: opts.installationId,
  };
  const deadline = new AbortController();
  const baseFetch = opts.fetchFn ?? fetch;
  const fetchFn = ((url: string, init?: RequestInit) =>
    baseFetch(url, {
      ...init,
      signal: init?.signal
        ? AbortSignal.any([init.signal, deadline.signal])
        : deadline.signal,
    })) as typeof fetch;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      deadline.abort();
      resolve();
    }, opts.timeoutMs ?? DEFAULT_GITHUB_APP_CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([gatherFacts(opts, fetchFn, facts), expired]);
  } catch {
    // Whatever is still null is reported as could_not_check.
  } finally {
    clearTimeout(timer);
  }
  return computeGithubAppGaps(facts);
}

// ─── Per-agent inputs ─────────────────────────────────────────────────────────

/** The agent's repos plus the GitHub sources of its enabled marketplaces. */
export async function requiredReposForAgent(
  sources: GithubAppRepoSources,
  agentId: string,
): Promise<string[]> {
  const agent = await sources.agentService.getDetail(agentId);
  const rows = (await sources.agentMarketplaceService?.list(agentId)) ?? [];
  const fromMarketplaces = rows
    .filter((row) => row.enabled)
    .map((row) => githubRepoSlugOfSource(row.source))
    .filter((slug) => slug !== null);
  return [...(agent?.repos ?? []), ...fromMarketplaces];
}

/** Binds the check to an agent's repo sources, for every caller alike. */
export function createGithubAppChecker(
  options: GithubAppCheckerOptions,
): GithubAppChecker {
  return (agentId, app) =>
    checkGithubApp({
      appId: app.appId,
      privateKey: app.privateKey,
      installationId: app.installationId,
      requiredRepos: () => requiredReposForAgent(options, agentId),
      fetchFn: options.fetchFn,
      apiBase: options.apiBase,
      timeoutMs: options.timeoutMs,
    });
}
