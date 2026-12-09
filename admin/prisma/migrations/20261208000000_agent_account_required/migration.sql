-- Agent.accountId becomes required. Fails closed: if any agent still has no
-- account the migration aborts with a clear error instead of guessing one.
DO $$
DECLARE
  null_count integer;
BEGIN
  SELECT count(*) INTO null_count FROM "Agent" WHERE "accountId" IS NULL;
  IF null_count > 0 THEN
    RAISE EXCEPTION 'Cannot make Agent.accountId required: % agent row(s) have a NULL accountId. Assign each to an account first.', null_count;
  END IF;
END $$;

ALTER TABLE "Agent" ALTER COLUMN "accountId" SET NOT NULL;
