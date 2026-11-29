/**
 * admin/src/account-agent-create.ts
 *
 * Shared rules for self-serve agent creation by account users (SSP-4.2),
 * used by both the admin UI form handler and the JSON API route so the two
 * cannot drift: account users always create the self-serve specialty (see
 * getSelfServeSpecialty) stamped with THEIR account (never a client-supplied
 * one), and quota / account-status failures surface as clear messages.
 */

import type { CallerScope } from "./caller-scope.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

/**
 * The only specialty account users may create: SHIPWRIGHT_SELF_SERVE_AGENT_TYPE
 * when set, else the platform's default specialty (SHIPWRIGHT_DEFAULT_AGENT_TYPE,
 * "specialist" when unset).
 */
export function getSelfServeSpecialty(
  env: Record<string, string | undefined> = process.env,
): string {
  return (
    env.SHIPWRIGHT_SELF_SERVE_AGENT_TYPE || resolveDefaultSpecialtyName(env)
  );
}

/** Account the caller may create agents in, or null when they have none. */
export function accountIdFromScope(scope: CallerScope): string | null {
  return scope.kind === "scoped" ? scope.accountId : null;
}

/** Clear, user-facing messages for the account-specific createAgent() errors. */
export const ACCOUNT_CREATE_ERROR_MESSAGES = {
  quota_exceeded: "This account has reached its agent limit.",
  account_inactive: "This account is not active.",
} as const;

export function isAccountCreateErrorCode(
  code: string,
): code is keyof typeof ACCOUNT_CREATE_ERROR_MESSAGES {
  return code in ACCOUNT_CREATE_ERROR_MESSAGES;
}

/**
 * Who may create agents (ACM-7.3): platform admins, and account owners (with
 * an account). Members are denied. When the resolver could not determine a
 * role (no membership dep), an account user keeps the legacy behavior.
 */
export function canCreateAgent(scope: CallerScope): boolean {
  if (scope.kind === "all") return true;
  if (scope.accountId === null) return false;
  return scope.role === undefined || scope.role === "owner";
}

/** Account to stamp on a new agent, or null when the caller may not create. */
export function createAccountIdFromScope(scope: CallerScope): string | null {
  return canCreateAgent(scope) ? accountIdFromScope(scope) : null;
}
