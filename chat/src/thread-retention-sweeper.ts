/**
 * chat/src/thread-retention-sweeper.ts
 *
 * ThreadRetentionSweeper — optional archive and purge of chat threads. Both
 * steps are off by default and independent of each other:
 *
 *   - archive: threads idle for more than CHAT_THREAD_ARCHIVE_AFTER_DAYS
 *     (newest message older than the cutoff; createdAt for a thread with no
 *     messages) get archivedAt set. A thread holding a queued or working user
 *     message is never archived.
 *   - purge: threads archived for more than CHAT_THREAD_PURGE_AFTER_DAYS are
 *     deleted with their messages (database cascade).
 *
 * 0 (the default) turns a step off, so with both at 0 a tick touches nothing.
 *
 * Race safety against sends: every message write clears archivedAt in the
 * transaction that stores the message (bumpActivity in message-service.ts).
 * The archive step locks its batch of thread rows (FOR UPDATE SKIP LOCKED: a
 * thread being written to right now is skipped) and then re-checks idle time
 * and the queued/working condition in the UPDATE, a new statement whose
 * snapshot sees every send committed before the lock. A send that starts
 * after the lock waits for it and then unarchives. The purge DELETE re-checks
 * archivedAt < cutoff on the row itself, so a thread unarchived between the
 * select and the delete is kept.
 *
 * Structure mirrors admin/src/audit-retention-sweeper.ts: injected Clock,
 * capped batches per tick, tick() never throws, a counted return value, and
 * registration from main.ts (never inside the app factory) once the boot
 * backfill of lastActivityAt has finished, since idle days are meaningless
 * before it.
 */

import type { Prisma } from "../prisma/client/client.ts";
import { type Clock, SystemClock } from "./clock.ts";
import type { PrismaClient } from "./index.ts";
import { BUSY_MESSAGE, setArchivedAt } from "./thread-service.ts";

export interface ThreadRetentionSweeperDeps {
  prisma: PrismaClient;
  /** Archive threads idle longer than this many days; 0 turns it off. */
  archiveAfterDays: number;
  /** Delete threads archived longer than this many days; 0 turns it off. */
  purgeAfterDays: number;
  clock?: Clock;
  /** Threads per batch. Defaults to THREAD_RETENTION_BATCH_SIZE. */
  batchSize?: number;
  /** Max batches per step per tick. Defaults to THREAD_RETENTION_MAX_BATCHES_PER_TICK. */
  maxBatchesPerTick?: number;
  /** Line logger. Defaults to console.log. */
  log?: (line: string) => void;
}

/** Per-tick counters, also the value `tick()` resolves to. */
export interface ThreadRetentionSweepResult {
  archived: number;
  purged: number;
}

/** Cadence of the sweep after its startup run: hourly. */
export const THREAD_RETENTION_SWEEP_INTERVAL_MS: number = 60 * 60 * 1000;
export const THREAD_RETENTION_BATCH_SIZE: number = 500;
export const THREAD_RETENTION_MAX_BATCHES_PER_TICK: number = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Read a retention period in whole days from `env[name]`. Unset -> 0 (off).
 * Blank, non-numeric, negative or non-integer values also give 0 (off) and
 * call `warn`: a typo must never switch deletion on.
 */
export function resolveThreadRetentionDays(
  env: Record<string, string | undefined>,
  name: string,
  warn: (message: string) => void = (m) => console.warn(m),
): number {
  const rawValue = env[name];
  if (rawValue === undefined) return 0;
  const raw = rawValue.trim();
  if (/^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  warn(
    `[thread-retention] invalid ${name}=${JSON.stringify(rawValue)}; using 0 (off)`,
  );
  return 0;
}

export class ThreadRetentionSweeper {
  private readonly clock: Clock;
  private readonly log: (line: string) => void;
  private readonly batchSize: number;
  private readonly maxBatches: number;

  constructor(private readonly deps: ThreadRetentionSweeperDeps) {
    this.clock = deps.clock ?? SystemClock();
    this.log = deps.log ?? ((line) => console.log(line));
    this.batchSize = deps.batchSize ?? THREAD_RETENTION_BATCH_SIZE;
    this.maxBatches =
      deps.maxBatchesPerTick ?? THREAD_RETENTION_MAX_BATCHES_PER_TICK;
  }

  /** True when at least one step is switched on. */
  get enabled(): boolean {
    return this.deps.archiveAfterDays > 0 || this.deps.purgeAfterDays > 0;
  }

  /**
   * One sweep: archive, then purge. Never throws — a failing step stops and
   * reports what it did so far; the other step still runs.
   */
  async tick(): Promise<ThreadRetentionSweepResult> {
    const archived = await this.runStep("archive", (c) => this.archiveIdle(c));
    const purged = await this.runStep("purge", (c) => this.purgeArchived(c));
    if (archived > 0 || purged > 0) {
      this.log(`[thread-retention] archived=${archived} purged=${purged}`);
    }
    return { archived, purged };
  }

  private async runStep(
    name: string,
    step: (count: { n: number }) => Promise<void>,
  ): Promise<number> {
    const count = { n: 0 };
    try {
      await step(count);
    } catch (err) {
      console.error(`[thread-retention] ${name} failed:`, err);
    }
    return count.n;
  }

  private idleWhere(cutoff: Date): Prisma.ThreadWhereInput {
    return {
      archivedAt: null,
      OR: [
        { lastActivityAt: { lt: cutoff } },
        { lastActivityAt: null, createdAt: { lt: cutoff } },
      ],
      messages: { none: BUSY_MESSAGE },
    };
  }

  private async archiveIdle(count: { n: number }): Promise<void> {
    const days = this.deps.archiveAfterDays;
    if (days <= 0) return;
    const { prisma } = this.deps;
    const now = this.clock.now();
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    const where = this.idleWhere(cutoff);

    for (let i = 0; i < this.maxBatches; i++) {
      const batch = await prisma.thread.findMany({
        where,
        select: { id: true },
        take: this.batchSize,
      });
      if (batch.length === 0) break;
      const ids = batch.map((t) => t.id);
      const updated = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "Thread" WHERE "id" = ANY(${ids}) FOR UPDATE SKIP LOCKED`;
        if (locked.length === 0) return 0;
        // Re-check eligibility on the locked rows, then stamp by raw SQL so
        // @updatedAt does not move (see setArchivedAt).
        const eligible = await tx.thread.findMany({
          where: { AND: [{ id: { in: locked.map((r) => r.id) } }, where] },
          select: { id: true },
        });
        return setArchivedAt(
          tx,
          eligible.map((t) => t.id),
          now,
        );
      });
      count.n += updated;
      if (batch.length < this.batchSize) break;
    }
  }

  private async purgeArchived(count: { n: number }): Promise<void> {
    const days = this.deps.purgeAfterDays;
    if (days <= 0) return;
    const { prisma } = this.deps;
    const cutoff = new Date(this.clock.now().getTime() - days * DAY_MS);

    for (let i = 0; i < this.maxBatches; i++) {
      const batch = await prisma.thread.findMany({
        where: { archivedAt: { lt: cutoff } },
        orderBy: { archivedAt: "asc" },
        select: { id: true },
        take: this.batchSize,
      });
      if (batch.length === 0) break;
      // Re-check in the delete condition: a thread unarchived since the
      // select (a send) no longer matches and is kept.
      const res = await prisma.thread.deleteMany({
        where: {
          id: { in: batch.map((t) => t.id) },
          archivedAt: { not: null, lt: cutoff },
        },
      });
      count.n += res.count;
      if (batch.length < this.batchSize) break;
    }
  }
}
