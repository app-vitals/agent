-- account-consistency-6.3: AgentTemplate.accountId becomes required. Templates
-- are per account with no deployment-wide (accountId NULL) fallback; an account
-- with no template of its own configures its own. Depends on the 6.1 backfill
-- that stamped every NULL-account template with the default account.

-- Guard: abort unless every template already has an account. Nothing below
-- runs if it fails (the migration is one transaction).
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM "AgentTemplate" WHERE "accountId" IS NULL;
  IF n > 0 THEN
    RAISE EXCEPTION 'account-consistency-6.3 aborted: % AgentTemplate row(s) have a NULL accountId. Move each to an account (the default account) or delete it, then re-run the migration.', n;
  END IF;
END $$;

-- The partial unique indexes for the deployment-wide scope go away.
DROP INDEX "AgentTemplate_specialty_global_key";
DROP INDEX "AgentTemplate_global_any_key";

ALTER TABLE "AgentTemplate" ALTER COLUMN "accountId" SET NOT NULL;

-- Per-account uniqueness stays on the two existing partial indexes, which now
-- cover every row: one template per (accountId, specialty) when specialty is
-- set (AgentTemplate_accountId_specialty_key) and one per account when it is
-- NULL (AgentTemplate_accountId_any_key).
