-- account-consistency-6.3: GitHubEnterpriseApp.accountId becomes required. The
-- existing GitHubEnterpriseApp_accountId_role_key unique index keeps one App
-- per (account, role); the deployment-wide (accountId NULL) pair and its
-- fallback are gone, so an account with no App of its own configures its own.
-- Depends on the 6.1 backfill that stamped every NULL-account App with the
-- default account.

-- Guard: abort unless every App already has an account. Nothing below runs if
-- it fails (the migration is one transaction).
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM "GitHubEnterpriseApp" WHERE "accountId" IS NULL;
  IF n > 0 THEN
    RAISE EXCEPTION 'account-consistency-6.3 aborted: % GitHubEnterpriseApp row(s) have a NULL accountId. Move each to an account (the default account) or delete it, then re-run the migration.', n;
  END IF;
END $$;

DROP INDEX "GitHubEnterpriseApp_role_global_key";

ALTER TABLE "GitHubEnterpriseApp" ALTER COLUMN "accountId" SET NOT NULL;
