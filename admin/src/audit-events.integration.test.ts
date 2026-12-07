/**
 * admin/src/audit-events.integration.test.ts
 * AuditEventReader against real Postgres: filters, newest-first order, keyset
 * pagination across equal timestamps, and the page-size cap.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AUDIT_EVENTS_MAX_LIMIT, AuditEventReader } from "./audit-events.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

function data(over: Record<string, unknown> = {}) {
  return {
    actorKind: "admin",
    actorName: "root",
    actorScope: "*",
    action: "agent.env.set",
    targetType: "agent",
    agentId: "agent-1",
    accountId: "acct-1",
    outcome: "success",
    statusCode: 200,
    ip: "10.0.0.1",
    userAgent: "ua",
    requestId: "req",
    detail: {},
    ...over,
  };
}

describeOrSkip("AuditEventReader (integration)", () => {
  let prisma: PrismaClient;
  let reader: AuditEventReader;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.adminAuditEvent.deleteMany();
    reader = new AuditEventReader(prisma);
  });

  afterEach(async () => {
    await prisma.adminAuditEvent.deleteMany();
    await prisma.$disconnect();
  });

  it("returns newest first", async () => {
    await prisma.adminAuditEvent.createMany({
      data: [
        data({ id: "a", createdAt: new Date("2026-12-01T00:00:00Z") }),
        data({ id: "c", createdAt: new Date("2026-12-03T00:00:00Z") }),
        data({ id: "b", createdAt: new Date("2026-12-02T00:00:00Z") }),
      ],
    });
    const page = await reader.list();
    expect(page.events.map((e) => e.id)).toEqual(["c", "b", "a"]);
    expect(page.nextCursor).toBeNull();
  });

  it("filters by each field and the date range", async () => {
    await prisma.adminAuditEvent.createMany({
      data: [
        data({ id: "base", createdAt: new Date("2026-12-02T00:00:00Z") }),
        data({ id: "ag", agentId: "agent-2" }),
        data({ id: "ac", accountId: "acct-2" }),
        data({ id: "who", actorName: "ops" }),
        data({ id: "act", action: "agent.delete" }),
        data({ id: "out", outcome: "denied" }),
        data({ id: "old", createdAt: new Date("2026-11-01T00:00:00Z") }),
      ],
    });
    const ids = async (o: Parameters<AuditEventReader["list"]>[0]) =>
      (await reader.list(o)).events.map((e) => e.id);
    expect(await ids({ agentId: "agent-2" })).toEqual(["ag"]);
    expect(await ids({ accountId: "acct-2" })).toEqual(["ac"]);
    expect(await ids({ actorName: "ops" })).toEqual(["who"]);
    expect(await ids({ action: "agent.delete" })).toEqual(["act"]);
    expect(await ids({ outcome: "denied" })).toEqual(["out"]);
    expect(
      await ids({
        from: new Date("2026-12-01T00:00:00Z"),
        to: new Date("2026-12-03T00:00:00Z"),
        agentId: "agent-1",
        accountId: "acct-1",
        outcome: "success",
        actorName: "root",
        action: "agent.env.set",
      }),
    ).toEqual(["base"]);
  });

  it("pages without gaps or repeats, including equal timestamps", async () => {
    const same = new Date("2026-12-02T00:00:00Z");
    await prisma.adminAuditEvent.createMany({
      data: [
        data({ id: "e1", createdAt: new Date("2026-12-04T00:00:00Z") }),
        data({ id: "e2", createdAt: same }),
        data({ id: "e3", createdAt: same }),
        data({ id: "e4", createdAt: same }),
        data({ id: "e5", createdAt: new Date("2026-12-01T00:00:00Z") }),
      ],
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await reader.list({ limit: 2, cursor });
      seen.push(...page.events.map((e) => e.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(["e1", "e4", "e3", "e2", "e5"]);
  });

  it("caps the page size against real rows", async () => {
    const base = Date.parse("2026-12-01T00:00:00Z");
    await prisma.adminAuditEvent.createMany({
      data: Array.from({ length: AUDIT_EVENTS_MAX_LIMIT + 5 }, (_, n) =>
        data({
          id: `row-${String(n).padStart(4, "0")}`,
          createdAt: new Date(base + n * 1000),
        }),
      ),
    });
    const page = await reader.list({ limit: 100000 });
    expect(page.events).toHaveLength(AUDIT_EVENTS_MAX_LIMIT);
    expect(page.nextCursor).not.toBeNull();
  });

  it("treats from as inclusive and to as exclusive", async () => {
    await prisma.adminAuditEvent.createMany({
      data: [
        data({ id: "lo", createdAt: new Date("2026-12-01T00:00:00Z") }),
        data({ id: "mid", createdAt: new Date("2026-12-02T00:00:00Z") }),
        data({ id: "hi", createdAt: new Date("2026-12-03T00:00:00Z") }),
      ],
    });
    const page = await reader.list({
      from: new Date("2026-12-01T00:00:00Z"),
      to: new Date("2026-12-03T00:00:00Z"),
    });
    expect(page.events.map((e) => e.id)).toEqual(["mid", "lo"]);
  });
});
