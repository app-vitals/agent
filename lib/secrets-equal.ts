/**
 * lib/secrets-equal.ts
 *
 * Constant-time comparison for secrets and tokens. Both sides are hashed
 * first, so the comparison time does not depend on where they differ or on
 * their lengths.
 */

import { createHash, timingSafeEqual } from "node:crypto";

/** Constant-time string compare; hashes first so length doesn't leak. */
export function secretsEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}
