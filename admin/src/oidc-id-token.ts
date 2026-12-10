/**
 * admin/src/oidc-id-token.ts
 * OIDC ID token validation built on Hono's JWKS verification.
 *
 * Accepts RS256 only, requires a key id, and checks signature, issuer,
 * audience, expiry, not-before and nonce. Discovery documents and key sets
 * are cached in memory; an unknown key id triggers one key-set refetch
 * (key rotation), at most once per URL per cooldown window, and concurrent
 * fetches of one URL share a single request. Each fetch is bounded by a
 * timeout so a hung request cannot pin the shared in-flight promise. The
 * fetch function is injectable. Network, timeout and parse failures surface
 * as OidcIdTokenError. Error messages never include the token.
 */

import { decodeHeader, verifyWithJwks } from "hono/utils/jwt/jwt";
import type { HonoJsonWebKey } from "hono/utils/jwt/jws";

// ─── Constants ──────────────────────────────────────────────────────────────

export const GOOGLE_ISSUER: string = "https://accounts.google.com";
export const GOOGLE_JWKS_URL: string =
  "https://www.googleapis.com/oauth2/v3/certs";
const CACHE_TTL_MS = 60 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const FETCH_TIMEOUT_MS = 5 * 1000;
const CLOCK_TOLERANCE_SECONDS = 60;

// ─── Types ──────────────────────────────────────────────────────────────────

export interface OidcKeySource {
  /** Resolves the JWKS URL (may fetch a discovery document). */
  getJwksUrl(): Promise<string>;
}

export interface OidcIdTokenClaims {
  sub: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nonce?: string;
  [claim: string]: unknown;
}

export interface ValidateIdTokenOptions {
  token: string;
  /** Accepted issuers. */
  issuers: readonly string[];
  /** Client id the token must be issued for. */
  clientId: string;
  expectedNonce: string;
  keySource: OidcKeySource;
  keyCache?: OidcKeyCache;
  now?: () => number;
}

export interface OidcKeyCacheOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  /** Minimum interval between forced (unknown key id) refetches of one URL. */
  refreshCooldownMs?: number;
  /** Abort a discovery or key set fetch after this many milliseconds. */
  fetchTimeoutMs?: number;
}

export class OidcIdTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcIdTokenError";
  }
}

// ─── Key cache ──────────────────────────────────────────────────────────────

interface CachedKeys {
  keys: HonoJsonWebKey[];
  fetchedAt: number;
}

/**
 * In-memory JWKS cache with an injectable fetch function. Forced refetches
 * are rate limited per URL (the key id is checked before the signature, so
 * any token can request one) and concurrent fetches share one request.
 */
export class OidcKeyCache {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly refreshCooldownMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly entries = new Map<string, CachedKeys>();
  private readonly lastForcedAt = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<HonoJsonWebKey[]>>();

  constructor(opts?: OidcKeyCacheOptions) {
    this.fetchFn = opts?.fetchFn ?? fetch;
    this.now = opts?.now ?? Date.now;
    this.ttlMs = opts?.ttlMs ?? CACHE_TTL_MS;
    this.refreshCooldownMs = opts?.refreshCooldownMs ?? REFRESH_COOLDOWN_MS;
    this.fetchTimeoutMs = opts?.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  }

  /**
   * Fetches and parses a JSON document. The timeout covers the response
   * body too; network, timeout and parse failures become OidcIdTokenError
   * without the underlying cause.
   */
  async getJson(url: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      });
    } catch {
      throw new OidcIdTokenError(`Fetching ${url} failed`);
    }
    if (!res.ok) {
      throw new OidcIdTokenError(`Fetching ${url} failed (${res.status})`);
    }
    try {
      return await res.json();
    } catch {
      throw new OidcIdTokenError(`Fetching ${url} failed (invalid JSON)`);
    }
  }

  async getKeys(url: string, forceRefresh = false): Promise<HonoJsonWebKey[]> {
    const pending = this.inFlight.get(url);
    if (pending) return pending;
    const hit = this.entries.get(url);
    if (hit) {
      const fresh = this.now() - hit.fetchedAt < this.ttlMs;
      if (!forceRefresh && fresh) return hit.keys;
      const last = this.lastForcedAt.get(url);
      if (
        forceRefresh &&
        fresh &&
        last !== undefined &&
        this.now() - last < this.refreshCooldownMs
      ) {
        return hit.keys; // cooling down: serve the cached set
      }
    }
    if (forceRefresh) this.lastForcedAt.set(url, this.now());
    const request = this.fetchKeys(url).finally(() => {
      this.inFlight.delete(url);
    });
    this.inFlight.set(url, request);
    return request;
  }

  private async fetchKeys(url: string): Promise<HonoJsonWebKey[]> {
    const body = (await this.getJson(url)) as { keys?: unknown } | null;
    if (!body || !Array.isArray(body.keys)) {
      throw new OidcIdTokenError("Invalid JWKS response");
    }
    const keys = body.keys as HonoJsonWebKey[];
    this.entries.set(url, { keys, fetchedAt: this.now() });
    return keys;
  }
}

