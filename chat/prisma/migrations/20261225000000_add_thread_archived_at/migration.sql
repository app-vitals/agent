-- AlterTable
ALTER TABLE "Thread" ADD COLUMN     "archivedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Thread_archivedAt_idx" ON "Thread"("archivedAt");
