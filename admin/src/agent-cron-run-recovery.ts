/**
 * admin/src/agent-cron-run-recovery.ts
 * AgentCronRunRecoveryService: a read-only report over AgentCronRun showing
 * what happened to the runs a restart cut off.
 *
 * Definitions:
 *  - A run is cut off when it is not skipped, has no completedAt, and either
 *    has outcome "interrupted" or has shown no sign of life (lastHeartbeatAt,
 *    else startedAt) for more than 2 hours. The second test covers history
 *    from before runs were marked.
 *  - A run's next run is the earliest non-skipped run started after it for the
 *    same item (itemType + itemId) and phase, on any agent. Phases match by
 *    phase cron name, because each agent has its own phase cron rows. Runs
 *    with no phaseId share one "no phase" value (command null).
 *  - resumed: the next run has the same (non-null) session id. startedOver:
 *    any other next run. notPickedUp: no next run, which includes every
 *    cut-off run with no itemId. notPickedUp is not always lost work: a merge
 *    run may be cut off after the merge itself succeeded.
 *  - maxInARow: the most cut-off runs in a row for one item and phase. Only
 *    reported runs are counted; a run that was not cut off ends the streak.
 *
 * from/to/accountId choose which runs are reported. They never limit the
 * search for the next run. All matching is done in the database with window
 * functions, in one pass over the runs (there is no index on itemId).
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import { Prisma } from "../prisma/client/client.ts";
import { type Clock, SystemClock } from "./clock.ts";

/** A run silent for longer than this counts as cut off without being marked. */
const SILENCE_LIMIT_MS = 2 * 60 * 60 * 1000;

export interface CronRunRecoveryStartedOver {
  sameAgent: number;
  otherAgent: number;
}

export interface CronRunRecoveryCounts {
  /** Non-skipped runs. */
  runs: number;
  cutOff: number;
  resumed: number;
  startedOver: CronRunRecoveryStartedOver;
  notPickedUp: number;
  /** Start to last sign of life, summed over the runs that started over. */
  minutesLost: number;
  /** Longest streak of cut-offs for one item that includes one of these runs. */
  maxInARow: number;
}

export interface CronRunRecoveryGroup extends CronRunRecoveryCounts {
  /** Phase cron name without "shipwright-"; null for runs without a phaseId. */
  command: string | null;
  agentId: string;
}

export interface CronRunRecoveryReport {
  groups: CronRunRecoveryGroup[];
  totals: CronRunRecoveryCounts;
}

interface RecoveryRow {
  is_total: boolean;
  command: string | null;
  agent_id: string | null;
  runs: bigint;
  cut_off: bigint;
  resumed: bigint;
  same_agent: bigint;
  other_agent: bigint;
  not_picked_up: bigint;
  minutes_lost: number | null;
  max_in_a_row: bigint | null;
}

const NO_COUNTS: CronRunRecoveryCounts = {
  runs: 0,
  cutOff: 0,
  resumed: 0,
  startedOver: { sameAgent: 0, otherAgent: 0 },
  notPickedUp: 0,
  minutesLost: 0,
  maxInARow: 0,
};

function toCounts(row: RecoveryRow): CronRunRecoveryCounts {
  return {
    runs: Number(row.runs),
    cutOff: Number(row.cut_off),
    resumed: Number(row.resumed),
    startedOver: {
      sameAgent: Number(row.same_agent),
      otherAgent: Number(row.other_agent),
    },
    notPickedUp: Number(row.not_picked_up),
    minutesLost: row.minutes_lost ?? 0,
    maxInARow: Number(row.max_in_a_row ?? 0),
  };
}

