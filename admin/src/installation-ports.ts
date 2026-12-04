/**
 * admin/src/installation-ports.ts
 * Ports and Prisma/GitHub-backed adapters shared by the installation repos
 * service (IRM-1.2) and GitHub Sync (IRM-3.1): the agent record with all of
 * its own GitHub Apps (the AgentGitHubApp table, else its legacy GH_APP_ID),
 * installation list/add/remove scoped to one named App, and the audit table
 * (GitHubReconcileAudit) every change is recorded in.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import type { AgentEnvService } from "./agent-envs.ts";
import { sortAgentGitHubApps } from "./agent-github-apps.ts";

/** Parses a stored GH_APP_ID; unset or non-numeric -> undefined. */
function parseAppId(raw: string | undefined): number | undefined {
  const n = Number(raw?.trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** GitHub App slug shape (also validates a stored GH_APP_SLUG). */
export const SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** GitHub App client ids look like Iv1.<hex> / Iv23li<alnum>; no path or query chars. */
export const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** A stored env value that passes `re` (trimmed), else undefined. */
function validEnv(raw: string | undefined, re: RegExp): string | undefined {
  const v = raw?.trim();
  return v && re.test(v) ? v : undefined;
}

/** More removals than this need confirmRemovals. */
export const MAX_UNCONFIRMED_REMOVALS = 10;

/** One of an agent's own GitHub Apps, as the installation code matches it. */
export interface AgentAppRef {
  appId: number;
  /** Omitted when unset or malformed. */
  clientId?: string;
  /** Omitted when unset or malformed. */
  slug?: string;
}

export interface InstallationAgentRecord {
  id: string;
  /** The agent's account; selects that account's GitHub App pair (null/absent: deployment-wide). */
  accountId?: string | null;
  repos: string[];
  githubUsername: string | null;
  /** The agent's own GitHub App id (its stored GH_APP_ID); undefined when unset or not numeric. */
  appId?: number;
  /** The agent App's client id (stored GH_APP_CLIENT_ID); undefined when unset or malformed. */
  clientId?: string;
  /** The agent App's slug (stored GH_APP_SLUG); undefined when unset or malformed. */
  slug?: string;
  /**
   * Every App of the agent in priority order (lowest priority first). The
   * first is the primary App that appId/clientId/slug describe. Absent when
   * the agent has no App; read through agentApps().
   */
  apps?: AgentAppRef[];
}

/**
 * The agent's Apps in priority order: `apps` when set, else the single primary
 * App (appId/clientId/slug), else none. Records built without `apps` keep
 * their single-App behaviour.
 */
export function agentApps(
  agent: Pick<InstallationAgentRecord, "apps" | "appId" | "clientId" | "slug">,
): AgentAppRef[] {
  if (agent.apps && agent.apps.length > 0) return agent.apps;
  if (agent.appId === undefined) return [];
  return [
    {
      appId: agent.appId,
      ...(agent.clientId === undefined ? {} : { clientId: agent.clientId }),
      ...(agent.slug === undefined ? {} : { slug: agent.slug }),
    },
  ];
}

/**
 * How an installation is matched to the agent's App when the enterprise API
 * omits `app_id`: by client id, then slug (case-insensitive), then appId.
 */
export interface AppIdentity {
  clientId?: string;
  slug?: string;
  /** Account whose installer App makes the calls (null/absent: deployment-wide pair). */
  accountId?: string | null;
}

export interface InstallationAgentsPort {
  get(agentId: string): Promise<InstallationAgentRecord | null>;
  setRepos(agentId: string, repos: string[]): Promise<void>;
}

/**
 * Repo access on an agent App's installations, per org login. Each agent has
 * its own App, so every call names the App (`appId`) whose installation is used.
 */
export interface AppInstallationPort {
  /** Repos the agent App covers in each org; only the named orgs are needed. */
  listRepos(
    appId: number,
    orgs: readonly string[],
    identity?: AppIdentity,
  ): Promise<Record<string, string[]>>;
  /** Grant the installation access to repos (owner/repo, all in `org`). */
  addRepos(
    appId: number,
    org: string,
    repos: readonly string[],
    identity?: AppIdentity,
  ): Promise<void>;
  removeRepos(
    appId: number,
    org: string,
    repos: readonly string[],
    identity?: AppIdentity,
  ): Promise<void>;
}

/** Repos changed by one audited change, on the installation and in the agent's config. */
export interface InstallationAuditDiff {
  installationAdds: string[];
  installationRemoves: string[];
  configAdds: string[];
  configRemoves: string[];
  /** Legacy: old audit rows only; Sync no longer switches installations. Keep optional so they still read. */
  selectionSwitches?: { org: string; repos: string[] }[];
}

export interface InstallationAuditEntry {
  agentId: string;
  caller: string;
  /** Stored in the audit table's planHash column: a label for the kind of change. */
  planHash: string;
  diff: InstallationAuditDiff;
  result: InstallationAuditResult;
}

export interface InstallationAuditResult {
  status: "applied" | "failed";
  error?: string;
}

export interface InstallationAuditPort {
  write(entry: InstallationAuditEntry): Promise<string>;
}

/** Skip reason when the agent has no usable GH_APP_ID in its stored env. */
export const MISSING_APP_ID_REASON =
  "agent has no GH_APP_ID in its stored env (its own GitHub App is not set up)";

/** Prisma-backed audit store (GitHubReconcileAudit). */
export class PrismaInstallationAudit implements InstallationAuditPort {
  constructor(private readonly prisma: PrismaClient) {}

  async write(entry: InstallationAuditEntry): Promise<string> {
    const row = await this.prisma.gitHubReconcileAudit.create({
      data: {
        agentId: entry.agentId,
        caller: entry.caller,
        planHash: entry.planHash,
        diff: entry.diff as unknown as object,
        result: entry.result as unknown as object,
      },
    });
    return row.id;
  }
}

/** An AgentAppRef from stored values; null when the app id is unusable. */
function appRef(
  rawAppId: string | undefined,
  rawClientId: string | null | undefined,
  rawSlug: string | null | undefined,
): AgentAppRef | null {
  const appId = parseAppId(rawAppId);
  if (appId === undefined) return null;
  const clientId = validEnv(rawClientId ?? undefined, CLIENT_ID_RE);
  const slug = validEnv(rawSlug ?? undefined, SLUG_RE);
  return {
    appId,
    ...(clientId === undefined ? {} : { clientId }),
    ...(slug === undefined ? {} : { slug }),
  };
}

/**
 * Prisma-backed agent reads/writes. The agent's Apps come from the
 * AgentGitHubApp table, which is authoritative once it has rows; an agent
 * without rows falls back to its legacy GH_APP_* env as one App.
 */
export class PrismaInstallationAgents implements InstallationAgentsPort {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly env: Pick<AgentEnvService, "getConfigBundle">,
  ) {}

  async get(agentId: string): Promise<InstallationAgentRecord | null> {
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { id: true, repos: true, githubUsername: true, accountId: true },
    });
    if (!agent) return null;
    const apps = await this.resolveApps(agentId);
    const primary = apps[0];
    return {
      ...agent,
      ...(primary ?? {}),
      ...(apps.length > 0 ? { apps } : {}),
    };
  }

  private async resolveApps(agentId: string): Promise<AgentAppRef[]> {
    const rows = await this.prisma.agentGitHubApp.findMany({
      where: { agentId },
      select: {
        id: true,
        appId: true,
        slug: true,
        clientId: true,
        priority: true,
        createdAt: true,
      },
    });
    if (rows.length > 0) {
      return sortAgentGitHubApps(rows)
        .map((r) => appRef(r.appId, r.clientId, r.slug))
        .filter((a): a is AgentAppRef => a !== null);
    }
    const env = (await this.env.getConfigBundle(agentId))?.env;
    const app = appRef(env?.GH_APP_ID, env?.GH_APP_CLIENT_ID, env?.GH_APP_SLUG);
    return app ? [app] : [];
  }

  async setRepos(agentId: string, repos: string[]): Promise<void> {
    await this.prisma.agent.update({
      where: { id: agentId },
      data: { repos },
    });
  }
}

