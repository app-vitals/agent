/**
 * admin/src/user-prefs.integration.test.ts (ACM-4.1)
 * UserNotificationPrefs reads and writes by memberId; memberId is the primary key;
 * email is resolved through the AccountMember lookup. Rows whose member no longer resolves are skipped.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { resetMemberIdFixture } from "./test-support/member-id-test-support.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { InvalidTimezoneError, UserPrefsService } from "./user-prefs.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("UserPrefsService by memberId (integration)", () => {
  let prisma: PrismaClient;
  let service: UserPrefsService;
  let aliceId: string;
  let bobId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const f = await resetMemberIdFixture(prisma);
    aliceId = f.alice.id;
    bobId = f.bob.id;
    service = new UserPrefsService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("get returns null when the member has no row", async () => {
    expect(await service.getByMemberId(aliceId)).toBeNull();
  });

  it("upsert creates the row keyed on memberId", async () => {
    const row = await service.upsertByMemberId(aliceId, {
      reminderHourLocal: 7,
    });
    expect(row?.memberId).toBe(aliceId);
    expect(row?.reminderHourLocal).toBe(7);
    expect((await service.getByMemberId(aliceId))?.reminderHourLocal).toBe(7);
  });

  it("upsert updates the existing row instead of duplicating", async () => {
    await service.upsertByMemberId(aliceId, { reminderHourLocal: 7 });
    await service.upsertByMemberId(aliceId, { autoFollowSessions: false });
    expect(await prisma.userNotificationPrefs.count()).toBe(1);
    const row = await service.getByMemberId(aliceId);
    expect(row?.autoFollowSessions).toBe(false);
    expect(row?.reminderHourLocal).toBe(7);
  });

  it("upsert for an unknown member id returns null and writes nothing", async () => {
    expect(await service.upsertByMemberId("nope", {})).toBeNull();
    expect(await prisma.userNotificationPrefs.count()).toBe(0);
  });

  it("listAutoFollowers skips unresolvable members and resolves email via the lookup", async () => {
    await service.upsertByMemberId(aliceId, {});
    await service.upsertByMemberId(bobId, { autoFollowSessions: false });
    await prisma.userNotificationPrefs.create({
      data: { memberId: "gone-member" },
    });
    const followers = await service.listAutoFollowers();
    expect(followers.map((f) => f.email)).toEqual(["alice@acme.com"]);
    expect(followers[0]?.memberId).toBe(aliceId);
  });

  it("reads and writes timezone by memberId", async () => {
    expect(await service.getTimezone(aliceId)).toBeNull();
    await service.upsertByMemberId(aliceId, { timezone: "America/New_York" });
    expect(await service.getTimezone(aliceId)).toBe("America/New_York");
    await service.upsertByMemberId(aliceId, { timezone: null });
    expect(await service.getTimezone(aliceId)).toBeNull();
  });

  it("rejects invalid IANA timezones without writing", async () => {
    for (const tz of ["Mars/Olympus", "", " UTC", "EST5EDT5"]) {
      await expect(
        service.upsertByMemberId(aliceId, { timezone: tz }),
      ).rejects.toBeInstanceOf(InvalidTimezoneError);
    }
    expect(await prisma.userNotificationPrefs.count()).toBe(0);
  });
});
