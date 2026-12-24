-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "authorEmail" TEXT,
ADD COLUMN     "authorName" TEXT,
ADD COLUMN     "inReplyToMessageId" TEXT,
ADD COLUMN     "origin" TEXT;

-- AlterTable
ALTER TABLE "Thread" ADD COLUMN     "createdByEmail" TEXT,
ADD COLUMN     "origin" TEXT;
