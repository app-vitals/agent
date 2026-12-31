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
 * Runtime-kind tokens are restricted by a smaller denylist
 * (RUNTIME_TOKEN_DENYLIST, see below). Admin keys, platform keys and session
 * callers are never touched. A route that matches no rule at all (allow or
 * deny), under /agents/** or outside it, including an extension route that does
 * not declare a policy, is denied for tools tokens (deny by default); a
 * matching deny always wins over a matching allow. Blocking a route for a tools
 * token is done here, by a rule in the table.
 *
 * Known limit: an extension route mounted outside /agents/* is only covered by
 * the auth middleware, not by createToolsTokenGuard (mounted on /agents/*).
 */

import {
  normalizePolicyPath,
  type RoutePolicyRule,
  ruleMatches,
} from "@app-vitals/agent-lib/route-policy";
import type { MiddlewareHandler } from "hono";
import { type AgentTokenKind, lookupAdminApiKey } from "./agent-tokens.ts";
import type { AdminApiKey, AdminScope } from "./api-auth.ts";
import {
  type CallerScopeResolver,
  scopeCanAdministerAgent,
} from "./caller-scope.ts";
import { ForbiddenError } from "./errors.ts";

// Public surface preserved: these were exported from this module before moving
// to the shared lib (admin exposes ./* as a subpath export).
export { normalizePolicyPath, ruleMatches };

export type ToolsTokenDecision = "allow" | "deny";

// Structurally a RoutePolicyRule (lib/route-policy.ts) plus a decision; kept as
// its own declaration until consumers move to RoutePolicyRule.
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
  {
    method: "GET",
    path: "/agents/{id}/mcp-servers",
    decision: A,
    note: "masked read",
  },
  {
    method: "GET",
    path: "/agents/{id}/mcp-servers/resolved",
    decision: D,
    note: "decrypted credentials; runtime-kind token only",
  },
  {
    method: "PUT",
    path: "/agents/{id}/mcp-servers/status",
    decision: D,
    note: "mcp server status report; runtime-kind token only",
  },
  {
    method: "POST",
    path: "/agents/{id}/mcp-servers",
    decision: D,
    note: "mcp server write",
  },
  {
    method: "PATCH",
    path: "/agents/{id}/mcp-servers/{serverId}",
    decision: D,
    note: "mcp server write",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/mcp-servers/{serverId}",
    decision: D,
    note: "mcp server write",
  },
  {
    method: "GET",
    path: "/agents/{id}/credential-routes",
    decision: A,
    note: "masked read",
  },
  {
    method: "GET",
    path: "/agents/{id}/credential-routes/resolved",
    decision: D,
    note: "decrypted credentials; runtime-kind token only",
  },
  {
    method: "POST",
    path: "/agents/{id}/credential-routes",
    decision: D,
    note: "credential route write",
  },
  {
    method: "PATCH",
    path: "/agents/{id}/credential-routes/{routeId}",
    decision: D,
    note: "credential route write",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/credential-routes/{routeId}",
    decision: D,
    note: "credential route write",
  },
  {
    method: "GET",
    path: "/agents/{id}/runtime-credentials",
    decision: A,
    note: "names only",
  },
  {
    method: "GET",
    path: "/agents/{id}/runtime-credentials/resolved",
    decision: D,
    note: "decrypted credentials; runtime-kind token only",
  },
  {
    method: "PUT",
    path: "/agents/{id}/runtime-credentials",
    decision: D,
    note: "runtime credential write",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/runtime-credentials/{name}",
    decision: D,
    note: "runtime credential write",
  },
  {
    method: "GET",
    path: "/agents/{id}/secrets",
    decision: A,
    note: "names only",
  },
  {
    method: "PUT",
    path: "/agents/{id}/secrets/{name}",
    decision: D,
    note: "secret write; the handler also refuses every agent token",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/secrets/{name}",
    decision: D,
    note: "secret write; the handler also refuses every agent token",
  },
  {
    method: "GET",
    path: "/agents/{id}/secret-moves",
    decision: A,
    note: "names only",
  },
  {
    method: "POST",
    path: "/agents/{id}/secret-moves",
    decision: D,
    note: "credential write; the handler also refuses every agent token",
  },
  {
    method: "PUT",
    path: "/agents/{id}/model-sign-in",
    decision: D,
    note: "credential write; the handler also refuses every agent token",
  },
  {
    method: "POST",
    path: "/agents/{id}/mcp-oauth/probe",
    decision: D,
    note: "mcp oauth connect",
  },
  {
    method: "POST",
    path: "/agents/{id}/mcp-servers/{serverId}/oauth/start",
    decision: D,
    note: "mcp oauth connect",
  },
  {
    method: "GET",
    path: "/agents/{id}/mcp-servers/{serverId}/oauth/callback",
    decision: D,
    note: "mcp oauth connect",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/mcp-servers/{serverId}/oauth",
    decision: D,
    note: "mcp oauth connect",
  },
  {
    method: "GET",
    path: "/agents/{id}/github-apps",
    decision: A,
    note: "masked read",
  },
  {
    method: "POST",
    path: "/agents/{id}/github-apps",
    decision: D,
    subpaths: true,
    note: "github app write",
  },
  {
    method: "PATCH",
    path: "/agents/{id}/github-apps/{appRowId}",
    decision: D,
    subpaths: true,
    note: "github app write",
  },
  {
    method: "DELETE",
    path: "/agents/{id}/github-apps/{appRowId}",
    decision: D,
    subpaths: true,
    note: "github app write",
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
    method: "POST",
    path: "/agents/{id}/cron-runs/interrupted",
    decision: A,
    note: "run reporting",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/stats",
    decision: D,
    note: "fleet-wide read for admin and platform keys; tools tokens stay denied",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/outcomes",
    decision: D,
    note: "fleet-wide read for admin and platform keys; tools tokens stay denied",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/recovery",
    decision: D,
    note: "fleet-wide read for admin and platform keys; tools tokens stay denied",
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
  { method: "GET", path: "/agents/{id}/images", decision: D, note: ADMIN_ONLY },
  {
    method: "POST",
    path: "/agents/{id}/services/{service}/reset",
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
    note: "fleet-wide read for admin and platform keys; tools tokens stay denied",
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
    path: "/agents/{id}/conditions",
    decision: A,
    note: "runtime report; handler requires the agent's own key",
  },
  { method: "GET", path: "/agents/{id}/conditions", decision: A, note: "read" },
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
  // Outside /agents/**: denied by default, so a tools-token read here needs a rule.
  {
    method: "GET",
    path: "/doc",
    decision: A,
    note: "platform OpenAPI document (flag-gated); the agent-admin skill reads it",
  },
];

