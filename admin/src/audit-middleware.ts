/**
 * admin/src/audit-middleware.ts
 * The single writer of admin audit events. Mounted on the root app (so it
 * covers the admin API and console apps), it lets each mutating request
 * (POST, PUT, PATCH, DELETE) run, then looks up the route that handled it in
 * the declared action map (audit-actions.ts) and passes one event to the
 * recorder. Outcome rules (auditOutcome): 2xx and console redirects are
 * success, 403 is denied, 5xx is failed; 401, a redirect to login or carrying
 * an error query parameter (`error`, or a card-scoped one such as
 * `routeError`), and every other 4xx record nothing.
 *
 * Handlers may attach typed detail with `auditDetail(c, detail)`; the detail
 * passes through the guard in audit-detail.ts inside the recorder. Nothing in
 * here can fail or alter the response.
 */

import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { getAuditContext } from "./audit-context.ts";
import type { AuditDetail } from "./audit-detail.ts";
import type { AuditOutcome, AuditRecorder } from "./audit-recorder.ts";

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const AUDIT_MUTATING_METHODS = [
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const;
export type AuditMutatingMethod = (typeof AUDIT_MUTATING_METHODS)[number];

export const AUDIT_DEFAULT_LOGIN_PATH: string = "/admin/login";

const AUDIT_DETAIL_VAR = "auditDetail";
const AUDIT_TARGET_VAR = "auditTarget";

/** Target a handler stages when the route path carries no id (a create). */
export interface AuditTargetOverride {
  /** Agent the event concerns; the account is resolved from it. */
  agentId?: string;
  /** Id of the record acted on. */
  targetId?: string;
  /** Account the event concerns, when the route path carries none. */
  accountId?: string;
}

export interface AuditDescribeInput {
  /** Path parameters of the matched route, decoded. */
  params: Record<string, string>;
  method: string;
  /** Matched route pattern, e.g. `/agents/:id/tokens/:tokenId`. */
  path: string;
}

/** One route-to-action mapping. `path` is the full pattern as mounted on the root app. */
export interface AuditActionEntry {
  method: AuditMutatingMethod;
  path: string;
  /** Dotted action name, e.g. `agent.token.revoke`. */
  action: string;
  /** Kind of record acted on, e.g. `agent-token`. */
  targetType: string;
  /** Path parameter holding the target id; omitted when the target has no id in the path. */
  targetParam?: string;
  /** Path parameter holding the agent id; the account is resolved from it. */
  agentParam?: string;
  /** Path parameter holding the account id (used instead of the agent lookup). */
  accountParam?: string;
  /** Typed detail (key names and ids only) derived from the request. */
  describe?: (input: AuditDescribeInput) => AuditDetail | undefined;
}

export interface AuditMiddlewareOptions {
  recorder: Pick<AuditRecorder, "record">;
  actions: readonly AuditActionEntry[];
  /** Account id of an agent; failures and misses record a null account. */
  resolveAgentAccountId?: (
    agentId: string,
  ) => Promise<string | null | undefined>;
  /** Console login path; a redirect there means unauthenticated. */
  loginPath?: string;
  logError?: (line: string) => void;
}

export interface AuditOutcomeInput {
  status: number;
  /** Location header of a redirect. */
  location: string | null;
  loginPath?: string;
}

export interface AuditRouteRef {
  method: string;
  path: string;
}

export const auditRouteKey = (method: string, path: string): string =>
  `${method.toUpperCase()} ${path}`;

export function isAuditMutatingMethod(
  method: string,
): method is AuditMutatingMethod {
  return (AUDIT_MUTATING_METHODS as readonly string[]).includes(
    method.toUpperCase(),
  );
}

/** Index by `METHOD path`; a duplicate entry is a programming error. */
export function buildAuditActionIndex(
  entries: readonly AuditActionEntry[],
): Map<string, AuditActionEntry> {
  const index = new Map<string, AuditActionEntry>();
  for (const entry of entries) {
    const k = auditRouteKey(entry.method, entry.path);
    if (index.has(k)) throw new Error(`duplicate audit action entry: ${k}`);
    index.set(k, entry);
  }
  return index;
}

/**
 * The route that handled the request: the first matched handler registered
 * for the request method, which is the one Hono dispatches to. Middleware
 * registrations (method ALL) are skipped.
 */
export function selectHandlerRoute<T extends AuditRouteRef>(
  routes: readonly T[],
  method: string,
): T | undefined {
  const m = method.toUpperCase();
  return routes.find((r) => r.method.toUpperCase() === m);
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Named parameters of `pattern` read from `path`; {} when they do not line up. */
export function extractPathParams(
  pattern: string,
  path: string,
): Record<string, string> {
  const ps = pattern.split("/");
  const xs = path.split("/");
  if (ps.length !== xs.length) return {};
  const out: Record<string, string> = {};
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i] ?? "";
    const x = xs[i] ?? "";
    if (p.startsWith(":")) {
      const name = p
        .slice(1)
        .replace(/\{.*\}$/, "")
        .replace(/\?$/, "");
      out[name] = decode(x);
    } else if (p !== "*" && p !== x) {
      return {};
    }
  }
  return out;
}

