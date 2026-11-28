-- SWI-18.2: additive nullable column; null = unknown (no backfill, no constraint).
ALTER TABLE "Agent" ADD COLUMN "slackTeamId" TEXT;
