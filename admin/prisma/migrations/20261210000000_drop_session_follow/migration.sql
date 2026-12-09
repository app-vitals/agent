-- SFR-2.1: contract step. Session follow and session alerts moved out of the
-- platform; nothing reads or writes these tables or columns any more.
-- Drops data (follow rows, alert state and per-user follow preferences).
-- UserPrefs.timezone stays.

-- DropTable
DROP TABLE "SessionFollow";

-- DropTable
DROP TABLE "SessionAlertState";

-- AlterTable
ALTER TABLE "UserPrefs" DROP COLUMN "autoFollowSessions",
DROP COLUMN "reminderHourLocal",
DROP COLUMN "autoFollowSince";
