/**
 * admin/src/audit-recorder.integration.test.ts
 * AuditRecorder against real Postgres: insert round trip, the four indexes
 * exist and are usable, secret-looking input never lands in the row or log,
 * and a real insert failure is contained and reported scrubbed.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { type AuditEventInput, AuditRecorder } from "./audit-recorder.ts";
import { FixedClock } from "./clock.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const NOW = new Date("2026-12-07T00:00:00.000Z");

function event(over: Partial<AuditEventInput> = {}): AuditEventInput {
  return {
    actorKind: "platform-ops",
    actorName: "ops",
    actorEmail: "ops@example.test",
    actorScope: "ops",
    action: "agent.env.set",
    targetType: "agent",
    targetId: "agent-1",
    agentId: "agent-1",
    accountId: "acct-1",
    outcome: "success",
    statusCode: 200,
    ip: "10.0.0.2",
    forwardedFor: "203.0.113.9",
    userAgent: "test-agent",
    requestId: "req-int-1",
    detail: { envKeys: ["API_KEY"] },
    ...over,
  };
}

describeOrSkip("AuditRecorder (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.adminAuditEvent.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("round-trips an event", async () => {
    const recorder = new AuditRecorder({
      prisma,
      log: () => {},
      logError: () => {},
      clock: FixedClock(NOW),
    });
    await recorder.record(event());
    const rows = await prisma.adminAuditEvent.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorKind: "platform-ops",
      action: "agent.env.set",
      agentId: "agent-1",
      accountId: "acct-1",
      outcome: "success",
      statusCode: 200,
      forwardedFor: "203.0.113.9",
      requestId: "req-int-1",
      detail: { envKeys: ["API_KEY"] },
    });
    expect(rows[0]?.createdAt).toEqual(NOW);
    expect(rows[0]?.id.length).toBeGreaterThan(0);
  });

  it("never stores or logs secret-looking values", async () => {
    const logs: string[] = [];
    const recorder = new AuditRecorder({
      prisma,
      log: (l) => logs.push(l),
      logError: () => {},
    });
    await recorder.record(
      event({
        detail: {
          token: "sk-fake-secret-123",
          env: { K: "fake-env-value" },
          changed: {
            description: "now sk-live-fake-desc-456",
            name: "FAKE_KEY=fake-name-value",
            schedule: "0 9 * * *",
          },
        },
      } as never),
    );
    const rows = await prisma.adminAuditEvent.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toMatchObject({
      changed: { schedule: "0 9 * * *" },
    });
    const text = JSON.stringify([rows, logs]);
    for (const s of [
      "sk-fake-secret-123",
      "fake-env-value",
      "sk-live-fake-desc-456",
      "fake-name-value",
    ]) {
      expect(text).not.toContain(s);
    }
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0] as string).detail.dropped).toEqual(
      expect.arrayContaining(["changed.description", "changed.name"]),
    );
  });

  it("real insert failure is contained, logged without values, and reported scrubbed", async () => {
    const UA = "fake-ua-sk-live-int-LEAKED";
    const errors: string[] = [];
    const reported: unknown[] = [];
    const recorder = new AuditRecorder({
      prisma,
      log: () => {},
      logError: (l) => errors.push(l),
      reporter: { captureException: (e) => reported.push(e) },
    });
    // statusCode outside int4 range makes Postgres reject the insert.
    await expect(
      recorder.record(
        event({
          statusCode: 2 ** 40,
          userAgent: UA,
          requestId: "req-int-fail",
        }),
      ),
    ).resolves.toBeUndefined();
    expect(await prisma.adminAuditEvent.count()).toBe(0);
    expect(errors).toHaveLength(1);
    const line = JSON.parse(errors[0] as string);
    expect(line.event).toBe("admin_audit_insert_failed");
    expect(line.requestId).toBe("req-int-fail");
    expect(line.errorClass).not.toBe("unknown");
    expect(reported).toHaveLength(1);
    const rep = reported[0] as Error;
    expect(JSON.stringify([errors, rep.message, rep.stack])).not.toContain(
      "LEAKED",
    );
  });

  it("has the four indexes", async () => {
    const idx = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE tablename = 'AdminAuditEvent'`;
    const names = idx.map((i) => i.indexname);
    for (const n of [
      "AdminAuditEvent_createdAt_idx",
      "AdminAuditEvent_agentId_createdAt_idx",
      "AdminAuditEvent_accountId_createdAt_idx",
      "AdminAuditEvent_action_createdAt_idx",
    ]) {
      expect(names).toContain(n);
    }
  });

  it("uses the (agentId, createdAt) index for an agent timeline", async () => {
    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      return tx.$queryRaw<Array<Record<string, string>>>`
        EXPLAIN SELECT * FROM "AdminAuditEvent"
        WHERE "agentId" = 'agent-1' ORDER BY "createdAt" DESC`;
    });
    expect(JSON.stringify(rows)).toContain(
      "AdminAuditEvent_agentId_createdAt_idx",
    );
  });
});
