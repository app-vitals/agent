/**
 * admin/src/api-auth.ts
 * Combined admin auth middleware — accepts either a session cookie OR a bearer token.
 *
 * Bearer check runs first (when Authorization header is present).
 * If Authorization header is absent, falls through to session cookie check.
 * If Authorization header is present but invalid, rejects immediately (401) —
 * does NOT fall through to the cookie path.
 */

import type { Caller } from "@app-vitals/agent-lib/request-context";
import type { RoutePolicyRule } from "@app-vitals/agent-lib/route-policy";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { verify } from "hono/jwt";
import type { IsAdminSession } from "./admin-session.ts";
import type { AgentMemberService } from "./agent-members.ts";
import {
  type AgentTokenKind,
  type AgentTokenService,
  hashToken,
  lookupAdminApiKey,
} from "./agent-tokens.ts";
import {
  type CallerScopeResolver,
  memberOnlyCallerScopeResolver,
  scopeCanAdministerAgent,
  scopeCanConfigureAgent,
  scopeIncludesAgent,
} from "./caller-scope.ts";
import { SESSION_COOKIE } from "./console-session.ts";
import { ForbiddenError } from "./errors.ts";
import {
  runtimeTokenDenied,
  type ToolsTokenPolicyRule,
  toolsTokenDecision,
} from "./tools-token-policy.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * What kind of credential authenticated the request.
 * admin → `*` key; agent → `<agentId>` key or DB agent token;
 * platform-read / platform-ops → `platform.read` / `platform.ops` keys;
 * chat → `chat` key (usable only on the chat API routes, see chat-api.ts).
 * Not set for session cookies (they are described by isAdmin/callerEmail).
 */
export type AdminScopeKind =
  | "admin"
  | "agent"
  | "platform-read"
  | "platform-ops"
  | "chat";

export interface AdminScope {
  kind: AdminScopeKind;
  agentId?: string;
  /**
   * Kind of the DB agent token that authenticated the request. Optional and
   * additive: unset for env-key and session callers, which are never tools-kind.
   */
  tokenKind?: AgentTokenKind;
}

export interface AdminAuthEnvVariables {
  isAdmin: boolean;
  caller: Caller;
  scope?: AdminScope;
  /**
   * Lowercased session email. Set only for session-cookie callers (admin or
   * member) — never for bearer callers. For a non-admin cookie, the
   * middleware has already verified AgentMember access to the route's agent.
   */
  callerEmail?: string;
  /**
   * Account the caller owns. Set only by the owner-aware middleware, for a
   * non-admin browser session whose AccountMember.role is `owner`.
   */
  ownedAccountId?: string;
}

export type AdminAuthEnv = {
  Variables: AdminAuthEnvVariables;
};

/**
 * No-op middleware for routes declared with policy kind "public".
 * Allows unauthenticated requests to pass through without a 401.
 */
export const publicNoAuthMiddleware: MiddlewareHandler<AdminAuthEnv> = async (
  _c,
  next,
) => {
  await next();
};

// ─── Constants ────────────────────────────────────────────────────────────────

// Matches /agents/{agentId}/... routes — used for per-agent scope enforcement.
const AGENT_ROUTE_RE = /^\/agents\/([^/]+)/;

/**
 * Extract the agent id from an /agents/{id}/... path, or null if the path has
 * no agent segment. Static segments (reconcile, all, chat-tokens) are returned
 * as-is; they never match an AgentMember row, so scoped callers are denied.
 */
/** True for exactly `/agents/{id}` (optionally with a trailing slash). */
function isAgentRootPath(path: string): boolean {
  return /^\/agents\/[^/]+\/?$/.test(path);
}

export function extractAgentId(path: string): string | null {
  return AGENT_ROUTE_RE.exec(path)?.[1] ?? null;
}

// ─── Platform scopes ──────────────────────────────────────────────────────────

export const PLATFORM_READ_SCOPE: string = "platform.read";
export const PLATFORM_OPS_SCOPE: string = "platform.ops";

// ─── Chat scope ───────────────────────────────────────────────────────────────

