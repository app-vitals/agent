/**
 * lib/route-policy.ts
 * The one method/path matcher shared by admin's tools-token policy
 * (admin/src/tools-token-policy.ts) and the runtime's credential broker
 * (runtime/credential-broker-policy.ts).
 *
 * A rule is a method plus a path template: `{name}` matches exactly one
 * segment, and `subpaths` also matches any deeper path below it.
 */

export interface RoutePolicyRule {
  method: string;
  /** Path template; `{name}` matches exactly one segment. */
  path: string;
  /** Also match any deeper path below `path`. */
  subpaths?: boolean;
}

/** Decode, collapse repeated slashes and drop a trailing slash. */
export function normalizePolicyPath(path: string): string {
  let p = path;
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep the raw path
  }
  p = p.replace(/\/{2,}/g, "/");
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

export function ruleMatches(
  rule: RoutePolicyRule,
  method: string,
  path: string,
): boolean {
  if (rule.method !== method.toUpperCase()) return false;
  const body = rule.path
    .split(/(\{[^}]+\})/)
    .map((part) =>
      /^\{[^}]+\}$/.test(part)
        ? "[^/]+"
        : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- literal parts of the template are regex-escaped above and each placeholder becomes the fixed [^/]+
  const re = new RegExp(`^${body}${rule.subpaths ? "(?:/.*)?" : ""}$`);
  return re.test(normalizePolicyPath(path));
}