/** The slice of GithubEnterpriseClient the installation port needs. */
export interface InstallationRepoClient {
  listOrgInstallations(
    org: string,
    accountId?: string | null,
  ): Promise<
    {
      id: number;
      /** Absent on the enterprise-organization-installation schema. */
      appId?: number;
      appSlug?: string;
      clientId?: string;
      /** "all" | "selected" | "none"; absent when the listing does not say. */
      repositorySelection?: "all" | "selected" | "none";
    }[]
  >;
  listInstallationRepositories(
    org: string,
    installationId: number,
    accountId?: string | null,
  ): Promise<{ fullName: string }[]>;
  /**
   * One page of an installation's repositories (GLC-1.5 crawl). Optional so
   * existing implementations stay valid; the crawl requires it.
   */
  listInstallationRepositoriesPage?(
    org: string,
    installationId: number,
    page: number,
    accountId?: string | null,
  ): Promise<{
    repos: { id: number; fullName: string; archived?: boolean }[];
    hasNext: boolean;
    perPage: number;
  }>;
  addRepositories(
    org: string,
    installationId: number,
    names: readonly string[],
    accountId?: string | null,
  ): Promise<unknown>;
  removeRepositories(
    org: string,
    installationId: number,
    names: readonly string[],
    accountId?: string | null,
  ): Promise<unknown>;
}

