/**
 * admin/src/member-rows.ts
 * Cleanup of the per-user rows keyed on AccountMember.id (AgentMember,
 * ChatThreadWatch, PushSubscription, UserPrefs). Callers that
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
    client.userPrefs.deleteMany({ where }),
  ]);
  return results.reduce((n, r) => n + r.count, 0);
}

/**
 * Deletes the agent's AgentMember rows held by anyone who is not a member of
 * `accountId`; returns the rows deleted. Run it in the transaction that moves
 * the agent to that account.
 */
export async function deleteAgentMembersOutsideAccount(
  client: PrismaTransactionClient,
  agentId: string,
  accountId: string,
): Promise<number> {
  const insiders = await client.accountMember.findMany({
    where: { accountId },
    select: { id: true },
  });
  const { count } = await client.agentMember.deleteMany({
    where: { agentId, memberId: { notIn: insiders.map((m) => m.id) } },
  });
  return count;
}
