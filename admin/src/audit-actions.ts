/**
 * admin/src/audit-actions.ts
 * The declared route-to-action map the audit middleware records from, merged
 * from one module per group so groups can be extended independently. Every
 * mutating route of the admin API and console apps must be mapped here, or be
 * exempt with a reason (audit-route-exempt.ts);
 * audit-route-sweep.smoke.test.ts enforces it.
 */

import { AUDIT_ACTIONS_AGENT_LIFECYCLE } from "./audit-actions-agent-lifecycle.ts";
import { AUDIT_ACTIONS_CHAT } from "./audit-actions-chat.ts";
import { AUDIT_ACTIONS_CONFIG } from "./audit-actions-config.ts";
import { AUDIT_ACTIONS_CREDENTIAL_ROUTES } from "./audit-actions-credential-routes.ts";
import { AUDIT_ACTIONS_ENVS } from "./audit-actions-envs.ts";
import { AUDIT_ACTIONS_GITHUB } from "./audit-actions-github.ts";
import { AUDIT_ACTIONS_MEMBERSHIP } from "./audit-actions-membership.ts";
import { AUDIT_ACTIONS_OTHER } from "./audit-actions-other.ts";
import { AUDIT_ACTIONS_SECRETS } from "./audit-actions-secrets.ts";
import { AUDIT_ACTIONS_TOKENS } from "./audit-actions-tokens.ts";
import type { AuditActionEntry } from "./audit-middleware.ts";

export const AUDIT_ACTIONS: readonly AuditActionEntry[] = [
  ...AUDIT_ACTIONS_TOKENS,
  ...AUDIT_ACTIONS_ENVS,
  ...AUDIT_ACTIONS_AGENT_LIFECYCLE,
  ...AUDIT_ACTIONS_MEMBERSHIP,
  ...AUDIT_ACTIONS_GITHUB,
  ...AUDIT_ACTIONS_CONFIG,
  ...AUDIT_ACTIONS_CREDENTIAL_ROUTES,
  ...AUDIT_ACTIONS_SECRETS,
  ...AUDIT_ACTIONS_OTHER,
  ...AUDIT_ACTIONS_CHAT,
];
