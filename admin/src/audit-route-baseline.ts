/**
 * admin/src/audit-route-baseline.ts
 * Mutating routes not yet in the audit action map. Temporary: this list may
 * only shrink. Mapping a route (or exempting it) means removing it here, and
 * a new route must be mapped or exempt rather than added here;
 * audit-route-sweep.smoke.test.ts enforces both. Finishing route coverage
 * empties the list and removes the mechanism.
 */

/**
 * Size of the baseline when it was introduced. Lower it as routes are mapped;
 * never raise it (a new route is mapped or exempt, not baselined).
 */
export const AUDIT_BASELINE_MAX: number = 19;

export const AUDIT_BASELINE_ROUTES: readonly string[] = [
  "POST /agents/federation/strip-credentials",
  "POST /agents/:id/crons/:cronId/runs",
  "PATCH /agents/:id/crons/:cronId/runs/:runId",
  "POST /agents/:id/ask",
  "POST /admin/agents/:id/sync-manifest",
  "POST /admin/settings/slack-config-token/save",
  "POST /admin/settings/slack-config-token/clear",
  "POST /admin/settings/slack-config-token/rotate",
  "POST /admin/settings/preferences/save",
  "POST /admin/settings/preferences/clear",
  "POST /admin/chat/:agentId/threads",
  "POST /admin/chat/:agentId/threads/:threadId/messages/upload",
  "POST /admin/chat/:agentId/threads/:threadId/messages",
  "POST /admin/chat/:agentId/threads/:threadId/rename",
  "POST /admin/chat/:agentId/threads/:threadId/delete",
  "POST /admin/chat/:agentId/threads/:threadId/messages.json",
  "POST /admin/chat/:agentId/push/subscribe",
  "POST /admin/chat/:agentId/push/unsubscribe",
  "POST /admin/push/notify",
];
