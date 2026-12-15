/**
 * runtime/credential-broker-policy.ts
 *
 * Method/path policy of a credential route, as stored by the admin
 * (admin/src/agent-credential-routes.ts): `methods` is a list of HTTP methods
 * or `["*"]`; `paths` are absolute patterns where `*` is one whole segment and
 * a trailing `**` matches the prefix and anything below it.
 *
 * Patterns are translated onto the shared matcher (lib/route-policy.ts, the
 * same one admin's tools-token table uses), so there is one implementation of
 * path matching. Anything that does not translate cleanly is dropped, so it
 * never matches (fail closed).
 */

import {
  type RoutePolicyRule,
  ruleMatches,
} from "@app-vitals/agent-lib/route-policy";

/** A route's method/path allowlist (the admin `CredentialRoutePolicy`). */
export interface CredentialRoutePolicy {
  methods: string[];
  paths: string[];
  /**
   * Additive method/path pairs, allowed on top of `methods x paths`. Lets a
   * policy say "GET here, POST there" without the product allowing more.
   */
  rules?: CredentialRouteRule[];
  /**
   * Git routes only: a fetch (never a push) of a repo outside the policy is
   * forwarded anonymously, with no credential lookup and no Authorization.
   */
  publicFetch?: boolean;
}

/** One allowed method (or `*`) on one path pattern. */
export interface CredentialRouteRule {
  method: string;
  path: string;
}

/** A path pattern translated onto the shared matcher, for any method. */
interface PathRule {
  path: string;
  subpaths: boolean;
}

function toPathRule(pattern: string): PathRule | null {
  if (!pattern.startsWith("/") || /[{}]/.test(pattern)) return null;
  let base = pattern;
  let subpaths = false;
  if (base === "/**") {
    base = "";
    subpaths = true;
  } else if (base.endsWith("/**")) {
    base = base.slice(0, -3);
    subpaths = true;
  }
  const segments = base.split("/").slice(1);
  if (segments.some((s) => s.includes("*") && s !== "*")) return null;
  return {
    path: base
      .split("/")
      .map((s) => (s === "*" ? "{seg}" : s))
      .join("/"),
    subpaths,
  };
}

/**
 * The policy as shared-matcher rules, one per method and path pattern. A
 * `*` method is kept as `*` and resolved per request by policyAllows.
 */
export function policyRules(policy: CredentialRoutePolicy): RoutePolicyRule[] {
  const rules: RoutePolicyRule[] = [];
  for (const method of policy.methods) {
    for (const pattern of policy.paths) {
      const rule = toPathRule(pattern);
      if (rule) rules.push({ method: method.toUpperCase(), ...rule });
    }
  }
  for (const pair of policy.rules ?? []) {
    const rule = toPathRule(pair.path);
    if (rule) rules.push({ method: pair.method.toUpperCase(), ...rule });
  }
  return rules;
}

/** True when `method` on `path` (relative to the route) is allowed. */
export function policyAllows(
  policy: CredentialRoutePolicy,
  method: string,
  path: string,
): boolean {
  const upper = method.toUpperCase();
  return policyRules(policy).some((rule) =>
    ruleMatches(
      rule.method === "*" ? { ...rule, method: upper } : rule,
      upper,
      path,
    ),
  );
}

/**
 * False for a request path the broker refuses to forward, whatever the
 * policy says: not absolute, undecodable, an encoded `/` or `\`, a raw `\`,
 * an empty segment, or a `.`/`..` segment once decoded. The policy is
 * matched on the decoded path while the raw path is forwarded, so these are
 * the forms where the two could disagree.
 */
export function isSafeRoutePath(rawPath: string): boolean {
  if (!rawPath.startsWith("/")) return false;
  if (/%2f|%5c|\\/i.test(rawPath)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (rawPath === "/") return true;
  const segments = decoded.slice(1).split("/");
  return segments.every(
    (seg, i) =>
      seg !== "." && seg !== ".." && (seg !== "" || i === segments.length - 1),
  );
}