// ─── Runtime-kind denylist ────────────────────────────────────────────────────

const RD = (
  method: string,
  path: string,
  note: string,
  subpaths = false,
): ToolsTokenPolicyRule => ({
  method,
  path,
  decision: D,
  note,
  ...(subpaths ? { subpaths } : {}),
});

/**
 * Routes a runtime-kind token may not call. Deny-only: every other route,
 * including extension routes, stays allowed (the runtime uses config, crons
 * list, crons/template reconcile, cron run POST/PATCH/GET and interrupted,
 * github-installations,
 * conditions, baked-marketplaces, chat-tokens/daily and POST /work-queue).
 * Exact matching (no `subpaths` on the cron rules) keeps `/crons/reconcile`,
 * `/crons/{id}/runs` and `/crons/{id}/runs/{runId}` allowed.
 */
export const RUNTIME_TOKEN_DENYLIST: readonly ToolsTokenPolicyRule[] = [
  RD("POST", "/agents/{id}/tokens", "token minting", true),
  RD("GET", "/agents/{id}/tokens", "token listing", true),
  RD("DELETE", "/agents/{id}/tokens/{tokenId}", "token revocation", true),
  RD("POST", "/agents/{id}/envs", "env write", true),
  RD("PATCH", "/agents/{id}/envs", "env write", true),
  RD("DELETE", "/agents/{id}/envs/{key}", "env write", true),
  RD("POST", "/agents/{id}/tools", "allowed-tools write", true),
  RD("PATCH", "/agents/{id}/tools/{toolId}", "allowed-tools write", true),
  RD("DELETE", "/agents/{id}/tools/{toolId}", "allowed-tools write", true),
  RD("POST", "/agents/{id}/plugins", "plugin write", true),
  RD("PATCH", "/agents/{id}/plugins", "plugin write", true),
  RD("DELETE", "/agents/{id}/plugins", "plugin write", true),
  RD("POST", "/agents/{id}/marketplaces", "marketplace write", true),
  RD(
    "DELETE",
    "/agents/{id}/marketplaces/{marketplaceId}",
    "marketplace write",
    true,
  ),
  RD("POST", "/agents/{id}/github-apps", "github app write", true),
  RD("PATCH", "/agents/{id}/github-apps/{appRowId}", "github app write", true),
  RD("DELETE", "/agents/{id}/github-apps/{appRowId}", "github app write", true),
  RD("POST", "/agents/{id}/mcp-servers", "mcp server write"),
  RD("PATCH", "/agents/{id}/mcp-servers/{serverId}", "mcp server write"),
  RD("DELETE", "/agents/{id}/mcp-servers/{serverId}", "mcp server write"),
  RD("POST", "/agents/{id}/credential-routes", "credential route write"),
  RD(
    "PATCH",
    "/agents/{id}/credential-routes/{routeId}",
    "credential route write",
  ),
  RD(
    "DELETE",
    "/agents/{id}/credential-routes/{routeId}",
    "credential route write",
  ),
  RD("PUT", "/agents/{id}/runtime-credentials", "runtime credential write"),
  RD(
    "DELETE",
    "/agents/{id}/runtime-credentials/{name}",
    "runtime credential write",
  ),
  RD("POST", "/agents/{id}/mcp-oauth/probe", "mcp oauth connect"),
  RD(
    "POST",
    "/agents/{id}/mcp-servers/{serverId}/oauth/start",
    "mcp oauth connect",
  ),
  RD(
    "GET",
    "/agents/{id}/mcp-servers/{serverId}/oauth/callback",
    "mcp oauth connect",
  ),
  RD(
    "DELETE",
    "/agents/{id}/mcp-servers/{serverId}/oauth",
    "mcp oauth connect",
  ),
  RD("POST", "/agents/{id}/crons", "cron create"),
  RD("PATCH", "/agents/{id}/crons/{cronId}", "cron update"),
  RD("DELETE", "/agents/{id}/crons/{cronId}", "cron delete"),
];