/**
 * Admin API key scope usable only on the chat API (chat-api.ts): a
 * `name:token:chat` key. No colon, like the platform scopes. It is checked
 * before the unknown-scope-as-agent-id branch, so it never names an agent.
 */
export const CHAT_SCOPE: string = "chat";

/** Mount prefix of the chat API; outside /agents/** so no agent check applies. */
export const CHAT_API_PREFIX: string = "/chat-api";

/** True for the chat API prefix and anything below it. */
export function isChatApiPath(path: string): boolean {
  return path === CHAT_API_PREFIX || path.startsWith(`${CHAT_API_PREFIX}/`);
}

/** True for a `chat`-scoped bearer key caller. */
export function isChatCaller(c: ScopeReader): boolean {
  return (c.get("scope") as AdminScope | undefined)?.kind === "chat";
}

export interface PlatformOpsRoute {
  method: string;
  /** Path template; `{name}` matches exactly one segment. */
  path: string;
  /** Also match any deeper path below `path` (e.g. /agents/{id}/repos/{repo}). */
  subpaths?: boolean;
}

/**
 * The only mutating routes a `platform.ops` key may call (everything else
 * mutating is 403, as is every mutating method for `platform.read`).
 * PATCH /agents/{id} additionally refuses `accountId` in its handler.
 * Entries whose routes are not mounted yet are wired by their own tasks.
 */
export const PLATFORM_OPS_ROUTES: readonly PlatformOpsRoute[] = [
  { method: "PATCH", path: "/agents/{id}" },
  { method: "POST", path: "/agents/{id}/services/{service}/reset" },
  { method: "POST", path: "/agents/{id}/repos", subpaths: true },
  { method: "DELETE", path: "/agents/{id}/repos", subpaths: true },
  { method: "PATCH", path: "/agents/{id}/crons/{cronId}" },
  { method: "POST", path: "/agents/{id}/ask" },
  { method: "POST", path: "/agents/{id}/crons/{cronId}/run-now" },
  { method: "POST", path: "/agents/{id}/chat-credentials", subpaths: true },
  { method: "DELETE", path: "/agents/{id}/chat-credentials", subpaths: true },
  // Fleet-wide: reconciles every managed agent, and in per-agent identity
  // mode can migrate agent identities. Handler gate: admin or platform.ops.
  { method: "POST", path: "/agents/reconcile" },
  // Re-reads an image tag's digest; changes no agent. Handler gate: admin,
  // platform.ops or the account owner. Every other account route stays 403.
  { method: "POST", path: "/accounts/{accountId}/images/{imageId}/re-resolve" },
];

/**
 * Read-only POST routes a `platform.read` key (and so `platform.ops`) may
 * call. They only read; they use POST to carry a list in the body. Every
 * other mutating route stays 403 for `platform.read`.
 */
export const PLATFORM_READ_POST_ROUTES: readonly PlatformOpsRoute[] = [
  { method: "POST", path: "/principals/lookup" },
  { method: "POST", path: "/account-lookup/by-repos" },
];

/**
 * Routes an agent-scoped key may call on ANOTHER agent's path. The middleware
 * skips its path-agent check for them; the handler binds the caller to a body
 * field instead (POST /agents/{id}/ask: `from` must equal the key's agent, so
 * an agent can only ask as itself — never impersonate another).
 */
export const AGENT_CROSS_ROUTES: readonly PlatformOpsRoute[] = [
  { method: "POST", path: "/agents/{id}/ask" },
];

function routeMatchers(routes: readonly PlatformOpsRoute[]) {
  const matchers = routes.map((r) => ({
    method: r.method,
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- built once at load from the constant route tables in this file; request values are only tested against it
    re: new RegExp(
      `^${r.path.replace(/\{[^}]+\}/g, "[^/]+")}${r.subpaths ? "(?:/.*)?" : ""}/?$`,
    ),
  }));
  return (method: string, path: string): boolean =>
    matchers.some((m) => m.method === method && m.re.test(path));
}

