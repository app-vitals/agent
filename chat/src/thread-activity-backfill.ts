/**
 * chat/src/thread-activity-backfill.ts
 * Boot-time backfill of Thread.lastActivityAt from the newest message.
 *
 * The migration only copies updatedAt (so the column is never empty for old
 * rows). This refines it to the true newest message time. Idempotent: it only
 * touches threads whose value differs from their newest message, so a second
 * run (and every later boot) updates zero rows. Threads with no messages keep
 * their copied value.
 */

import type { PrismaClient } from "./index.ts";

export async function backfillThreadLastActivity(
  prisma: PrismaClient,
): Promise<number> {
  return prisma.$executeRaw`
    UPDATE "Thread" t
    SET "lastActivityAt" = m."newest"
    FROM (
      SELECT "threadId", MAX("createdAt") AS "newest"
      FROM "Message"
      GROUP BY "threadId"
    ) m
    WHERE m."threadId" = t."id"
      AND t."lastActivityAt" IS DISTINCT FROM m."newest"`;
}
