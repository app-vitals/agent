/**
 * admin/src/console-session.ts
 * Server side of console sign-out. Every sign-in puts a session id (`sid`) in
 * the `admin_session` cookie and renewal keeps it; sign-out records the id as
 * ended. `endedSessionCheck` is one root middleware (mounted by admin-boot.ts
 * ahead of every route) that treats an ended cookie as absent and clears it,
 * whether or not the request also carries an `Authorization` header.
 */

import { createHash, randomUUID } from "node:crypto";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie } from "hono/cookie";
import { verify } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";

/** Name of the console session cookie. */
export const SESSION_COOKIE: string = "admin_session";

/** How long an ended id is kept; no console cookie lives longer than this. */
export const ENDED_SESSION_RETENTION_MS: number = 7 * 24 * 60 * 60 * 1000;

/** The record of console sessions that were signed out. */
export interface EndedSessionStore {
  isEnded(sid: string): Promise<boolean>;
  /** Records the id until `expiresAt`. Rejects when it was not recorded. */
  end(sid: string, expiresAt: Date): Promise<void>;
}

export class PrismaEndedSessionStore implements EndedSessionStore {
  constructor(private readonly prisma: PrismaClient) {}

  async isEnded(sid: string): Promise<boolean> {
    const row = await this.prisma.endedConsoleSession.findUnique({
      where: { sid },
      select: { sid: true },
    });
    return row !== null;
  }

  async end(sid: string, expiresAt: Date): Promise<void> {
    await this.prisma.endedConsoleSession.upsert({
      where: { sid },
      create: { sid, expiresAt },
      update: { expiresAt },
    });
    // Housekeeping only: the id above is already recorded.
    try {
      await this.prisma.endedConsoleSession.deleteMany({
        where: { expiresAt: { lt: new Date() } },
      });
    } catch (err) {
      console.warn(
        `[admin] pruning ended console sessions failed: ${errorMessage(err)}`,
      );
    }
  }
}

export function newSessionId(): string {
  return randomUUID();
}

/** The cookie claims a session id is read or derived from. */
export interface SessionIdClaims {
  sid?: unknown;
  email: string;
}

/**
 * The cookie's `sid`. A cookie without one counts as a single derived id per
 * person (a hash of the email).
 */
export function sessionIdFor(claims: SessionIdClaims): string {
  if (typeof claims.sid === "string" && claims.sid !== "") return claims.sid;
  const digest = createHash("sha256")
    .update(claims.email.toLowerCase())
    .digest("hex");
  return `email-${digest}`;
}

/** The session id of a verifiable cookie token, else null. */
async function sessionIdOfToken(
  token: string,
  secret: string,
): Promise<string | null> {
  try {
    const payload = (await verify(token, secret, "HS256")) as Record<
      string,
      unknown
    >;
    return typeof payload.email === "string" && payload.email !== ""
      ? sessionIdFor({ sid: payload.sid, email: payload.email })
      : null;
  } catch {
    // Not a session of ours; the route's own auth rejects it.
    return null;
  }
}

/** Removes the session cookie from the request; later readers see none. */
function dropRequestSessionCookie(c: Context): void {
  const headers = c.req.raw.headers;
  const rest = (headers.get("cookie") ?? "")
    .split(";")
    .filter((pair) => pair.split("=")[0]?.trim() !== SESSION_COOKIE)
    .join(";")
    .trim();
  if (rest) headers.set("cookie", rest);
  else headers.delete("cookie");
}

export interface EndedSessionCheckOptions {
  store: EndedSessionStore;
  sessionSecret: string;
}

export function endedSessionCheck(
  opts: EndedSessionCheckOptions,
): MiddlewareHandler {
  return async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (!token) return next();
    const sid = await sessionIdOfToken(token, opts.sessionSecret);
    if (sid === null) return next();

    let ended: boolean;
    try {
      ended = await opts.store.isEnded(sid);
    } catch (err) {
      console.error(
        `[admin] ended-session lookup failed: ${errorMessage(err)}`,
      );
      return c.json({ error: "session_check_unavailable" }, 503);
    }
    if (!ended) return next();

    dropRequestSessionCookie(c);
    await next();
    // Added after the handler so a cookie it issued (a new sign-in) wins.
    const reissued = c.res.headers
      .getSetCookie()
      .some((value) => value.startsWith(`${SESSION_COOKIE}=`));
    if (!reissued) deleteCookie(c, SESSION_COOKIE, { path: "/" });
  };
}
