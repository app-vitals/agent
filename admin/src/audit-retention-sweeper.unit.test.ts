/**
 * admin/src/audit-retention-sweeper.unit.test.ts
 * Retention-period parsing and tick() behaviour with a fake prisma.
 */

import { describe, expect, it } from "bun:test";
import {
  AUDIT_RETENTION_STARTUP_DELAY_MS,
  AuditRetentionSweeper,
  DEFAULT_AUDIT_RETENTION_DAYS,
  DEFAULT_AUDIT_RETENTION_SWEEP_INTERVAL_MS,
  resolveAuditRetentionDays,
} from "./audit-retention-sweeper.ts";
import { FixedClock } from "./clock.ts";

const NOW = new Date("2026-12-07T00:00:00.000Z");
const DAY = 86_400_000;

function resolve(value: string | undefined) {
  const warnings: string[] = [];
  const days = resolveAuditRetentionDays(
    { SHIPWRIGHT_ADMIN_AUDIT_RETENTION_DAYS: value },
    (m) => warnings.push(m),
  );
  return { days, warnings };
}

describe("sweep schedule", () => {
  it("sweeps once shortly after boot, well before the daily interval", () => {
    expect(DEFAULT_AUDIT_RETENTION_SWEEP_INTERVAL_MS).toBe(DAY);
    expect(AUDIT_RETENTION_STARTUP_DELAY_MS).toBe(60_000);
    expect(AUDIT_RETENTION_STARTUP_DELAY_MS).toBeLessThan(
      DEFAULT_AUDIT_RETENTION_SWEEP_INTERVAL_MS,
    );
  });
});

describe("resolveAuditRetentionDays", () => {
  it("defaults to 365 without warning when unset", () => {
    expect(DEFAULT_AUDIT_RETENTION_DAYS).toBe(365);
    expect(resolve(undefined)).toEqual({ days: 365, warnings: [] });
  });

  it("accepts positive integers and 0 (keep forever)", () => {
    expect(resolve("30")).toEqual({ days: 30, warnings: [] });
    expect(resolve(" 90 ")).toEqual({ days: 90, warnings: [] });
    expect(resolve("0")).toEqual({ days: 0, warnings: [] });
  });

  for (const bad of ["", "   ", "abc", "-5", "1.5", "NaN", "1e3x"]) {
    it(`falls back to 365 with a warning for ${JSON.stringify(bad)}`, () => {
      const { days, warnings } = resolve(bad);
      expect(days).toBe(365);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("SHIPWRIGHT_ADMIN_AUDIT_RETENTION_DAYS");
    });
  }
});

describe("AuditRetentionSweeper.tick", () => {
  function makeFake(ids: string[]) {
    const remaining = [...ids];
    const calls = { find: [] as unknown[], del: [] as unknown[] };
    const prisma = {
      findMany: async (args: { take: number }) => {
        calls.find.push(args);
        return remaining.slice(0, args.take).map((id) => ({ id }));
      },
      deleteMany: async (args: { where: { id: { in: string[] } } }) => {
        calls.del.push(args);
        for (const id of args.where.id.in) {
          remaining.splice(remaining.indexOf(id), 1);
        }
        return { count: args.where.id.in.length };
      },
    };
    return { prisma, calls };
  }

  it("deletes in batches until a short batch and logs the count", async () => {
    const { prisma, calls } = makeFake(["a", "b", "c", "d", "e"]);
    const logs: string[] = [];
    const sweeper = new AuditRetentionSweeper({
      prisma: prisma as never,
      clock: FixedClock(NOW),
      retentionDays: 10,
      batchSize: 2,
      log: (l) => logs.push(l),
    });
    expect(await sweeper.tick()).toEqual({ deleted: 5 });
    expect(logs).toEqual(["[audit-retention-sweeper] deleted=5"]);
    const first = calls.find[0] as {
      where: { createdAt: { lt: Date } };
      orderBy: unknown;
    };
    expect(first.where.createdAt.lt.getTime()).toBe(NOW.getTime() - 10 * DAY);
    expect(first.orderBy).toEqual({ createdAt: "asc" });
  });

  it("does nothing when retentionDays is 0", async () => {
    const { prisma, calls } = makeFake(["a"]);
    const logs: string[] = [];
    const sweeper = new AuditRetentionSweeper({
      prisma: prisma as never,
      clock: FixedClock(NOW),
      retentionDays: 0,
      log: (l) => logs.push(l),
    });
    expect(await sweeper.tick()).toEqual({ deleted: 0 });
    expect(calls.find).toHaveLength(0);
    expect(logs).toEqual([]);
  });

  it("caps batches per tick", async () => {
    const { prisma } = makeFake(["a", "b", "c", "d", "e", "f"]);
    const sweeper = new AuditRetentionSweeper({
      prisma: prisma as never,
      clock: FixedClock(NOW),
      retentionDays: 1,
      batchSize: 1,
      maxBatchesPerTick: 3,
      log: () => {},
    });
    expect(await sweeper.tick()).toEqual({ deleted: 3 });
  });

  it("never throws; reports rows deleted before a failure", async () => {
    let n = 0;
    const prisma = {
      findMany: async () => {
        if (n++ > 0) throw new Error("db down");
        return [{ id: "a" }, { id: "b" }];
      },
      deleteMany: async () => ({ count: 2 }),
    };
    const sweeper = new AuditRetentionSweeper({
      prisma: prisma as never,
      clock: FixedClock(NOW),
      retentionDays: 1,
      batchSize: 2,
      log: () => {},
    });
    const origErr = console.error;
    console.error = () => {};
    try {
      expect(await sweeper.tick()).toEqual({ deleted: 2 });
    } finally {
      console.error = origErr;
    }
  });
});