/**
 * Routes a non-admin session caller who merely has access to an agent may
 * use: reads, and asking the agent (chat-style use). Every other method/path
 * on an agent is management and needs scopeCanConfigureAgent.
 */
export const MEMBER_USE_ROUTES: readonly PlatformOpsRoute[] = [
  { method: "POST", path: "/agents/{id}/ask" },
  { method: "POST", path: "/agents/{id}/asks" },
];

const isMemberUseListed = routeMatchers(MEMBER_USE_ROUTES);
function isMemberUseRoute(method: string, path: string): boolean {
  return (
    method === "GET" || method === "HEAD" || isMemberUseListed(method, path)
  );
}

const isPlatformOpsRoute = routeMatchers(PLATFORM_OPS_ROUTES);
/** True when `method path` is on the PLATFORM_READ_POST_ROUTES allowlist. */
export const isPlatformReadPostRoute = routeMatchers(PLATFORM_READ_POST_ROUTES);
const isAgentCrossRoute = routeMatchers(AGENT_CROSS_ROUTES);

export interface ScopeReader {
  get: (k: "scope") => unknown;
}

export interface AdminOrScopeReader {
  get: (k: "isAdmin" | "scope") => unknown;
}

/** True for a `platform.read` / `platform.ops` bearer caller. */
export function isPlatformCaller(c: ScopeReader): boolean {
  const kind = (c.get("scope") as AdminScope | undefined)?.kind;
  return kind === "platform-read" || kind === "platform-ops";
}

/**
 * Handler guard for admin-only reads that a platform reader may also call:
 * passes for an admin or a platform.read / platform.ops caller, 403 otherwise.
 */
export function requireAdminOrPlatformReader(c: AdminOrScopeReader): void {
  if (c.get("isAdmin") !== true && !isPlatformCaller(c)) {
    throw new ForbiddenError("Admin access required");
  }
}

/** True for a `platform.ops` bearer caller. */
export function isPlatformOpsCaller(c: ScopeReader): boolean {
  return (c.get("scope") as AdminScope | undefined)?.kind === "platform-ops";
}

/**
 * Handler guard for fleet-wide admin routes that a `platform.ops` key may also
 * call: passes for an admin or a platform.ops caller; 403 for platform.read,
 * agent tokens of any kind and non-admin sessions.
 */
export function requireAdminOrPlatformOps(
  c: AdminOrScopeReader,
  message: string,
): void {
  if (c.get("isAdmin") !== true && !isPlatformOpsCaller(c)) {
    throw new ForbiddenError(message);
  }
}

/** Minimal context reader needed by {@link requireAccountConfigure}. */
export interface AccountConfigureReader {
  get: (k: "isAdmin" | "ownedAccountId") => unknown;
}

/**
 * Handler guard used in place of an admin-only check on owner-facing account
 * routes: passes for an admin, or when the owned account recorded by the
 * owner-aware middleware equals `accountId` (the account in the path or
 * query). Throws ForbiddenError otherwise, including for an empty id.
 */
export function requireAccountConfigure(
  c: AccountConfigureReader,
  accountId: string | null | undefined,
): void {
  if (c.get("isAdmin") === true) return;
  const owned = c.get("ownedAccountId");
  if (typeof owned === "string" && owned !== "" && owned === accountId) return;
  throw new ForbiddenError("Account owner or admin access required");
}

export interface RequireScopeOptions {
  get: (k: "scope") => unknown;
}

/**
 * Handler-side guard for routes on PLATFORM_OPS_ROUTES. The middleware already
 * 403s other callers' methods; this keeps a `platform.read` caller out even if
 * a handler is mounted behind a different method. Admin, agent and session
 * callers are unaffected.
 */
export function requireScope(c: RequireScopeOptions, need: "ops"): void {
  const kind = (c.get("scope") as AdminScope | undefined)?.kind;
  if (need === "ops" && kind === "platform-read") {
    throw new ForbiddenError("Platform ops scope required");
  }
}

// ─── Admin API key parsing ────────────────────────────────────────────────────

