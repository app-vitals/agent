/**
 * admin/src/mcp-oauth-flow.ts
 * Pure OAuth flow core for connecting an OAuth-protected MCP server, per the
 * MCP authorization spec. Every side effect is injected (fetch, DNS resolver,
 * clock, randomness), and every outbound fetch goes through safeFetch (SSRF
 * rules, re-checked redirects).
 *
 * - Discovery: an unauthenticated probe reads the 401 WWW-Authenticate
 *   challenge, then protected-resource metadata (RFC 9728: the challenge's
 *   resource_metadata URL, then the path-aware and root well-known URLs),
 *   then authorization-server metadata (RFC 8414, then OIDC discovery).
 *   Metadata whose issuer or resource does not match is rejected. A server
 *   with no protected-resource metadata falls back to its origin as issuer
 *   (the earlier MCP spec revision).
 * - PKCE (S256) and the authorization URL with the RFC 8707 resource
 *   parameter.
 * - Token exchange and refresh, choosing client_secret_basic,
 *   client_secret_post or none from token_endpoint_auth_methods_supported.
 * - Callback verification: state, then iss (RFC 9207), then error, then code.
 *
 * Nothing here logs. Errors carry a stable code and, for OAuth error
 * responses, only the sanitized `error` value: never a token, code, verifier,
 * client secret, URL query string or a provider's free-text description.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { Clock } from "./clock.ts";
import { type SafeFetchDeps, safeFetch } from "./mcp-oauth-ssrf.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Returns `n` cryptographically random bytes. */
export type RandomSource = (n: number) => Uint8Array;

export interface McpOAuthFlowDeps extends SafeFetchDeps {
  clock: Clock;
  random: RandomSource;
}

export type McpOAuthErrorCode =
  | "not_protected"
  | "discovery_failed"
  | "resource_mismatch"
  | "issuer_mismatch"
  | "issuer_missing"
  | "invalid_metadata"
  | "unsupported_auth_method"
  | "token_request_failed"
  | "invalid_token_response"
  | "invalid_state"
  | "request_expired"
  | "authorization_denied"
  | "missing_code"
  | "invalid_client"
  | "no_registration";

/** Flow failure. `message` is safe to show and log; it never holds secrets. */
export class McpOAuthError extends Error {
  readonly code: McpOAuthErrorCode;
  /** Sanitized OAuth `error` value from the provider, when there was one. */
  readonly oauthError: string | null;

  constructor(code: McpOAuthErrorCode, message: string, oauthError?: string) {
    super(message);
    this.name = "McpOAuthError";
    this.code = code;
    this.oauthError = oauthError ?? null;
  }
}

/** RFC 9728 protected-resource metadata (fields this module reads). */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

/** RFC 8414 / OIDC authorization-server metadata (fields this module reads). */
export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  /** RFC 7009 token revocation endpoint. */
  revocation_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
  client_id_metadata_document_supported?: boolean;
}

export interface McpOAuthDiscovery {
  /** Value for the RFC 8707 resource parameter. */
  resource: string;
  issuer: string;
  metadata: AuthorizationServerMetadata;
  /** Scopes to request: the challenge's scope, else scopes_supported. */
  scopes: string[];
  /** Where the protected-resource metadata came from; null on the origin fallback. */
  resourceMetadataUrl: string | null;
}

export interface WwwAuthenticateChallenge {
  resourceMetadata?: string;
  scope?: string;
  error?: string;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export interface AuthorizationUrlInput {
  metadata: AuthorizationServerMetadata;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource: string;
  scopes: string[];
}

export type TokenEndpointAuthMethod =
  | "client_secret_basic"
  | "client_secret_post"
  | "none";

/** Client credentials for the token endpoint. Never log. */
export interface McpOAuthClientCredentials {
  clientId: string;
  clientSecret: string | null;
}

export interface CodeExchangeInput {
  metadata: AuthorizationServerMetadata;
  client: McpOAuthClientCredentials;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  resource: string;
  /** Used as the granted scopes when the response omits `scope`. */
  requestedScopes?: string[];
}

export interface RefreshInput {
  metadata: AuthorizationServerMetadata;
  client: McpOAuthClientCredentials;
  refreshToken: string;
  resource: string;
  requestedScopes?: string[];
}

/** Token set from the token endpoint. Never log. */
export interface McpOAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scopes: string[];
}

