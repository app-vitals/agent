-- account-consistency-6.3: SlackConfigToken.accountId becomes required, with a
-- plain unique index (one token per account). There is no deployment-wide
-- (accountId NULL) default any more; an account with no row configures its
-- own. Depends on the 6.1 backfill that stamped every NULL-account token with
-- the default account.

-- Guard: abort unless every token already has an account. Nothing below runs
-- if it fails (the migration is one transaction).
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM "SlackConfigToken" WHERE "accountId" IS NULL;
  IF n > 0 THEN
    RAISE EXCEPTION 'account-consistency-6.3 aborted: % SlackConfigToken row(s) have a NULL accountId. Move each to an account (the default account) or delete it, then re-run the migration.', n;
  END IF;
END $$;

DROP INDEX "SlackConfigToken_global_key";
DROP INDEX "SlackConfigToken_accountId_key";
DROP INDEX "SlackConfigToken_accountId_idx";

ALTER TABLE "SlackConfigToken" ALTER COLUMN "accountId" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "SlackConfigToken_accountId_key" ON "SlackConfigToken"("accountId");