/**
 * Represents a parsed admin API key entry.
 * scope === "*" → admin (bypasses all per-agent scope checks)
 * scope === "<agentId>" → scoped to a single agent
 * scope === "platform.read" | "platform.ops" → platform reader / operator
 * scope === "chat" → chat API only (see CHAT_SCOPE)
 */
export interface AdminApiKey {
  name: string;
  scope: string;
}

/**
 * Parse the SHIPWRIGHT_ADMIN_API_KEYS env var into a Map<sha256(token), AdminApiKey>.
 * The map is keyed by the SHA-256 hash of the token (like DB tokens), so the
 * raw secret is never held as a map key. Look up via `lookupAdminApiKey`.
 * Format: comma-separated "name:token:scope" tuples.
 * Example: "bodhi:sk_bodhi_abc:*,svc:sk_svc_xyz:agent-id-123,ro:tok:platform.read"
 *
 * Scope names must not contain a colon: the last colon-separated segment IS
 * the scope, so a colon would corrupt the token. Hence the dot-spelled
 * `platform.read` / `platform.ops`.
 *
 * Tokens may contain embedded colons — first segment is name, last is scope,
 * everything in between is the token.
 *
 * Returns an empty map if the env var is missing or empty.
 */
export function parseAdminApiKeys(
  envStr: string | undefined,
): Map<string, AdminApiKey> {
  const map = new Map<string, AdminApiKey>();
  if (!envStr) return map;

  for (const entry of envStr.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(":");
    // parts[0]=name, parts[1..n-1]=token (may contain colons), parts[n]=scope
    if (parts.length < 3) continue;
    const name = parts[0];
    const scope = parts[parts.length - 1];
    const token = parts.slice(1, parts.length - 1).join(":");
    if (name && token && scope) {
      map.set(hashToken(token), { name, scope });
    }
  }

  return map;
}

export { lookupAdminApiKey };

// ─── Middleware factory ───────────────────────────────────────────────────────

export interface CreateAdminAuthMiddlewareOptions {
  sessionSecret: string;
  agentTokenService: Pick<AgentTokenService, "validate">;
  adminApiKeys?: Map<string, AdminApiKey>;
  /**
   * Re-derives the admin flag from the allow-list on every session request
   * instead of trusting the cookie's claim. Optional: absent, the cookie's
   * claim is used as before.
   */
  isAdminSession?: IsAdminSession;
  /** Required to authorize non-admin cookie sessions; absent → they are denied on agent routes. */
  agentMemberService?: Pick<AgentMemberService, "listByEmail">;
  /**
   * Account-aware caller-scope resolver (SSP-2.1). Defaults to the
   * AgentMember-only resolver built from agentMemberService.
   */
  callerScopeResolver?: CallerScopeResolver;
  /**
   * The account an agent belongs to (null when none). Needed to let an
   * account owner manage their account's agents; absent, session callers
   * that are not admins never pass the management check (fail closed).
   */
  getAgentAccountId?: (agentId: string) => Promise<string | null | undefined>;
  /**
   * Extension-declared allow/deny rules for tools-kind tokens, merged with the
   * platform table (tools-token-policy.ts). An undeclared /agents/** route is denied.
   */
  toolsTokenPolicy?: readonly ToolsTokenPolicyRule[];
  /**
   * Extension-declared allow rules for runtime-kind tokens, merged with the
   * platform table (RUNTIME_TOKEN_POLICY).
   */
  runtimeTokenPolicy?: readonly RoutePolicyRule[];
}

/**
 * Returns a Hono middleware that accepts either:
 * (a) a valid session cookie (JWT in admin_session cookie), OR
 * (b) a valid bearer token — checked in this order:
 *     1. Matches a SHIPWRIGHT_ADMIN_API_KEYS env key with scope=* → isAdmin, bypass
 *        (scope=chat → chat API routes only; platform.read/ops → platform rules)
 *     2. Matches a SHIPWRIGHT_ADMIN_API_KEYS env key with scope=<agentId> → enforce agentId
 *     3. Validates via agentTokenService.validate() (DB token path)
 *
 * Decision tree:
 *   1. Authorization header present?
 *      - Yes, starts with "Bearer " → check env keys, then DB token → pass or 401
 *      - Yes, malformed → 401 (no cookie fallback)
 *      - No → try session cookie
 *   2. Cookie present?
 *      - Yes → verify JWT → pass or 401
 *      - No → 401
 */
