/**
 * admin/src/audit-actions-secrets.ts
 * Audit action map: the secret store (secrets-api.ts, the console page
 * admin-ui-secrets.ts and the agent page admin-ui-connections.ts; the console
 * handlers stage the account themselves). Detail carries the
 * secret name, attachment and target ids and the delivery, staged by the
 * handlers; the request body (which holds the value) is never read.
 */

import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS_SECRETS: readonly AuditActionEntry[] = [
  {
    method: "POST",
    path: "/accounts/:accountId/secrets",
    action: "account.secret.create",
    targetType: "account-secret",
    accountParam: "accountId",
  },
  {
    method: "PUT",
    path: "/accounts/:accountId/secrets/:secretId",
    action: "account.secret.replace",
    targetType: "account-secret",
    targetParam: "secretId",
    accountParam: "accountId",
  },
  {
    method: "DELETE",
    path: "/accounts/:accountId/secrets/:secretId",
    action: "account.secret.delete",
    targetType: "account-secret",
    targetParam: "secretId",
    accountParam: "accountId",
  },
  {
    method: "POST",
    path: "/accounts/:accountId/secrets/:secretId/attachments",
    action: "account.secret.attach",
    targetType: "account-secret",
    targetParam: "secretId",
    accountParam: "accountId",
  },
  {
    method: "PATCH",
    path: "/accounts/:accountId/secrets/:secretId/attachments/:attachmentId",
    action: "account.secret.delivery",
    targetType: "account-secret",
    targetParam: "secretId",
    accountParam: "accountId",
  },
  {
    method: "DELETE",
    path: "/accounts/:accountId/secrets/:secretId/attachments/:attachmentId",
    action: "account.secret.detach",
    targetType: "account-secret",
    targetParam: "secretId",
    accountParam: "accountId",
  },
  {
    method: "PUT",
    path: "/agents/:id/secrets/:name",
    action: "agent.secret.set",
    targetType: "agent-secret",
    targetParam: "name",
    agentParam: "id",
  },
  {
    method: "DELETE",
    path: "/agents/:id/secrets/:name",
    action: "agent.secret.delete",
    targetType: "agent-secret",
    targetParam: "name",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/agents/:id/secret-moves",
    action: "agent.secret.move",
    targetType: "agent",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/templates/:id/secret-moves",
    action: "template.secret.move",
    targetType: "template",
    targetParam: "id",
  },
  {
    method: "PUT",
    path: "/agents/:id/model-sign-in",
    action: "agent.model-sign-in.set",
    targetType: "agent",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/model-sign-in",
    action: "agent.model-sign-in.set",
    targetType: "agent",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/settings/secrets",
    action: "account.secret.create",
    targetType: "account-secret",
  },
  {
    method: "POST",
    path: "/admin/settings/secrets/:secretId/replace",
    action: "account.secret.replace",
    targetType: "account-secret",
    targetParam: "secretId",
  },
  {
    method: "POST",
    path: "/admin/settings/secrets/:secretId/delete",
    action: "account.secret.delete",
    targetType: "account-secret",
    targetParam: "secretId",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/secrets",
    action: "agent.secret.set",
    targetType: "agent-secret",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/secrets/:name/replace",
    action: "agent.secret.set",
    targetType: "agent-secret",
    targetParam: "name",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/secrets/:name/delivery",
    action: "agent.secret.set",
    targetType: "agent-secret",
    targetParam: "name",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/secrets/:name/delete",
    action: "agent.secret.delete",
    targetType: "agent-secret",
    targetParam: "name",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/secret-attachments",
    action: "account.secret.attach",
    targetType: "account-secret",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/secret-attachments/:attachmentId/delivery",
    action: "account.secret.delivery",
    targetType: "account-secret",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/secret-attachments/:attachmentId/delete",
    action: "account.secret.detach",
    targetType: "account-secret",
    agentParam: "id",
  },
];
