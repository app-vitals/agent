/**
 * agent/src/runtime/github-app-auth.ts
 *
 * GitHub App authentication module.
 *
 * Provides installation-token management with caching and proactive refresh,
 * plus one-shot lookups of the App's bot identity (for git author config) and
 * of an installation's owner.
 * Built for dependency injection so it's testable.
 */

import { createAppAuth } from "@octokit/auth-app";
import { type Clock, SystemClock } from "./clock.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

interface InstallationAuthResult {
  token: string;
  expiresAt: string;
  type: string;
  tokenType: string;
}

type AuthFunction = (params?: {
  type: string;
  installationId?: number;
  /** Limits the token to these repos (the access_tokens `repositories` param). */
  repositoryNames?: string[];
}) => Promise<InstallationAuthResult>;

export interface BotIdentity {
  slug: string;
  name: string;
  userId: number;
}

export type FetchFn = typeof fetch;

// ─── GitHubTokenManager ───────────────────────────────────────────────────────

interface TokenCache {
  token: string;
  expiresAt: Date;
  /** The repo limit the token was minted with (JSON of the names, or ""). */
  limitKey: string;
}

const REFRESH_BUFFER_MS = 5 * 60 * 1000; // 5 minutes
const REFRESH_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

export class GitHubTokenManager {
  private readonly auth: AuthFunction;
  private readonly installationId: number;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly clock: Clock;
  private readonly getRepositoryNames: (() => string[] | undefined) | undefined;
  private cache: TokenCache | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: {
    auth: AuthFunction;
    installationId: number;
    setIntervalFn?: typeof setInterval;
    clearIntervalFn?: typeof clearInterval;
    clock?: Clock;
    /**
     * Read on every getToken. Names restrict the token to those repos; a
     * change re-mints even a fresh cached token. May throw to refuse the
     * mint (nothing is minted or cached then). Undefined: unrestricted.
     */
    getRepositoryNames?: () => string[] | undefined;
  }) {
    this.auth = opts.auth;
    this.getRepositoryNames = opts.getRepositoryNames;
    this.installationId = opts.installationId;
    this.setIntervalFn = opts.setIntervalFn ?? setInterval;
    this.clearIntervalFn = opts.clearIntervalFn ?? clearInterval;
    this.clock = opts.clock ?? SystemClock();
  }

  async getToken(): Promise<string> {
    const names = this.getRepositoryNames?.();
    const limitKey =
      names === undefined ? "" : JSON.stringify([...names].sort());
    if (
      this.cache &&
      this.cache.limitKey === limitKey &&
      !this.isNearExpiry(this.cache.expiresAt)
    ) {
      return this.cache.token;
    }

    const result = await this.auth({
      type: "installation",
      installationId: this.installationId,
      ...(names !== undefined ? { repositoryNames: names } : {}),
    });

    this.cache = {
      token: result.token,
      expiresAt: new Date(result.expiresAt),
      limitKey,
    };

    return result.token;
  }

  startBackgroundRefresh(onRefresh: (token: string) => Promise<void>): void {
    this.stopBackgroundRefresh();

    this.refreshTimer = this.setIntervalFn(async () => {
      try {
        const token = await this.refreshToken();
        await onRefresh(token);
      } catch (err) {
        console.error("[github-app-auth] background refresh failed:", err);
      }
    }, REFRESH_INTERVAL_MS);
  }

  stopBackgroundRefresh(): void {
    if (this.refreshTimer !== null) {
      this.clearIntervalFn(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private isNearExpiry(expiresAt: Date): boolean {
    return (
      expiresAt.getTime() - this.clock.now().getTime() <= REFRESH_BUFFER_MS
    );
  }

  private async refreshToken(): Promise<string> {
    this.cache = null;
    return this.getToken();
  }
}

/** The slice of a synced GitHub App the token manager and bot identity need. */
export interface GitHubAppCredentials {
  appId: string;
  privateKey: string;
  pinnedId: number | null;
}

export function createGitHubTokenManager(
  source: GitHubAppCredentials,
  getRepositoryNames?: () => string[],
): GitHubTokenManager {
  const { appId, privateKey, pinnedId: installationId } = source;

  if (!appId || !privateKey || !installationId) {
    throw new Error(
      "GitHub App is missing its id, private key or pinned installation id",
    );
  }

  const appAuth = createAppAuth({ appId, privateKey });
  const auth: AuthFunction = async (params) =>
    appAuth(
      params as Parameters<typeof appAuth>[0],
    ) as Promise<InstallationAuthResult>;

  return new GitHubTokenManager({ auth, installationId, getRepositoryNames });
}

const API_HEADERS: Readonly<Record<string, string>> = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};

/** Headers for a request authenticated as the App itself (App JWT). */
async function appJwtHeaders(
  appId: string,
  privateKey: string,
): Promise<Record<string, string>> {
  const appAuth = createAppAuth({ appId, privateKey });
  const { token: jwt } = (await appAuth({ type: "app" })) as { token: string };
  return { Authorization: `Bearer ${jwt}`, ...API_HEADERS };
}

/**
 * Exported (in addition to getBotIdentity) so tests can inject a fake
 * `fetchFn` and exercise the GitHub API error branches without a real
 * network call or a live GitHub App installation.
 */
export async function fetchBotIdentity(
  appId: string,
  privateKey: string,
  fetchFn: FetchFn = fetch,
): Promise<BotIdentity> {
  const headers = await appJwtHeaders(appId, privateKey);

  const appResp = await fetchFn("https://api.github.com/app", { headers });
  if (!appResp.ok) {
    throw new Error(`GET /app failed: ${appResp.status} ${appResp.statusText}`);
  }
  const { slug, name } = (await appResp.json()) as {
    slug: string;
    name: string;
  };

  const userUrl = `https://api.github.com/users/${encodeURIComponent(`${slug}[bot]`)}`;
  const userResp = await fetchFn(userUrl, { headers: API_HEADERS });
  if (!userResp.ok) {
    throw new Error(
      `GET /users/${slug}[bot] failed: ${userResp.status} ${userResp.statusText}`,
    );
  }
  const { id: userId } = (await userResp.json()) as { id: number };

  return { slug, name, userId };
}

/** The account login an installation belongs to. */
export async function fetchInstallationOwner(
  appId: string,
  privateKey: string,
  installationId: number,
  fetchFn: FetchFn = fetch,
): Promise<string> {
  const headers = await appJwtHeaders(appId, privateKey);
  const path = `/app/installations/${installationId}`;
  const resp = await fetchFn(`https://api.github.com${path}`, { headers });
  if (!resp.ok) {
    throw new Error(`GET ${path} failed: ${resp.status} ${resp.statusText}`);
  }
  const { account } = (await resp.json()) as {
    account?: { login?: string } | null;
  };
  if (!account?.login) {
    throw new Error(`GET ${path} returned no account login`);
  }
  return account.login;
}

export function getBotIdentity(
  source: GitHubAppCredentials,
): Promise<BotIdentity> {
  const { appId, privateKey } = source;

  if (!appId || !privateKey) {
    throw new Error("GitHub App is missing its id or private key");
  }

  return fetchBotIdentity(appId, privateKey);
}
