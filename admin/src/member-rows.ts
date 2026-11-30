/**
 * admin/src/member-rows.ts
 * Cleanup of the per-user rows keyed on AccountMember.id (AgentMember,
 * ChatThreadWatch, PushSubscription, UserNotificationPrefs). Callers that
 * delete an AccountMember run this with their own transaction client so the
 * record and its rows go together.
 */

import type { PrismaTransactionClient } from "./prisma-tx.ts";

/** Deletes the member's rows in all four tables; returns the rows deleted. */
export async function deleteMemberRows(
  client: PrismaTransactionClient,
  memberId: string,
): Promise<number> {
  const where = { memberId };
  const results = await Promise.all([
    client.agentMember.deleteMany({ where }),
    client.chatThreadWatch.deleteMany({ where }),
    client.pushSubscription.deleteMany({ where }),
    client.userNotificationPrefs.deleteMany({ where }),
  ]);
  return results.reduce((n, r) => n + r.count, 0);
}
