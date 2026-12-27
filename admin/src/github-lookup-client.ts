/**
 * admin/src/github-lookup-client.ts
 * GithubLookupClient: read-only lookups through the admin-level "lookup"
 * GitHub App (GHE-1.1), installed on each organization it needs to read.
 *
 * Flow per org: sign app JWT -> GET /orgs/{org}/installation (JWT) ->
 * POST /app/installations/{id}/access_tokens (JWT) -> read calls with the
 * installation token. Sibling of GithubEnterpriseClient: it shares the JWT
 * signer and the typed error (kinds keep rate limits and server errors
 * distinguishable from not-found), and never puts a token or key in a message.
 *
 * Endpoints follow GitHub's published REST OpenAPI description
 * (api.github.com.json); nothing here was verified live.
 */

import { signGithubAppJwt } from "./github-app-jwt.ts";
import {
  GithubEnterpriseError,
  mapGithubEnterpriseError,
} from "./github-enterprise-client.ts";

export type RepoRole =
  | "admin"
  | "maintain"
  | "write"
  | "triage"
  | "read"
  | "none";

export const REPO_ROLES: readonly RepoRole[] = [
  "admin",
  "maintain",
  "write",
  "triage",
  "read",
  "none",
];

/**
 * Map GitHub's role string to a RepoRole. Exhaustive: an unknown role (for
 * example a custom repository role) is an error, never silently "none".
 */
export function mapRepoRole(role: unknown): RepoRole {
  if (
    typeof role === "string" &&
    (REPO_ROLES as readonly string[]).includes(role)
  ) {
    return role as RepoRole;
  }
  throw new GithubEnterpriseError(
    "unexpected",
    `GitHub collaborator permission: unknown role ${
      typeof role === "string" ? JSON.stringify(role.slice(0, 40)) : typeof role
    }`,
  );
}

export interface LookupRepository {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
  archived: boolean;
}

export interface LookupUser {
  id: number;
  login: string;
  type: string;
}

export interface LookupToken {
  token: string;
  expiresAt: string;
  installationId: number;
  /**
   * The lookup App's own installation scope on the org, from GET
   * /orgs/{org}/installation (read with the App JWT, so it describes this
   * App's installation). Absent when GitHub did not report a known value.
   */
  repositorySelection?: "all" | "selected";
}

export interface LookupInstallation {
  id: number;
  /** The account (organization) login the App is installed on. */
  login: string;
}

/** An installation on any account type, suspended ones included. */
export interface LookupAccountInstallation {
  id: number;
  login: string;
  accountType: string;
  suspended: boolean;
}

/** Rate-limit state GitHub reported on a response; null when a header was absent. */
export interface LookupRateLimit {
  /** X-RateLimit-Remaining. */
  remaining: number | null;
  /** X-RateLimit-Reset (epoch seconds) as a Date. */
  resetAt: Date | null;
  /** Retry-After, in seconds. */
  retryAfterSeconds: number | null;
}

/** One page of GET /installation/repositories. */
export interface LookupRepositoryPage {
  repositories: LookupRepository[];
  /** GitHub's total_count for the whole listing (not this page). */
  totalCount: number;
  /** A further page exists (Link rel="next", or a full page when no Link). */
  hasNext: boolean;
  rateLimit: LookupRateLimit;
}

/**
 * A rate-limit response (429, or a 403 GitHub marks as rate limited). Still a
 * GithubEnterpriseError of kind "rate_limit"; adds when to try again.
 */
export class GithubLookupRateLimitError extends GithubEnterpriseError {
  readonly resetAt: Date;

  constructor(base: GithubEnterpriseError, resetAt: Date) {
    super("rate_limit", base.message, {
      status: base.status,
      retryAfterSeconds: base.retryAfterSeconds,
    });
    this.name = "GithubLookupRateLimitError";
    this.resetAt = resetAt;
  }
}

export interface GithubLookupClientOptions {
  appId: string;
  privateKey: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
  /** Abort any single GitHub request after this long. Default 30s. */
  requestTimeoutMs?: number;
}