/**
 * Query parameters that mark a console redirect as a rejected submission.
 * `error` is the page banner; the others are card-scoped inline errors.
 */
const REJECTED_REDIRECT_PARAMS = ["error", "routeError"] as const;

function isLoginLocation(location: string, loginPath: string): boolean {
  return location === loginPath || location.startsWith(`${loginPath}/`);
}

export function auditOutcome(input: AuditOutcomeInput): AuditOutcome | null {
  const { status } = input;
  if (status >= 200 && status < 300) return "success";
  if (status >= 300 && status < 400) {
    // Console form posts answer with a redirect on success. A redirect to the
    // login page means unauthenticated; one carrying an error parameter
    // (REJECTED_REDIRECT_PARAMS) is a rejected submission. Both are skipped
    // like 401 and 4xx.
    if (!input.location) return "success";
    let url: URL;
    try {
      url = new URL(input.location, "http://localhost");
    } catch {
      return "success";
    }
    if (
      isLoginLocation(url.pathname, input.loginPath ?? AUDIT_DEFAULT_LOGIN_PATH)
    ) {
      return null;
    }
    if (REJECTED_REDIRECT_PARAMS.some((k) => url.searchParams.has(k))) {
      return null;
    }
    return "success";
  }
  if (status === 403) return "denied";
  if (status >= 500) return "failed";
  return null;
}

/**
 * Attach typed detail to the pending audit event of this request. Later calls
 * merge over earlier ones. The middleware is the only writer; this only stages.
 */
export function auditDetail(c: Context, detail: AuditDetail): void {
  try {
    const prev = c.get(AUDIT_DETAIL_VAR) as AuditDetail | undefined;
    c.set(AUDIT_DETAIL_VAR, { ...(prev ?? {}), ...detail });
  } catch {
    // never affect the handler
  }
}

/**
 * Stage the target of a create, where the id only exists after the handler
 * ran. Fills only what the route path did not provide; later calls merge over earlier ones.
 */
export function auditTarget(c: Context, target: AuditTargetOverride): void {
  try {
    c.set(AUDIT_TARGET_VAR, { ...(pendingTarget(c) ?? {}), ...target });
  } catch {
    // never affect the handler
  }
}

function pendingTarget(c: Context): AuditTargetOverride | undefined {
  try {
    return c.get(AUDIT_TARGET_VAR) as AuditTargetOverride | undefined;
  } catch {
    return undefined;
  }
}

function pendingDetail(c: Context): AuditDetail | undefined {
  try {
    return c.get(AUDIT_DETAIL_VAR) as AuditDetail | undefined;
  } catch {
    return undefined;
  }
}

function errorLine(err: unknown): string {
  const errorClass =
    err instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(err.name)
      ? err.name
      : "unknown";
  return JSON.stringify({ event: "admin_audit_middleware_error", errorClass });
}

