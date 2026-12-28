/**
 * admin/src/mcp-oauth-store.ts
 * McpOAuthStore — persistence for MCP OAuth connections and in-flight
 * sign-in requests.
 *
 * The client secret, access token, refresh token and PKCE verifier are
 * encrypted with TokenCrypto (AES-256-GCM via SHIPWRIGHT_ENCRYPTION_KEY)
 * before they are written. Read views carry only `has*` flags; only
 * getConnectionSecrets() and consumeRequest() decrypt, for the flow itself.
 * Wire this with makeStrictTokenCrypto() so a missing key refuses to store
 * plain text. Nothing here logs, and errors never include a stored value.
 *
 * Sign-in requests are keyed by the SHA-256 of `state` (the raw state is never
 * stored). consumeRequest() deletes the row it finds, so a state works once;
 * an expired row is consumed and rejected. A request can carry the connection
 * (client and endpoints) it was started with, encrypted, so a sign-in in
 * progress never overwrites the server's live connection.
 */

import { createHash } from "node:crypto";
import type { PrismaClient } from "../prisma/client/client.ts";
import { type Clock, SystemClock } from "./clock.ts";
import type { McpOAuthTokens } from "./mcp-oauth-flow.ts";
import type { McpOAuthRegistrationKind } from "./mcp-oauth-registration.ts";
import type { TokenCrypto } from "./token-crypto.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const MCP_AUTH_TYPES = ["none", "header", "oauth"] as const;
export type McpAuthType = (typeof MCP_AUTH_TYPES)[number];

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const MCP_OAUTH_STATUSES = [
  "pending",
  "connected",
  "reconnect_needed",
] as const;
export type McpOAuthStatus = (typeof MCP_OAUTH_STATUSES)[number];

/** Default and maximum lifetime of a sign-in request. */
export const MCP_OAUTH_REQUEST_TTL_MS = 10 * 60_000;
export const MCP_OAUTH_REQUEST_MAX_TTL_MS = 60 * 60_000;

export interface SaveMcpOAuthConnectionInput {
  issuer: string;
  registration?: McpOAuthRegistrationKind;
  clientId: string;
  /** Write-only: encrypted before it is stored. Null/omitted = public client. */
  clientSecret?: string | null;
  tokenEndpoint?: string | null;
  tokenEndpointAuthMethods?: string[];
  resource?: string | null;
  /** The redirect URI a DCR client was registered with; null otherwise. */
  redirectUri?: string | null;
  scopes?: string[];
}

/** Read shape. Never carries a secret or token value. */
export interface McpOAuthConnectionView {
  id: string;
  serverId: string;
  issuer: string;
  registration: McpOAuthRegistrationKind;
  clientId: string;
  hasClientSecret: boolean;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  tokenEndpoint: string | null;
  tokenEndpointAuthMethods: string[];
  resource: string | null;
  redirectUri: string | null;
  expiresAt: Date | null;
  scopes: string[];
  status: McpOAuthStatus;
  createdAt: Date;
  updatedAt: Date;
}

/** Decrypted connection for the flow and token refresh. Never log. */
export interface McpOAuthConnectionSecrets {
  serverId: string;
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  tokenEndpoint: string | null;
  tokenEndpointAuthMethods: string[];
  resource: string | null;
  expiresAt: Date | null;
  scopes: string[];
  status: McpOAuthStatus;
  /** How the client was obtained. */
  registration?: McpOAuthRegistrationKind;
}

export interface CreateMcpOAuthRequestInput {
  serverId: string;
  /** Raw state sent to the provider; only its hash is stored. */
  state: string;
  /** PKCE verifier; encrypted before it is stored. */
  codeVerifier: string;
  expectedIssuer: string;
  /** The AS advertised authorization_response_iss_parameter_supported. */
  issRequired: boolean;
  redirectUri: string;
  /** Who started the sign-in (set server-side from the caller). */
  createdBy?: string | null;
  /**
   * The connection to save once the sign-in succeeds. Encrypted (it may hold
   * a client secret) before it is stored.
   */
  connection?: SaveMcpOAuthConnectionInput | null;
  /** Lifetime; default MCP_OAUTH_REQUEST_TTL_MS, capped at the max. */
  ttlMs?: number;
}

export interface CreatedMcpOAuthRequest {
  id: string;
  expiresAt: Date;
}

