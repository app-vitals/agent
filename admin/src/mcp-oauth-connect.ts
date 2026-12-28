/**
 * admin/src/mcp-oauth-connect.ts
 * McpOAuthConnectService: the connect flow behind the admin routes. It sits
 * between the HTTP layer and the flow core (mcp-oauth-flow.ts), the token
 * store (mcp-oauth-store.ts) and the server list: probe a URL, start a
 * sign-in, finish it on the callback, and disconnect.
 *
 * The flow core is injected (McpOAuthFlowCore) so route and service tests need
 * no network. Failures leave as ApiError with the flow's safe message; no
 * method returns or logs a code, token, verifier or client secret.
 */

import type { AgentMcpServerView } from "./agent-mcp-server-contract.ts";
import { ApiError, NotFoundError } from "./errors.ts";
import { buildCimdState, cimdClientStrategy } from "./mcp-oauth-cimd.ts";
import { type DcrClientCache, dcrClientStrategy } from "./mcp-oauth-dcr.ts";
import {
  buildAuthorizationUrl,
  createPkcePair,
  createState,
  discoverOAuth,
  exchangeAuthorizationCode,
  fetchAuthorizationServerMetadata,
  McpOAuthError,
  type McpOAuthErrorCode,
  type McpOAuthFlowDeps,
  revokeToken,
  verifyAuthorizationResponse,
} from "./mcp-oauth-flow.ts";
import {
  type ManualClientConfig,
  type McpOAuthRegistrationStrategy,
  manualClientStrategy,
  selectRegistrationStrategy,
} from "./mcp-oauth-registration.ts";
import { McpOAuthSsrfError } from "./mcp-oauth-ssrf.ts";
import type {
  McpOAuthStore,
  SaveMcpOAuthConnectionInput,
} from "./mcp-oauth-store.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

/** The flow-core functions the service calls; replaceable in tests. */
export interface McpOAuthFlowCore {
  discoverOAuth: typeof discoverOAuth;
  fetchAuthorizationServerMetadata: typeof fetchAuthorizationServerMetadata;
  createPkcePair: typeof createPkcePair;
  createState: typeof createState;
  buildAuthorizationUrl: typeof buildAuthorizationUrl;
  exchangeAuthorizationCode: typeof exchangeAuthorizationCode;
  verifyAuthorizationResponse: typeof verifyAuthorizationResponse;
  revokeToken: typeof revokeToken;
}

export const defaultMcpOAuthFlowCore: McpOAuthFlowCore = {
  discoverOAuth,
  fetchAuthorizationServerMetadata,
  createPkcePair,
  createState,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  verifyAuthorizationResponse,
  revokeToken,
};

export interface McpOAuthConnectOptionsServers {
  list: (agentId: string) => Promise<AgentMcpServerView[]>;
}

export interface McpOAuthConnectOptions {
  store: Pick<
    McpOAuthStore,
    | "saveConnection"
    | "saveTokens"
    | "getConnectionSecrets"
    | "deleteConnection"
    | "createRequest"
    | "consumeRequest"
    | "setAuthType"
  >;
  servers: McpOAuthConnectOptionsServers;
  flowDeps: McpOAuthFlowDeps;
  /** Public base URL of the admin API; the redirect URI is built from it. */
  appBaseUrl: string;
  /**
   * Path under appBaseUrl that precedes `/<agentId>/mcp-servers/...` in the
   * redirect URI. Defaults to "/agents" (the API callback route); the admin
   * UI passes "/admin/agents" so the browser lands on a session-authenticated
   * route.
   */
  callbackBasePath?: string;
  flow?: McpOAuthFlowCore;
  /**
   * The shared redirect URI listed in the client metadata document (see
   * cimdRedirectUri in mcp-oauth-cimd.ts). Omitted = CIMD is not offered.
   */
  cimdRedirectUri?: string;
  /**
   * Where a dynamically registered client is remembered, per server. Omitted =
   * Dynamic Client Registration is not offered.
   */
  dcrClientCache?: (serverId: string) => DcrClientCache;
}

export type McpProbeAuthType = "none" | "oauth" | "header";

export interface McpProbeResult {
  authType: McpProbeAuthType;
  /** Discovered authorization server; set only when authType is "oauth". */
  issuer: string | null;
  scopes: string[];
  /** The authorization server advertises dynamic or document-based registration. */
  supportsAutoRegistration: boolean;
}