/** Pure decision for a runtime-kind caller . */
export function runtimeTokenDecision(
  method: string,
  path: string,
): ToolsTokenDecision {
  return RUNTIME_TOKEN_DENYLIST.some((r) => ruleMatches(r, method, path))
    ? D
    : A;
}

export type RuntimeTokenPolicyDecision = "allow" | "deny" | "unlisted";

/**
 * Every method and path the runtime itself calls under /agents/**, verified by
 * the drift test (tools-token-policy.drift.unit.test.ts) against runtime/*.ts.
 * Applied by runtimeTokenDenied (an unlisted route is refused).
 */
export const RUNTIME_TOKEN_POLICY: readonly RoutePolicyRule[] = [
  { method: "GET", path: "/agents/{id}/config" },
  { method: "GET", path: "/agents/{id}/crons" },
  { method: "POST", path: "/agents/{id}/crons/reconcile" },
  { method: "POST", path: "/agents/{id}/crons/{cronId}/runs" },
  { method: "PATCH", path: "/agents/{id}/crons/{cronId}/runs/{runId}" },
  { method: "POST", path: "/agents/{id}/cron-runs/interrupted" },
  { method: "POST", path: "/agents/{id}/template/reconcile" },
  { method: "POST", path: "/agents/{id}/chat-tokens/daily" },
  { method: "PUT", path: "/agents/{id}/github-installations" },
  { method: "PUT", path: "/agents/{id}/baked-marketplaces" },
  { method: "PUT", path: "/agents/{id}/conditions" },
  { method: "GET", path: "/agents/{id}/conditions" },
  { method: "GET", path: "/agents/{id}/mcp-servers/resolved" },
  { method: "PUT", path: "/agents/{id}/mcp-servers/status" },
  { method: "GET", path: "/agents/{id}/credential-routes" },
  { method: "GET", path: "/agents/{id}/credential-routes/resolved" },
  { method: "GET", path: "/agents/{id}/runtime-credentials/resolved" },
];

/**
 * Three-way decision for a runtime-kind caller: an explicit deny
 * (RUNTIME_TOKEN_DENYLIST) wins, then the allow table (platform rules plus
 * extension-declared rules), else "unlisted".
 */
