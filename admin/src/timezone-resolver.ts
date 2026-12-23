/**
 * admin/src/timezone-resolver.ts
 * Per-request display timezone: the signed-in user's saved setting, then the
 * browser-set `tz` cookie, then the deployment default. An invalid value at
 * any level falls through to the next; nothing here throws.
 */

import type { AccountMemberService } from "./account-members.ts";
import { isValidIanaTimezone, type UserPrefsService } from "./user-prefs.ts";

/** Used when neither the user, the cookie nor the deployment supplies a zone. */
export const DEFAULT_TIMEZONE: string = "America/Los_Angeles";

export const TIMEZONE_COOKIE: string = "tz";

export interface TimezoneSources {
  /** The user's saved setting. */
  user?: string | null;
  /** The browser-reported zone from the tz cookie. */
  cookie?: string | null;
  /** The deployment default (SHIPWRIGHT_ADMIN_TZ). */
  deployment?: string | null;
}

const usable = (tz: string | null | undefined): tz is string =>
  typeof tz === "string" && isValidIanaTimezone(tz);

/** First valid of user, cookie, deployment; else the built-in default. */
export function resolveTimezone(src: TimezoneSources): string {
  for (const tz of [src.user, src.cookie, src.deployment]) {
    if (usable(tz)) return tz;
  }
  return DEFAULT_TIMEZONE;
}

/** The decoded tz cookie from a Cookie header, if present and well-formed. */
export function parseTzCookie(header: string | null | undefined) {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== TIMEZONE_COOKIE) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface TimezoneResolverDeps {
  userPrefs?: Pick<UserPrefsService, "getTimezone">;
  members?: Pick<AccountMemberService, "getByEmail">;
  /** Deployment default; invalid or absent falls to DEFAULT_TIMEZONE. */
  deployment?: string | null;
}

export type TimezoneResolver = (input: {
  email?: string | undefined;
  cookie?: string | undefined;
}) => Promise<string>;

/** Async resolver that looks up the user's saved setting by signed-in email. */
export function createTimezoneResolver(
  deps: TimezoneResolverDeps,
): TimezoneResolver {
  return async ({ email, cookie }) => {
    let user: string | null = null;
    if (email && deps.userPrefs && deps.members) {
      try {
        const member = await deps.members.getByEmail(email);
        if (member) user = await deps.userPrefs.getTimezone(member.id);
      } catch {
        // a failed lookup falls through to the cookie
      }
    }
    return resolveTimezone({ user, cookie, deployment: deps.deployment });
  };
}

/**
 * Small inline script: records the browser's IANA zone in the tz cookie (one
 * year, site-wide). The resolver ignores the cookie when the user has a saved
 * setting, so it is safe to set unconditionally.
 */
export function tzCookieScript(): string {
  return `<script>(function(){try{var z=Intl.DateTimeFormat().resolvedOptions().timeZone;if(!z)return;var e=encodeURIComponent(z);if(document.cookie.split("; ").indexOf("tz="+e)>=0)return;document.cookie="tz="+e+"; path=/; max-age=31536000; SameSite=Lax"}catch(_){}})();</script>`;
}
