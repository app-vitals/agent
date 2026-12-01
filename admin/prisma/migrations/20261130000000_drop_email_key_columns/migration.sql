-- ACM-5.1: contract step of the account-members expand/contract. memberId
-- (AccountMember.id) becomes the key on the four per-user tables and the
-- email key columns are dropped.

-- Guard: abort unless every row already carries a memberId (the recorded
-- "zero unexplained null memberId" pre-check). Nothing below runs if it fails.
DO $$
DECLARE
  offenders TEXT;
BEGIN
  SELECT string_agg(t || '=' || n, ', ') INTO offenders FROM (
    SELECT 'AgentMember' AS t, count(*) AS n FROM "AgentMember" WHERE "memberId" IS NULL
    UNION ALL
    SELECT 'ChatThreadWatch', count(*) FROM "ChatThreadWatch" WHERE "memberId" IS NULL
    UNION ALL
    SELECT 'PushSubscription', count(*) FROM "PushSubscription" WHERE "memberId" IS NULL
    UNION ALL
    SELECT 'UserNotificationPrefs', count(*) FROM "UserNotificationPrefs" WHERE "memberId" IS NULL
  ) c WHERE n > 0;
  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'ACM-5.1 aborted: rows with NULL memberId remain (%). Stamp each listed row with its AccountMember id, or delete it, then re-run the migration.', offenders;
  END IF;
END $$;

-- AgentMember
DROP INDEX "AgentMember_agentId_email_key";
DROP INDEX "AgentMember_email_idx";
ALTER TABLE "AgentMember" DROP COLUMN "email";
ALTER TABLE "AgentMember" ALTER COLUMN "memberId" SET NOT NULL;
CREATE UNIQUE INDEX "AgentMember_agentId_memberId_key" ON "AgentMember"("agentId", "memberId");
CREATE INDEX "AgentMember_memberId_idx" ON "AgentMember"("memberId");

-- ChatThreadWatch
DROP INDEX "ChatThreadWatch_userEmail_threadId_key";
ALTER TABLE "ChatThreadWatch" DROP COLUMN "userEmail";
ALTER TABLE "ChatThreadWatch" ALTER COLUMN "memberId" SET NOT NULL;
CREATE UNIQUE INDEX "ChatThreadWatch_memberId_threadId_key" ON "ChatThreadWatch"("memberId", "threadId");

-- PushSubscription (endpoint stays unique)
DROP INDEX "PushSubscription_userEmail_idx";
ALTER TABLE "PushSubscription" DROP COLUMN "userEmail";
ALTER TABLE "PushSubscription" ALTER COLUMN "memberId" SET NOT NULL;
CREATE INDEX "PushSubscription_memberId_idx" ON "PushSubscription"("memberId");

-- UserNotificationPrefs: primary key moves from userEmail to memberId
ALTER TABLE "UserNotificationPrefs" DROP CONSTRAINT "UserNotificationPrefs_pkey";
ALTER TABLE "UserNotificationPrefs" DROP COLUMN "userEmail";
ALTER TABLE "UserNotificationPrefs" ALTER COLUMN "memberId" SET NOT NULL;
ALTER TABLE "UserNotificationPrefs" ADD CONSTRAINT "UserNotificationPrefs_pkey" PRIMARY KEY ("memberId");
