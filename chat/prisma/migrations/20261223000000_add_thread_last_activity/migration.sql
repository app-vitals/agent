-- AlterTable
ALTER TABLE "Thread" ADD COLUMN     "lastActivityAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Thread_agentId_lastActivityAt_idx" ON "Thread"("agentId", "lastActivityAt" DESC);

-- Backfill: until the boot-time backfill refines it to the newest message time,
-- a thread's last activity is its last update.
UPDATE "Thread" SET "lastActivityAt" = "updatedAt";
