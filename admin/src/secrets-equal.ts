import { createHash, timingSafeEqual } from "node:crypto";

/** Constant-time string compare; hashes first so length doesn't leak. */
export function secretsEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}
