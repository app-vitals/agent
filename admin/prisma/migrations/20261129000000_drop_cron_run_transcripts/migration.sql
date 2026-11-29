-- prompt-audit-removal 2.3: the cron-run transcript API is removed. Drop the
-- redacted transcript store and its per-read audit table (stored transcripts
-- are deleted; approved). Neither table has FKs in or out. IF EXISTS keeps
-- the drop idempotent. Dropping a table drops its indexes.
-- DropTable
DROP TABLE IF EXISTS "AgentCronRunTranscript";

-- DropTable
DROP TABLE IF EXISTS "AgentTranscriptRead";