export function createAdminAuthMiddleware(
  deps: CreateAdminAuthMiddlewareOptions,
): MiddlewareHandler<AdminAuthEnv> {
  const { sessionSecret, agentTokenService, adminApiKeys, agentMemberService } =
    deps;
  const callerScopeResolver =
    deps.callerScopeResolver ??
    (agentMemberService
      ? memberOnlyCallerScopeResolver(agentMemberService)
      : undefined);

  async function isSessionRouteAllowed(
    method: string,
    path: string,
    email: string,
  ): Promise<boolean> {
    // POST /agents (SSP-4.2): the handler resolves the caller's account and
    // denies callers without one, so the middleware only lets it through.
    if (path === "/agents" || path === "/agents/") {
      return method === "GET" || method === "POST";
    }
    // /templates (ATP-1.3): the handlers resolve the caller's account and
    // confine them to it, so the middleware only lets session users through.
    if (path === "/templates" || path.startsWith("/templates/")) return true;
    const agentId = extractAgentId(path);
    if (!agentId || !callerScopeResolver) return false;
    const scope = await callerScopeResolver(email, false);
    if (!scopeIncludesAgent(scope, agentId)) return false;
    if (isMemberUseRoute(method, path)) return true;
    // Everything else on an agent is configuration: members of the agent, the
    // owner of its account (and admins, handled earlier). Deleting the agent
    // stays on the stricter administer check.
    if (!deps.getAgentAccountId) return false;
    const accountId = await deps.getAgentAccountId(agentId);
    if (method === "DELETE" && isAgentRootPath(path)) {
      return scopeCanAdministerAgent(scope, accountId);
    }
    return scopeCanConfigureAgent(scope, agentId, accountId);
  }

  return async (c, next) => {
    const authHeader = c.req.header("Authorization");

    if (authHeader !== undefined) {
      // Authorization header is present — bearer token path.
      // Do NOT fall through to cookie check on failure.
      if (!authHeader.startsWith("Bearer ")) {
        return c.json({ error: "Unauthorized" }, 401, {
          "WWW-Authenticate": "Bearer",
        });
      }
      const raw = authHeader.slice(7);

      // (1) Check admin API keys first (env-based, no DB round-trip).
      if (adminApiKeys?.size) {
        const envKey = lookupAdminApiKey(adminApiKeys, raw);
        if (envKey) {
          if (envKey.scope === "*") {
            // Admin key — bypass all scope checks.
            c.set("isAdmin", true);
            c.set("caller", { name: envKey.name, scope: "*" });
            c.set("scope", { kind: "admin" });
            return next();
          }
          if (envKey.scope === CHAT_SCOPE) {
            // Chat key: the chat API only. Identity is set before the deny so
            // a 403 is attributable (audit).
            c.set("isAdmin", false);
            c.set("caller", { name: envKey.name, scope: envKey.scope });
            c.set("scope", { kind: "chat" });
            if (!isChatApiPath(c.req.path)) {
              return c.json({ error: "Forbidden" }, 403);
            }
            return next();
          }
          if (
            envKey.scope === PLATFORM_READ_SCOPE ||
            envKey.scope === PLATFORM_OPS_SCOPE
          ) {
            const method = c.req.method;
            const read = method === "GET" || method === "HEAD";
            const ops =
              envKey.scope === PLATFORM_OPS_SCOPE &&
              isPlatformOpsRoute(method, c.req.path);
            const readPost = isPlatformReadPostRoute(method, c.req.path);
            // Identity is set before any deny so a 403 is attributable (audit).
            c.set("isAdmin", false);
            c.set("caller", { name: envKey.name, scope: envKey.scope });
            c.set("scope", {
              kind:
                envKey.scope === PLATFORM_OPS_SCOPE
                  ? "platform-ops"
                  : "platform-read",
            });
            if (!read && !ops && !readPost)
              return c.json({ error: "Forbidden" }, 403);
            return next();
          }
          // Scoped key — enforce route agentId matches key scope.
          const match = AGENT_ROUTE_RE.exec(c.req.path);
          c.set("isAdmin", false);
          c.set("caller", { name: envKey.name, scope: envKey.scope });
          c.set("scope", { kind: "agent", agentId: envKey.scope });
          if (
            match &&
            envKey.scope !== match[1] &&
            !isAgentCrossRoute(c.req.method, c.req.path)
          ) {
            return c.json({ error: "Forbidden" }, 403);
          }
          // Non-agent routes: scoped keys are permitted (no agentId to enforce against).
          // All current /agents/* routes match AGENT_ROUTE_RE — revisit if that changes.
          return next();
        }
      }

      // (2) Fall through to DB token path (AgentTokenService).
      const result = await agentTokenService.validate(raw);
      if (!result) {
        return c.json({ error: "Unauthorized" }, 401, {
          "WWW-Authenticate": 'Bearer error="invalid_token"',
        });
      }
      // Enforce per-agent scope: token must belong to the agent being accessed.
      // c.req.param() is not available in global middleware (params resolve only at
      // handler dispatch), so we extract the agent ID directly from the URL path.
      const match = AGENT_ROUTE_RE.exec(c.req.path);
      // DB token path — per-agent bearer, not an admin. Identity is set
      // before any deny so a 403 is attributable (audit).
      c.set("isAdmin", false);
      c.set("caller", { name: result.agentId, scope: result.agentId });
      c.set("scope", {
        kind: "agent",
        agentId: result.agentId,
        tokenKind: result.kind,
      });
      if (
        match &&
        result.agentId !== match[1] &&
        !isAgentCrossRoute(c.req.method, c.req.path)
      ) {
        return c.json({ error: "Forbidden" }, 403);
      }
      // Tools-kind tokens are restricted by one route policy (see
      // tools-token-policy.ts); runtime-kind tokens get the smaller denylist.
      if (
        (result.kind === "tools" &&
          toolsTokenDecision(
            c.req.method,
            c.req.path,
            deps.toolsTokenPolicy,
          ) === "deny") ||
        (result.kind === "runtime" &&
          runtimeTokenDenied(c.req.method, c.req.path, {
            extensionRules: deps.runtimeTokenPolicy,
            caller: result.agentId,
          }))
      ) {
        return c.json({ error: "Forbidden" }, 403);
      }
      return next();
    }

    // No Authorization header — try session cookie.
    const sessionToken = getCookie(c, SESSION_COOKIE);
    if (!sessionToken) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    let email: string;
    let sessionIsAdmin: boolean;
    try {
      const payload = (await verify(
        sessionToken,
        sessionSecret,
        "HS256",
      )) as Record<string, unknown>;
      if (
        typeof payload.userId !== "string" ||
        !payload.userId ||
        typeof payload.email !== "string" ||
        !payload.email
      ) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      email = payload.email.toLowerCase();
      // Strict: a missing/non-true claim (e.g. a pre-claim cookie) is non-admin.
      sessionIsAdmin = deps.isAdminSession
        ? deps.isAdminSession({
            userId: payload.userId,
            email,
            isAdmin: payload.isAdmin === true,
          })
        : payload.isAdmin === true;
    } catch {
      return c.json({ error: "Unauthorized" }, 401);
    }
    c.set("isAdmin", sessionIsAdmin);
    c.set("caller", { name: email, scope: "session" });
    c.set("callerEmail", email);
    if (sessionIsAdmin) return next();

    // Non-admin cookie: GET /agents (handler filters to memberships) and
    // /agents/:id/** for member agents only. Everything else is 403.
    if (!(await isSessionRouteAllowed(c.req.method, c.req.path, email))) {
      return c.json({ error: "Forbidden" }, 403);
    }
    return next();
  };
}