export interface AuthorizationResponseInput {
  params: URLSearchParams;
  expectedState: string;
  expectedIssuer: string;
  /** True when the AS advertised authorization_response_iss_parameter_supported. */
  issRequired: boolean;
}

export interface VerifiedAuthorizationResponse {
  code: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const MAX_BODY_BYTES = 1_000_000;

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** Keeps an OAuth error code to the RFC 6749 charset and a sane length. */
function sanitizeOAuthError(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.replace(/[^\x20-\x21\x23-\x5b\x5d-\x7e]/g, "").slice(0, 64);
  return v || undefined;
}

/** Reads a body as text, giving up (undefined) once it passes MAX_BODY_BYTES. */
async function readCappedText(res: Response): Promise<string | undefined> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(res: Response): Promise<unknown> {
  const len = Number(res.headers.get("content-length") ?? "0");
  if (len > MAX_BODY_BYTES) return undefined;
  const text = await readCappedText(res);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === "string")
    ? (v as string[])
    : undefined;
}

function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== "string") return false;
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** RFC 8707 canonical form: no fragment, no trailing slash on a bare origin. */
export function canonicalResourceUri(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  return url.pathname === "/" && !url.search ? url.origin : url.href;
}

// ─── WWW-Authenticate ─────────────────────────────────────────────────────────

/** Reads resource_metadata, scope and error from a Bearer challenge. */
export function parseWwwAuthenticate(
  header: string | null,
): WwwAuthenticateChallenge {
  if (!header) return {};
  const m = /(?:^|,)\s*Bearer\b(.*)$/is.exec(header);
  if (!m) return {};
  const out: WwwAuthenticateChallenge = {};
  const re =
    /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  for (const p of (m[1] as string).matchAll(re)) {
    const key = (p[1] as string).toLowerCase();
    const value = (p[2] ?? p[3] ?? "").replace(/\\(.)/g, "$1");
    if (key === "resource_metadata") out.resourceMetadata = value;
    else if (key === "scope") out.scope = value;
    else if (key === "error") out.error = value;
  }
  return out;
}

// ─── Well-known URLs ──────────────────────────────────────────────────────────

/** RFC 9728 §3.1: path-aware well-known URL first, then the root one. */
export function protectedResourceMetadataUrls(serverUrl: string): string[] {
  const url = new URL(serverUrl);
  const path = url.pathname.replace(/\/+$/, "");
  const root = `${url.origin}/.well-known/oauth-protected-resource`;
  return path ? [`${root}${path}`, root] : [root];
}