export interface StartMcpOAuthInput {
  clientId?: string | null;
  clientSecret?: string | null;
  /** Email of the signed-in user starting it; null for a non-user caller. */
  createdBy: string | null;
}

/** Who is finishing a sign-in, from the server-side session or API key. */
export interface McpOAuthCompleter {
  /** Signed-in user's email; null or absent for a non-user caller. */
  email?: string | null;
  isAdmin?: boolean;
}

export interface StartMcpOAuthResult {
  authorizationUrl: string;
  expiresAt: Date;
}

export interface McpOAuthCallbackResult {
  serverId: string;
  status: "connected";
  scopes: string[];
  expiresAt: Date | null;
}

export interface McpOAuthDisconnectResult {
  disconnected: true;
  /** True when every stored token was revoked at the provider. */
  revoked: boolean;
  /** Why the provider revoke failed; null when it succeeded or had no tokens. */
  revokeError: string | null;
}

// ─── Error mapping ────────────────────────────────────────────────────────────

const STATUS_BY_CODE: Record<McpOAuthErrorCode, number> = {
  not_protected: 422,
  discovery_failed: 502,
  resource_mismatch: 502,
  issuer_mismatch: 400,
  issuer_missing: 400,
  invalid_metadata: 502,
  unsupported_auth_method: 422,
  token_request_failed: 502,
  invalid_token_response: 502,
  invalid_state: 400,
  request_expired: 400,
  authorization_denied: 400,
  missing_code: 400,
  invalid_client: 422,
  no_registration: 422,
};

/** Maps a flow or fetch failure to an ApiError with a safe message. */
export function toConnectError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof McpOAuthError) {
    return new ApiError(STATUS_BY_CODE[err.code] ?? 502, err.message);
  }
  if (err instanceof McpOAuthSsrfError) {
    return new ApiError(422, `server URL is not allowed: ${err.message}`);
  }
  return new ApiError(502, "could not reach the server");
}

/**
 * A user's sign-in is finished only by that user. One with no recorded user
 * (started with an admin API key) is finished only by a platform admin.
 */
function mayComplete(
  createdBy: string | null,
  completer: McpOAuthCompleter | undefined,
): boolean {
  if (createdBy === null) return completer?.isAdmin === true;
  return completer?.email?.toLowerCase() === createdBy.toLowerCase();
}

function revokeMessage(err: unknown): string {
  if (err instanceof McpOAuthError || err instanceof McpOAuthSsrfError) {
    return err.message;
  }
  return "could not reach the authorization server";
}

// ─── Service ──────────────────────────────────────────────────────────────────

function parseHttpUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ApiError(422, "url must be a valid http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ApiError(422, "url must be a valid http(s) URL");
  }
  if (u.username || u.password) {
    throw new ApiError(422, "url must not embed credentials");
  }
  return u.href;
}

export class McpOAuthConnectService {
  private readonly flow: McpOAuthFlowCore;

  constructor(private readonly opts: McpOAuthConnectOptions) {
    this.flow = opts.flow ?? defaultMcpOAuthFlowCore;
  }

  /** The redirect URI the provider sends the user back to for this server. */
  redirectUri(agentId: string, serverId: string): string {
    const base = this.opts.appBaseUrl.replace(/\/+$/, "");
    const prefix = (this.opts.callbackBasePath ?? "/agents").replace(
      /\/+$/,
      "",
    );
    return `${base}${prefix}/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(serverId)}/oauth/callback`;
  }

  private async findServer(
    agentId: string,
    serverId: string,
  ): Promise<AgentMcpServerView> {
    const server = (await this.opts.servers.list(agentId)).find(
      (s) => s.id === serverId,
    );
    if (!server) throw new NotFoundError("MCP server not found");
    return server;
  }

  /** The registration methods this service offers, in selection order. */
  private registrationStrategies(
    serverId: string,
    manual: ManualClientConfig,
  ): McpOAuthRegistrationStrategy[] {
    const { appBaseUrl, cimdRedirectUri, dcrClientCache, flowDeps } = this.opts;
    return [
      manualClientStrategy(manual),
      ...(cimdRedirectUri
        ? [cimdClientStrategy({ publicBaseUrl: appBaseUrl })]
        : []),
      ...(dcrClientCache
        ? [
            dcrClientStrategy({
              ...flowDeps,
              cache: dcrClientCache(serverId),
            }),
          ]
        : []),
    ];
  }