// ─── Shared factory ───────────────────────────────────────────────────────────

type AdminAuthDeps = Parameters<typeof createAdminAuthMiddleware>[0];

/** Dependencies every admin auth middleware needs, whatever the module. */
export interface AdminAuthCommonDeps {
  sessionSecret: AdminAuthDeps["sessionSecret"];
  agentTokenService: AdminAuthDeps["agentTokenService"];
  adminApiKeys?: AdminAuthDeps["adminApiKeys"];
  isAdminSession?: AdminAuthDeps["isAdminSession"];
}

/**
 * Builds the common dependencies once and returns the middleware for a module
 * profile. Call with no argument for the admin-only profile (session secret,
 * token service, API keys); pass the extra dependencies a module needs
 * (member service, caller-scope resolver, account lookup, tools policy).
 * Later shared dependencies are added here once, not at each call site.
 */
export function createAdminAuthFactory(common: AdminAuthCommonDeps) {
  return (
    extra?: Omit<AdminAuthDeps, keyof AdminAuthCommonDeps>,
  ): MiddlewareHandler<AdminAuthEnv> =>
    createAdminAuthMiddleware({ ...common, ...extra });
}

/** Extra dependencies of the owner-aware middleware. */
export type OwnerAwareAuthExtra = Omit<
  AdminAuthDeps,
  keyof AdminAuthCommonDeps