export function runtimeTokenPolicyDecision(
  method: string,
  path: string,
  extensionRules: readonly RoutePolicyRule[] = [],
): RuntimeTokenPolicyDecision {
  if (RUNTIME_TOKEN_DENYLIST.some((r) => ruleMatches(r, method, path))) {
    return "deny";
  }
  return [...RUNTIME_TOKEN_POLICY, ...extensionRules].some((r) =>
    ruleMatches(r, method, path),
  )
    ? "allow"
    : "unlisted";
}

export interface RuntimeTokenDeniedOptions {
  /** Extension-declared runtime rules (AdminExtension.runtimeTokenPolicy). */
  extensionRules?: readonly RoutePolicyRule[];
  /** Agent id of the calling token, for the log line only. */
  caller?: string;
}

/**
 * Enforcement helper: true (and one log line) when a runtime-kind token must
 * be denied on method+path. An old denylist entry is always denied. A route
 * under /agents/** that no table or extension declares is "unlisted": logged
 * and denied.
 */
export function runtimeTokenDenied(
  method: string,
  path: string,
  opts: RuntimeTokenDeniedOptions = {},
): boolean {
  const decision = runtimeTokenPolicyDecision(
    method,
    path,
    opts.extensionRules,
  );
  const m = method.toUpperCase();
  if (decision === "deny") {
    console.warn(
      `[token-policy] runtime token denied ${m} ${JSON.stringify(path)}`,
    );
    return true;
  }
  if (
    decision === "allow" ||
    !normalizePolicyPath(path).startsWith("/agents/")
  ) {
    return false;
  }
  const caller = opts.caller ? ` caller=${JSON.stringify(opts.caller)}` : "";
  console.warn(
    `[token-policy] runtime token unlisted ${m} ${JSON.stringify(path)}${caller}`,
  );
  return true;
}

// ─── Matching ─────────────────────────────────────────────────────────────────

// One matcher for the tools-token table and the credential broker's route
// policies: imported from lib/route-policy.ts.

/**
 * The decision for a tools-kind caller on method+path. Any matching rule
 * (platform table or extension rule) counts as a declaration, and a matching
 * deny wins over a matching allow. A path matching no rule is denied, under
 * /agents/** or outside it.
 */
