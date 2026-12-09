/**
 * admin/src/admin-ui-account-selection.ts
 * Shared admin-account resolver for the Agents and Chat pages: the navbar
 * account selection. Explicit `?account=` (alias `?accountId=`) wins, else the
 * persisted cookie, else all accounts.
 */

import type { Context } from "hono";
import { getCookie } from "hono/cookie";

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

export interface ResolveSingleAdminAccountOptions
  extends ResolveAdminAccountOptions {
  accounts: readonly { id: string; name: string }[];
}

/**
 * Pages that edit exactly one account (Templates, GitHub Enterprise): the
 * navbar selection, else (all accounts / unknown id) the first account by
 * name. Undefined only when no accounts exist.
 */
export function resolveSingleAdminAccountId(
  opts: ResolveSingleAdminAccountOptions,
): string | undefined {
  const selected = resolveAdminAccountId(opts);
  if (selected !== undefined) return selected;
  const sorted = [...opts.accounts].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  return sorted[0]?.id;
}

/**
 * True when a non-empty explicit id names no known account. Write routes
 * reject this (e.g. a stale form whose account was deleted) instead of
 * falling back to the first account; reads keep the fallback.
 */
export function isUnknownAccountId(
  accounts: readonly { id: string }[],
  id: string | undefined,
): boolean {
  return !!id && !accounts.some((a) => a.id === id);
}

/** Request wrapper over {@link resolveSingleAdminAccountId} (query + cookie). */
export function selectedSingleAdminAccountId(
  c: Context,
  accounts: readonly { id: string; name: string }[],
  cookieName: string | undefined,
  /** Overrides the `?account=`/`?accountId=` query (e.g. a form field). */
  explicit?: string,
): string | undefined {
  return resolveSingleAdminAccountId({
    accounts,
    account: explicit ?? c.req.query("account"),
    accountId: c.req.query("accountId"),
    cookie: cookieName ? getCookie(c, cookieName) : undefined,
  });
}
