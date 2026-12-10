-- AddColumn: reviewOnRequest, reviewRetentionDays to Agent (additive, NOT NULL
-- with defaults, no backfill UPDATE needed). Existing rows take the column
-- defaults: reviewOnRequest true, reviewRetentionDays 30 (0 keeps review
-- files forever; the 0..3650 range is enforced at the API).
ALTER TABLE "Agent" ADD COLUMN     "reviewOnRequest" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Agent" ADD COLUMN     "reviewRetentionDays" INTEGER NOT NULL DEFAULT 30;
