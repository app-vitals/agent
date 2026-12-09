-- SFR-2.1: contract step. Session follow and session alerts moved out of the
-- platform; nothing reads or writes these tables any more.
-- Drops data (follow rows and alert state).
-- The retired UserPrefs follow columns (autoFollowSessions, reminderHourLocal,
-- autoFollowSince) are kept for one release so pods still on the previous
-- image, which select every UserPrefs column, keep working during the rolling
-- update and after a rollback. A follow-up migration drops them.

-- DropTable
DROP TABLE "SessionFollow";

-- DropTable
DROP TABLE "SessionAlertState";
