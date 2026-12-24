/**
 * chat/src/thread-title-backfill.ts
 * Boot-time backfill of titles for existing untitled threads that have
 * messages, derived from the first user message exactly as new threads are.
 *
 * Idempotent: only untitled threads are touched and the write is guarded on
 * the title still being empty, so a second run updates zero rows and an
 * existing title is never overwritten. Threads without a user message keep
 * no title (the console falls back to "Untitled").
 */

import type { PrismaClient } from "./index.ts";
import { deriveThreadTitle } from "./thread-title.ts";

export async function backfillThreadTitles(
  prisma: PrismaClient,
): Promise<number> {
  const rows = await prisma.$queryRaw<{ id: string; body: string }[]>`
    SELECT DISTINCT ON (t."id") t."id", m."body"
    FROM "Thread" t
    JOIN "Message" m ON m."threadId" = t."id" AND m."role" = 'user'
    WHERE t."title" IS NULL OR t."title" = ''
    ORDER BY t."id", m."createdAt" ASC, m."id" ASC`;
  let updated = 0;
  for (const row of rows) {
    const title = deriveThreadTitle(row.body);
    if (title === null) continue;
    updated += await prisma.$executeRaw`
      UPDATE "Thread" SET "title" = ${title}
      WHERE "id" = ${row.id} AND ("title" IS NULL OR "title" = '')`;
  }
  return updated;
}
