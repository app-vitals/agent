/**
 * admin/src/tools-token-policy.ts
 * The single route policy for tools-kind agent tokens.
 *
 * A tools-kind token (AdminScope.tokenKind === "tools") is handed to code that
 * runs inside an agent session (hooks, scripts), so it must not be able to
 * mint credentials or change what the agent runs. Every /agents/{id}/** route
 * has an explicit allow|deny decision in TOOLS_TOKEN_POLICY, keyed by method
 * and path template; one function (toolsTokenDecision) and two enforcement
 * points consume it:
 *
 *  1. createAdminAuthMiddleware (DB-token path) — covers the runtime app and
 *     the admin app, and any extension route that authenticates with it.
 *  2. createToolsTokenGuard — mounted by startAdmin on /agents/* ahead of
 *     extension API routes, which authenticate on their own and so never reach
 *     (1) with a scope. It resolves the token kind itself.
 *
 * Two content-level exceptions are driven from this module: the config bundle
 * env is blanked (blankEnvForToolsToken) and a cron preCheck must be a
 * `plugin:script` reference (assertToolsTokenPreCheck).
 *
 * Runtime-kind tokens, admin keys, platform keys and session callers are never
 * touched. Routes with no declaration, including extension routes that do not
 * declare a policy, default to allowed.
 *
 * Known limit: an extension route mounted outside /agents/* is not covered
 * (tools tokens are per-agent and every agent route lives under /agents).
 */

import type { MiddlewareHandler } from "hono";
import type { AdminApiKey, AdminScope } from "./api-auth.ts";
import { ForbiddenError } from "./errors.ts";

export type ToolsTokenDecision = "allow" | "deny";

export interface ToolsTokenPolicyRule {
  method: string;
  /** Path template; `{name}` matches exactly one segment. */
  path: string;
  decision: ToolsTokenDecision;
  /** Also match any deeper path below `path`. */
  subpaths?: boolean;
  /** Why; recorded for the platform table, optional for extensions. */
  note?: string;
}

const A = "allow" as const;
const D = "deny" as const;
const ADMIN_ONLY =
  "already admin-only: agent bearers are rejected by the handler";

/**
 * Platform routes. The policy test walks admin/openapi.platform.json and
 * requires an entry here for every /agents/** method+path, and no stale ones.
 */
