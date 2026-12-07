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
export const AUDIT_BASELINE_MAX = 64;

export const AUDIT_BASELINE_ROUTES: readonly string[] = [
  "POST /agents/federation/strip-credentials",
  "POST /agents/:id/envs",
  "PATCH /agents/:id/envs",
  "POST /agents/:id/crons/:cronId/runs",
  "PATCH /agents/:id/crons/:cronId/runs/:runId",
  "POST /agents/:id/ask",
  "POST /agents/:id/github-apps",
  "PATCH /agents/:id/github-apps/:appRowId",
  "DELETE /agents/:id/github-apps/:appRowId",
  "PUT /agents/:id/github-installations",
  "POST /agents/:id/github-sync/apply",
  "POST /accounts",
  "PUT /github-enterprise/apps/:role",
  "POST /github-enterprise/refresh",
  "DELETE /github-enterprise/apps/:role",
  "POST /github-enterprise/apps/:role/validate",
  "POST /github-enterprise/orgs/:org/install",
  "DELETE /github-enterprise/orgs/:org/install",
  "POST /admin/agents/:id/github-username",
  "POST /admin/agents/:id/github-apps/add",
  "POST /admin/agents/:id/github-apps/new",
  "POST /admin/agents/:id/github-apps/:rowId/update",
  "POST /admin/agents/:id/github-apps/:rowId/remove",
  "POST /admin/agents/:id/github-cache/refresh",
  "POST /admin/agents/:id/github-orgs/:org/install",
  "POST /admin/agents/:id/github-orgs/:org/uninstall",
  "POST /admin/agents/:id/github-sync/apply-confirmed",
  "POST /admin/agents/:id/envs",
  "POST /admin/agents/:id/envs/delete",
  "POST /admin/agents/:id/sync-manifest",
  "POST /admin/agents/:id/members",
  "POST /admin/agents/:id/members/delete",
  "POST /admin/settings/github-enterprise/apps/:role",
  "POST /admin/settings/github-enterprise/apps/:role/validate",
  "POST /admin/settings/github-enterprise/apps/:role/delete",
  "POST /admin/settings/slack-config-token/save",
  "POST /admin/settings/slack-config-token/clear",
  "POST /admin/settings/slack-config-token/rotate",
  "POST /admin/settings/preferences/save",
  "POST /admin/settings/preferences/clear",
  "POST /admin/account/invite",
  "POST /admin/account/invites/revoke",
  "POST /admin/account/members/remove",
  "POST /admin/account/members/promote",
  "POST /admin/account/members/demote",
  "POST /admin/account/rename",
  "POST /admin/accounts/:id/update",
  "POST /admin/accounts/:id/suspend",
  "POST /admin/accounts/:id/reactivate",
  "POST /admin/accounts/:id/agents/assign",
  "POST /admin/accounts/:id/agents/unassign",
  "POST /admin/accounts/:id/members/add",
  "POST /admin/accounts/:id/members/remove",
  "POST /admin/accounts/:id/members/promote",
  "POST /admin/accounts/:id/members/demote",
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
