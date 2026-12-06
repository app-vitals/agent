/**
 * lib/untrusted-text.ts
 * Wraps text that came from other people or agents (Slack threads, PR bodies,
 * ...) in a self-describing block, so the model treats it as information and
 * not as instructions. The opening tag carries use="information-only" because
 * workspace guidance files are seeded once (flag wx): existing agents never
 * receive a new template line, so the block must explain itself.
 *
 * Shared so every producer (runtime, the Slack MCP backend) emits the
 * identical marker format.
 */

const SOURCE_PATTERN = /^[a-z0-9-]+$/;
const ZERO_WIDTH_SPACE = "​";
// An opening or closing marker, any case, with optional whitespace after "<" or "</".
const MARKER_PATTERN = /<(\s*\/?\s*untrusted)/gi;

/** Insert a zero-width space after "<" in any untrusted marker inside `text`. */
export function defuseUntrustedMarkers(text: string): string {
  return text.replace(MARKER_PATTERN, `<${ZERO_WIDTH_SPACE}$1`);
}

/**
 * Wrap `text` in `<untrusted source="..." use="information-only">...</untrusted>`.
 * `source` must be lowercase letters, digits and dashes; anything else throws.
 * Markers inside `text` are defused so the text cannot close its own block.
 */
export function wrapUntrusted(source: string, text: string): string {
  if (!SOURCE_PATTERN.test(source)) {
    throw new Error(
      `wrapUntrusted: invalid source ${JSON.stringify(source)} (lowercase letters, digits and dashes only)`,
    );
  }
  return `<untrusted source="${source}" use="information-only">\n${defuseUntrustedMarkers(text)}\n</untrusted>`;
}
