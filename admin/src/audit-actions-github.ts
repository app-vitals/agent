/**
 * admin/src/audit-actions-github.ts
 * Audit action map: GitHub Apps, installations and sync. Detail carries ids
 * and role or org names only, never a key, secret or token.
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_GITHUB: readonly AuditActionEntry[] = [
  {
    method: "POST",
    path: "/agents/:id/github-apps",
    action: "agent.github-app.add",
    targetType: "agent-github-app",
    agentParam: "id",
  },
  {
    method: "PATCH",
    path: "/agents/:id/github-apps/:appRowId",
    action: "agent.github-app.update",
    targetType: "agent-github-app",
    targetParam: "appRowId",
    agentParam: "id",
  },
  {
    method: "DELETE",
    path: "/agents/:id/github-apps/:appRowId",
    action: "agent.github-app.remove",
    targetType: "agent-github-app",
    targetParam: "appRowId",
    agentParam: "id",
  },
  {
    method: "PUT",
    path: "/agents/:id/github-installations",
    action: "agent.github-installations.set",
    targetType: "agent-github-installations",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/agents/:id/github-sync/apply",
    action: "agent.github-sync.apply",
    targetType: "agent-github-sync",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "PUT",
    path: "/github-enterprise/apps/:role",
    action: "github-enterprise.app.set",
    targetType: "github-enterprise-app",
    targetParam: "role",
    describe: ({ params }) =>
      params.role ? { keys: ["role"], ids: [params.role] } : undefined,
  },
  {
    method: "POST",
    path: "/github-enterprise/refresh",
    action: "github-enterprise.refresh",
    targetType: "github-enterprise",
  },
  {
    method: "DELETE",
    path: "/github-enterprise/apps/:role",
    action: "github-enterprise.app.remove",
    targetType: "github-enterprise-app",
    targetParam: "role",
    describe: ({ params }) =>
      params.role ? { keys: ["role"], ids: [params.role] } : undefined,
  },
  {
    method: "POST",
    path: "/github-enterprise/apps/:role/validate",
    action: "github-enterprise.app.validate",
    targetType: "github-enterprise-app",
    targetParam: "role",
    describe: ({ params }) =>
      params.role ? { keys: ["role"], ids: [params.role] } : undefined,
  },
  {
    method: "POST",
    path: "/github-enterprise/orgs/:org/install",
    action: "github-enterprise.org.install",
    targetType: "github-enterprise-org",
    targetParam: "org",
    describe: ({ params }) =>
      params.org ? { keys: ["org"], ids: [params.org] } : undefined,
  },
  {
    method: "DELETE",
    path: "/github-enterprise/orgs/:org/install",
    action: "github-enterprise.org.uninstall",
    targetType: "github-enterprise-org",
    targetParam: "org",
    describe: ({ params }) =>
      params.org ? { keys: ["org"], ids: [params.org] } : undefined,
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-username",
    action: "agent.github-username.set",
    targetType: "agent-github-username",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/public-repo-fetch",
    action: "agent.public-repo-fetch.set",
    targetType: "agent-public-repo-fetch",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-apps/add",
    action: "agent.github-app.add",
    targetType: "agent-github-app",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-apps/new",
    action: "agent.github-app.add",
    targetType: "agent-github-app",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-apps/:rowId/update",
    action: "agent.github-app.update",
    targetType: "agent-github-app",
    targetParam: "rowId",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-apps/:rowId/remove",
    action: "agent.github-app.remove",
    targetType: "agent-github-app",
    targetParam: "rowId",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-cache/refresh",
    action: "agent.github-cache.refresh",
    targetType: "agent-github-cache",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-orgs/:org/install",
    action: "agent.github-org.install",
    targetType: "github-enterprise-org",
    targetParam: "org",
    agentParam: "id",
    describe: ({ params }) =>
      params.org ? { keys: ["org"], ids: [params.org] } : undefined,
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-orgs/:org/uninstall",
    action: "agent.github-org.uninstall",
    targetType: "github-enterprise-org",
    targetParam: "org",
    agentParam: "id",
    describe: ({ params }) =>
      params.org ? { keys: ["org"], ids: [params.org] } : undefined,
  },
  {
    method: "POST",
    path: "/admin/agents/:id/github-sync/apply-confirmed",
    action: "agent.github-sync.apply",
    targetType: "agent-github-sync",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/settings/github-enterprise/apps/:role",
    action: "github-enterprise.app.set",
    targetType: "github-enterprise-app",
    targetParam: "role",
    describe: ({ params }) =>
      params.role ? { keys: ["role"], ids: [params.role] } : undefined,
  },
  {
    method: "POST",
    path: "/admin/settings/github-enterprise/apps/:role/validate",
    action: "github-enterprise.app.validate",
    targetType: "github-enterprise-app",
    targetParam: "role",
    describe: ({ params }) =>
      params.role ? { keys: ["role"], ids: [params.role] } : undefined,
  },
  {
    method: "POST",
    path: "/admin/settings/github-enterprise/apps/:role/delete",
    action: "github-enterprise.app.remove",
    targetType: "github-enterprise-app",
    targetParam: "role",
    describe: ({ params }) =>
      params.role ? { keys: ["role"], ids: [params.role] } : undefined,
  },
];
