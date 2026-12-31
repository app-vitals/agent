/**
 * admin/src/crypto.unit.test.ts
 * Unit tests for the auth tag handling of admin/src/crypto.ts (AES-256-GCM).
 * Pure logic — no I/O, no DB, no network.
 */

import { describe, expect, it } from "bun:test";
import { decrypt } from "./crypto.ts";

const TEST_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

describe("decrypt auth tag length", () => {
  // Produced by encrypt() with TEST_KEY before the tag length was pinned.
  const STORED =
    "13b734b1ce646e40bf1cb0ef:bb03e60498ec6ef1acdd54bead65119fcbd5f7d0f47144:bb7fc8b2d0820364b05c9bb099f18ae9";

  it("decrypts an existing ciphertext", () => {
    expect(decrypt(STORED, TEST_KEY)).toBe("fixed fixture plaintext");
  });

  it.each([4, 8, 12, 15])("rejects a tag shortened to %i bytes", (bytes) => {
    const [iv, ciphertext, tag = ""] = STORED.split(":");
    const short = [iv, ciphertext, tag.slice(0, bytes * 2)].join(":");
    expect(() => decrypt(short, TEST_KEY)).toThrow();
  });
});
