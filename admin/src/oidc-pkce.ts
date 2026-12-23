/**
 * admin/src/oidc-pkce.ts
 * PKCE (RFC 7636) and OIDC nonce helpers for the admin login flow, plus
 * (de)serialisation of the `oauth_state` cookie payload that carries them.
 */

import { createHash, randomBytes } from "node:crypto";

/** Fields stored in the oauth_state cookie (JSON). */
export interface OAuthStatePayload {
  /** CSRF value, compared with the `state` query param on callback. */
  nonce: string;
  /** PKCE code verifier, sent on the token exchange. */
  codeVerifier: string;
  /** OIDC nonce, sent on the authorization request. */
  oidcNonce: string;
  returnTo?: string;
}

/** A validated oauth_state cookie read back on callback. */
export interface ParsedOAuthState {
  nonce: string;
  codeVerifier: string;
  oidcNonce: string;
  returnTo: string | undefined;
}

/** 32 random bytes -> 43 URL-safe chars (the RFC 7636 minimum length). */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

/** S256 challenge: BASE64URL(SHA256(ASCII(verifier))). */
export function deriveCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Random OIDC nonce, independent of the CSRF value and the verifier. */
export function generateOidcNonce(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Parse a raw oauth_state cookie. Returns null when it is missing, malformed,
 * or lacks the CSRF value, verifier or nonce (e.g. a login started before PKCE
 * was introduced).
 */
export function parseOAuthStateCookie(
  raw: string | undefined,
): ParsedOAuthState | null {
  if (!raw) return null;
  let parsed: Partial<OAuthStatePayload> | null;
  try {
    parsed = JSON.parse(raw) as Partial<OAuthStatePayload> | null;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { nonce, codeVerifier, oidcNonce, returnTo } = parsed;
  if (
    typeof nonce !== "string" ||
    !nonce ||
    typeof codeVerifier !== "string" ||
    !codeVerifier ||
    typeof oidcNonce !== "string" ||
    !oidcNonce
  ) {
    return null;
  }
  return {
    nonce,
    codeVerifier,
    oidcNonce,
    returnTo: typeof returnTo === "string" ? returnTo : undefined,
  };
}
