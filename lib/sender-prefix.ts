/**
 * lib/sender-prefix.ts
 *
 * The `[Name]: ` / `[Name <email>]: ` prefix that tells an agent who sent a
 * prompt. Shared by the runtime's Slack handlers and its chat poll loop so a
 * chat prompt carries exactly the prefix a Slack prompt does.
 */

// A plain `local@domain` address with no whitespace or brackets. Anything
// else (e.g. a value smuggling `>]: ` or a newline) is rejected outright.
const SENDER_EMAIL_PATTERN = /^[^\s@<>[\]]+@[^\s@<>[\]]+$/;

/**
 * Strips the characters an untrusted display name could use to break out of a
 * bracketed sender prefix: square/angle brackets and `@` are removed and
 * whitespace (including line breaks) collapses to single spaces.
 */
export function sanitizeSenderLabel(name: string): string {
  return name
    .replace(/[[\]<>@]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Builds the prefix that marks who sent a prompt: `[Name]: ` or, when a
 * plain email is known, `[Name <email>]: ` (ACM-8.2). The display name is
 * untrusted, so square brackets, angle brackets, `@` and line breaks are
 * removed (line breaks collapse to spaces) — a name cannot close the prefix
 * early, pose as an email, or forge a second sender.
 */
export function formatSenderPrefix(name: string, email?: string): string {
  const safeName = sanitizeSenderLabel(name);
  return email && SENDER_EMAIL_PATTERN.test(email)
    ? `[${safeName} <${email}>]: `
    : `[${safeName}]: `;
}

/**
 * Prefix for a stored author (chat messages): the display name when there is
 * one, else the email's local part. Returns "" when neither yields a label,
 * so an unauthored message is sent as its bare body.
 */
export function formatAuthorPrefix(
  name: string | null | undefined,
  email: string | null | undefined,
): string {
  const label =
    (name ? sanitizeSenderLabel(name) : "") ||
    (email ? sanitizeSenderLabel(email.split("@")[0] ?? "") : "");
  if (!label) return "";
  return formatSenderPrefix(label, email ?? undefined);
}