export const TOOLS_TOKEN_POLICY: readonly ToolsTokenPolicyRule[] = [
  { method: "POST", path: "/agents/reconcile", decision: D, note: ADMIN_ONLY },
  {
    method: "POST",
    path: "/agents/federation/strip-credentials",
    decision: D,
    note: ADMIN_ONLY,
  },
  { method: "GET", path: "/agents", decision: D, note: ADMIN_ONLY },
  { method: "POST", path: "/agents", decision: D, note: ADMIN_ONLY },
  { method: "GET", path: "/agents/{id}", decision: D, note: ADMIN_ONLY },
  { method: "PATCH", path: "/agents/{id}", decision: D, note: ADMIN_ONLY },
  { method: "DELETE", path: "/agents/{id}", decision: D, note: ADMIN_ONLY },
  {
    method: "POST",
    path: "/agents/{id}/provision",
    decision: D,
    note: ADMIN_ONLY,
  },
  { method: "POST", path: "/agents/{id}/repos", decision: D, note: ADMIN_ONLY },
  {
    method: "DELETE",
    path: "/agents/{id}/repos/{owner}/{name}",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "GET",
    path: "/agents/{id}/repos/{owner}/{name}/removal-preview",
    decision: D,
    note: ADMIN_ONLY,
  },
  // Credentials and what the agent runs: denied for tools tokens.
  {
    method: "POST",
    path: "/agents/{id}/tokens",
    decision: D,
    subpaths: true,
    note: "token minting",
  },
  {
    method: "GET",
    path: "/agents/{id}/tokens",
    decision: D,
    subpaths: true,
    note: "token listing",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/tokens/{tokenId}",
    decision: D,
    subpaths: true,
    note: "token revocation",
  },
  {
    method: "POST",
    path: "/agents/{id}/envs",
    decision: D,
    subpaths: true,
    note: "env write",
  },
  {
    method: "GET",
    path: "/agents/{id}/envs",
    decision: A,
    note: "masked read",
  },
  {
    method: "PATCH",
    path: "/agents/{id}/envs",
    decision: D,
    subpaths: true,
    note: "env write",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/envs/{key}",
    decision: D,
    subpaths: true,
    note: "env write",
  },
  {
    method: "POST",
    path: "/agents/{id}/tools",
    decision: D,
    subpaths: true,
    note: "allowed-tools write",
  },
  { method: "GET", path: "/agents/{id}/tools", decision: A, note: "read" },
  {
    method: "PATCH",
    path: "/agents/{id}/tools/{toolId}",
    decision: D,
    subpaths: true,
    note: "allowed-tools write",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/tools/{toolId}",
    decision: D,
    subpaths: true,
    note: "allowed-tools write",
  },
  {
    method: "POST",
    path: "/agents/{id}/plugins",
    decision: D,
    subpaths: true,
    note: "plugin write",
  },
  { method: "GET", path: "/agents/{id}/plugins", decision: A, note: "read" },
  {
    method: "PATCH",
    path: "/agents/{id}/plugins",
    decision: D,
    subpaths: true,
    note: "plugin write",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/plugins",
    decision: D,
    subpaths: true,
    note: "plugin write",
  },
  {
    method: "GET",
    path: "/agents/{id}/marketplaces",
    decision: A,
    note: "read",
  },
  {
    method: "POST",
    path: "/agents/{id}/marketplaces",
    decision: D,
    subpaths: true,
    note: "marketplace write",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/marketplaces/{marketplaceId}",
    decision: D,
    subpaths: true,
    note: "marketplace write",
  },
  // Crons: reads allowed; create/PATCH allowed with the preCheck content rule.
  {
    method: "POST",
    path: "/agents/{id}/crons",
    decision: A,
    note: "allowed; preCheck must be plugin:script (assertToolsTokenPreCheck)",
  },
  { method: "GET", path: "/agents/{id}/crons", decision: A, note: "read" },
  {
    method: "POST",
    path: "/agents/{id}/crons/reconcile",
    decision: A,
    note: "system cron reconcile, no caller-supplied content",
  },
  {
    method: "PATCH",
    path: "/agents/{id}/crons/{cronId}",
    decision: A,
    note: "allowed; preCheck must be plugin:script (assertToolsTokenPreCheck)",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/crons/{cronId}",
    decision: A,
    note: "not a credential or code-execution change",
  },
  {
    method: "GET",
    path: "/agents/{id}/crons/summary",
    decision: A,
    note: "read",
  },
  {
    method: "POST",
    path: "/agents/{id}/crons/{cronId}/runs",
    decision: A,
    note: "run reporting",
  },
  {
    method: "GET",
    path: "/agents/{id}/crons/{cronId}/runs",
    decision: A,
    note: "read",
  },
  {
    method: "PATCH",
    path: "/agents/{id}/crons/{cronId}/runs/{runId}",
    decision: A,
    note: "run reporting",
  },
  {
    method: "POST",
    path: "/agents/{id}/crons/{cronId}/run-now",
    decision: A,
    note: "runs an existing cron; no caller-supplied content",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/stats",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/outcomes",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "GET",
    path: "/agents/{id}/cron-runs/stats",
    decision: A,
    note: "read",
  },
  {
    method: "GET",
    path: "/agents/{id}/cron-runs/outcomes",
    decision: A,
    note: "read",
  },
  // Template management is admin/member gated in the handlers.
  {
    method: "POST",
    path: "/agents/{id}/template/reconcile",
    decision: A,
    note: "agent boot calls this; no caller-supplied content",
  },
  {
    method: "POST",
    path: "/agents/{id}/template/detach",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "POST",
    path: "/agents/{id}/template/reattach",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "POST",
    path: "/agents/{id}/template/reset",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "POST",
    path: "/agents/{id}/chat-credentials",
    decision: D,
    subpaths: true,
    note: ADMIN_ONLY,
  },
  {
    method: "GET",
    path: "/agents/{id}/chat-credentials",
    decision: D,
    subpaths: true,
    note: ADMIN_ONLY,
  },
  {
    method: "DELETE",
    path: "/agents/{id}/chat-credentials/{tokenId}",
    decision: D,
    subpaths: true,
    note: ADMIN_ONLY,
  },
  {
    method: "POST",
    path: "/agents/{id}/ask",
    decision: A,
    note: "handler binds `from` to the caller's agent",
  },
  { method: "GET", path: "/agents/{id}/asks", decision: A, note: "read" },
  {
    method: "GET",
    path: "/agents/chat-tokens/daily/stats",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "GET",
    path: "/agents/{id}/chat-tokens/daily/stats",
    decision: A,
    note: "read",
  },
  {
    method: "POST",
    path: "/agents/{id}/chat-tokens/daily",
    decision: A,
    note: "usage reporting",
  },
  {
    method: "PUT",
    path: "/agents/{id}/github-installations",
    decision: A,
    note: "runtime snapshot report",
  },
  {
    method: "GET",
    path: "/agents/{id}/github-installations",
    decision: A,
    note: "read",
  },
  {
    method: "PUT",
    path: "/agents/{id}/baked-marketplaces",
    decision: A,
    note: "runtime report; handler requires the agent's own key",
  },
  {
    method: "GET",
    path: "/agents/{id}/github-installation/repos",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "GET",
    path: "/agents/{id}/github-sync/preview",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "POST",
    path: "/agents/{id}/github-sync/apply",
    decision: D,
    note: ADMIN_ONLY,
  },
  {
    method: "GET",
    path: "/agents/{id}/config",
    decision: A,
    note: "allowed with env blanked (blankEnvForToolsToken)",
  },
];

