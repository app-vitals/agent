/**
 * chat/src/thread-retention-sweeper.unit.test.ts
 * Settings parsing and the off-by-default / never-throws contract of the
 * thread retention sweep. Real archive/purge behaviour is covered by
 * thread-retention.integration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "./index.ts";
import {
  resolveThreadRetentionDays,
  ThreadRetentionSweeper,
} from "./thread-retention-sweeper.ts";

const NAME = "CHAT_THREAD_ARCHIVE_AFTER_DAYS";

describe("resolveThreadRetentionDays", () => {
  it("defaults to 0 (off) when unset", () => {
    expect(resolveThreadRetentionDays({}, NAME)).toBe(0);
  });

  it("reads whole days", () => {
    expect(resolveThreadRetentionDays({ [NAME]: " 30 " }, NAME)).toBe(30);
    expect(resolveThreadRetentionDays({ [NAME]: "0" }, NAME)).toBe(0);
  });

  it("falls back to 0 with a warning on invalid values", () => {
    for (const bad of ["", "abc", "-1", "1.5", "9".repeat(30)]) {
      const warnings: string[] = [];
      expect(
        resolveThreadRetentionDays({ [NAME]: bad }, NAME, (m) =>
          warnings.push(m),
        ),
      ).toBe(0);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain(NAME);
    }
  });
});

describe("ThreadRetentionSweeper", () => {
  const throwing = new Proxy(
    {},
    {
      get() {
        throw new Error("database must not be touched");
      },
    },
  ) as PrismaClient;

  it("touches nothing with both settings at 0", async () => {
    const s = new ThreadRetentionSweeper({
      prisma: throwing,
      archiveAfterDays: 0,
      purgeAfterDays: 0,
    });
    expect(s.enabled).toBe(false);
    expect(await s.tick()).toEqual({ archived: 0, purged: 0 });
  });

  it("never throws when the database fails", async () => {
    const failing = {
      thread: {
        findMany: async () => {
          throw new Error("db down");
        },
      },
    } as unknown as PrismaClient;
    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const s = new ThreadRetentionSweeper({
        prisma: failing,
        archiveAfterDays: 30,
        purgeAfterDays: 90,
      });
      expect(s.enabled).toBe(true);
      expect(await s.tick()).toEqual({ archived: 0, purged: 0 });
    } finally {
      console.error = origError;
    }
    expect(errors.length).toBe(2);
  });
});
