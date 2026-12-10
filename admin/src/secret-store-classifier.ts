/**
 * admin/src/secret-store-classifier.ts
 * Classifies a stored secret column value without ever exposing it.
 *
 * Ciphertext shape (see crypto.ts): `iv:ciphertext:authTag`, three
 * colon-separated hex parts, a 24-char IV and a 32-char tag. Anything else is
 * plain text, including values that merely contain colons.
 *
 * The return value is a class name only. Nothing here logs, and no error
 * (which could carry the value) escapes or is inspected.
 */

import { decrypt, isValidKeyHex } from "./crypto.ts";

export type StoredSecretClass =
  | "empty"
  | "decryptable"
  | "undecryptable"
  | "plaintext";

const CIPHERTEXT_SHAPE = /^[0-9a-f]{24}:[0-9a-f]*:[0-9a-f]{32}$/i;

/** True when `stored` has the `iv:ciphertext:authTag` hex shape. */
export function isCiphertextShaped(stored: string): boolean {
  return CIPHERTEXT_SHAPE.test(stored);
}

/**
 * Classifies one stored column value against the configured key.
 * A ciphertext-shaped value with no key, or a malformed key, is
 * "undecryptable".
 */
export function classifyStoredSecret(
  stored: string | null | undefined,
  keyHex: string | undefined,
): StoredSecretClass {
  if (stored === null || stored === undefined || stored === "") return "empty";
  if (!isCiphertextShaped(stored)) return "plaintext";
  if (!keyHex || !isValidKeyHex(keyHex)) return "undecryptable";
  try {
    decrypt(stored, keyHex);
    return "decryptable";
  } catch {
    return "undecryptable";
  }
}