  /** Reports whether a server URL needs OAuth, a pasted token or nothing. */
  async probe(rawUrl: string): Promise<McpProbeResult> {
    const url = parseHttpUrl(rawUrl);
    try {
      const d = await this.flow.discoverOAuth(url, this.opts.flowDeps);
      return {
        authType: "oauth",
        issuer: d.issuer,
        scopes: d.scopes,
        supportsAutoRegistration:
          !!d.metadata.registration_endpoint ||
          d.metadata.client_id_metadata_document_supported === true,
      };
    } catch (err) {
      if (err instanceof McpOAuthError) {
        if (err.code === "not_protected") {
          return {
            authType: "none",
            issuer: null,
            scopes: [],
            supportsAutoRegistration: false,
          };
        }
        // Challenged, but no OAuth metadata to follow: a pasted token.
        if (err.code === "discovery_failed") {
          return {
            authType: "header",
            issuer: null,
            scopes: [],
            supportsAutoRegistration: false,
          };
        }
      }
      throw toConnectError(err);
    }
  }

  /** Records a sign-in request and returns the provider's authorization URL. */
  async start(
    agentId: string,
    serverId: string,
    input: StartMcpOAuthInput,
  ): Promise<StartMcpOAuthResult> {
    const server = await this.findServer(agentId, serverId);
    if (server.transport !== "http" || !server.url) {
      throw new ApiError(422, "OAuth needs an http MCP server with a url");
    }
    try {
      const { flowDeps } = this.opts;
      const discovery = await this.flow.discoverOAuth(server.url, flowDeps);
      const serverRedirectUri = this.redirectUri(agentId, serverId);

      // A client supplied now, else one entered at an earlier connect. A stored
      // CIMD or DCR client is not a manual one: its own strategy provides it.
      const stored = input.clientId
        ? null
        : await this.opts.store.getConnectionSecrets(serverId);
      const entered =
        (stored?.registration ?? "manual") === "manual" ? stored : null;
      const context = {
        metadata: discovery.metadata,
        redirectUri: serverRedirectUri,
        scopes: discovery.scopes,
      };
      const strategy = selectRegistrationStrategy(
        this.registrationStrategies(serverId, {
          clientId: input.clientId ?? entered?.clientId,
          clientSecret: input.clientId
            ? input.clientSecret
            : entered?.clientSecret,
        }),
        context,
      );
      const client = await strategy.register(context);
      // The metadata document lists one redirect URI for every server.
      const sharedRedirectUri =
        client.kind === "cimd" ? this.opts.cimdRedirectUri : undefined;
      const redirectUri = sharedRedirectUri ?? serverRedirectUri;

      // Recorded on the request, not the server: the live connection, its
      // tokens and the server's authType change only when callback() succeeds,
      // and each pending request keeps the client it was started with.
      const connection: SaveMcpOAuthConnectionInput = {
        issuer: discovery.issuer,
        registration: client.kind,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        tokenEndpoint: discovery.metadata.token_endpoint,
        tokenEndpointAuthMethods:
          discovery.metadata.token_endpoint_auth_methods_supported ?? [],
        resource: discovery.resource,
        // Lets the next sign-in find the registered client again.
        ...(client.kind === "dcr" ? { redirectUri } : {}),
        scopes: discovery.scopes,
      };

      const random = this.flow.createState(flowDeps.random);
      // The shared callback needs the state to name the server.
      const state = sharedRedirectUri
        ? buildCimdState(random, { agentId, serverId })
        : random;
      const pkce = this.flow.createPkcePair(flowDeps.random);
      const request = await this.opts.store.createRequest({
        serverId,
        state,
        codeVerifier: pkce.verifier,
        expectedIssuer: discovery.issuer,
        issRequired:
          discovery.metadata.authorization_response_iss_parameter_supported ===
          true,
        redirectUri,
        createdBy: input.createdBy,
        connection,
      });
      const authorizationUrl = this.flow.buildAuthorizationUrl({
        metadata: discovery.metadata,
        clientId: client.clientId,
        redirectUri,
        state,
        codeChallenge: pkce.challenge,
        resource: discovery.resource,
        scopes: discovery.scopes,
      });
      return { authorizationUrl, expiresAt: request.expiresAt };
    } catch (err) {
      throw toConnectError(err);
    }
  }

