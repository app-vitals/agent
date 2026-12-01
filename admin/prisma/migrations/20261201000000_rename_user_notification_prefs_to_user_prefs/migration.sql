-- Rename in place (no data copy) and add a nullable IANA timezone column.
ALTER TABLE "UserNotificationPrefs" RENAME TO "UserPrefs";
ALTER TABLE "UserPrefs" RENAME CONSTRAINT "UserNotificationPrefs_pkey" TO "UserPrefs_pkey";
ALTER TABLE "UserPrefs" ADD COLUMN "timezone" TEXT;
