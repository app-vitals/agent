/**
 * admin/src/audit-events.unit.test.ts
 * AuditEventReader query construction and cursor handling with a fake client.
 */

import { describe, expect, it } from "bun:test";
import {
  AUDIT_EVENTS_MAX_LIMIT,
  AuditEventReader,
  type AuditEventRecord,
  encodeAuditCursor,
} from "./audit-events.ts";

function rec(id: string, at: string): AuditEventRecord {
  return {
    id,
    createdAt: new Date(at),
    actorKind: "admin",
    actorName: "root",
    actorEmail: null,
    actorScope: "*",
    action: "a",
    targetType: "t",
    targetId: null,
    agentId: null,
    accountId: null,
    outcome: "success",
    statusCode: 200,
    ip: "1.1.1.1",
    forwardedFor: null,
    userAgent: "ua",
    requestId: "r",
    detail: {},
  };
}

function fake(rows: AuditEventRecord[]) {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    prisma: {
      adminAuditEvent: {
        findMany: (async (args: Record<string, unknown>) => {
          calls.push(args);
          return rows;
        }) as never,
      },
    },
  };
}

describe("AuditEventReader", () => {
  it("orders newest first and fetches one extra row", async () => {
    const f = fake([]);
    await new AuditEventReader(f.prisma).list({ limit: 5 });
    expect(f.calls[0]).toMatchObject({
      where: {},
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 6,
    });
  });

  it("caps the page size and floors it at 1", async () => {
    const f = fake([]);
    const r = new AuditEventReader(f.prisma);
    await r.list({ limit: 100000 });
    await r.list({ limit: 0 });
    expect(f.calls[0]?.take).toBe(AUDIT_EVENTS_MAX_LIMIT + 1);
    expect(f.calls[1]?.take).toBe(2);
  });

  it("builds where from every filter", async () => {
    const f = fake([]);
    const from = new Date("2026-01-01T00:00:00Z");
    const to = new Date("2026-02-01T00:00:00Z");
    await new AuditEventReader(f.prisma).list({
      agentId: "ag",
      accountId: "ac",
      actorName: "who",
      action: "x.y",
      outcome: "denied",
      from,
      to,
    });
    expect(f.calls[0]?.where).toEqual({
      AND: [
        { agentId: "ag" },
        { accountId: "ac" },
        { actorName: "who" },
        { action: "x.y" },
        { outcome: "denied" },
        { createdAt: { gte: from } },
        { createdAt: { lt: to } },
      ],
    });
  });

  it("returns nextCursor only when more rows exist", async () => {
    const rows = [
      rec("c", "2026-12-03T00:00:00Z"),
      rec("b", "2026-12-02T00:00:00Z"),
      rec("a", "2026-12-01T00:00:00Z"),
    ];
    const more = await new AuditEventReader(fake(rows).prisma).list({
      limit: 2,
    });
    expect(more.events.map((e) => e.id)).toEqual(["c", "b"]);
    expect(more.nextCursor).toBe(
      encodeAuditCursor(new Date("2026-12-02T00:00:00Z"), "b"),
    );
    const last = await new AuditEventReader(fake(rows).prisma).list({
      limit: 3,
    });
    expect(last.nextCursor).toBeNull();
  });

  it("applies the cursor as a keyset condition", async () => {
    const f = fake([]);
    const at = new Date("2026-12-02T00:00:00Z");
    await new AuditEventReader(f.prisma).list({
      cursor: encodeAuditCursor(at, "b"),
    });
    expect(f.calls[0]?.where).toEqual({
      AND: [
        { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: "b" } }] },
      ],
    });
  });

  it.each(["not-a-cursor", "", Buffer.from("{}").toString("base64url")])(
    "rejects invalid cursor %p",
    async (cursor) => {
      const r = new AuditEventReader(fake([]).prisma);
      await expect(r.list({ cursor: cursor || "!" })).rejects.toThrow(
        "invalid cursor",
      );
    },
  );
});
