/**
 * agent/src/token-crypto.unit.test.ts
 * Unit tests for the crypto round-trip (AES-256-GCM).
 * Pure logic — no I/O, no DB, no network.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { decrypt, encrypt, isValidKeyHex } from "./crypto.ts";
import {
  getLegacyPlaintextReadCount,
  identityCrypto,
  makeSecretTokenCrypto,
  makeStrictTokenCrypto,
  makeTokenCrypto,
  resetLegacyPlaintextStateForTest,
  SecretDecryptError,
} from "./token-crypto.ts";

// ─── Test key ─────────────────────────────────────────────────────────────────
// A known 64-char hex key (32 bytes) for deterministic tests.
const TEST_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

// ─── crypto.ts: encrypt / decrypt ─────────────────────────────────────────────

describe("encrypt / decrypt (AES-256-GCM)", () => {
  it("round-trips a plain ASCII string", () => {
    const plaintext = "hello world";
    const encrypted = encrypt(plaintext, TEST_KEY);
    expect(decrypt(encrypted, TEST_KEY)).toBe(plaintext);
  });

  it("round-trips an empty string", () => {
    const plaintext = "";
    const encrypted = encrypt(plaintext, TEST_KEY);
    expect(decrypt(encrypted, TEST_KEY)).toBe(plaintext);
  });

  it("round-trips a unicode string", () => {
    const plaintext = "こんにちは世界 🌍 — café résumé naïve";
    const encrypted = encrypt(plaintext, TEST_KEY);
    expect(decrypt(encrypted, TEST_KEY)).toBe(plaintext);
  });

  it("round-trips a 4096-byte value", () => {
    const plaintext = "x".repeat(4096);
    const encrypted = encrypt(plaintext, TEST_KEY);
    expect(decrypt(encrypted, TEST_KEY)).toBe(plaintext);
  });

  it("produces a different ciphertext on each call (random IV)", () => {
    const plaintext = "same input";
    const enc1 = encrypt(plaintext, TEST_KEY);
    const enc2 = encrypt(plaintext, TEST_KEY);
    expect(enc1).not.toBe(enc2);
  });

  it("encrypted format is iv:ciphertext:authTag (3 colon-separated parts)", () => {
    const encrypted = encrypt("test", TEST_KEY);
    const parts = encrypted.split(":");
    expect(parts.length).toBe(3);
    // IV is 12 bytes = 24 hex chars
    expect(parts[0]).toHaveLength(24);
    // Auth tag is 16 bytes = 32 hex chars
    expect(parts[2]).toHaveLength(32);
  });

  it("throws on invalid encrypted format (wrong part count)", () => {
    expect(() => decrypt("notvalid", TEST_KEY)).toThrow(
      "Invalid encrypted format",
    );
  });

  it("throws when auth tag is wrong (tampered ciphertext)", () => {
    const encrypted = encrypt("secret", TEST_KEY);
    const parts = encrypted.split(":");
    // Flip one char in the ciphertext
    parts[1] = parts[1]
      ? parts[1].slice(0, -2) + (parts[1].slice(-2) === "ff" ? "00" : "ff")
      : "00";
    const tampered = parts.join(":");
    expect(() => decrypt(tampered, TEST_KEY)).toThrow();
  });
});

// ─── isValidKeyHex ─────────────────────────────────────────────────────────────

describe("isValidKeyHex", () => {
  it("accepts a 64-char lowercase hex string", () => {
    expect(isValidKeyHex(TEST_KEY)).toBe(true);
  });

  it("accepts uppercase hex", () => {
    expect(isValidKeyHex("A".repeat(64))).toBe(true);
  });

  it("rejects a 32-char value (the chart's old randAlphaNum output length)", () => {
    expect(isValidKeyHex("a".repeat(32))).toBe(false);
  });

  it("rejects a 64-char string with non-hex characters", () => {
    expect(isValidKeyHex("z".repeat(64))).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isValidKeyHex("")).toBe(false);
  });
});

// ─── makeTokenCrypto — key validation (via injected key, no env mutation) ───────

describe("makeTokenCrypto — key validation", () => {
  it("returns identityCrypto when the key is undefined", () => {
    const crypto = makeTokenCrypto(undefined);
    expect(crypto.encrypt("t")).toBe("t");
    expect(crypto.decrypt("t")).toBe("t");
  });

  it("returns identityCrypto when the key is an empty string", () => {
    expect(makeTokenCrypto("").encrypt("t")).toBe("t");
  });

  it("throws an actionable error when the key is 32 chars (the old chart bug)", () => {
    expect(() => makeTokenCrypto("a".repeat(32))).toThrow(
      /64-character hex string/,
    );
  });

  it("throws when the key contains non-hex characters", () => {
    expect(() => makeTokenCrypto("z".repeat(64))).toThrow(/64-character hex/);
  });

  it("constructs a working crypto for a valid 64-char hex key", () => {
    const crypto = makeTokenCrypto(TEST_KEY);
    const enc = crypto.encrypt("secret");
    expect(enc).not.toBe("secret");
    expect(crypto.decrypt(enc)).toBe("secret");
  });
});

// ─── makeTokenCrypto ───────────────────────────────────────────────────────────

describe("makeTokenCrypto", () => {
  const originalKey = process.env.SHIPWRIGHT_ENCRYPTION_KEY;

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    } else {
      process.env.SHIPWRIGHT_ENCRYPTION_KEY = originalKey;
    }
  });

  it("returns identityCrypto when SHIPWRIGHT_ENCRYPTION_KEY is not set", () => {
    delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    const crypto = makeTokenCrypto();
    const token = "my-secret-token";
    expect(crypto.encrypt(token)).toBe(token);
    expect(crypto.decrypt(token)).toBe(token);
  });

  it("encrypts and decrypts when key is set", () => {
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = TEST_KEY;
    const crypto = makeTokenCrypto();
    const token = "my-secret-token";
    const encrypted = crypto.encrypt(token);
    expect(encrypted).not.toBe(token);
    expect(crypto.decrypt(encrypted)).toBe(token);
  });

  it("decrypt falls back to returning plain text for legacy unencrypted tokens", () => {
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = TEST_KEY;
    const crypto = makeTokenCrypto();
    const legacyToken = "plain-text-stored-before-encryption";
    // decrypt should not throw — returns the value as-is
    expect(crypto.decrypt(legacyToken)).toBe(legacyToken);
  });
});

// ─── identityCrypto ────────────────────────────────────────────────────────────

describe("identityCrypto", () => {
  it("encrypt returns input unchanged", () => {
    expect(identityCrypto.encrypt("hello")).toBe("hello");
  });

  it("decrypt returns input unchanged", () => {
    expect(identityCrypto.decrypt("hello")).toBe("hello");
  });
});

describe("makeStrictTokenCrypto", () => {
  const KEY = "c".repeat(64);

  it("returns null when no key is configured (no identity fallback)", () => {
    expect(makeStrictTokenCrypto(undefined)).toBeNull();
    expect(makeStrictTokenCrypto("")).toBeNull();
  });

  it("throws on a malformed key", () => {
    expect(() => makeStrictTokenCrypto("short")).toThrow(/64-character/);
  });

  it("round-trips and throws on non-ciphertext instead of passing it through", () => {
    const c = makeStrictTokenCrypto(KEY);
    expect(c?.decrypt(c.encrypt("secret"))).toBe("secret");
    expect(() => c?.decrypt("legacy-plain-text")).toThrow();
  });
});

// ─── makeSecretTokenCrypto (strict by default) ───────────────────────────────

describe("makeSecretTokenCrypto", () => {
  const OTHER_KEY =
    "0000000000000000000000000000000000000000000000000000000000000002";
  const PLAIN = "sk-plain-value-123";

  const make = (
    env: Record<string, string | undefined> = {},
    warns: string[] = [],
  ) =>
    makeSecretTokenCrypto({
      key: TEST_KEY,
      env,
      warn: (m) => warns.push(m),
    });

  beforeEach(() => resetLegacyPlaintextStateForTest());

  it("round-trips valid ciphertext", () => {
    const c = make();
    expect(c.decrypt(c.encrypt(PLAIN))).toBe(PLAIN);
  });

  it("passes empty values through", () => {
    expect(make().decrypt("")).toBe("");
  });

  it("throws a typed plaintext error without the value", () => {
    let err: unknown;
    try {
      make().decrypt(PLAIN);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretDecryptError);
    expect((err as SecretDecryptError).failureClass).toBe("plaintext");
    expect((err as Error).message).not.toContain(PLAIN);
  });

  it("throws a typed undecryptable error for a different key, without the value", () => {
    const stored = encrypt(PLAIN, OTHER_KEY);
    let err: unknown;
    try {
      make().decrypt(stored);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretDecryptError);
    expect((err as SecretDecryptError).failureClass).toBe("undecryptable");
    expect((err as Error).message).not.toContain(stored);
  });

  describe("with SHIPWRIGHT_ALLOW_LEGACY_PLAINTEXT_SECRETS=true", () => {
    const env = { SHIPWRIGHT_ALLOW_LEGACY_PLAINTEXT_SECRETS: "true" };

    it("passes plaintext through, warns once, and counts reads", () => {
      const warns: string[] = [];
      const c = make(env, warns);
      expect(c.decrypt(PLAIN)).toBe(PLAIN);
      expect(c.decrypt("another")).toBe("another");
      expect(warns).toHaveLength(1);
      expect(warns[0]).not.toContain(PLAIN);
      expect(getLegacyPlaintextReadCount()).toBe(2);
    });

    it("still decrypts valid ciphertext without counting", () => {
      const c = make(env);
      expect(c.decrypt(c.encrypt(PLAIN))).toBe(PLAIN);
      expect(getLegacyPlaintextReadCount()).toBe(0);
    });

    it("still throws for ciphertext-shaped values under a different key", () => {
      expect(() => make(env).decrypt(encrypt(PLAIN, OTHER_KEY))).toThrow(
        SecretDecryptError,
      );
    });
  });

  it("is identity with no key", () => {
    const c = makeSecretTokenCrypto({ key: "", env: {} });
    expect(c.decrypt(PLAIN)).toBe(PLAIN);
    expect(c.encrypt(PLAIN)).toBe(PLAIN);
  });

  it("rejects a malformed key", () => {
    expect(() => makeSecretTokenCrypto({ key: "abc", env: {} })).toThrow(
      /64-character hex/,
    );
  });
});