/** RFC 8414 §3.1 then OIDC discovery (path-inserted and path-appended). */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  if (!path) {
    return [
      `${url.origin}/.well-known/oauth-authorization-server`,
      `${url.origin}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ];
}

// ─── Discovery ────────────────────────────────────────────────────────────────

/** True when `resource` names the server URL or a parent path on its origin. */
function resourceCovers(resource: string, serverUrl: string): boolean {
  let r: URL;
  try {
    r = new URL(resource);
  } catch {
    return false;
  }
  const s = new URL(serverUrl);
  if (r.origin !== s.origin || r.search || r.hash) return false;
  const rp = r.pathname.replace(/\/+$/, "");
  const sp = s.pathname.replace(/\/+$/, "");
  return rp === sp || rp === "" || sp.startsWith(`${rp}/`);
}

async function probe(
  serverUrl: string,
  deps: McpOAuthFlowDeps,
): Promise<WwwAuthenticateChallenge> {
  const res = await safeFetch(
    serverUrl,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "agent-admin", version: "1" },
        },
      }),
    },
    deps,
  );
  await res.body?.cancel().catch(() => undefined);
  if (res.ok) {
    throw new McpOAuthError(
      "not_protected",
      "server accepted an unauthenticated request; OAuth is not required",
    );
  }
  return parseWwwAuthenticate(res.headers.get("www-authenticate"));
}

async function fetchProtectedResource(
  serverUrl: string,
  hint: string | undefined,
  deps: McpOAuthFlowDeps,
): Promise<{ metadata: ProtectedResourceMetadata; url: string } | null> {
  const candidates = [
    ...(hint ? [hint] : []),
    ...protectedResourceMetadataUrls(serverUrl),
  ];
  for (const url of candidates) {
    const res = await safeFetch(
      url,
      { headers: { accept: "application/json" } },
      deps,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      continue;
    }
    const json = await readJson(res);
    if (!isObject(json) || typeof json.resource !== "string") {
      throw new McpOAuthError(
        "invalid_metadata",
        "protected-resource metadata is malformed",
      );
    }
    if (!resourceCovers(json.resource, serverUrl)) {
      throw new McpOAuthError(
        "resource_mismatch",
        "protected-resource metadata names a different resource",
      );
    }
    return {
      url,
      metadata: {
        resource: json.resource,
        authorization_servers: stringArray(json.authorization_servers),
        scopes_supported: stringArray(json.scopes_supported),
      },
    };
  }
  return null;
}

function validateAsMetadata(
  json: unknown,
  issuer: string,
): AuthorizationServerMetadata {
  if (!isObject(json)) {
    throw new McpOAuthError(
      "invalid_metadata",
      "authorization server metadata is malformed",
    );
  }
  if (json.issuer !== issuer) {
    throw new McpOAuthError(
      "issuer_mismatch",
      "authorization server metadata issuer does not match",
    );
  }
  if (
    !isHttpsUrl(json.authorization_endpoint) ||
    !isHttpsUrl(json.token_endpoint)
  ) {
    throw new McpOAuthError(
      "invalid_metadata",
      "authorization server endpoints must be https URLs",
    );
  }
  const methods = stringArray(json.code_challenge_methods_supported);
  if (methods && !methods.includes("S256")) {
    throw new McpOAuthError(
      "invalid_metadata",
      "authorization server does not support PKCE S256",
    );
  }
  return {
    issuer,
    authorization_endpoint: json.authorization_endpoint,
    token_endpoint: json.token_endpoint,
    registration_endpoint: isHttpsUrl(json.registration_endpoint)
      ? json.registration_endpoint
      : undefined,
    revocation_endpoint: isHttpsUrl(json.revocation_endpoint)
      ? json.revocation_endpoint
      : undefined,
    scopes_supported: stringArray(json.scopes_supported),
    code_challenge_methods_supported: methods,
    token_endpoint_auth_methods_supported: stringArray(
      json.token_endpoint_auth_methods_supported,
    ),
    authorization_response_iss_parameter_supported:
      json.authorization_response_iss_parameter_supported === true,
    client_id_metadata_document_supported:
      json.client_id_metadata_document_supported === true,
  };
}

/**
 * Fetches authorization-server metadata for `issuer`, trying RFC 8414 then
 * OIDC well-known URLs. Metadata whose issuer differs is rejected outright.
 */
export async function fetchAuthorizationServerMetadata(
  issuer: string,
  deps: McpOAuthFlowDeps,
): Promise<AuthorizationServerMetadata> {
  for (const url of authorizationServerMetadataUrls(issuer)) {
    const res = await safeFetch(
      url,
      { headers: { accept: "application/json" } },
      deps,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      continue;
    }
    const json = await readJson(res);
    if (json === undefined) continue;
    return validateAsMetadata(json, issuer);
  }
  throw new McpOAuthError(
    "discovery_failed",
    "no authorization server metadata found",
  );
}

/**
 * Runs discovery for an MCP server URL: probe, protected-resource metadata,
 * then authorization-server metadata.
 */
export async function discoverOAuth(
  serverUrl: string,
  deps: McpOAuthFlowDeps,
): Promise<McpOAuthDiscovery> {
  const challenge = await probe(serverUrl, deps);
  const prm = await fetchProtectedResource(
    serverUrl,
    challenge.resourceMetadata,
    deps,
  );

  let issuer: string;
  let resource: string;
  if (prm) {
    const first = prm.metadata.authorization_servers?.[0];
    if (!first) {
      throw new McpOAuthError(
        "invalid_metadata",
        "protected-resource metadata lists no authorization server",
      );
    }
    issuer = first;
    resource = prm.metadata.resource;
  } else {
    issuer = new URL(serverUrl).origin;
    resource = canonicalResourceUri(serverUrl);
  }

  const metadata = await fetchAuthorizationServerMetadata(issuer, deps);
  const scopes = challenge.scope
    ? challenge.scope.split(/\s+/).filter(Boolean)
    : (prm?.metadata.scopes_supported ?? []);
  return {
    resource,
    issuer,
    metadata,
    scopes,
    resourceMetadataUrl: prm?.url ?? null,
  };
}

// ─── PKCE and authorization URL ───────────────────────────────────────────────

/** RFC 7636 verifier (32 random bytes, 43 chars) and its S256 challenge. */
export function createPkcePair(random: RandomSource): PkcePair {
  const verifier = base64url(random(32));
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Opaque, URL-safe `state` value (32 random bytes). */
export function createState(random: RandomSource): string {
  return base64url(random(32));
}

/** Authorization-code URL with PKCE S256 and the RFC 8707 resource parameter. */
export function buildAuthorizationUrl(input: AuthorizationUrlInput): string {
  const url = new URL(input.metadata.authorization_endpoint);
  const p = url.searchParams;
  p.set("response_type", "code");
  p.set("client_id", input.clientId);
  p.set("redirect_uri", input.redirectUri);
  p.set("code_challenge", input.codeChallenge);
  p.set("code_challenge_method", "S256");
  p.set("state", input.state);
  p.set("resource", input.resource);
  if (input.scopes.length > 0) p.set("scope", input.scopes.join(" "));
  return url.href;
}

// ─── Token endpoint ───────────────────────────────────────────────────────────

/**
 * Picks the client auth method. With a secret: client_secret_basic, else
 * client_secret_post, from the advertised list (RFC 8414 default when absent:
 * client_secret_basic). Without one: none (a public client).
 */
export function selectTokenEndpointAuthMethod(
  supported: string[] | undefined,
  hasSecret: boolean,
): TokenEndpointAuthMethod {
  const list = supported ?? ["client_secret_basic"];
  if (hasSecret) {
    if (list.includes("client_secret_basic")) return "client_secret_basic";
    if (list.includes("client_secret_post")) return "client_secret_post";
    throw new McpOAuthError(
      "unsupported_auth_method",
      "authorization server supports no client secret method this client can use",
    );
  }
  if (!supported || list.includes("none")) return "none";
  throw new McpOAuthError(
    "unsupported_auth_method",
    "authorization server requires a client secret",
  );
}

async function tokenRequest(
  metadata: AuthorizationServerMetadata,
  client: McpOAuthClientCredentials,
  params: Record<string, string>,
  deps: McpOAuthFlowDeps,
): Promise<Record<string, unknown>> {
  const method = selectTokenEndpointAuthMethod(
    metadata.token_endpoint_auth_methods_supported,
    !!client.clientSecret,
  );
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (method === "client_secret_basic") {
    // RFC 6749 §2.3.1: form-encode id and secret before base64.
    const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret as string)}`;
    headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
  } else {
    body.set("client_id", client.clientId);
    if (method === "client_secret_post") {
      body.set("client_secret", client.clientSecret as string);
    }
  }

  // Token endpoints have no legitimate reason to redirect, and following one
  // would re-send the code, verifier, refresh token or client secret.
  const res = await safeFetch(
    metadata.token_endpoint,
    { method: "POST", headers, body: body.toString() },
    { ...deps, maxRedirects: 0 },
  );
  const json = await readJson(res);
  if (!res.ok) {
    const oauthError = isObject(json)
      ? sanitizeOAuthError(json.error)
      : undefined;
    throw new McpOAuthError(
      "token_request_failed",
      `token endpoint returned ${res.status}${oauthError ? ` (${oauthError})` : ""}`,
      oauthError,
    );
  }
  if (!isObject(json)) {
    throw new McpOAuthError(
      "invalid_token_response",
      "token response is not a JSON object",
    );
  }
  return json;
}

