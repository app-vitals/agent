/**
 * admin/src/user-prefs.integration.test.ts (ACM-4.1)
 * UserPrefs reads and writes by memberId; memberId is the primary key;
 * upserts only write for members that resolve to a user.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { resetMemberIdFixture } from "./test-support/member-id-test-support.ts";
import { InvalidTimezoneError, UserPrefsService } from "./user-prefs.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("UserPrefsService by memberId (integration)", () => {
  let prisma: PrismaClient;
  let service: UserPrefsService;
  let aliceId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const f = await resetMemberIdFixture(prisma);
    aliceId = f.alice.id;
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
      timezone: "Europe/Paris",
    });
    expect(row?.memberId).toBe(aliceId);
    expect(row?.timezone).toBe("Europe/Paris");
    expect((await service.getByMemberId(aliceId))?.timezone).toBe(
      "Europe/Paris",
    );
  });

  it("upsert updates the existing row instead of duplicating", async () => {
    await service.upsertByMemberId(aliceId, { timezone: "Europe/Paris" });
    await service.upsertByMemberId(aliceId, { timezone: "Asia/Tokyo" });
    expect(await prisma.userPrefs.count()).toBe(1);
    expect((await service.getByMemberId(aliceId))?.timezone).toBe("Asia/Tokyo");
  });

  it("upsert for an unknown member id returns null and writes nothing", async () => {
    expect(await service.upsertByMemberId("nope", {})).toBeNull();
    expect(await prisma.userPrefs.count()).toBe(0);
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
    expect(await prisma.userPrefs.count()).toBe(0);
  });
});
