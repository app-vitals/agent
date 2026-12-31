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
  {
    method: "POST",
    path: "/agents/:id/crons/:cronId/runs",
    reason:
      "run record written by the agent runtime; telemetry, not an admin change",
  },
  {
    method: "PATCH",
    path: "/agents/:id/crons/:cronId/runs/:runId",
    reason:
      "run record update from the agent runtime; telemetry, not an admin change",
  },
  {
    method: "POST",
    path: "/agents/:id/cron-runs/interrupted",
    reason:
      "cut-off runs marked by the agent runtime at startup; telemetry, not an admin change",
  },
  {
    method: "PUT",
    path: "/agents/:id/mcp-servers/status",
    reason:
      "MCP server status report from the agent runtime; telemetry, not an admin change",
  },
  {
    method: "PUT",
    path: "/agents/:id/conditions",
    reason:
      "conditions report from the agent runtime, resent every few minutes; telemetry, not an admin change",
  },
  {
    method: "POST",
    path: "/agents/:id/ask",
    reason:
      "probe that forwards a question to the agent; changes no admin state",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/threads",
    reason:
      "chat thread create; user conversation content, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/threads/:threadId/messages/upload",
    reason:
      "chat message upload; user conversation content, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/threads/:threadId/messages",
    reason:
      "chat message send; user conversation content, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/threads/:threadId/rename",
    reason:
      "chat thread rename; user conversation content, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/threads/:threadId/delete",
    reason:
      "chat thread delete; user conversation content, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/threads/:threadId/archive",
    reason:
      "chat thread archive; user conversation content, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/threads/:threadId/unarchive",
    reason:
      "chat thread unarchive; user conversation content, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/threads/:threadId/messages.json",
    reason:
      "chat message send (JSON); user conversation content, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/push/subscribe",
    reason:
      "caller's own browser push subscription; per-user, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/chat/:agentId/push/unsubscribe",
    reason:
      "caller's own browser push subscription; per-user, not admin configuration",
  },
  {
    method: "POST",
    path: "/admin/push/notify",
    reason: "webhook that delivers a push notification; changes no admin state",
  },
];
