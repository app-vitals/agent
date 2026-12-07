/**
 * admin/src/audit-route-exempt.ts
 * Mutating routes deliberately left out of the audit trail, each with a
 * reason. audit-route-sweep.smoke.test.ts fails on an entry that matches no
 * route, so the list cannot drift.
 */

import type { AuditExemptRoute } from "./audit-route-sweep.ts";

export const AUDIT_EXEMPT_ROUTES: readonly AuditExemptRoute[] = [
  {
    method: "POST",
    path: "/admin/logout",
    reason: "clears the caller's own session cookie; changes no admin state",
  },
  {
    method: "POST",
    path: "/principals/lookup",
    reason: "read-only lookup that takes its query in a POST body",
  },
  {
    method: "POST",
    path: "/account-lookup/by-repos",
    reason: "read-only lookup that takes its query in a POST body",
  },
];