export function auditMiddleware(
  opts: AuditMiddlewareOptions,
): MiddlewareHandler {
  const index = buildAuditActionIndex(opts.actions);
  const logError = opts.logError ?? ((line) => console.error(line));
  const fail = (err: unknown) => {
    try {
      logError(errorLine(err));
    } catch {
      // ignore
    }
  };

  return async (c, next) => {
    let match: AuditMatch | null = null;
    if (isAuditMutatingMethod(c.req.method)) {
      try {
        match = matchEntry(c, index, opts);
      } catch (err) {
        fail(err);
      }
    }
    await next();
    if (!match) return;
    try {
      await recordFor(c, match, opts);
    } catch (err) {
      fail(err);
    }
  };
}

interface AuditMatch {
  entry: AuditActionEntry;
  routePath: string;
  params: Record<string, string>;
  agentId: string | null;
  /** Started before the handler runs, so a delete still resolves its account. */
  accountId: Promise<string | null>;
}

function matchEntry(
  c: Context,
  index: Map<string, AuditActionEntry>,
  opts: AuditMiddlewareOptions,
): AuditMatch | null {
  const route = selectHandlerRoute(matchedRoutes(c), c.req.method);
  if (!route) return null;
  const entry = index.get(auditRouteKey(c.req.method, route.path));
  if (!entry) return null;
  const params = extractPathParams(route.path, c.req.path);
  const agentId = entry.agentParam ? (params[entry.agentParam] ?? null) : null;
  const fromPath = entry.accountParam
    ? (params[entry.accountParam] ?? null)
    : null;
  let accountId: Promise<string | null> = Promise.resolve(fromPath);
  if (!fromPath && agentId && opts.resolveAgentAccountId) {
    const resolve = opts.resolveAgentAccountId;
    accountId = (async () => {
      try {
        return (await resolve(agentId)) ?? null;
      } catch {
        return null;
      }
    })();
  }
  return { entry, routePath: route.path, params, agentId, accountId };
}

async function recordFor(
  c: Context,
  match: AuditMatch,
  opts: AuditMiddlewareOptions,
): Promise<void> {
  const { entry, params } = match;
  const status = c.res.status;
  const outcome = auditOutcome({
    status,
    location: c.res.headers.get("location"),
    ...(opts.loginPath ? { loginPath: opts.loginPath } : {}),
  });
  if (!outcome) return;

  let described: AuditDetail | undefined;
  if (entry.describe) {
    try {
      described = entry.describe({
        params,
        method: c.req.method,
        path: match.routePath,
      });
    } catch {
      described = undefined;
    }
  }
  const handlerDetail = pendingDetail(c);
  const detail =
    described || handlerDetail
      ? { ...(described ?? {}), ...(handlerDetail ?? {}) }
      : undefined;

  const staged = pendingTarget(c);
  const agentId = match.agentId ?? staged?.agentId ?? null;
  let accountId = (await match.accountId) ?? staged?.accountId ?? null;
  if (accountId === null && !match.agentId && agentId) {
    try {
      accountId = (await opts.resolveAgentAccountId?.(agentId)) ?? null;
    } catch {
      accountId = null;
    }
  }
  const pathTargetId = entry.targetParam
    ? (params[entry.targetParam] ?? null)
    : null;

  const ctx = getAuditContext(c);
  await opts.recorder.record({
    actorKind: ctx.actor.kind,
    actorName: ctx.actor.name,
    actorEmail: ctx.actor.email,
    actorScope: ctx.actor.scope,
    action: entry.action,
    targetType: entry.targetType,
    targetId: pathTargetId ?? staged?.targetId ?? null,
    agentId,
    accountId,
    outcome,
    statusCode: status,
    ip: ctx.ip,
    forwardedFor: ctx.forwardedFor,
    userAgent: ctx.userAgent,
    requestId: ctx.requestId,
    ...(detail ? { detail } : {}),
  });
}