const PER_PAGE = 100;
const MAX_PAGES = 100;
export const DEFAULT_LOOKUP_REQUEST_TIMEOUT_MS: number = 30_000;
/** When a rate-limit response carries no reset hint, wait this long. */
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
/** Refresh a cached installation token this long before it expires. */
const TOKEN_REFRESH_SKEW_MS = 60_000;

export class GithubLookupClient {
  private readonly appId: string;
  private readonly privateKey: string;
  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;
  private readonly requestTimeoutMs: number;
  private readonly cached = new Map<string, LookupToken>();

  constructor(opts: GithubLookupClientOptions) {
    this.appId = opts.appId;
    this.privateKey = opts.privateKey;
    this.apiBase = opts.apiBase ?? "https://api.github.com";
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? (() => new Date());
    this.requestTimeoutMs =
      opts.requestTimeoutMs ?? DEFAULT_LOOKUP_REQUEST_TIMEOUT_MS;
  }

  /** Mint (or reuse a still-fresh) installation token for the lookup App on `org`. */
  async getOrgToken(org: string): Promise<LookupToken> {
    const key = org.toLowerCase();
    const hit = this.cached.get(key);
    if (
      hit &&
      Date.parse(hit.expiresAt) - this.now().getTime() > TOKEN_REFRESH_SKEW_MS
    ) {
      return hit;
    }
    const jwt = signGithubAppJwt({
      appId: this.appId,
      privateKey: this.privateKey,
      now: this.now(),
    });
    const inst = await this.request<{
      id?: number;
      repository_selection?: unknown;
    }>(
      "GET",
      `/orgs/${encodeURIComponent(org)}/installation`,
      jwt,
      "GitHub org installation lookup",
    );
    if (typeof inst.data?.id !== "number") {
      throw new GithubEnterpriseError(
        "unexpected",
        "GitHub org installation lookup: response missing id",
      );
    }
    const token: LookupToken = {
      ...(await this.mintInstallationToken(inst.data.id, jwt)),
      installationId: inst.data.id,
    };
    const selection = inst.data.repository_selection;
    if (selection === "all" || selection === "selected") {
      token.repositorySelection = selection;
    }
    this.cached.set(key, token);
    return token;
  }

  /**
   * List the organizations the lookup App is installed on (GET
   * /app/installations, App JWT, paginated). User-account installations are
   * dropped: the per-org read path only works for organizations.
   */
  async listInstallations(): Promise<LookupInstallation[]> {
    return (await this.listAllInstallations())
      .filter((i) => i.accountType === "Organization")
      .map(({ id, login }) => ({ id, login }));
  }

  /** Every installation of the App, on any account type (paginated). */
  async listAllInstallations(): Promise<LookupAccountInstallation[]> {
    const jwt = signGithubAppJwt({
      appId: this.appId,
      privateKey: this.privateKey,
      now: this.now(),
    });
    const all: LookupAccountInstallation[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await this.request<RawInstallation[]>(
        "GET",
        `/app/installations?per_page=${PER_PAGE}&page=${page}`,
        jwt,
        "GitHub App installations",
      );
      const rows = res.data;
      if (!Array.isArray(rows)) {
        throw new GithubEnterpriseError(
          "unexpected",
          "GitHub App installations: response is not an installation list",
        );
      }
      for (const r of rows) {
        if (
          typeof r.id === "number" &&
          typeof r.account?.type === "string" &&
          typeof r.account.login === "string"
        ) {
          all.push({
            id: r.id,
            login: r.account.login,
            accountType: r.account.type,
            suspended: Boolean(r.suspended_at),
          });
        }
      }
      const link = res.headers.get("link");
      const hasNext =
        link !== null ? /rel="next"/.test(link) : rows.length >= PER_PAGE;
      if (!hasNext) break;
    }
    return all;
  }

  /** List every repository the lookup App can see on `org` (paginated). */
  async listInstallationRepositories(org: string): Promise<LookupRepository[]> {
    const { token } = await this.getOrgToken(org);
    return this.listTokenRepositories(token);
  }

