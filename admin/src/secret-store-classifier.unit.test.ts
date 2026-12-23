/**
 * Unit tests for the stored-secret classifier. Pure logic, no I/O.
 * Every fixture value is made up.
 */

import { describe, expect, it } from "bun:test";
import { encrypt } from "./crypto.ts";
import { classifyStoredSecret } from "./secret-store-classifier.ts";

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const OTHER_KEY =
  "0000000000000000000000000000000000000000000000000000000000000002";
const IV = "a".repeat(24);
const TAG = "b".repeat(32);

describe("classifyStoredSecret", () => {
  it("classifies null, undefined and empty string as empty", () => {
    expect(classifyStoredSecret(null, KEY)).toBe("empty");
    expect(classifyStoredSecret(undefined, KEY)).toBe("empty");
    expect(classifyStoredSecret("", KEY)).toBe("empty");
  });

  it("classifies ciphertext made with the configured key as decryptable", () => {
    expect(classifyStoredSecret(encrypt("made-up-value", KEY), KEY)).toBe(
      "decryptable",
    );
  });

  it("classifies ciphertext of an empty plaintext as decryptable", () => {
    expect(classifyStoredSecret(encrypt("", KEY), KEY)).toBe("decryptable");
  });

  it("classifies ciphertext made with another key as undecryptable", () => {
    expect(classifyStoredSecret(encrypt("made-up-value", OTHER_KEY), KEY)).toBe(
      "undecryptable",
    );
  });

  it("classifies a tampered tag as undecryptable", () => {
    const [iv, ct] = encrypt("made-up-value", KEY).split(":");
    expect(classifyStoredSecret(`${iv}:${ct}:${"0".repeat(32)}`, KEY)).toBe(
      "undecryptable",
    );
  });

  it("classifies ciphertext as undecryptable when no key or a malformed key is configured", () => {
    const stored = encrypt("made-up-value", KEY);
    expect(classifyStoredSecret(stored, undefined)).toBe("undecryptable");
    expect(classifyStoredSecret(stored, "short")).toBe("undecryptable");
  });

  it("classifies plain text as plaintext", () => {
    expect(classifyStoredSecret("made-up-token", KEY)).toBe("plaintext");
  });

  it("classifies plain text containing colons as plaintext", () => {
    expect(classifyStoredSecret("a:b:c", KEY)).toBe("plaintext");
    expect(classifyStoredSecret("https://host.example:8080/x", KEY)).toBe(
      "plaintext",
    );
    expect(classifyStoredSecret(`${IV}:${"c".repeat(8)}`, KEY)).toBe(
      "plaintext",
    );
  });

  it("classifies three parts with non-hex characters as plaintext", () => {
    expect(classifyStoredSecret(`${"z".repeat(24)}:abcd:${TAG}`, KEY)).toBe(
      "plaintext",
    );
    expect(classifyStoredSecret(`${IV}:xyz:${TAG}`, KEY)).toBe("plaintext");
  });

  it("classifies three hex parts with the wrong IV or tag length as plaintext", () => {
    expect(classifyStoredSecret(`${"a".repeat(23)}:abcd:${TAG}`, KEY)).toBe(
      "plaintext",
    );
    expect(classifyStoredSecret(`${IV}:abcd:${"b".repeat(31)}`, KEY)).toBe(
      "plaintext",
    );
  });

  it("classifies ciphertext-shaped garbage as undecryptable", () => {
    expect(classifyStoredSecret(`${IV}:abcd:${TAG}`, KEY)).toBe(
      "undecryptable",
    );
  });

  it("classifies ciphertext-shaped values with an odd-length hex part as undecryptable", () => {
    expect(classifyStoredSecret(`${IV}:abc:${TAG}`, KEY)).toBe("undecryptable");
  });

  it("returns only a class name, never the value", () => {
    const secret = "made-up-secret-value";
    const classes = [
      classifyStoredSecret(secret, KEY),
      classifyStoredSecret(encrypt(secret, KEY), KEY),
      classifyStoredSecret(encrypt(secret, OTHER_KEY), KEY),
    ];
    for (const c of classes) expect(c).not.toContain(secret);
  });

  it("does not log or throw on any input", () => {
    const logged: unknown[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    console.log =
      console.warn =
      console.error =
        (...a: unknown[]) => {
          logged.push(a);
        };
    try {
      classifyStoredSecret(`${IV}:abc:${TAG}`, "not-a-key");
      classifyStoredSecret(encrypt("x", OTHER_KEY), KEY);
    } finally {
      Object.assign(console, orig);
    }
    expect(logged).toEqual([]);
  });
});
