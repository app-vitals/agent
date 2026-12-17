/**
 * admin/src/audit-actions-credential-routes.ts
 * Audit action map: agent credential routes and runtime-only credentials. No detail is recorded: the route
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
  {
    method: "POST",
    path: "/admin/agents/:id/credential-routes",
    action: "agent.credential-route.create",
    targetType: "credential-route",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/credential-routes/:routeId/update",
    action: "agent.credential-route.update",
    targetType: "credential-route",
    targetParam: "routeId",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/credential-routes/:routeId/delete",
    action: "agent.credential-route.delete",
    targetType: "credential-route",
    targetParam: "routeId",
    agentParam: "id",
  },
  {
    method: "PUT",
    path: "/agents/:id/runtime-credentials",
    action: "agent.runtime-credential.set",
    targetType: "runtime-credential",
    agentParam: "id",
  },
  {
    method: "DELETE",
    path: "/agents/:id/runtime-credentials/:name",
    action: "agent.runtime-credential.delete",
    targetType: "runtime-credential",
    targetParam: "name",
    agentParam: "id",
  },
];
