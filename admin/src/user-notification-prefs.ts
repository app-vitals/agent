/**
 * admin/src/user-notification-prefs.ts
 * @deprecated Renamed to ./user-prefs.ts. These aliases keep existing
 * consumers compiling; remove once none remain.
 */

import { UserPrefsService, type UserPrefsPatch } from "./user-prefs.ts";

export type { UserNotificationPrefs } from "./user-prefs.ts";

/** @deprecated Use UserPrefsService. */
export const UserNotificationPrefsService = UserPrefsService;
/** @deprecated Use UserPrefsService. */
export type UserNotificationPrefsService = UserPrefsService;
/** @deprecated Use UserPrefsPatch. */
export type UserNotificationPrefsPatch = UserPrefsPatch;
