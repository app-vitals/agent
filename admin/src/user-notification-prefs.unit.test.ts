import { describe, expect, it } from "bun:test";
import * as legacy from "./user-notification-prefs.ts";
import * as current from "./user-prefs.ts";

describe("user-notification-prefs deprecated aliases", () => {
  it("UserNotificationPrefsService is UserPrefsService", () => {
    expect(legacy.UserNotificationPrefsService).toBe(current.UserPrefsService);
  });
});
