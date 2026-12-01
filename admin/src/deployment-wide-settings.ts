/**
 * admin/src/deployment-wide-settings.ts
 * Guard for settings that can be stored with no account (accountId null): the
 * Slack config token, the enterprise GitHub Apps and agent templates. A row
 * with no account is a fallback for every account, so once there is more than
 * one account nobody may create or update one: the admin picks an account.
 * Existing deployment-wide rows stay readable and removable. With one account
 * or none, shared settings work as before.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import { UnprocessableEntityError } from "./errors.ts";

export class DeploymentWideSettingBlockedError extends UnprocessableEntityError {
  constructor(what: string) {
    super(
      `There is more than one account, so ${what} cannot be created or changed deployment-wide. Choose an account. An existing deployment-wide setting can still be removed.`,
    );
    this.name = "DeploymentWideSettingBlockedError";
  }
}

/** True when more than one account exists. */
export async function hasMultipleAccounts(
  prisma: Pick<PrismaClient, "account">,
): Promise<boolean> {
  const rows = await prisma.account.findMany({
    select: { id: true },
    take: 2,
  });
  return rows.length > 1;
}

/** Throws DeploymentWideSettingBlockedError when several accounts exist. */
export async function assertDeploymentWideAllowed(
  prisma: Pick<PrismaClient, "account">,
  what: string,
): Promise<void> {
  if (await hasMultipleAccounts(prisma)) {
    throw new DeploymentWideSettingBlockedError(what);
  }
}
