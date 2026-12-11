/**
 * agent/src/token-crypto.ts
 * Token encryption/decryption interface and factory for agent credential storage.
 *
 * Centralises all token crypto so every storage path encrypts and decrypts
 * automatically — callers work with plain text.
 *
 * Key: SHIPWRIGHT_ENCRYPTION_KEY — 64-char hex string (32 bytes for AES-256-GCM).
 * If unset: identity functions (plain text stored, no encryption).
 * If set but malformed: makeTokenCrypto() throws at construction — fail fast at
 * boot with an actionable message, instead of an opaque runtime 500 on the
 * first encrypted write.
 *
 * Legacy plain-text values: decrypt() catches parse errors and returns the stored
 * value as-is, so existing rows continue to work after the key is added.
 */

import { decrypt, encrypt, isValidKeyHex } from "./crypto.ts";
import { ApiError } from "./errors.ts";
import { isCiphertextShaped } from "./secret-store-classifier.ts";

export interface TokenCrypto {
  encrypt(token: string): string;
  decrypt(token: string): string;
}

/** Identity implementation — no encryption. Used as default in tests and when key is unset. */
export const identityCrypto: TokenCrypto = {
  encrypt: (s) => s,
  decrypt: (s) => s,
};

/**
 * Creates a TokenCrypto backed by AES-256-GCM using SHIPWRIGHT_ENCRYPTION_KEY.
 * Falls back to identity (plain text) if the env var is not set.
 *
 * @deprecated Lenient: decrypt returns the stored value unchanged on any
 * failure, hiding a wrong or lost key. Use makeSecretTokenCrypto().
 */
export function makeTokenCrypto(
  key = process.env.SHIPWRIGHT_ENCRYPTION_KEY,
): TokenCrypto {
  if (!key) {
    console.warn(
      "[shipwright admin] SHIPWRIGHT_ENCRYPTION_KEY not set — tokens stored in plain text",
    );
    return identityCrypto;
  }
  if (!isValidKeyHex(key)) {
    throw new Error(
      `SHIPWRIGHT_ENCRYPTION_KEY must be a 64-character hex string (32 bytes for AES-256-GCM), but got ${key.length} character(s). Generate one with: openssl rand -hex 32`,
    );
  }
  return {
    encrypt: (token) => encrypt(token, key),
    decrypt: (encrypted) => {
      try {
        return decrypt(encrypted, key);
      } catch {
        // Legacy plain-text value — return as-is so existing rows keep working.
        return encrypted;
      }
    },
  };
}

/**
 * Strict TokenCrypto for credentials that must never be stored or passed on as
 * plain text (e.g. GitHub Enterprise App private keys).
 *
 * Differences from makeTokenCrypto(): returns null when no key is configured
 * (callers must refuse to save, not fall back to identity), and decrypt()
 * throws on any failure instead of returning the stored value as legacy
 * plain text. A malformed key still throws at construction. Error messages
 * never include the input value.
 */
export function makeStrictTokenCrypto(
  key = process.env.SHIPWRIGHT_ENCRYPTION_KEY,
): TokenCrypto | null {
  if (!key) return null;
  if (!isValidKeyHex(key)) {
    throw new Error(
      `SHIPWRIGHT_ENCRYPTION_KEY must be a 64-character hex string (32 bytes for AES-256-GCM), but got ${key.length} character(s). Generate one with: openssl rand -hex 32`,
    );
  }
  return {
    encrypt: (token) => encrypt(token, key),
    decrypt: (encrypted) => decrypt(encrypted, key),
  };
}

/** Why a stored secret could not be read under strict decrypt. */
export type SecretDecryptFailureClass = "plaintext" | "undecryptable";

/**
 * Thrown by the strict secret crypto when a stored value cannot be returned as
 * a secret. The message names the failure class only, never the value.
 */
export class SecretDecryptError extends Error {
  readonly failureClass: SecretDecryptFailureClass;

