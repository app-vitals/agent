/**
 * admin/src/mcp-oauth-token-resolver.ts
 * McpOAuthTokenResolver — a fresh access token for an OAuth MCP server.
 *
 * resolveAccessToken() returns the stored access token, refreshing it first
 * when it is missing or expires within REFRESH_SKEW_MS. A refresh runs under
 * a per-connection Postgres transaction-scoped advisory lock (across admin
 * replicas) plus an in-process single-flight map (within one), and re-reads
 * the connection after taking the lock so a caller that lost the race uses the
 * winner's tokens instead of spending the refresh token twice.
 *
 * It resolves to null (no credential) rather than throwing when the
 * connection needs a sign-in or a refresh fails. `invalid_grant` marks the
 * connection 'reconnect_needed'; other failures leave the status alone.
 * Nothing here logs or throws a token or secret.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import type { Clock } from "./clock.ts";
import {
  type AuthorizationServerMetadata,
  McpOAuthError,
  type McpOAuthFlowDeps,
  refreshAccessToken,
} from "./mcp-oauth-flow.ts";
import type {
  McpOAuthConnectionSecrets,
  McpOAuthStore,
} from "./mcp-oauth-store.ts";

/** Refresh when the access token expires within this window. */
export const REFRESH_SKEW_MS = 2 * 60_000;

/** Upper bound for the lock transaction (covers the token request). */
const LOCK_TX_TIMEOUT_MS = 30_000;

export interface McpOAuthTokenResolverDeps {
  prisma: PrismaClient;
  store: McpOAuthStore;
  /** Token-request transport (fetch, DNS resolver, clock). */
  flow: Pick<
    McpOAuthFlowDeps,
    "fetch" | "resolve" | "maxRedirects" | "timeoutMs"
  >;
  clock: Clock;
}

export interface ResolveAccessTokenOptions {
  serverId: string;
  /** RFC 8707 resource when the connection has none (the server URL). */
  fallbackResource?: string | null;
}

function isFresh(conn: McpOAuthConnectionSecrets, now: Date): boolean {
  if (!conn.accessToken) return false;
  if (!conn.expiresAt) return true;
  return conn.expiresAt.getTime() - now.getTime() > REFRESH_SKEW_MS;
}

export class McpOAuthTokenResolver {
  private readonly inFlight = new Map<string, Promise<string | null>>();

  constructor(private readonly deps: McpOAuthTokenResolverDeps) {}

  /** A usable access token, or null when the server has no credential. */
  async resolveAccessToken(
    opts: ResolveAccessTokenOptions,
  ): Promise<string | null> {
    const conn = await this.deps.store.getConnectionSecrets(opts.serverId);
    if (!conn || conn.status !== "connected") return null;
    if (isFresh(conn, this.deps.clock.now())) return conn.accessToken;

    const existing = this.inFlight.get(opts.serverId);
    if (existing) return existing;
    const run = this.refreshLocked(opts).finally(() => {
      this.inFlight.delete(opts.serverId);
    });
    this.inFlight.set(opts.serverId, run);
    return run;
  }

  private async refreshLocked(
    opts: ResolveAccessTokenOptions,
  ): Promise<string | null> {
    const { serverId } = opts;
    try {
      return await this.deps.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${serverId}))`;
          // Re-read: another replica may have refreshed while we waited.
          const conn = await this.deps.store.getConnectionSecrets(serverId);
          if (!conn || conn.status !== "connected") return null;
          if (isFresh(conn, this.deps.clock.now())) return conn.accessToken;
          return await this.refresh(conn, opts.fallbackResource ?? null);
        },
        { timeout: LOCK_TX_TIMEOUT_MS, maxWait: LOCK_TX_TIMEOUT_MS },
      );
    } catch {
      // Lock or storage failure: no credential, status unchanged.
      return null;
    }
  }

  private async refresh(
    conn: McpOAuthConnectionSecrets,
    fallbackResource: string | null,
  ): Promise<string | null> {
    const { store, clock, flow } = this.deps;
    if (!conn.tokenEndpoint || !conn.refreshToken) {
      await store.setStatus(conn.serverId, "reconnect_needed");
      return null;
    }
    const metadata: AuthorizationServerMetadata = {
      issuer: conn.issuer,
      authorization_endpoint: "",
      token_endpoint: conn.tokenEndpoint,
      token_endpoint_auth_methods_supported: conn.tokenEndpointAuthMethods,
    };
    try {
      const tokens = await refreshAccessToken(
        {
          metadata,
          client: { clientId: conn.clientId, clientSecret: conn.clientSecret },
          refreshToken: conn.refreshToken,
          resource: conn.resource ?? fallbackResource ?? "",
          requestedScopes: conn.scopes,
        },
        {
          ...flow,
          clock,
          random: (n) => crypto.getRandomValues(new Uint8Array(n)),
        },
      );
      await store.saveTokens(conn.serverId, tokens);
      return tokens.accessToken;
    } catch (err) {
      if (err instanceof McpOAuthError && err.oauthError === "invalid_grant") {
        await store.setStatus(conn.serverId, "reconnect_needed");
      }
      return null;
    }
  }
}