/** A consumed sign-in request. Never log. */
export interface McpOAuthPendingRequest {
  id: string;
  serverId: string;
  codeVerifier: string;
  expectedIssuer: string;
  issRequired: boolean;
  redirectUri: string;
  createdBy: string | null;
  expiresAt: Date;
  /** The connection recorded by createRequest(); null when none was. */
  connection?: SaveMcpOAuthConnectionInput | null;
}

export type ConsumeMcpOAuthRequestResult =
  | { ok: true; request: McpOAuthPendingRequest }
  | { ok: false; reason: "unknown" | "expired" };

interface ConnectionRow {
  id: string;
  serverId: string;
  issuer: string;
  registration: string;
  clientId: string;
  clientSecretEncrypted: string | null;
  tokenEndpoint: string | null;
  tokenEndpointAuthMethods: string[];
  resource: string | null;
  redirectUri: string | null;
  accessTokenEncrypted: string | null;
  refreshTokenEncrypted: string | null;
  expiresAt: Date | null;
  scopes: string[];
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** SHA-256 hex of a state value: the lookup key for a sign-in request. */
export function hashMcpOAuthState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

function toView(row: ConnectionRow): McpOAuthConnectionView {
  return {
    id: row.id,
    serverId: row.serverId,
    issuer: row.issuer,
    registration: row.registration as McpOAuthRegistrationKind,
    clientId: row.clientId,
    hasClientSecret: row.clientSecretEncrypted !== null,
    hasAccessToken: row.accessTokenEncrypted !== null,
    hasRefreshToken: row.refreshTokenEncrypted !== null,
    tokenEndpoint: row.tokenEndpoint,
    tokenEndpointAuthMethods: row.tokenEndpointAuthMethods ?? [],
    resource: row.resource,
    redirectUri: row.redirectUri ?? null,
    expiresAt: row.expiresAt,
    scopes: row.scopes ?? [],
    status: row.status as McpOAuthStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ─── Store ────────────────────────────────────────────────────────────────────

export class McpOAuthStore {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly crypto: TokenCrypto,
    private readonly clock: Clock = SystemClock(),
  ) {}

  private encryptOrNull(value: string | null | undefined): string | null {
    return value ? this.crypto.encrypt(value) : null;
  }

  private decryptOrNull(value: string | null): string | null {
    return value === null ? null : this.crypto.decrypt(value);
  }

  /**
   * Creates or replaces the server's connection (client and endpoints).
   * Clears any stored tokens and sets status 'pending': a sign-in follows.
   */
  async saveConnection(
    serverId: string,
    input: SaveMcpOAuthConnectionInput,
  ): Promise<McpOAuthConnectionView> {
    const data = {
      issuer: input.issuer,
      registration: input.registration ?? "manual",
      clientId: input.clientId,
      clientSecretEncrypted: this.encryptOrNull(input.clientSecret),
      tokenEndpoint: input.tokenEndpoint ?? null,
      tokenEndpointAuthMethods: input.tokenEndpointAuthMethods ?? [],
      resource: input.resource ?? null,
      redirectUri: input.redirectUri ?? null,
      scopes: input.scopes ?? [],
      accessTokenEncrypted: null,
      refreshTokenEncrypted: null,
      expiresAt: null,
      status: "pending",
    };
    const row = await this.prisma.mcpOAuthConnection.upsert({
      where: { serverId },
      create: { serverId, ...data },
      update: data,
    });
    return toView(row);
  }

  /** Stores a token set and marks the connection connected. */
  async saveTokens(
    serverId: string,
    tokens: McpOAuthTokens,
  ): Promise<McpOAuthConnectionView> {
    const row = await this.prisma.mcpOAuthConnection.update({
      where: { serverId },
      data: {
        accessTokenEncrypted: this.encryptOrNull(tokens.accessToken),
        refreshTokenEncrypted: this.encryptOrNull(tokens.refreshToken),
        expiresAt: tokens.expiresAt,
        scopes: tokens.scopes,
        status: "connected",
      },
    });
    return toView(row);
  }

  async setStatus(
    serverId: string,
    status: McpOAuthStatus,
  ): Promise<McpOAuthConnectionView> {
    const row = await this.prisma.mcpOAuthConnection.update({
      where: { serverId },
      data: { status },
    });
    return toView(row);
  }

  async getConnection(
    serverId: string,
  ): Promise<McpOAuthConnectionView | null> {
    const row = await this.prisma.mcpOAuthConnection.findUnique({
      where: { serverId },
    });
    return row ? toView(row) : null;
  }

  /** Decrypted connection. For the flow and refresh only; never log. */
  async getConnectionSecrets(
    serverId: string,
  ): Promise<McpOAuthConnectionSecrets | null> {
    const row = await this.prisma.mcpOAuthConnection.findUnique({
      where: { serverId },
    });
    if (!row) return null;
    return {
      serverId: row.serverId,
      issuer: row.issuer,
      clientId: row.clientId,
      clientSecret: this.decryptOrNull(row.clientSecretEncrypted),
      accessToken: this.decryptOrNull(row.accessTokenEncrypted),
      refreshToken: this.decryptOrNull(row.refreshTokenEncrypted),
      tokenEndpoint: row.tokenEndpoint,
      tokenEndpointAuthMethods: row.tokenEndpointAuthMethods ?? [],
      resource: row.resource,
      expiresAt: row.expiresAt,
      scopes: row.scopes ?? [],
      status: row.status as McpOAuthStatus,
      registration: row.registration as McpOAuthRegistrationKind,
    };
  }

  /** Sets how the server authenticates ("none", "header" or "oauth"). */
  async setAuthType(serverId: string, authType: McpAuthType): Promise<void> {
    await this.prisma.agentMcpServer.updateMany({
      where: { id: serverId },
      data: { authType },
    });
  }

  /** Deletes the connection; false when there was none. */
  async deleteConnection(serverId: string): Promise<boolean> {
    const { count } = await this.prisma.mcpOAuthConnection.deleteMany({
      where: { serverId },
    });
    return count > 0;
  }

  /** Records an in-flight sign-in. */
  async createRequest(
    input: CreateMcpOAuthRequestInput,
  ): Promise<CreatedMcpOAuthRequest> {
    const ttl = Math.min(
      Math.max(input.ttlMs ?? MCP_OAUTH_REQUEST_TTL_MS, 1),
      MCP_OAUTH_REQUEST_MAX_TTL_MS,
    );
    const expiresAt = new Date(this.clock.now().getTime() + ttl);
    const row = await this.prisma.mcpOAuthRequest.create({
      data: {
        serverId: input.serverId,
        stateHash: hashMcpOAuthState(input.state),
        codeVerifierEncrypted: this.crypto.encrypt(input.codeVerifier),
        connectionEncrypted: input.connection
          ? this.crypto.encrypt(JSON.stringify(input.connection))
          : null,
        expectedIssuer: input.expectedIssuer,
        issRequired: input.issRequired,
        redirectUri: input.redirectUri,
        createdBy: input.createdBy ?? null,
        expiresAt,
      },
      select: { id: true, expiresAt: true },
    });
    return row;
  }

  /**
   * Looks up and deletes the request for `state`. Only one caller can win the
   * delete, so a state is single-use even under concurrent callbacks. An
   * expired request is deleted and reported as expired. With `serverId`, a
   * request started for another server is reported unknown and left in place,
   * so presenting it to the wrong callback does not burn the sign-in.
   */
  async consumeRequest(
    state: string,
    serverId?: string,
  ): Promise<ConsumeMcpOAuthRequestResult> {
    if (!state) return { ok: false, reason: "unknown" };
    const row = await this.prisma.mcpOAuthRequest.findUnique({
      where: { stateHash: hashMcpOAuthState(state) },
    });
    if (!row) return { ok: false, reason: "unknown" };
    if (serverId !== undefined && row.serverId !== serverId) {
      return { ok: false, reason: "unknown" };
    }
    const { count } = await this.prisma.mcpOAuthRequest.deleteMany({
      where: { id: row.id },
    });
    if (count === 0) return { ok: false, reason: "unknown" };
    if (row.expiresAt.getTime() <= this.clock.now().getTime()) {
      return { ok: false, reason: "expired" };
    }
    return {
      ok: true,
      request: {
        id: row.id,
        serverId: row.serverId,
        codeVerifier: this.crypto.decrypt(row.codeVerifierEncrypted),
        expectedIssuer: row.expectedIssuer,
        issRequired: row.issRequired,
        redirectUri: row.redirectUri,
        createdBy: row.createdBy,
        expiresAt: row.expiresAt,
        connection: row.connectionEncrypted
          ? (JSON.parse(
              this.crypto.decrypt(row.connectionEncrypted),
            ) as SaveMcpOAuthConnectionInput)
          : null,
      },
    };
  }

  /** Deletes every expired sign-in request; returns how many. */
  async purgeExpiredRequests(): Promise<number> {
    const { count } = await this.prisma.mcpOAuthRequest.deleteMany({
      where: { expiresAt: { lte: this.clock.now() } },
    });
    return count;
  }
}