// ─── Key sources ────────────────────────────────────────────────────────────

/** Okta: the JWKS URL comes from the issuer's discovery document (cached). */
export function oktaKeySource(
  issuer: string,
  cache: OidcKeyCache,
  now: () => number = Date.now,
  ttlMs: number = CACHE_TTL_MS,
): OidcKeySource {
  let cached: { url: string; at: number } | undefined;
  return {
    async getJwksUrl() {
      if (cached && now() - cached.at < ttlMs) return cached.url;
      const base = issuer.replace(/\/+$/, "");
      const doc = (await cache.getJson(
        `${base}/.well-known/openid-configuration`,
      )) as { issuer?: unknown; jwks_uri?: unknown } | null;
      if (!doc || typeof doc.jwks_uri !== "string") {
        throw new OidcIdTokenError("Discovery document has no jwks_uri");
      }
      // OIDC Discovery 1.0 §4.3: issuer is required and must match exactly.
      if (doc.issuer !== issuer) {
        throw new OidcIdTokenError("Discovery document issuer mismatch");
      }
      cached = { url: doc.jwks_uri, at: now() };
      return doc.jwks_uri;
    },
  };
}

/** Google: pinned issuer(s) and a pinned key set URL. */
export const GOOGLE_ISSUERS: readonly string[] = [
  GOOGLE_ISSUER,
  "accounts.google.com",
];
export const googleKeySource: OidcKeySource = {
  getJwksUrl: async () => GOOGLE_JWKS_URL,
};

// ─── Validation ─────────────────────────────────────────────────────────────

function fail(reason: string): never {
  throw new OidcIdTokenError(`ID token rejected: ${reason}`);
}

export async function validateIdToken(
  opts: ValidateIdTokenOptions,
): Promise<OidcIdTokenClaims> {
  const { token, issuers, clientId, expectedNonce, keySource } = opts;
  const cache = opts.keyCache ?? new OidcKeyCache();
  const nowSec = Math.floor((opts.now ?? Date.now)() / 1000);

  if (!expectedNonce) fail("no expected nonce");

  let header: { alg?: unknown; kid?: unknown };
  try {
    header = decodeHeader(token);
  } catch {
    return fail("malformed token");
  }
  if (header.alg !== "RS256") fail("algorithm not allowed");
  if (typeof header.kid !== "string" || !header.kid) fail("missing key id");

  let keys: HonoJsonWebKey[];
  try {
    const jwksUrl = await keySource.getJwksUrl();
    keys = await cache.getKeys(jwksUrl);
    if (!keys.some((k) => k.kid === header.kid)) {
      // Key rotation: refetch once (rate limited per URL by the cache).
      keys = await cache.getKeys(jwksUrl, true);
    }
  } catch (err) {
    if (err instanceof OidcIdTokenError) throw err;
    return fail("signing keys unavailable");
  }
  if (!keys.some((k) => k.kid === header.kid)) fail("unknown key id");

  let payload: Record<string, unknown>;
  try {
    // Hono checks signature, alg/kid match and audience. Expiry and issuer
    // are checked below (clock tolerance, multiple issuers, exp required).
    payload = await verifyWithJwks(token, {
      keys,
      allowedAlgorithms: ["RS256"],
      verification: { aud: clientId, exp: false, nbf: false, iat: false },
    });
  } catch {
    return fail("signature or audience invalid");
  }

  if (typeof payload.iss !== "string" || !issuers.includes(payload.iss)) {
    fail("issuer not accepted");
  }
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    fail("missing expiry");
  }
  if (payload.exp + CLOCK_TOLERANCE_SECONDS <= nowSec) fail("token expired");
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
      fail("invalid not-before");
    }
    if (payload.nbf - CLOCK_TOLERANCE_SECONDS > nowSec)
      fail("token not yet valid");
  }
  if (payload.nonce !== expectedNonce) fail("nonce mismatch");
  if (typeof payload.sub !== "string" || !payload.sub) fail("missing subject");

  return payload as OidcIdTokenClaims;
}