  /**
   * List every repository one installation reaches, whatever its account type,
   * with a token limited to metadata read (paginated).
   */
  async listRepositoriesForInstallation(
    installationId: number,
  ): Promise<LookupRepository[]> {
    const jwt = signGithubAppJwt({
      appId: this.appId,
      privateKey: this.privateKey,
      now: this.now(),
    });
    const { token } = await this.mintInstallationToken(installationId, jwt, {
      permissions: { metadata: "read" },
    });
    return this.listTokenRepositories(token);
  }

  private async mintInstallationToken(
    installationId: number,
    jwt: string,
    body?: Record<string, unknown>,
  ): Promise<{ token: string; expiresAt: string }> {
    const minted = await this.request<{ token?: string; expires_at?: string }>(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      jwt,
      "GitHub installation access token",
      body,
    );
    if (!minted.data?.token || !minted.data.expires_at) {
      throw new GithubEnterpriseError(
        "unexpected",
        "GitHub installation access token: response missing token or expires_at",
      );
    }
    return { token: minted.data.token, expiresAt: minted.data.expires_at };
  }

  private async listTokenRepositories(
    token: string,
  ): Promise<LookupRepository[]> {
    const all: LookupRepository[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await this.request<{ repositories?: RawRepository[] }>(
        "GET",
        `/installation/repositories?per_page=${PER_PAGE}&page=${page}`,
        token,
        "GitHub installation repositories",
      );
      const rows = res.data?.repositories;
      if (!Array.isArray(rows)) {
        throw new GithubEnterpriseError(
          "unexpected",
          "GitHub installation repositories: response is not a repository list",
        );
      }
      for (const r of rows) all.push(toRepository(r));
      const link = res.headers.get("link");
      const hasNext =
        link !== null ? /rel="next"/.test(link) : rows.length >= PER_PAGE;
      if (!hasNext) break;
    }
    return all;
  }

  /**
   * Fetch a single page of the repositories the lookup App can see on `org`,
   * with GitHub's total_count and the response's rate-limit headers. A rate
   * limit throws GithubLookupRateLimitError (kind "rate_limit") with resetAt.
   * Makes no assumption about the order GitHub returns rows in.
   */
  async listInstallationRepositoriesPage(
    org: string,
    page: number,
  ): Promise<LookupRepositoryPage> {
    if (!Number.isInteger(page) || page < 1) {
      throw new GithubEnterpriseError(
        "validation",
        "GitHub installation repositories: page must be an integer >= 1",
      );
    }
    const { token } = await this.getOrgToken(org);
    const res = await this.request<{
      total_count?: unknown;
      repositories?: RawRepository[];
    }>(
      "GET",
      `/installation/repositories?per_page=${PER_PAGE}&page=${page}`,
      token,
      "GitHub installation repositories",
    );
    const rows = res.data?.repositories;
    if (!Array.isArray(rows)) {
      throw new GithubEnterpriseError(
        "unexpected",
        "GitHub installation repositories: response is not a repository list",
      );
    }
    const total = res.data?.total_count;
    if (typeof total !== "number" || !Number.isInteger(total) || total < 0) {
      throw new GithubEnterpriseError(
        "unexpected",
        "GitHub installation repositories: response missing total_count",
      );
    }
    const link = res.headers.get("link");
    return {
      repositories: rows.map(toRepository),
      totalCount: total,
      hasNext:
        link !== null ? /rel="next"/.test(link) : rows.length >= PER_PAGE,
      rateLimit: readRateLimit(res.headers),
    };
  }

  /**
   * A user's role on `owner/repo`. Prefers `role_name` (carries maintain and
   * triage), falling back to the legacy `permission` field.
   */
  async getCollaboratorPermission(
    owner: string,
    repo: string,
    username: string,
  ): Promise<RepoRole> {
    return (
      await this.getCollaboratorPermissionWithRateLimit(owner, repo, username)
    ).role;
  }

