/**
 * admin/src/agent-cron-run-recovery.integration.test.ts
 * Integration tests for AgentCronRunRecoveryService: what happened to cron runs
 * a restart cut off.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCronRunRecoveryService } from "./agent-cron-run-recovery.ts";
import { FixedClock } from "./clock.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const NOW = new Date("2026-01-15T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

/** A time on 2026-01-10, as "HH:MM". */
function at(hhmm: string): Date {
  return new Date(`2026-01-10T${hhmm}:00.000Z`);
}

interface TestAgent {
  agentId: string;
  cronId: string;
  devTask: string;
  review: string;
}

interface RunFixture {
  startedAt: Date;
  phase?: "devTask" | "review" | null;
  itemId?: string | null;
  itemType?: string;
  sessionId?: string;
  outcome?: string;
  completedAt?: Date;
  lastHeartbeatAt?: Date;
  skipped?: boolean;
}

describeOrSkip("AgentCronRunRecoveryService (integration)", () => {
  let prisma: PrismaClient;
  let service: AgentCronRunRecoveryService;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentCronRun.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    service = new AgentCronRunRecoveryService(prisma, FixedClock(NOW));
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function createCron(agentId: string, name?: string): Promise<string> {
    const job = await prisma.agentCronJob.create({
      data: { agentId, schedule: "0 9 * * *", prompt: "p", name },
    });
    return job.id;
  }

  async function createAgent(accountId?: string): Promise<TestAgent> {
    const agent = await prisma.agent.create({
      data: {
        accountId: accountId ?? (await defaultAccountId(prisma)),
        name: "Test Agent",
      },
    });
    return {
      agentId: agent.id,
      cronId: await createCron(agent.id),
      devTask: await createCron(agent.id, "shipwright-dev-task"),
      review: await createCron(agent.id, "shipwright-review"),
    };
  }

  async function run(agent: TestAgent, fixture: RunFixture): Promise<void> {
    const { phase = "devTask", itemId = "T-1", itemType = "task" } = fixture;
    await prisma.agentCronRun.create({
      data: {
        cronId: agent.cronId,
        agentId: agent.agentId,
        phaseId: phase === null ? null : agent[phase],
        itemId,
        itemType: itemId === null ? null : itemType,
        startedAt: fixture.startedAt,
        completedAt: fixture.completedAt,
        lastHeartbeatAt: fixture.lastHeartbeatAt,
        sessionId: fixture.sessionId,
        outcome: fixture.outcome,
        skipped: fixture.skipped ?? false,
      },
    });
  }

  const cut = { outcome: "interrupted" };
  const done = (time: string) => ({
    completedAt: at(time),
    outcome: "completed",
  });

  // ─── classification ────────────────────────────────────────────────────────

  it("classifies a later run with the same session id as resumed", async () => {
    const a = await createAgent();
    await run(a, {
      startedAt: at("09:00"),
      lastHeartbeatAt: at("09:45"),
      sessionId: "s1",
      ...cut,
    });
    await run(a, { startedAt: at("10:00"), sessionId: "s1", ...done("10:30") });

    const report = await service.report();

    expect(report.totals).toMatchObject({
      runs: 2,
      cutOff: 1,
      resumed: 1,
      startedOver: { sameAgent: 0, otherAgent: 0 },
      notPickedUp: 0,
      minutesLost: 0,
      maxInARow: 1,
    });
    expect(report.groups).toEqual([
      { command: "dev-task", agentId: a.agentId, ...report.totals },
    ]);
  });

  it("classifies another session on the same agent as started over and counts minutes lost", async () => {
    const a = await createAgent();
    await run(a, {
      startedAt: at("09:00"),
      lastHeartbeatAt: at("09:45"),
      sessionId: "s1",
      ...cut,
    });
    await run(a, { startedAt: at("10:00"), sessionId: "s2", ...done("10:30") });

    const { totals } = await service.report();

    expect(totals.startedOver).toEqual({ sameAgent: 1, otherAgent: 0 });
    expect(totals.resumed).toBe(0);
    expect(totals.minutesLost).toBe(45);
  });

  it("matches the next run on another agent by phase cron name", async () => {
    const a = await createAgent();
    const b = await createAgent();
    await run(a, {
      startedAt: at("09:00"),
      lastHeartbeatAt: at("09:45"),
      sessionId: "s1",
      ...cut,
    });
    // Finished, so its own 20 minutes are not lost.
    await run(b, {
      startedAt: at("10:00"),
      lastHeartbeatAt: at("10:20"),
      sessionId: "s2",
      ...done("10:30"),
    });

    const report = await service.report();

    expect(report.totals.startedOver).toEqual({ sameAgent: 0, otherAgent: 1 });
    expect(report.totals.notPickedUp).toBe(0);
    expect(report.totals.minutesLost).toBe(45);
    expect(report.groups.find((g) => g.agentId === a.agentId)).toMatchObject({
      cutOff: 1,
      minutesLost: 45,
    });
    expect(report.groups.find((g) => g.agentId === b.agentId)).toMatchObject({
      command: "dev-task",
      runs: 1,
      cutOff: 0,
      minutesLost: 0,
      maxInARow: 0,
    });
  });

  it("never treats two missing session ids as a resume", async () => {
    const a = await createAgent();
    await run(a, { startedAt: at("09:00"), ...cut });
    await run(a, { startedAt: at("10:00"), ...done("10:30") });

    const { totals } = await service.report();

    expect(totals.resumed).toBe(0);
    expect(totals.startedOver.sameAgent).toBe(1);
  });

  it("classifies a cut-off run with no later run for that item and phase as not picked up", async () => {
    const a = await createAgent();
    await run(a, { startedAt: at("08:00"), sessionId: "s0", ...done("08:30") });
    await run(a, {
      startedAt: at("09:00"),
      lastHeartbeatAt: at("09:45"),
      sessionId: "s1",
      ...cut,
    });
    // None of these is a next run: other phase, other item, other item type, skipped.
    await run(a, { startedAt: at("10:00"), phase: "review", ...done("10:30") });
    await run(a, { startedAt: at("10:00"), itemId: "T-2", ...done("10:30") });
    await run(a, { startedAt: at("10:00"), itemType: "pr", ...done("10:30") });
    await run(a, { startedAt: at("10:00"), skipped: true });

    const { totals } = await service.report();

    expect(totals.runs).toBe(5);
    expect(totals.cutOff).toBe(1);
    expect(totals.notPickedUp).toBe(1);
    expect(totals.startedOver).toEqual({ sameAgent: 0, otherAgent: 0 });
    expect(totals.minutesLost).toBe(0);
  });

  it("uses the earliest later run, not a later one", async () => {
    const a = await createAgent();
    await run(a, { startedAt: at("09:00"), sessionId: "s1", ...cut });
    await run(a, { startedAt: at("10:00"), sessionId: "s2", ...done("10:30") });
    await run(a, { startedAt: at("11:00"), sessionId: "s1", ...done("11:30") });

    const { totals } = await service.report();

    expect(totals.resumed).toBe(0);
    expect(totals.startedOver.sameAgent).toBe(1);
  });

  it("cannot match a cut-off run with no item, and reports it as not picked up", async () => {
    const a = await createAgent();
    await run(a, { startedAt: at("09:00"), itemId: null, ...cut });
    await run(a, { startedAt: at("10:00"), itemId: null, ...cut });

    const { totals } = await service.report();

    expect(totals).toMatchObject({ cutOff: 2, notPickedUp: 2, maxInARow: 1 });
  });

  it("reports runs without a phase cron under a null command", async () => {
    const a = await createAgent();
    await run(a, {
      startedAt: at("09:00"),
      phase: null,
      sessionId: "s1",
      ...cut,
    });
    await run(a, {
      startedAt: at("10:00"),
      phase: null,
      sessionId: "s1",
      ...done("10:30"),
    });

    const report = await service.report();

    expect(report.groups).toEqual([
      { command: null, agentId: a.agentId, ...report.totals },
    ]);
    expect(report.totals.resumed).toBe(1);
  });

  it("does not count a run started at the same moment as a next run", async () => {
    const a = await createAgent();
    await run(a, { startedAt: at("09:00"), sessionId: "s1", ...cut });
    await run(a, { startedAt: at("09:00"), sessionId: "s2", ...done("09:30") });

    const { totals } = await service.report();

    expect(totals).toMatchObject({ cutOff: 1, notPickedUp: 1 });
  });

  // ─── adding up several runs ────────────────────────────────────────────────

  it("sums minutes lost over every run that started over", async () => {
    const a = await createAgent();
    await run(a, {
      startedAt: at("09:00"),
      lastHeartbeatAt: at("09:45"),
      itemId: "T-1",
      sessionId: "s1",
      ...cut,
    });
    await run(a, {
      startedAt: at("09:00"),
      lastHeartbeatAt: at("09:20"),
      itemId: "T-2",
      sessionId: "s2",
      ...cut,
    });
    for (const itemId of ["T-1", "T-2"]) {
      await run(a, {
        startedAt: at("10:00"),
        itemId,
        sessionId: `${itemId}-next`,
        ...done("10:30"),
      });
    }

    const report = await service.report();

    expect(report.totals.startedOver.sameAgent).toBe(2);
    expect(report.totals.minutesLost).toBe(65);
    expect(report.groups.map((g) => g.minutesLost)).toEqual([65]);
  });

  it("counts hours and part-minutes in minutes lost", async () => {
    const a = await createAgent();
    await run(a, {
      startedAt: at("09:00"),
      lastHeartbeatAt: new Date(at("10:30").getTime() + 30_000),
      sessionId: "s1",
      ...cut,
    });
    await run(a, { startedAt: at("11:00"), sessionId: "s2", ...done("11:30") });

    const { totals } = await service.report();

    expect(totals.minutesLost).toBe(90.5);
  });

  it("counts every run of each kind, per command and in the totals", async () => {
    const a = await createAgent();
    const b = await createAgent();
    let items = 0;
    /** Runs on `a` cut off after 10 minutes, each followed by `next`. */
    async function cutOffRuns(
      count: number,
      phase: "devTask" | "review",
      next: { agent: TestAgent; sessionId: string } | null,
    ): Promise<void> {
      for (let i = 0; i < count; i++) {
        const itemId = `item-${items++}`;
        await run(a, {
          startedAt: at("09:00"),
          lastHeartbeatAt: at("09:10"),
          phase,
          itemId,
          sessionId: "first",
          ...cut,
        });
        if (next) {
          await run(next.agent, {
            startedAt: at("10:00"),
            phase,
            itemId,
            sessionId: next.sessionId,
            ...done("10:30"),
          });
        }
      }
    }
    await cutOffRuns(1, "devTask", { agent: a, sessionId: "first" });
    // A resume is a resume on any agent.
    await cutOffRuns(1, "devTask", { agent: b, sessionId: "first" });
    await cutOffRuns(3, "devTask", { agent: a, sessionId: "second" });
    await cutOffRuns(4, "devTask", { agent: b, sessionId: "second" });
    await cutOffRuns(5, "devTask", null);
    await cutOffRuns(1, "review", { agent: a, sessionId: "second" });

    const report = await service.report();
    const group = (command: string, agent: TestAgent) =>
      report.groups.find(
        (g) => g.command === command && g.agentId === agent.agentId,
      );

    expect(report.groups).toHaveLength(3);
    expect(group("dev-task", a)).toMatchObject({
      runs: 18,
      cutOff: 14,
      resumed: 2,
      startedOver: { sameAgent: 3, otherAgent: 4 },
      notPickedUp: 5,
      minutesLost: 70,
    });
    expect(group("dev-task", b)).toMatchObject({ runs: 5, cutOff: 0 });
    expect(group("review", a)).toMatchObject({
      runs: 2,
      cutOff: 1,
      startedOver: { sameAgent: 1, otherAgent: 0 },
      minutesLost: 10,
    });
    expect(report.totals).toEqual({
      runs: 25,
      cutOff: 15,
      resumed: 2,
      startedOver: { sameAgent: 4, otherAgent: 4 },
      notPickedUp: 5,
      minutesLost: 80,
      maxInARow: 1,
    });
  });

  // ─── the 2-hour rule ───────────────────────────────────────────────────────

  it("counts an unmarked unfinished run only after more than 2 hours without a sign of life", async () => {
    const a = await createAgent();
    const ago = (ms: number) => new Date(NOW.getTime() - ms);
    // Cut off: silent for just over 2 hours (heartbeat, then start only).
    await run(a, {
      startedAt: ago(5 * HOUR),
      lastHeartbeatAt: ago(2 * HOUR + 1),
      itemId: "stale-heartbeat",
    });
    await run(a, { startedAt: ago(2 * HOUR + 1), itemId: "stale-start" });
    // Still in progress: exactly 2 hours, or a recent heartbeat on an old start.
    await run(a, { startedAt: ago(2 * HOUR), itemId: "boundary" });
    await run(a, {
      startedAt: ago(9 * HOUR),
      lastHeartbeatAt: ago(HOUR),
      itemId: "alive",
    });
    // Finished, however long ago.
    await run(a, { startedAt: ago(9 * HOUR), completedAt: ago(8 * HOUR) });
    // Skipped runs are never cut off, and are not runs at all.
    await run(a, { startedAt: ago(9 * HOUR), skipped: true });

    const { totals } = await service.report();

    expect(totals.runs).toBe(5);
    expect(totals.cutOff).toBe(2);
  });

  it("counts a run marked interrupted at once, but not one that has finished", async () => {
    const a = await createAgent();
    await run(a, {
      startedAt: new Date(NOW.getTime() - 60_000),
      itemId: "marked",
      ...cut,
    });
    await run(a, {
      startedAt: at("09:00"),
      completedAt: at("09:10"),
      itemId: "finished",
      ...cut,
    });

    const { totals } = await service.report();

    expect(totals.cutOff).toBe(1);
  });

  // ─── several cut-offs in a row ─────────────────────────────────────────────

  it("reports the longest run of cut-offs for one item, broken by a run that was not cut off", async () => {
    const a = await createAgent();
    const b = await createAgent();
    await run(a, { startedAt: at("01:00"), ...cut });
    await run(a, { startedAt: at("02:00"), ...cut });
    await run(b, { startedAt: at("03:00"), ...cut });
    await run(b, { startedAt: at("04:00"), ...done("04:30") });
    await run(a, { startedAt: at("05:00"), ...cut });
    // Another item's cut-off does not extend the streak.
    await run(a, { startedAt: at("05:30"), itemId: "T-2", ...cut });

    const report = await service.report();

    expect(report.totals.cutOff).toBe(5);
    expect(report.totals.maxInARow).toBe(3);
    // The 3-long streak includes runs from both agents.
    expect(report.groups.map((g) => g.maxInARow)).toEqual([3, 3]);
  });

  it("does not let a skipped run break a streak", async () => {
    const a = await createAgent();
    await run(a, { startedAt: at("01:00"), ...cut });
    await run(a, { startedAt: at("02:00"), skipped: true });
    await run(a, { startedAt: at("03:00"), ...cut });

    const { totals } = await service.report();

    expect(totals.maxInARow).toBe(2);
  });

  it("keeps streaks separate by phase, item and item type", async () => {
    const a = await createAgent();
    await run(a, { startedAt: at("01:00"), ...cut });
    // Each of these neither extends nor breaks the streak around it.
    for (const other of [
      { phase: "review" as const },
      { itemId: "T-2" },
      { itemType: "pr" },
    ]) {
      await run(a, { startedAt: at("01:30"), ...other, ...cut });
      await run(a, { startedAt: at("02:00"), ...other, ...done("02:30") });
    }
    await run(a, { startedAt: at("03:00"), ...cut });

    const { totals } = await service.report();

    expect(totals.cutOff).toBe(5);
    expect(totals.maxInARow).toBe(2);
  });

  it("reports no streak for an agent whose finished run came before another agent's cut-off", async () => {
    const a = await createAgent();
    const b = await createAgent();
    await run(b, { startedAt: at("01:00"), ...done("01:30") });
    await run(a, { startedAt: at("02:00"), ...cut });

    const { groups } = await service.report();

    expect(groups.find((g) => g.agentId === a.agentId)?.maxInARow).toBe(1);
    expect(groups.find((g) => g.agentId === b.agentId)?.maxInARow).toBe(0);
  });

  // ─── filters ───────────────────────────────────────────────────────────────

  it("limits reported runs to [from, to) but looks past it for the next run", async () => {
    const a = await createAgent();
    await run(a, { startedAt: at("01:00"), sessionId: "s1", ...cut });
    await run(a, { startedAt: at("02:00"), sessionId: "s2", ...cut });
    await run(a, { startedAt: at("03:00"), sessionId: "s2", ...cut });
    await run(a, { startedAt: at("04:00"), sessionId: "s2", ...done("04:30") });

    const { totals } = await service.report(
      at("02:00").toISOString(),
      at("03:00").toISOString(),
    );

    expect(totals).toMatchObject({
      runs: 1,
      cutOff: 1,
      resumed: 1,
      maxInARow: 1,
    });
  });

  it("limits reported runs to the account but looks past it for the next run", async () => {
    const account = await prisma.account.create({
      data: { name: "Other account" },
    });
    const mine = await createAgent();
    const theirs = await createAgent(account.id);
    await run(mine, { startedAt: at("01:00"), sessionId: "s1", ...cut });
    await run(theirs, { startedAt: at("02:00"), sessionId: "s2", ...cut });

    const report = await service.report(
      undefined,
      undefined,
      await defaultAccountId(prisma),
    );

    expect(report.groups.map((g) => g.agentId)).toEqual([mine.agentId]);
    expect(report.totals).toMatchObject({
      runs: 1,
      cutOff: 1,
      startedOver: { sameAgent: 0, otherAgent: 1 },
      notPickedUp: 0,
      maxInARow: 1,
    });
  });

  it("returns zero totals and no groups when there are no runs", async () => {
    expect(await service.report()).toEqual({
      groups: [],
      totals: {
        runs: 0,
        cutOff: 0,
        resumed: 0,
        startedOver: { sameAgent: 0, otherAgent: 0 },
        notPickedUp: 0,
        minutesLost: 0,
        maxInARow: 0,
      },
    });
  });
});
