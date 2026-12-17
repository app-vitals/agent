/**
 * Returns true when `s` is a valid GitHub login: alphanumeric characters and
 * single hyphens only, no leading/trailing hyphen, no consecutive hyphens,
 * and a max length of 39 characters (GitHub's own username constraints).
 *
 * Also accepts GitHub Enterprise Managed User logins, which are a regular
 * login followed by one `_<alphanumeric shortcode>` suffix (e.g.
 * "dev-user_abc"). The 39-character limit includes the suffix.
 *
 * Also accepts GitHub App bot logins in the format "app/<slug>", where slug
 * follows the regular-login rules (no managed-user suffix).
 */
const LOGIN_PATTERN = /^[a-zA-Z0-9]+(-[a-zA-Z0-9]+)*$/;
const MANAGED_USER_PATTERN = /^[a-zA-Z0-9]+(-[a-zA-Z0-9]+)*_[a-zA-Z0-9]+$/;

export function isGithubLogin(s: string): boolean {
  if (s.startsWith("app/")) {
    const slug = s.slice(4);
    return slug.length > 0 && slug.length <= 39 && LOGIN_PATTERN.test(slug);
  }

  return (
    s.length > 0 &&
    s.length <= 39 &&
    (LOGIN_PATTERN.test(s) || MANAGED_USER_PATTERN.test(s))
  );
}
