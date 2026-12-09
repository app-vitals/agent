/**
 * admin/src/audit-actions-credential-routes.ts
 * Audit action map: agent credential routes. No detail is recorded: the route
 * id is the targetId and the request body (credential source or literal) is
 * never read.
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_CREDENTIAL_ROUTES: readonly AuditActionEntry[] = [
  {
    method: "POST",
    path: "/agents/:id/credential-routes",
    action: "agent.credential-route.create",
    targetType: "credential-route",
    agentParam: "id",
  },
  {
    method: "PATCH",
    path: "/agents/:id/credential-routes/:routeId",
    action: "agent.credential-route.update",
    targetType: "credential-route",
    targetParam: "routeId",
    agentParam: "id",
  },
  {
    method: "DELETE",
    path: "/agents/:id/credential-routes/:routeId",
    action: "agent.credential-route.delete",
    targetType: "credential-route",
    targetParam: "routeId",
    agentParam: "id",
  },
  // Temporary migration tooling (CREDENTIAL-HIDING-10.2): the handler stages
  // only the group name and the enabled flag.
  {
    method: "PUT",
    path: "/agents/:id/credential-route-groups/:group",
    action: "agent.credential-route-group.update",
    targetType: "credential-route-group",
    targetParam: "group",
    agentParam: "id",
  },
  // The Credential routes card form (admin UI) for the same switch.
  {
    method: "POST",
    path: "/admin/agents/:id/credential-route-groups/:group",
    action: "agent.credential-route-group.update",
    targetType: "credential-route-group",
    targetParam: "group",
    agentParam: "id",
  },
];
