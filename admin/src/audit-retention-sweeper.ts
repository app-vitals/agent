/**
 * admin/src/audit-retention-sweeper.ts
 *
 * AuditRetentionSweeper — daily retention for AdminAuditEvent rows. Every tick
 * deletes rows whose createdAt is older than the retention period
 * (SHIPWRIGHT_ADMIN_AUDIT_RETENTION_DAYS, default 365; 0 keeps rows forever).
 *
 * Deletion is bounded: ids are selected oldest-first in batches of BATCH_SIZE
 * (served by the createdAt index) and deleted by id, looping until a batch
 * comes back short, with a per-tick cap on batches so one tick can never run
 * unbounded. Anything left over is picked up by the next tick.
 *
 * Structure mirrors trial-expiry-sweeper.ts: injected Clock, tick() never
 * throws, a counted return value, and registration via setInterval in
 * admin-boot.ts (never inside an app factory). Naturally idempotent.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import { type Clock, SystemClock } from "./clock.ts";

/** The narrow slice of the adminAuditEvent delegate this sweeper touches. */
// biome-ignore lint/plugin: deliberately narrow slice of a Prisma delegate, listing keys is the intent
export type AuditRetentionPrisma = Pick<
  PrismaClient["adminAuditEvent"],
  "findMany" | "deleteMany"
>;

export interface AuditRetentionSweeperDeps {
  prisma: AuditRetentionPrisma;
  /** Retention in days; 0 disables sweeping. Use resolveAuditRetentionDays(). */
  retentionDays: number;
  clock?: Clock;
  /** Rows per delete batch. Defaults to AUDIT_RETENTION_BATCH_SIZE. */
  batchSize?: number;
  /** Max batches per tick. Defaults to AUDIT_RETENTION_MAX_BATCHES_PER_TICK. */
  maxBatchesPerTick?: number;
  /** Line logger. Defaults to console.log. */
  log?: (line: string) => void;
}

/** Per-tick counter, also the value `tick()` resolves to. */
export interface AuditRetentionSweepResult {
  deleted: number;
}

/** Default cadence of the audit retention sweeper: daily. */
export const DEFAULT_AUDIT_RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Delay before the one-off startup sweep. The daily interval never ticks at
 * boot and resets on every restart, so without this a service restarted more
 * than once a day would never sweep.
 */
export const AUDIT_RETENTION_STARTUP_DELAY_MS: number = 60_000;

/** Default retention period in days. */
export const DEFAULT_AUDIT_RETENTION_DAYS: number = 365;

export const AUDIT_RETENTION_BATCH_SIZE: number = 1000;
export const AUDIT_RETENTION_MAX_BATCHES_PER_TICK: number = 100;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Resolve the retention period (days) from SHIPWRIGHT_ADMIN_AUDIT_RETENTION_DAYS.
 * Unset -> 365. "0" -> 0 (keep forever). Blank, non-numeric, negative or
 * non-integer values fall back to 365 and call `warn`.
 */
export function resolveAuditRetentionDays(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = (m) => console.warn(m),
): number {
  const rawValue = env.SHIPWRIGHT_ADMIN_AUDIT_RETENTION_DAYS;
  if (rawValue === undefined) return DEFAULT_AUDIT_RETENTION_DAYS;
  const raw = rawValue.trim();
  if (/^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  warn(
    `[audit-retention-sweeper] invalid SHIPWRIGHT_ADMIN_AUDIT_RETENTION_DAYS=${JSON.stringify(rawValue)}; using default ${DEFAULT_AUDIT_RETENTION_DAYS}`,
  );
  return DEFAULT_AUDIT_RETENTION_DAYS;
}

export class AuditRetentionSweeper {
  private readonly clock: Clock;
  private readonly log: (line: string) => void;
  private readonly batchSize: number;
  private readonly maxBatches: number;

  constructor(private readonly deps: AuditRetentionSweeperDeps) {
    this.clock = deps.clock ?? SystemClock();
    this.log = deps.log ?? ((line) => console.log(line));
    this.batchSize = deps.batchSize ?? AUDIT_RETENTION_BATCH_SIZE;
    this.maxBatches =
      deps.maxBatchesPerTick ?? AUDIT_RETENTION_MAX_BATCHES_PER_TICK;
  }

  /**
   * One sweep. Never throws — a failure mid-sweep stops the loop and returns
   * the count deleted so far.
   */
  async tick(): Promise<AuditRetentionSweepResult> {
    const { retentionDays, prisma } = this.deps;
    if (retentionDays <= 0) return { deleted: 0 };

    const cutoff = new Date(
      this.clock.now().getTime() - retentionDays * DAY_MS,
    );
    let deleted = 0;
    try {
      for (let i = 0; i < this.maxBatches; i++) {
        const batch = await prisma.findMany({
          where: { createdAt: { lt: cutoff } },
          orderBy: { createdAt: "asc" },
          select: { id: true },
          take: this.batchSize,
        });
        if (batch.length === 0) break;
        const res = await prisma.deleteMany({
          where: { id: { in: batch.map((r) => r.id) } },
        });
        deleted += res.count;
        if (batch.length < this.batchSize) break;
      }
    } catch (err) {
      console.error("[audit-retention-sweeper] sweep failed:", err);
    }

    if (deleted > 0) {
      this.log(`[audit-retention-sweeper] deleted=${deleted}`);
    }
    return { deleted };
  }
}