> & {
  /** Required: resolves the session caller's account and role. */
  callerScopeResolver: CallerScopeResolver;
};

/**
 * Like createAdminAuthFactory, but the middleware also admits a browser
 * session whose caller owns an account, recording it as `ownedAccountId` for
 * handlers to check with requireAccountConfigure. Admin keys and admin
 * sessions behave exactly as with createAdminAuthMiddleware. Every other
 * caller is denied: non-admin bearer keys and agent tokens (403), member
 * sessions and sessions with no account (403), no credentials or a bad
 * session (401).
 */
export function createOwnerAwareAuthFactory(common: AdminAuthCommonDeps) {
  return (extra: OwnerAwareAuthExtra): MiddlewareHandler<AdminAuthEnv> => {
    const inner = createAdminAuthMiddleware({ ...common, ...extra });
    return async (c, next) => {
      const bearer = c.req.header("Authorization") !== undefined;
      let session: { email: string; isAdmin: boolean } | null = null;
      if (!bearer) {
        session = await readSession(c, { ...common, ...extra });
        if (!session) return c.json({ error: "Unauthorized" }, 401);
      }
      if (bearer || session?.isAdmin) {
        let admitted = false;
        const res = await inner(c, async () => {
          admitted = true;
        });
        if (!admitted) return res;
        // Only an admin bearer key passes; agent tokens and scoped keys do not.
        if (c.get("isAdmin") !== true)
          return c.json({ error: "Forbidden" }, 403);
        return next();
      }
      const email = session?.email ?? "";
      const scope = await extra.callerScopeResolver(email, false);
      if (
        scope.kind !== "scoped" ||
        scope.role !== "owner" ||
        !scope.accountId
      ) {
        return c.json({ error: "Forbidden" }, 403);
      }
      c.set("isAdmin", false);
      c.set("caller", { name: email, scope: "session" });
      c.set("callerEmail", email);
      c.set("ownedAccountId", scope.accountId);
      return next();
    };
  };
}

/** Verified session cookie → email and admin flag, or null when invalid. */
async function readSession(
  c: Parameters<MiddlewareHandler<AdminAuthEnv>>[0],
  deps: Pick<AdminAuthDeps, "sessionSecret" | "isAdminSession">,
): Promise<{ email: string; isAdmin: boolean } | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  try {
    const payload = (await verify(
      token,
      deps.sessionSecret,
      "HS256",
    )) as Record<string, unknown>;
    if (
      typeof payload.userId !== "string" ||
      !payload.userId ||
      typeof payload.email !== "string" ||
      !payload.email
    ) {
      return null;
    }
    const email = payload.email.toLowerCase();
    const isAdmin = deps.isAdminSession
      ? deps.isAdminSession({
          userId: payload.userId,
          email,
          isAdmin: payload.isAdmin === true,
        })
      : payload.isAdmin === true;
    return { email, isAdmin };
  } catch {
    return null;
  }
}
