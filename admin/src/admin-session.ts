/**
 * admin/src/admin-session.ts
 * The one derivation of "is this session an admin" from the allow-list
 * (SHIPWRIGHT_ADMIN_ALLOWED_EMAILS). Login, renewal, the JSON API middleware
 * and the console requireAuth all use it, so removing an email from the list
 * demotes that user on their next request instead of when the cookie expires.
 */

export interface AdminSessionPolicy {
  /** Parsed SHIPWRIGHT_ADMIN_ALLOWED_EMAILS. Matching is case-insensitive. */
  adminAllowedEmails: readonly string[];
  /** Dev-login (userId "dev") keeps its admin claim when dev auth is on. */
  devAuthEnabled?: boolean;
}

/** The session facts the derivation needs (from the verified cookie). */
export interface AdminSessionClaims {
  userId: string;
  email: string;
  /** The admin claim carried by the cookie; only the dev carve-out trusts it. */
  isAdmin?: boolean;
}

export type IsAdminSession = (session: AdminSessionClaims) => boolean;

export function isAdminSession(
  policy: AdminSessionPolicy,
  session: AdminSessionClaims,
): boolean {
  if (
    policy.devAuthEnabled === true &&
    session.userId === "dev" &&
    session.isAdmin === true
  ) {
    return true;
  }
  const email = session.email.toLowerCase();
  return policy.adminAllowedEmails.some((e) => e.toLowerCase() === email);
}

/** Binds a policy once so call sites share a single closure. */
export function createIsAdminSession(
  policy: AdminSessionPolicy,
): IsAdminSession {
  return (session) => isAdminSession(policy, session);
}
