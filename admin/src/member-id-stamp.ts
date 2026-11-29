/**
 * admin/src/member-id-stamp.ts
 * Fills memberId on the email-keyed rows that were written before the email had
 * an AccountMember (AgentMember, ChatThreadWatch, PushSubscription,
 * UserNotificationPrefs). Every path that creates an AccountMember calls this
 * with its own transaction client so the record and the stamping commit together.
 */

import { normalizeEmail } from "./account-email.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";

/** Sets memberId on the email's null rows in all four tables; returns the rows changed. */
export async function stampMemberId(
  client: PrismaTransactionClient,
  rawEmail: string,
  memberId: string,
): Promise<number> {
  const email = {
    equals: normalizeEmail(rawEmail),
    mode: "insensitive",
  } as const;
  const data = { memberId };
  const results = await Promise.all([
    client.agentMember.updateMany({
      where: { email, memberId: null },
      data,
    }),
    client.chatThreadWatch.updateMany({
      where: { userEmail: email, memberId: null },
      data,
    }),
    client.pushSubscription.updateMany({
      where: { userEmail: email, memberId: null },
      data,
    }),
    client.userNotificationPrefs.updateMany({
      where: { userEmail: email, memberId: null },
      data,
    }),
  ]);
  return results.reduce((n, r) => n + r.count, 0);
}

/**
 * Deletes the member's rows in all four tables: those with this memberId, plus
 * those matching the email whose memberId is still null. Rows stamped with a
 * different memberId are left alone. Returns the rows deleted.
 */
export async function deleteMemberRows(
  client: PrismaTransactionClient,
  rawEmail: string,
  memberId: string,
): Promise<number> {
  const email = {
    equals: normalizeEmail(rawEmail),
    mode: "insensitive",
  } as const;
  const match = (emailField: "email" | "userEmail") => ({
    OR: [{ memberId }, { [emailField]: email, memberId: null }],
  });
  const results = await Promise.all([
    client.agentMember.deleteMany({ where: match("email") }),
    client.chatThreadWatch.deleteMany({ where: match("userEmail") }),
    client.pushSubscription.deleteMany({ where: match("userEmail") }),
    client.userNotificationPrefs.deleteMany({ where: match("userEmail") }),
  ]);
  return results.reduce((n, r) => n + r.count, 0);
}
