/**
 * admin/src/console-origin-check.ts
 * Same-origin check for the console's cookie-authenticated unsafe requests
 * (POST, PUT, PATCH, DELETE). A request is allowed when `Sec-Fetch-Site` is
 * `same-origin` or `none`, or its `Origin` equals the service's public origin
 * (SHIPWRIGHT_ADMIN_APP_BASE_URL, else the request's own scheme and host).
 * Bearer-token requests and OAuth callbacks are exempt; safe methods are not
 * checked.
 *
 * Mode (SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK): `off` (escape hatch for
 * installs with unusual proxies) or `enforce` (403, the default; a request
 * with neither `Sec-Fetch-Site` nor `Origin` is refused). A leftover `log`
 * value from the old rollout mode is treated as `enforce`, with a startup
 * warning from the caller. Nothing here reads a body or touches a session.
 */

import type { MiddlewareHandler } from "hono";
import { isAuditMutatingMethod } from "./audit-middleware.ts";

export type ConsoleOriginMode = "off" | "enforce";

export interface ConsoleOriginInput {
  method: string;
  /** Request path, used only for the OAuth callback exemption. */
  path: string;
  /** `Sec-Fetch-Site` header, lower-cased by the caller or null. */
  secFetchSite: string | null;
  /** `Origin` header or null. */
  origin: string | null;
  /** True when the request carries an `Authorization: Bearer` header. */
  hasBearer: boolean;
  /** The service's public origin (scheme, host, port; no path). */
  publicOrigin: string;
}

export interface ConsoleOriginDecision {
  allowed: boolean;
  /** Stable snake_case reason, also the `reason` field of the log line. */
  reason: string;
}

export interface ConsoleOriginCheckOptions {
  mode: ConsoleOriginMode;
  /** SHIPWRIGHT_ADMIN_APP_BASE_URL; unset falls back to the request's origin. */
  appBaseUrl?: string | undefined;
  /** Sink for the structured log line; defaults to `console.warn`. */
  log?: (line: string) => void;
}

const MODES: readonly ConsoleOriginMode[] = ["off", "enforce"];
const MAX_LOGGED_HEADER = 200;
const CALLBACK_PATH = /^\/admin\/.*\/callback\/?$/;

/**
 * Unset, empty or the retired `log` is `enforce`; an unknown value throws so a
 * typo fails boot. Use `isRetiredLogMode` to warn about a leftover `log`.
 */
export function parseConsoleOriginMode(
  raw: string | undefined,
): ConsoleOriginMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "log") return "enforce";
  const mode = MODES.find((m) => m === v);
  if (!mode) {
    throw new Error(
      `SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK must be off|enforce, got "${raw}"`,
    );
  }
  return mode;
}

/** True when an env value is the retired `log` rollout mode. */
export function isRetiredLogMode(raw: string | undefined): boolean {
  return (raw ?? "").trim().toLowerCase() === "log";
}

/**
 * Boot-time warnings for a leftover retired `log` in the console origin check
 * or the runtime-token policy mode. Called from admin-boot.ts with
 * `process.env` and `console.warn`.
 */
export function warnRetiredSecurityModes(
  env: Record<string, string | undefined>,
  warn: (message: string) => void,
): void {
  if (isRetiredLogMode(env.SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK)) {
    warn(
      "[console-origin-check] SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK=log is retired; enforcing. Use `enforce` or `off`.",
    );
  }
  if (isRetiredLogMode(env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE)) {
    warn(
      "[token-policy] SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE is retired; unlisted runtime-token routes are always refused. Remove the variable.",
    );
  }
}

/** Pure decision for one request; the mode is applied by the middleware. */
export function decideConsoleOrigin(
  input: ConsoleOriginInput,
): ConsoleOriginDecision {
  if (!isAuditMutatingMethod(input.method)) {
    return { allowed: true, reason: "safe_method" };
  }
  if (input.hasBearer) return { allowed: true, reason: "bearer" };
  if (CALLBACK_PATH.test(input.path)) {
    return { allowed: true, reason: "oauth_callback" };
  }
  const site = input.secFetchSite?.toLowerCase() ?? null;
  if (site === "same-origin") {
    return { allowed: true, reason: "sec_fetch_same_origin" };
  }
  if (site === "none") return { allowed: true, reason: "sec_fetch_none" };
  if (input.origin !== null && input.origin === input.publicOrigin) {
    return { allowed: true, reason: "origin_match" };
  }
  if (site) {
    return { allowed: false, reason: `sec_fetch_${site.replace("-", "_")}` };
  }
  if (input.origin !== null)
    return { allowed: false, reason: "origin_mismatch" };
  return { allowed: false, reason: "missing_headers" };
}

function publicOriginOf(appBaseUrl: string | undefined, requestUrl: string) {
  if (appBaseUrl) {
    try {
      return new URL(appBaseUrl).origin;
    } catch {
      // fall through to the request's own origin
    }
  }
  return new URL(requestUrl).origin;
}

function clip(v: string | null): string | null {
  return v === null ? null : v.slice(0, MAX_LOGGED_HEADER + 1);
}

export function consoleOriginCheck(
  opts: ConsoleOriginCheckOptions,
): MiddlewareHandler {
  const log = opts.log ?? ((line: string) => console.warn(line));
  return async (c, next) => {
    if (opts.mode === "off") return next();
    const secFetchSite = c.req.header("sec-fetch-site") ?? null;
    const origin = c.req.header("origin") ?? null;
    const decision = decideConsoleOrigin({
      method: c.req.method,
      path: c.req.path,
      secFetchSite,
      origin,
      hasBearer: /^bearer\s/i.test(c.req.header("authorization") ?? ""),
      publicOrigin: publicOriginOf(opts.appBaseUrl, c.req.url),
    });
    if (decision.allowed) return next();

    log(
      JSON.stringify({
        event: "console_origin_check",
        mode: opts.mode,
        outcome: "refused",
        method: c.req.method,
        route: c.req.path,
        secFetchSite: clip(secFetchSite),
        origin: clip(origin),
        reason: decision.reason,
      }),
    );
    return c.json({ error: "cross_origin_request" }, 403);
  };
}