  /** getCollaboratorPermission plus the quota GitHub reported with the answer. */
  async getCollaboratorPermissionWithRateLimit(
    owner: string,
    repo: string,
    username: string,
  ): Promise<{ role: RepoRole; rateLimit: LookupRateLimit }> {
    const { token } = await this.getOrgToken(owner);
    const res = await this.request<{
      permission?: unknown;
      role_name?: unknown;
    }>(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(username)}/permission`,
      token,
      "GitHub collaborator permission",
    );
    return {
      role: mapRepoRole(res.data?.role_name ?? res.data?.permission),
      rateLimit: readRateLimit(res.headers),
    };
  }

  /** Look up a user. A nonexistent login throws kind "not_found". */
  async getUser(org: string, login: string): Promise<LookupUser> {
    const { token } = await this.getOrgToken(org);
    const res = await this.request<{
      id?: number;
      login?: string;
      type?: string;
    }>(
      "GET",
      `/users/${encodeURIComponent(login)}`,
      token,
      "GitHub user lookup",
    );
    if (
      typeof res.data?.id !== "number" ||
      typeof res.data.login !== "string"
    ) {
      throw new GithubEnterpriseError(
        "unexpected",
        "GitHub user lookup: response missing id or login",
      );
    }
    return {
      id: res.data.id,
      login: res.data.login,
      type: res.data.type ?? "User",
    };
  }

  /**
   * Whether `username` is a member of `org`. GitHub answers 204 (member) or
   * 404 (not a member, or no such org); a 302 means the requester cannot see
   * the member list and is reported as an error, not as "not a member".
   */
  async isOrgMember(org: string, username: string): Promise<boolean> {
    const { token } = await this.getOrgToken(org);
    try {
      await this.request(
        "GET",
        `/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(username)}`,
        token,
        "GitHub org membership",
      );
      return true;
    } catch (err) {
      if (err instanceof GithubEnterpriseError && err.kind === "not_found")
        return false;
      throw err;
    }
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    bearer: string,
    context: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; headers: Headers; data: T }> {
    let resp: Response;
    try {
      resp = await this.fetchFn(`${this.apiBase}${path}`, {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${bearer}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      // The underlying error is dropped on purpose: it must never echo headers.
      throw new GithubEnterpriseError(
        "network",
        isTimeout(err)
          ? `${context}: request timed out`
          : `${context}: network error`,
      );
    }
    let data: unknown;
    try {
      data = await resp.json();
    } catch {
      data = undefined;
    }
    if (!resp.ok) {
      const mapped = mapGithubEnterpriseError(
        resp.status,
        resp.headers,
        data,
        context,
        [bearer, this.privateKey],
      );
      if (mapped.kind === "rate_limit") {
        throw new GithubLookupRateLimitError(
          mapped,
          rateLimitResetAt(readRateLimit(resp.headers), this.now()),
        );
      }
      throw mapped;
    }
    return { status: resp.status, headers: resp.headers, data: data as T };
  }
}

function isTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}

function headerNumber(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function readRateLimit(headers: Headers): LookupRateLimit {
  const reset = headerNumber(headers, "x-ratelimit-reset");
  return {
    remaining: headerNumber(headers, "x-ratelimit-remaining"),
    resetAt: reset === null ? null : new Date(reset * 1000),
    retryAfterSeconds: headerNumber(headers, "retry-after"),
  };
}

/**
 * When to try again after a rate limit: the later of Retry-After and
 * X-RateLimit-Reset, or a default wait when GitHub gave neither.
 */
export function rateLimitResetAt(rl: LookupRateLimit, now: Date): Date {
  const candidates: number[] = [];
  if (rl.retryAfterSeconds !== null && rl.retryAfterSeconds > 0) {
    candidates.push(now.getTime() + rl.retryAfterSeconds * 1000);
  }
  if (rl.resetAt !== null) candidates.push(rl.resetAt.getTime());
  const at = candidates.length
    ? Math.max(...candidates)
    : now.getTime() + DEFAULT_RATE_LIMIT_WAIT_MS;
  return new Date(Math.max(at, now.getTime()));
}

interface RawInstallation {
  id?: number;
  account?: { login?: string; type?: string } | null;
  suspended_at?: string | null;
}

interface RawRepository {
  id: number;
  name: string;
  full_name: string;
  private?: boolean;
  archived?: boolean;
}

function toRepository(r: RawRepository): LookupRepository {
  return {
    id: r.id,
    name: r.name,
    fullName: r.full_name,
    private: r.private === true,
    archived: r.archived === true,
  };
}
