/**
 * admin/src/audit-actions-envs.ts
 * Audit action map: agent env writes. Detail carries env key NAMES only,
 * never values.
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_ENVS: readonly AuditActionEntry[] = [
  {
    method: "POST",
    path: "/agents/:id/envs",
    action: "agent.env.replace",
    targetType: "agent-env",
    agentParam: "id",
  },
  {
    method: "PATCH",
    path: "/agents/:id/envs",
    action: "agent.env.update",
    targetType: "agent-env",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/envs",
    action: "agent.env.update",
    targetType: "agent-env",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/envs/delete",
    action: "agent.env.delete",
    targetType: "agent-env",
    agentParam: "id",
  },
  {
    method: "DELETE",
    path: "/agents/:id/envs/:key",
    action: "agent.env.delete",
    targetType: "agent-env",
    targetParam: "key",
    agentParam: "id",
    describe: ({ params }) =>
      params.key ? { envKeys: [params.key] } : undefined,
  },
];