/** The agent App has no installation on the org (distinct from a GitHub failure). */
export class AppNotInstalledError extends Error {
  constructor(
    readonly appId: number,
    readonly org: string,
  ) {
    super(
      `agent App ${appId} (the agent's GH_APP_ID) is not installed on org ${org}`,
    );
    this.name = "AppNotInstalledError";
  }
}

/**
 * Pick the agent App's installation: client id, then slug (case-insensitive),
 * then appId. Each key only counts when both sides carry it.
 */
export function matchInstallation<
  T extends { appId?: number; appSlug?: string; clientId?: string },
>(
  installs: readonly T[],
  appId: number,
  identity?: AppIdentity,
): T | undefined {
  const { clientId, slug } = identity ?? {};
  return (
    (clientId ? installs.find((i) => i.clientId === clientId) : undefined) ??
    (slug
      ? installs.find((i) => i.appSlug?.toLowerCase() === slug.toLowerCase())
      : undefined) ??
    installs.find((i) => i.appId !== undefined && i.appId === appId)
  );
}

const baseName = (fullName: string): string => fullName.split("/")[1] ?? "";

/**
 * AppInstallationPort over GithubEnterpriseClient. Each call
 * is scoped to the named agent App's installation on the org.
 */
export function createInstallationPort(
  client: InstallationRepoClient,
): AppInstallationPort {
  const installationId = async (
    appId: number,
    org: string,
    identity?: AppIdentity,
  ): Promise<number> => {
    const found = matchInstallation(
      await client.listOrgInstallations(org, identity?.accountId),
      appId,
      identity,
    );
    if (!found) {
      throw new AppNotInstalledError(appId, org);
    }
    return found.id;
  };
  return {
    async listRepos(appId, orgs, identity) {
      const out: Record<string, string[]> = {};
      for (const org of orgs) {
        const repos = await client.listInstallationRepositories(
          org,
          await installationId(appId, org, identity),
          identity?.accountId,
        );
        out[org] = repos.map((r) => r.fullName);
      }
      return out;
    },
    async addRepos(appId, org, repos, identity) {
      await client.addRepositories(
        org,
        await installationId(appId, org, identity),
        repos.map(baseName),
        identity?.accountId,
      );
    },
    async removeRepos(appId, org, repos, identity) {
      await client.removeRepositories(
        org,
        await installationId(appId, org, identity),
        repos.map(baseName),
        identity?.accountId,
      );
    },
  };
}