// ─── Matching ─────────────────────────────────────────────────────────────────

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
  rule: ToolsTokenPolicyRule,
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
  const re = new RegExp(`^${body}${rule.subpaths ? "(?:/.*)?" : ""}$`);
  return re.test(normalizePolicyPath(path));
}

/**
 * The decision for a tools-kind caller on method+path. Any matching deny
 * (platform table or extension rule) wins; otherwise allow, which is also the
 * default for undeclared routes.
 */
export function toolsTokenDecision(
  method: string,
  path: string,
  extensionRules: readonly ToolsTokenPolicyRule[] = [],
): ToolsTokenDecision {
  const denied = [...TOOLS_TOKEN_POLICY, ...extensionRules].some(
    (r) => r.decision === D && ruleMatches(r, method, path),
  );
  return denied ? D : A;
}

export function isToolsKindScope(scope: AdminScope | undefined): boolean {
  return scope?.kind === "agent" && scope.tokenKind === "tools";
}

// ─── Content-level exceptions ─────────────────────────────────────────────────

// Each part must start alphanumeric so `.`/`..` can't traverse out of the
// plugin dir when the runtime joins `<cache>/<plugin>/scripts/<script>`.
const PRECHECK_PART = "[A-Za-z0-9][A-Za-z0-9_.-]*";
const TOOLS_PRECHECK_RE = new RegExp(`^${PRECHECK_PART}:${PRECHECK_PART}$`);

/** True for a `plugin:script` reference (no path forms, no spaces or slashes). */
export function isPluginScriptPreCheck(preCheck: string): boolean {
  return TOOLS_PRECHECK_RE.test(preCheck);
}

/**
 * Throws 403 when a tools-kind caller supplies a preCheck that is not
 * `plugin:script`. A null/undefined preCheck (absent or clearing) is fine.
 */
export function assertToolsTokenPreCheck(
  scope: AdminScope | undefined,
  preCheck: string | null | undefined,
): void {
  if (!isToolsKindScope(scope) || preCheck == null) return;
  if (!isPluginScriptPreCheck(preCheck)) {
    throw new ForbiddenError(
      "Tools tokens may only set a preCheck of the form plugin:script",
    );
  }
}

/** Config bundle env for the caller: `{}` for tools-kind, unchanged otherwise. */
export function blankEnvForToolsToken(
  scope: AdminScope | undefined,
  env: Record<string, string>,
): Record<string, string> {
  return isToolsKindScope(scope) ? {} : env;
}

// ─── Enforcement ──────────────────────────────────────────────────────────────

/**
 * Guard for routes that authenticate on their own (extension API routes). It
 * resolves a bearer's kind itself and applies the policy to tools-kind tokens;
 * everything else (no bearer, env keys, runtime tokens, invalid tokens) passes
 * through for the route's own auth to decide.
 */
export function createToolsTokenGuard(deps: {
  agentTokenService: {
    validate(raw: string): Promise<{ agentId: string; kind?: string } | null>;
  };
  adminApiKeys?: Map<string, AdminApiKey>;
  extensionRules?: readonly ToolsTokenPolicyRule[];
}): MiddlewareHandler {
  return async (c, next) => {
    const header = c.req.header("Authorization");
    if (header?.startsWith("Bearer ")) {
      const raw = header.slice(7);
      if (!deps.adminApiKeys?.has(raw)) {
        const result = await deps.agentTokenService.validate(raw);
        if (
          result?.kind === "tools" &&
          toolsTokenDecision(c.req.method, c.req.path, deps.extensionRules) ===
            D
        ) {
          return c.json({ error: "Forbidden" }, 403);
        }
      }
    }
    return next();
  };
}
