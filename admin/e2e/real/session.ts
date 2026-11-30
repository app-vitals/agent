/**
 * admin/e2e/real/session.ts
 *
 * Mints an `admin_session` cookie value with the test session secret, in the
 * same shape the admin app issues after a real sign-in (HS256 JWT). No sign-in
 * route is involved; `isAdmin` must agree with the harness allowlist because
 * the admin app re-derives it from the allowlist when it renews a session.
 */

import { sign } from "hono/jwt";
import { EMAILS, SESSION_SECRET } from "./constants.ts";

export async function mintSessionCookie(
  email: string,
  secret: string = SESSION_SECRET,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    {
      userId: `e2e-${email}`,
      email,
      isAdmin: email === EMAILS.admin,
      iat: now,
      exp: now + 3600,
    },
    secret,
    "HS256",
  );
}