export function toolsTokenDecision(
  method: string,
  path: string,
  extensionRules: readonly ToolsTokenPolicyRule[] = [],
): ToolsTokenDecision {
  const matched = [...TOOLS_TOKEN_POLICY, ...extensionRules].filter((r) =>
    ruleMatches(r, method, path),
  );
  if (matched.some((r) => r.decision === D)) return D;
  if (matched.length > 0) return A;
  return D;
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

/**
 * Who may read the config bundle's env values and GitHub App credentials:
 * an admin (`*` key or admin session), the agent's own runtime-kind DB token,
 * or an env key scoped to this agent id. Everyone else (platform keys, member
 * and owner sessions, tools tokens, other agents' tokens) gets neither.
 */
export function canReadConfigSecrets(
  scope: AdminScope | undefined,
  isAdmin: boolean,
  agentId: string,
): boolean {
  if (scope?.kind === "admin") return true;
  if (scope === undefined) return isAdmin; // session caller: admin sessions only
  if (scope.kind !== "agent" || scope.agentId !== agentId) return false;
  // Env key (no tokenKind) or the agent's own runtime-kind token.
  return scope.tokenKind === undefined || scope.tokenKind === "runtime";
}

/**
 * Who gets exposed secrets in the config bundle env: the agent's own runtime
 * identity only (its runtime-kind token or an env key scoped to it). Secrets
 * are write-only to everyone else, admins included.
 */
export function canReceiveExposedSecrets(
  scope: AdminScope | undefined,
  agentId: string,
): boolean {
  return scope?.kind === "agent" && canReadConfigSecrets(scope, false, agentId);
}

export interface ResolveMintKindOptions {
  isAdmin: boolean;
  selfHosted: boolean;
  requested?: AgentTokenKind;
}

/**
 * The kind a token mint produces. An admin, or any caller on a self-hosted
 * agent (which often manages env outside the admin config), gets the requested
 * kind, `runtime` when omitted. Any other caller gets a `tools` token when
 * `tools` is requested or the kind is omitted, and a 403 for `runtime`.
 */
export function resolveMintKind(opts: ResolveMintKindOptions): AgentTokenKind {
  if (opts.isAdmin || opts.selfHosted) return opts.requested ?? "runtime";
  if (opts.requested === "runtime") {
    throw new ForbiddenError(
      "Only admins can mint runtime tokens for this agent; request a tools token instead",
    );
  }
  return "tools";
}

export interface ResolveAgentMintKindOptions {
  isAdmin: boolean;
  /** Session email; undefined for bearer callers. */
  callerEmail: string | undefined;
  selfHosted: boolean;
  agentAccountId: string | null | undefined;
  callerScopeResolver: CallerScopeResolver;
  requested?: AgentTokenKind;
}

/**
 * The token kind a mint on one agent produces; every mint route calls this.
 * Runtime tokens read decrypted env and GitHub App credentials and outlive a
 * membership, so on a self-hosted agent a non-admin session caller counts as
 * self-hosted only if they administer the agent (account owner). Members get
 * tools tokens. Callers with no session email are not narrowed.
 */
export async function resolveAgentMintKind(
  opts: ResolveAgentMintKindOptions,
): Promise<AgentTokenKind> {
  const { isAdmin, callerEmail, requested } = opts;
  const selfHosted =
    opts.selfHosted &&
    (isAdmin ||
      callerEmail === undefined ||
      scopeCanAdministerAgent(
        await opts.callerScopeResolver(callerEmail, false),
        opts.agentAccountId,
      ));
  return resolveMintKind({ isAdmin, selfHosted, requested });
}

/** Short caller label for the withheld-secrets warning (never a value). */
export function configCallerKind(
  scope: AdminScope | undefined,
  isAdmin: boolean,
): string {
  if (scope === undefined) return isAdmin ? "admin-session" : "session";
  return scope.tokenKind ? `${scope.kind}-${scope.tokenKind}` : scope.kind;
}

/** Config bundle env for the caller: `{}` for tools-kind, unchanged otherwise. */
export function blankEnvForToolsToken(
  scope: AdminScope | undefined,
  env: Record<string, string>,
): Record<string, string> {
  return isToolsKindScope(scope) ? {} : env;
}

/** Config bundle GitHub App keys for the caller: `[]` for tools-kind, unchanged otherwise. */
export function blankAppsForToolsToken<T>(
  scope: AdminScope | undefined,
  apps: T[],
): T[] {
  return isToolsKindScope(scope) ? [] : apps;
}

// ─── Enforcement ──────────────────────────────────────────────────────────────

export interface CreateToolsTokenGuardOptionsAgentTokenService {
  validate(raw: string): Promise<{ agentId: string; kind?: string } | null>;
}

export interface CreateToolsTokenGuardOptions {
  agentTokenService: CreateToolsTokenGuardOptionsAgentTokenService;
  adminApiKeys?: Map<string, AdminApiKey>;
  extensionRules?: readonly ToolsTokenPolicyRule[];
  /** Extension-declared runtime-token allow rules. */
  runtimeRules?: readonly RoutePolicyRule[];
}

/**
 * Guard for routes that authenticate on their own (extension API routes). It
 * resolves a bearer's kind itself and applies the tools policy to tools-kind tokens and the runtime denylist to runtime-kind tokens;
 * everything else (no bearer, env keys, invalid tokens) passes
 * through for the route's own auth to decide.
 */
export function createToolsTokenGuard(
  deps: CreateToolsTokenGuardOptions,
): MiddlewareHandler {
  return async (c, next) => {
    const header = c.req.header("Authorization");
    if (header?.startsWith("Bearer ")) {
      const raw = header.slice(7);
      if (!lookupAdminApiKey(deps.adminApiKeys, raw)) {
        const result = await deps.agentTokenService.validate(raw);
        if (
          (result?.kind === "tools" &&
            toolsTokenDecision(
              c.req.method,
              c.req.path,
              deps.extensionRules,
            ) === D) ||
          (result?.kind === "runtime" &&
            runtimeTokenDenied(c.req.method, c.req.path, {
              extensionRules: deps.runtimeRules,
              caller: result.agentId,
            }))
        ) {
          return c.json({ error: "Forbidden" }, 403);
        }
      }
    }
    return next();
  };
}
