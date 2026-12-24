/**
 * admin/src/audit-context.ts
 * Per-request audit context: who (actor), which request (requestId) and from
 * where (ip, forwardedFor, userAgent). Mounted early on the root app so every
 * request type has a context; the actor is resolved lazily from the auth
 * variables once the auth middleware has run.
 *
 * `ip` is the socket peer unless SHIPWRIGHT_ADMIN_TRUSTED_PROXY_HOPS is a
 * positive integer N, in which case it is the Nth address from the right of
 * X-Forwarded-For. `forwardedFor` is the raw header, unverified.
 */

import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/bun";
import type { AuditActorKind } from "./audit-recorder.ts";

export const REQUEST_ID_HEADER: string = "X-Request-Id";
export const TRUSTED_PROXY_HOPS_ENV: string =
  "SHIPWRIGHT_ADMIN_TRUSTED_PROXY_HOPS";
export const AUDIT_USER_AGENT_MAX: number = 256;
const FORWARDED_FOR_MAX = 512;
const UNKNOWN_IP = "unknown";

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

export interface AuditActor {
  kind: AuditActorKind;
  name: string;
  email: string | null;
  scope: string;
}

export interface AuditRequestInfo {
  requestId: string;
  ip: string;
  /** Raw X-Forwarded-For; client-controlled, never trusted. */
  forwardedFor: string | null;
  userAgent: string;
}

export interface AuditContext extends AuditRequestInfo {
  actor: AuditActor;
}

export interface AuditContextVariables {
  auditRequest: AuditRequestInfo;
}

export interface AuditContextEnv {
  Variables: AuditContextVariables;
}

/** Well-formed inbound id is kept; anything else is replaced. */
export function resolveRequestId(inbound: string | null | undefined): string {
  if (inbound && REQUEST_ID_RE.test(inbound)) return inbound;
  return crypto.randomUUID();
}

/** Positive integer N from the env value, else null (feature off). */
export function parseTrustedHops(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function isIpLike(s: string): boolean {
  // Loose shape check (IPv4, IPv6, optional brackets); not full validation.
  return s.length > 0 && s.length <= 64 && /^[0-9A-Fa-f:.[\]]+$/.test(s);
}

export interface DeriveIpOptions {
  peer: string | null | undefined;
  forwardedFor: string | null | undefined;
  trustedHops: number | null;
}

/**
 * Socket peer by default. With trustedHops N, the Nth address from the right
 * of the chain; falls back to the peer when the chain is shorter than N or
 * the selected entry is malformed.
 */
export function deriveClientIp(opts: DeriveIpOptions): string {
  const peer = opts.peer || UNKNOWN_IP;
  if (opts.trustedHops == null || !opts.forwardedFor) return peer;
  const chain = opts.forwardedFor.split(",").map((s) => s.trim());
  if (chain.length < opts.trustedHops) return peer;
  const picked = chain[chain.length - opts.trustedHops] ?? "";
  return isIpLike(picked) ? picked : peer;
}

function socketPeer(c: Context): string | null {
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

export interface AuditContextMiddlewareOptions {
  /** Defaults to process.env at call time. */
  env?: Record<string, string | undefined>;
}

export function auditContextMiddleware(
  opts: AuditContextMiddlewareOptions = {},
): MiddlewareHandler<AuditContextEnv> {
  return async (c, next) => {
    const requestId = resolveRequestId(c.req.header(REQUEST_ID_HEADER));
    const forwardedFor = c.req.header("x-forwarded-for") ?? null;
    const env = opts.env ?? process.env;
    c.set("auditRequest", {
      requestId,
      ip: deriveClientIp({
        peer: socketPeer(c),
        forwardedFor,
        trustedHops: parseTrustedHops(env[TRUSTED_PROXY_HOPS_ENV]),
      }),
      forwardedFor: forwardedFor?.slice(0, FORWARDED_FOR_MAX) ?? null,
      userAgent: (c.req.header("user-agent") ?? "").slice(
        0,
        AUDIT_USER_AGENT_MAX,
      ),
    });
    await next();
    // Mutate the final response in place. `c.header()` after next() rebuilds
    // the Response, which drops the content type Bun derives lazily from a
    // string body (browsers then treat a bare 403 page as a download).
    try {
      c.res.headers.set(REQUEST_ID_HEADER, requestId);
    } catch {
      // Immutable headers (e.g. a proxied fetch Response): id stays in context.
    }
  };
}

interface AuthVars {
  isAdmin?: boolean;
  caller?: { name: string; scope: string };
  scope?: { kind: string };
  callerEmail?: string;
  /** Set by the console (admin UI) session middleware instead of `caller`. */
  userEmail?: string;
}

const SCOPE_KIND_TO_ACTOR: Record<string, AuditActorKind> = {
  admin: "admin",
  agent: "agent",
  "platform-read": "platform-read",
  "platform-ops": "platform-ops",
  chat: "chat",
};

export function resolveAuditActor(vars: AuthVars): AuditActor {
  const caller = vars.caller;
  if (!caller && vars.userEmail) {
    return {
      kind: "session",
      name: vars.userEmail,
      email: vars.userEmail,
      scope: "session",
    };
  }
  if (!caller) {
    return { kind: "system", name: "anonymous", email: null, scope: "none" };
  }
  if (vars.callerEmail) {
    return {
      kind: "session",
      name: caller.name,
      email: vars.callerEmail,
      scope: "session",
    };
  }
  const kind = (vars.scope && SCOPE_KIND_TO_ACTOR[vars.scope.kind]) || "system";
  return { kind, name: caller.name, email: null, scope: caller.scope };
}

/** Full context for the current request; call after auth has run. */
export function getAuditContext(c: Context): AuditContext {
  const req = c.get("auditRequest") as AuditRequestInfo | undefined;
  const info: AuditRequestInfo = req ?? {
    requestId: resolveRequestId(null),
    ip: UNKNOWN_IP,
    forwardedFor: null,
    userAgent: "",
  };
  const vars: AuthVars = {
    isAdmin: c.get("isAdmin"),
    caller: c.get("caller"),
    scope: c.get("scope"),
    callerEmail: c.get("callerEmail"),
    userEmail: c.get("userEmail"),
  };
  return { ...info, actor: resolveAuditActor(vars) };
}

/**
 * Label of the authenticated caller for rows that record who acted (the
 * reconcile audit): the session email when there is one, else the key or
 * agent name. Never a constant; an unauthenticated request is "anonymous".
 */
export function auditCallerLabel(c: Context): string {
  const { actor } = getAuditContext(c);
  return actor.email ?? actor.name;
}