export class AgentCronRunRecoveryService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly clock: Clock = SystemClock(),
  ) {}

  /**
   * @param from      ISO string; only report runs with startedAt >= from
   * @param to        ISO string; only report runs with startedAt <  to
   * @param accountId only report runs of agents in that account
   */
  async report(
    from?: string,
    to?: string,
    accountId?: string,
  ): Promise<CronRunRecoveryReport> {
    const silentSince = new Date(this.clock.now().getTime() - SILENCE_LIMIT_MS);
    // Runs before `from` are never reported, and can be neither a later run
    // nor part of a reported streak, so they are not scanned at all. `to` and
    // accountId cannot be applied here: the next run may fall outside them.
    const scanFrom = from
      ? Prisma.sql`AND r."startedAt" >= ${new Date(from)}`
      : Prisma.empty;
    const beforeTo = to
      ? Prisma.sql`AND r."startedAt" < ${new Date(to)}`
      : Prisma.empty;
    const inAccount =
      accountId !== undefined
        ? Prisma.sql`AND r."agentId" IN (SELECT a.id FROM "Agent" a WHERE a."accountId" = ${accountId})`
        : Prisma.empty;

    const rows = await this.prisma.$queryRaw<RecoveryRow[]>`
      WITH run AS (
        SELECT
          r.id,
          r."agentId"   AS agent_id,
          r."sessionId" AS session_id,
          r."startedAt" AS started_at,
          r."itemType"  AS item_type,
          r."itemId"    AS item_id,
          -- A run with no item can match nothing: give it a partition alone.
          CASE WHEN r."itemId" IS NULL THEN r.id END AS lone_id,
          p.name        AS phase_name,
          COALESCE(r."lastHeartbeatAt", r."startedAt") AS last_sign,
          r."completedAt" IS NULL AND (
            r.outcome IS NOT DISTINCT FROM 'interrupted'
            OR COALESCE(r."lastHeartbeatAt", r."startedAt") < ${silentSince}
          ) AS cut_off,
          (true ${beforeTo} ${inAccount}) AS reported
        FROM "AgentCronRun" r
        LEFT JOIN "AgentCronJob" p ON p.id = r."phaseId"
        WHERE r.skipped = false
        ${scanFrom}
      ),
      sequenced AS (
        SELECT
          run.*,
          FIRST_VALUE(id) OVER later         AS next_id,
          FIRST_VALUE(session_id) OVER later AS next_session_id,
          FIRST_VALUE(agent_id) OVER later   AS next_agent_id,
          -- Constant across a streak: the runs so far that were not cut off.
          COUNT(*) FILTER (WHERE NOT cut_off) OVER (
            PARTITION BY item_type, item_id, lone_id, phase_name
            ORDER BY started_at, id
          ) AS streak
        FROM run
        -- The frame starts strictly after this run's start time.
        WINDOW later AS (
          PARTITION BY item_type, item_id, lone_id, phase_name
          ORDER BY started_at
          RANGE BETWEEN INTERVAL '1 millisecond' FOLLOWING AND UNBOUNDED FOLLOWING
        )
      ),
      classified AS (
        SELECT
          sequenced.*,
          CASE
            WHEN NOT cut_off THEN NULL
            WHEN item_id IS NULL OR next_id IS NULL THEN 'not_picked_up'
            WHEN next_session_id = session_id THEN 'resumed'
            WHEN next_agent_id = agent_id THEN 'same_agent'
            ELSE 'other_agent'
          END AS fate,
          COUNT(*) FILTER (WHERE cut_off AND reported) OVER (
            PARTITION BY item_type, item_id, lone_id, phase_name, streak
          ) AS streak_length
        FROM sequenced
      ),
      labelled AS (
        SELECT
          classified.*,
          REGEXP_REPLACE(phase_name, '^shipwright-', '') AS command
        FROM classified
        WHERE reported
      )
      SELECT
        GROUPING(agent_id) = 1 AS is_total,
        command,
        agent_id,
        COUNT(*)                                        AS runs,
        COUNT(*) FILTER (WHERE cut_off)                 AS cut_off,
        COUNT(*) FILTER (WHERE fate = 'resumed')        AS resumed,
        COUNT(*) FILTER (WHERE fate = 'same_agent')     AS same_agent,
        COUNT(*) FILTER (WHERE fate = 'other_agent')    AS other_agent,
        COUNT(*) FILTER (WHERE fate = 'not_picked_up')  AS not_picked_up,
        (SUM(EXTRACT(EPOCH FROM (last_sign - started_at)) / 60)
          FILTER (WHERE fate IN ('same_agent', 'other_agent')))::float8 AS minutes_lost,
        MAX(streak_length) FILTER (WHERE cut_off)       AS max_in_a_row
      FROM labelled
      GROUP BY GROUPING SETS ((command, agent_id), ())
      ORDER BY command NULLS LAST, agent_id
    `;

    const groups: CronRunRecoveryGroup[] = [];
    let totals = NO_COUNTS;
    for (const row of rows) {
      if (row.is_total) {
        totals = toCounts(row);
      } else {
        groups.push({
          command: row.command,
          agentId: row.agent_id as string,
          ...toCounts(row),
        });
      }
    }
    return { groups, totals };
  }
}