function parseTokens(
  json: Record<string, unknown>,
  now: Date,
  fallbackScopes: string[],
  previousRefreshToken: string | null,
): McpOAuthTokens {
  if (typeof json.access_token !== "string" || !json.access_token) {
    throw new McpOAuthError(
      "invalid_token_response",
      "token response has no access_token",
    );
  }
  if (
    typeof json.token_type !== "string" ||
    json.token_type.toLowerCase() !== "bearer"
  ) {
    throw new McpOAuthError(
      "invalid_token_response",
      "token response is not a bearer token",
    );
  }
  const expiresIn =
    typeof json.expires_in === "number"
      ? json.expires_in
      : typeof json.expires_in === "string"
        ? Number(json.expires_in)
        : Number.NaN;
  return {
    accessToken: json.access_token,
    refreshToken:
      typeof json.refresh_token === "string" && json.refresh_token
        ? json.refresh_token
        : previousRefreshToken,
    expiresAt:
      Number.isFinite(expiresIn) && expiresIn > 0
        ? new Date(now.getTime() + expiresIn * 1000)
        : null,
    scopes:
      typeof json.scope === "string"
        ? json.scope.split(/\s+/).filter(Boolean)
        : fallbackScopes,
  };
}

/** Exchanges an authorization code (with its PKCE verifier) for tokens. */
export async function exchangeAuthorizationCode(
  input: CodeExchangeInput,
  deps: McpOAuthFlowDeps,
): Promise<McpOAuthTokens> {
  const json = await tokenRequest(
    input.metadata,
    input.client,
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
      resource: input.resource,
    },
    deps,
  );
  return parseTokens(json, deps.clock.now(), input.requestedScopes ?? [], null);
}

