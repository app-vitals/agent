-- Add a nullable accountId to SessionFollow and SessionAlertState, with a unique
-- index on (userEmail, accountId, sessionSlug). Additive: the existing
-- (userEmail, sessionSlug) unique indexes stay. No FK: coding tables do not
-- hard-depend on platform tables.
-- Idempotent: IF NOT EXISTS for columns and indexes; the backfill only touches
-- rows whose accountId is still NULL.

ALTER TABLE "SessionFollow" ADD COLUMN IF NOT EXISTS "accountId" TEXT;
ALTER TABLE "SessionAlertState" ADD COLUMN IF NOT EXISTS "accountId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "SessionFollow_userEmail_accountId_sessionSlug_key" ON "SessionFollow"("userEmail", "accountId", "sessionSlug");
CREATE UNIQUE INDEX IF NOT EXISTS "SessionAlertState_userEmail_accountId_sessionSlug_key" ON "SessionAlertState"("userEmail", "accountId", "sessionSlug");

-- Backfill from AccountMember (email is unique and lowercased). Users with no
-- membership keep a NULL accountId.
UPDATE "SessionFollow" AS t
SET "accountId" = m."accountId"
FROM "AccountMember" AS m
WHERE t."accountId" IS NULL AND lower(t."userEmail") = m."email";

UPDATE "SessionAlertState" AS t
SET "accountId" = m."accountId"
FROM "AccountMember" AS m
WHERE t."accountId" IS NULL AND lower(t."userEmail") = m."email";

DO $$
DECLARE
  follow_null bigint;
  alert_null bigint;
BEGIN
  SELECT count(*) INTO follow_null FROM "SessionFollow" WHERE "accountId" IS NULL;
  SELECT count(*) INTO alert_null FROM "SessionAlertState" WHERE "accountId" IS NULL;
  RAISE NOTICE 'accountId backfill: % SessionFollow and % SessionAlertState rows left NULL (no account)', follow_null, alert_null;
END $$;
