/**
 * admin/src/admin-ui-account-selection.ts
 * Shared admin-account resolver for the Agents and Chat pages: the navbar
 * account selection. Explicit `?account=` (alias `?accountId=`) wins, else the
 * persisted cookie, else all accounts.
 */

export interface ResolveAdminAccountOptions {
  /** Known accounts; a value matching none falls back to all accounts. */
  accounts: readonly { id: string }[];
  /** `?account=` query value. */
  account?: string;
  /** `?accountId=` query value (alias of `account`). */
  accountId?: string;
  /** Persisted account cookie value. */
  cookie?: string;
}

/** The selected account id, or undefined for all accounts. */
export function resolveAdminAccountId(
  opts: ResolveAdminAccountOptions,
): string | undefined {
  const explicit = opts.account ?? opts.accountId;
  const requested = explicit !== undefined ? explicit : opts.cookie;
  return opts.accounts.some((a) => a.id === requested) ? requested : undefined;
}
