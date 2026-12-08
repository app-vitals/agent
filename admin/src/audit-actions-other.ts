/**
 * admin/src/audit-actions-other.ts
 * Audit action map: actions that fit no other group (accounts, plugins,
 * marketplaces, tools, servers, crons, policy).
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_OTHER: readonly AuditActionEntry[] = [
  {
    method: "PATCH",
    path: "/accounts/:id",
    action: "account.update",
    targetType: "account",
    targetParam: "id",
    accountParam: "id",
  },
];
