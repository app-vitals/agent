/**
 * admin/src/account-scoped-settings.ts
 * account-consistency-6.3: the Slack config token, the enterprise GitHub Apps
 * and agent templates belong to exactly one account. There is no
 * deployment-wide (accountId null) row and no fallback: an account with no
 * row of its own has none and configures its own. A read without an account
 * finds nothing; a write without one is refused with this error.
 */

import { UnprocessableEntityError } from "./errors.ts";

export class SettingAccountRequiredError extends UnprocessableEntityError {
  constructor(what: string) {
    super(
      `${what} is per account and there is no deployment-wide setting; choose an account.`,
    );
    this.name = "SettingAccountRequiredError";
  }
}

/** The account to write `what` to; throws SettingAccountRequiredError without one. */
export function requireSettingAccount(
  accountId: string | null | undefined,
  what: string,
): string {
  if (!accountId) throw new SettingAccountRequiredError(what);
  return accountId;
}