  /**
   * Finishes a sign-in. The request is consumed by state first (single use;
   * a state started for another server is rejected without consuming it),
   * then the completer is matched against whoever started it, then iss and
   * error are checked, then the code is exchanged with the stored PKCE verifier
   * and the request's client. Only after all of that passes are the connection
   * and tokens saved and the server switched to oauth. With no completer the
   * sign-in is refused.
   */
  async callback(
    agentId: string,
    serverId: string,
    params: URLSearchParams,
    completer?: McpOAuthCompleter,
  ): Promise<McpOAuthCallbackResult> {
    await this.findServer(agentId, serverId);
    const state = params.get("state") ?? "";
    const consumed = await this.opts.store.consumeRequest(state, serverId);
    if (!consumed.ok) {
      throw toConnectError(
        consumed.reason === "expired"
          ? new McpOAuthError("request_expired", "sign-in request expired")
          : new McpOAuthError("invalid_state", "state is missing or invalid"),
      );
    }
    const request = consumed.request;
    if (request.serverId !== serverId) {
      throw toConnectError(
        new McpOAuthError("invalid_state", "state is missing or invalid"),
      );
    }
    if (!mayComplete(request.createdBy, completer)) {
      throw new ApiError(403, "sign-in was started by a different caller");
    }
    try {
      const verified = this.flow.verifyAuthorizationResponse({
        params,
        expectedState: state,
        expectedIssuer: request.expectedIssuer,
        issRequired: request.issRequired,
      });
      const conn = request.connection;
      if (!conn?.resource) {
        throw new McpOAuthError(
          "invalid_state",
          "no sign-in is in progress for this server",
        );
      }
      const metadata = await this.flow.fetchAuthorizationServerMetadata(
        request.expectedIssuer,
        this.opts.flowDeps,
      );
      const tokens = await this.flow.exchangeAuthorizationCode(
        {
          metadata,
          client: {
            clientId: conn.clientId,
            clientSecret: conn.clientSecret ?? null,
          },
          code: verified.code,
          codeVerifier: request.codeVerifier,
          redirectUri: request.redirectUri,
          resource: conn.resource,
          requestedScopes: conn.scopes ?? [],
        },
        this.opts.flowDeps,
      );
      await this.opts.store.saveConnection(serverId, conn);
      const saved = await this.opts.store.saveTokens(serverId, tokens);
      await this.opts.store.setAuthType(serverId, "oauth");
      return {
        serverId,
        status: "connected",
        scopes: saved.scopes,
        expiresAt: saved.expiresAt,
      };
    } catch (err) {
      throw toConnectError(err);
    }
  }

  /**
   * Revokes at the provider (RFC 7009, best effort), then deletes the stored
   * connection whatever the revoke did.
   */
  async disconnect(
    agentId: string,
    serverId: string,
  ): Promise<McpOAuthDisconnectResult> {
    await this.findServer(agentId, serverId);
    const conn = await this.opts.store.getConnectionSecrets(serverId);
    if (!conn) throw new NotFoundError("no OAuth connection for this server");

    let revokeError: string | null = null;
    const tokens: { token: string; hint: "access_token" | "refresh_token" }[] =
      [];
    if (conn.refreshToken) {
      tokens.push({ token: conn.refreshToken, hint: "refresh_token" });
    }
    if (conn.accessToken) {
      tokens.push({ token: conn.accessToken, hint: "access_token" });
    }
    if (tokens.length > 0) {
      try {
        const metadata = await this.flow.fetchAuthorizationServerMetadata(
          conn.issuer,
          this.opts.flowDeps,
        );
        for (const t of tokens) {
          try {
            await this.flow.revokeToken(
              {
                metadata,
                client: {
                  clientId: conn.clientId,
                  clientSecret: conn.clientSecret,
                },
                token: t.token,
                tokenTypeHint: t.hint,
              },
              this.opts.flowDeps,
            );
          } catch (err) {
            revokeError ??= revokeMessage(err);
          }
        }
      } catch (err) {
        revokeError = revokeMessage(err);
      }
    }

    await this.opts.store.deleteConnection(serverId);
    await this.opts.store.setAuthType(serverId, "header");
    return {
      disconnected: true,
      revoked: tokens.length > 0 && revokeError === null,
      revokeError,
    };
  }
}