  constructor(failureClass: SecretDecryptFailureClass) {
    super(
      failureClass === "plaintext"
        ? "stored secret is not encrypted (plaintext-shaped value); re-encrypt it or set SHIPWRIGHT_ALLOW_LEGACY_PLAINTEXT_SECRETS=true"
        : "stored secret could not be decrypted with the configured SHIPWRIGHT_ENCRYPTION_KEY (wrong key or corrupt ciphertext)",
    );
    this.name = "SecretDecryptError";
    this.failureClass = failureClass;
  }
}

export interface SecretTokenCryptoOptions {
  /** Defaults to SHIPWRIGHT_ENCRYPTION_KEY. */
  key?: string;
  /** Environment to read the opt-out from; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Receives the single per-process legacy plaintext warning. */
  warn?: (message: string) => void;
}

let legacyPlaintextReads = 0;
let legacyPlaintextWarned = false;

/** Number of plaintext-shaped values passed through under the opt-out. */
export function getLegacyPlaintextReadCount(): number {
  return legacyPlaintextReads;
}

/** Resets the per-process legacy plaintext counter and warning latch (tests). */
export function resetLegacyPlaintextStateForTest(): void {
  legacyPlaintextReads = 0;
  legacyPlaintextWarned = false;
}

/**
 * Shared TokenCrypto for the admin secret stores, strict by default.
 *
 * With a key, decrypt requires a ciphertext-shaped value that decrypts; a
 * plaintext-shaped value or any decrypt failure throws SecretDecryptError.
 * SHIPWRIGHT_ALLOW_LEGACY_PLAINTEXT_SECRETS=true passes plaintext-shaped values
 * through (counted, one warning per process); a ciphertext-shaped value that
 * fails to decrypt is always an error. Empty values pass through. With no key
 * this is the identity crypto, as before.
 */
export function makeSecretTokenCrypto(
  options: SecretTokenCryptoOptions = {},
): TokenCrypto {
  const key = options.key ?? process.env.SHIPWRIGHT_ENCRYPTION_KEY;
  if (!key) {
    console.warn(
      "[shipwright admin] SHIPWRIGHT_ENCRYPTION_KEY not set — tokens stored in plain text",
    );
    return identityCrypto;
  }
  if (!isValidKeyHex(key)) {
    throw new Error(
      `SHIPWRIGHT_ENCRYPTION_KEY must be a 64-character hex string (32 bytes for AES-256-GCM), but got ${key.length} character(s). Generate one with: openssl rand -hex 32`,
    );
  }
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((m: string) => console.warn(m));
  const allowLegacy = env.SHIPWRIGHT_ALLOW_LEGACY_PLAINTEXT_SECRETS === "true";
  return {
    encrypt: (token) => encrypt(token, key),
    decrypt: (stored) => {
      if (stored === "") return stored;
      if (!isCiphertextShaped(stored)) {
        if (!allowLegacy) throw new SecretDecryptError("plaintext");
        legacyPlaintextReads++;
        if (!legacyPlaintextWarned) {
          legacyPlaintextWarned = true;
          warn(
            "[shipwright admin] SHIPWRIGHT_ALLOW_LEGACY_PLAINTEXT_SECRETS=true — returning plaintext-shaped stored secrets as-is; re-encrypt them and unset this variable",
          );
        }
        return stored;
      }
      try {
        return decrypt(stored, key);
      } catch {
        throw new SecretDecryptError("undecryptable");
      }
    },
  };
}

/**
 * Turns a failed secret read into a failure for the request: a
 * SecretDecryptError is logged (store, agent id and failure class only, never a
 * value) and becomes a 500 with `message`; any other error is rethrown as is.
 */
export function failSecretRead(
  err: unknown,
  store: string,
  agentId: string,
  message: string,
): never {
  if (err instanceof SecretDecryptError) {
    console.error(
      `[shipwright admin] secret decrypt failed: store=${store} agent=${agentId} class=${err.failureClass}`,
    );
    throw new ApiError(500, message);
  }
  throw err;
}
