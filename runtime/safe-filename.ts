/**
 * Sanitize an untrusted attachment file name for use as a single path segment.
 *
 * Characters outside [\w.-] become "_", leading dots are stripped (no dot
 * segments, no hidden files), the result is capped, and a fixed fallback is
 * used when nothing is left. Already-safe names keep their value.
 */
export const SAFE_FILENAME_MAX_LENGTH: number = 100;
export const SAFE_FILENAME_FALLBACK: string = "attachment";

export function safeFilename(name: string): string {
  const cleaned = name
    .replace(/[^\w.-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, SAFE_FILENAME_MAX_LENGTH);
  return cleaned === "" ? SAFE_FILENAME_FALLBACK : cleaned;
}
