/**
 * admin/src/audit-actions-agent-lifecycle.ts
 * Audit action map: agent lifecycle, template and repo actions.
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_AGENT_LIFECYCLE: readonly AuditActionEntry[] = [
  {
    method: "DELETE",
    path: "/agents/:id",
    action: "agent.delete",
    targetType: "agent",
    targetParam: "id",
    agentParam: "id",
  },
];
