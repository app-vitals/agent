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
  {
    method: "POST",
    path: "/agents/federation/strip-credentials",
    action: "agent.federation.strip-credentials",
    targetType: "agent-federation",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/sync-manifest",
    action: "agent.slack.sync-manifest",
    targetType: "agent",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/agents/:id/slack-app",
    action: "agent.slack.app-details",
    targetType: "agent",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/admin/settings/slack-config-token/save",
    action: "settings.slack-config-token.save",
    targetType: "setting",
  },
  {
    method: "POST",
    path: "/admin/settings/slack-config-token/clear",
    action: "settings.slack-config-token.clear",
    targetType: "setting",
  },
  {
    method: "POST",
    path: "/admin/settings/slack-config-token/rotate",
    action: "settings.slack-config-token.rotate",
    targetType: "setting",
  },
  {
    method: "POST",
    path: "/admin/settings/preferences/save",
    action: "settings.preferences.save",
    targetType: "setting",
  },
  {
    method: "POST",
    path: "/admin/settings/preferences/clear",
    action: "settings.preferences.clear",
    targetType: "setting",
  },
];
