/**
 * admin/src/audit-retention-sweeper.integration.test.ts
 * AuditRetentionSweeper against real Postgres: old rows deleted in small
 * batches, newer rows kept, period 0 deletes nothing.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AuditRetentionSweeper } from "./audit-retention-sweeper.ts";
import { FixedClock } from "./clock.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const NOW = new Date("2026-12-07T00:00:00.000Z");
const DAY = 86_400_000;

function row(createdAt: Date, i: number) {
  return {
    createdAt,
    actorKind: "platform-ops",
    actorName: "ops",
    actorScope: "ops",
    action: "agent.env.set",
    targetType: "agent",
    outcome: "success",
    statusCode: 200,
    ip: "10.0.0.2",
    userAgent: "test-agent",
    detail: {},
    requestId: `req-ret-${i}`,
  };
}

describeOrSkip("AuditRetentionSweeper (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.adminAuditEvent.deleteMany();
    const data = [
      ...[1, 2, 3, 4, 5].map((d, i) =>
        row(new Date(NOW.getTime() - (40 + d) * DAY), i),
      ),
      ...[1, 2].map((d, i) => row(new Date(NOW.getTime() - d * DAY), 10 + i)),
    ];
    await prisma.adminAuditEvent.createMany({ data });
  });

  afterEach(async () => {
    await prisma.adminAuditEvent.deleteMany();
    await prisma.$disconnect();
  });

  it("deletes only rows older than the period, across several batches", async () => {
    const sweeper = new AuditRetentionSweeper({
      prisma: prisma.adminAuditEvent,
      clock: FixedClock(NOW),
      retentionDays: 30,
      batchSize: 2,
      log: () => {},
    });
    expect(await sweeper.tick()).toEqual({ deleted: 5 });
    expect(await prisma.adminAuditEvent.count()).toBe(2);
  });

  it("deletes nothing when the period is 0", async () => {
    const sweeper = new AuditRetentionSweeper({
      prisma: prisma.adminAuditEvent,
      clock: FixedClock(NOW),
      retentionDays: 0,
      batchSize: 2,
      log: () => {},
    });
    expect(await sweeper.tick()).toEqual({ deleted: 0 });
    expect(await prisma.adminAuditEvent.count()).toBe(7);
  });
});