/** Refresh-token grant. Keeps the old refresh token when none is returned. */
export async function refreshAccessToken(
  input: RefreshInput,
  deps: McpOAuthFlowDeps,
): Promise<McpOAuthTokens> {
  const json = await tokenRequest(
    input.metadata,
    input.client,
    {
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
      resource: input.resource,
    },
    deps,
  );
  return parseTokens(
    json,
    deps.clock.now(),
    input.requestedScopes ?? [],
    input.refreshToken,
  );
}

// ─── Revocation ───────────────────────────────────────────────────────────────

export interface RevokeTokenInput {
  metadata: AuthorizationServerMetadata;
  client: McpOAuthClientCredentials;
  token: string;
  tokenTypeHint?: "access_token" | "refresh_token";
}

/**
 * RFC 7009 revocation. Throws McpOAuthError("token_request_failed") when the
 * provider has no revocation endpoint or answers non-2xx; callers treat that
 * as best effort.
 */
export async function revokeToken(
  input: RevokeTokenInput,
  deps: McpOAuthFlowDeps,
): Promise<void> {
  const endpoint = input.metadata.revocation_endpoint;
  if (!endpoint) {
    throw new McpOAuthError(
      "token_request_failed",
      "authorization server has no revocation endpoint",
    );
  }
  const method = selectTokenEndpointAuthMethod(
    input.metadata.token_endpoint_auth_methods_supported,
    !!input.client.clientSecret,
  );
  const body = new URLSearchParams({ token: input.token });
  if (input.tokenTypeHint) body.set("token_type_hint", input.tokenTypeHint);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
  };
  if (method === "client_secret_basic") {
    const pair = `${encodeURIComponent(input.client.clientId)}:${encodeURIComponent(input.client.clientSecret as string)}`;
    headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
  } else {
    body.set("client_id", input.client.clientId);
    if (method === "client_secret_post") {
      body.set("client_secret", input.client.clientSecret as string);
    }
  }
  const res = await safeFetch(
    endpoint,
    { method: "POST", headers, body: body.toString() },
    { ...deps, maxRedirects: 0 },
  );
  await res.body?.cancel().catch(() => undefined);
  if (!res.ok) {
    throw new McpOAuthError(
      "token_request_failed",
      `revocation endpoint returned ${res.status}`,
    );
  }
}

// ─── Callback ─────────────────────────────────────────────────────────────────

/**
 * Verifies the authorization response on the callback: state, then iss
 * (RFC 9207: a present iss must equal the expected issuer; a missing iss is
 * rejected when the AS advertised support), then an error response, then the
 * code. Returns the code.
 */
export function verifyAuthorizationResponse(
  input: AuthorizationResponseInput,
): VerifiedAuthorizationResponse {
  const { params } = input;
  const state = params.get("state");
  if (!state || !constantTimeEqual(state, input.expectedState)) {
    throw new McpOAuthError("invalid_state", "state is missing or invalid");
  }
  const iss = params.get("iss");
  if (iss !== null) {
    if (iss !== input.expectedIssuer) {
      throw new McpOAuthError(
        "issuer_mismatch",
        "authorization response issuer does not match",
      );
    }
  } else if (input.issRequired) {
    throw new McpOAuthError(
      "issuer_missing",
      "authorization response has no issuer",
    );
  }
  const error = params.get("error");
  if (error !== null) {
    const oauthError = sanitizeOAuthError(error);
    throw new McpOAuthError(
      "authorization_denied",
      `authorization failed${oauthError ? ` (${oauthError})` : ""}`,
      oauthError,
    );
  }
  const code = params.get("code");
  if (!code) {
    throw new McpOAuthError(
      "missing_code",
      "authorization response has no code",
    );
  }
  return { code };
}
