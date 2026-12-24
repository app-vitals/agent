/**
 * chat/src/thread-title.ts
 * Derives a thread title from the first line of its first user message.
 */

const MAX_DERIVED_TITLE_CHARS = 80;

/**
 * First non-blank line of `body`, trimmed and cut to 80 characters (counted
 * as code points, so an emoji is never split). Null when the body has no text.
 */
export function deriveThreadTitle(body: string): string | null {
  const line = body.split(/\r\n|\r|\n/).find((l) => l.trim() !== "");
  if (line === undefined) return null;
  const chars = Array.from(line.trim());
  return chars.slice(0, MAX_DERIVED_TITLE_CHARS).join("").trim() || null;
}
