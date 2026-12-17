/**
 * admin/src/audit-events.integration.test.ts
 * AuditEventReader against real Postgres: filters, newest-first order, keyset
 * pagination across equal timestamps, and the page-size cap.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { registerAdminAuditEventsRoutes } from "./admin-ui-audit-events.ts";
import { AUDIT_EVENTS_MAX_LIMIT, AuditEventReader } from "./audit-events.ts";
import { createAuditEventsApp } from "./audit-events-api.ts";
import type { CallerScope } from "./caller-scope.ts";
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

  describe("account owner forced filter", () => {
    const SECRET = "test-session-secret-exactly-32-bytes!";
    const ownerScope = (accountId: string | null): CallerScope => ({
      kind: "scoped",
      accountId,
      agentIds: [],
      role: "owner",
    });
    const resolve = async (email: string) =>
      ownerScope(email.startsWith("one") ? "acct-1" : "acct-2");

    async function seed() {
      await prisma.adminAuditEvent.createMany({
        data: [
          data({
            id: "one-a",
            accountId: "acct-1",
            createdAt: new Date("2026-12-01T00:00:00Z"),
          }),
          data({
            id: "two-a",
            accountId: "acct-2",
            createdAt: new Date("2026-12-02T00:00:00Z"),
          }),
          data({
            id: "none-a",
            accountId: null,
            createdAt: new Date("2026-12-03T00:00:00Z"),
          }),
          data({
            id: "one-b",
            accountId: "acct-1",
            createdAt: new Date("2026-12-04T00:00:00Z"),
          }),
          data({
            id: "three-a",
            accountId: "acct-3",
            createdAt: new Date("2026-12-05T00:00:00Z"),
          }),
        ],
      });
    }

    const cookie = async (email: string, isAdmin = false) =>
      `admin_session=${await sign(
        {
          isAdmin,
          userId: "u1",
          email,
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        SECRET,
        "HS256",
      )}`;

    function apiApp() {
      const app = new Hono();
      app.route(
        "/",
        createAuditEventsApp({
          sessionSecret: SECRET,
          reader,
          callerScopeResolver: resolve,
          isAdminSession: ({ isAdmin }) => isAdmin === true,
          agentTokenService: { validate: async () => null },
        }),
      );
      return app;
    }

    async function apiIds(qs: string, email: string, isAdmin = false) {
      const res = await apiApp().request(`/audit-events${qs}`, {
        headers: { Cookie: await cookie(email, isAdmin) },
      });
      const body = (await res.json()) as { events?: Array<{ id: string }> };
      return { status: res.status, ids: (body.events ?? []).map((e) => e.id) };
    }

    it("API: an owner sees only their account's events", async () => {
      await seed();
      expect(await apiIds("", "one@example.com")).toEqual({
        status: 200,
        ids: ["one-b", "one-a"],
      });
      expect((await apiIds("", "two@example.com")).ids).toEqual(["two-a"]);
    });

    it("API: accountId cannot widen or move an owner's view", async () => {
      await seed();
      for (const qs of ["?accountId=acct-2", "?accountId=acct-1"]) {
        expect((await apiIds(qs, "one@example.com")).ids).toEqual([
          "one-b",
          "one-a",
        ]);
      }
      const empty = await apiIds("?accountId=", "one@example.com");
      expect(empty.status).toBe(400);
      expect(empty.ids).toEqual([]);
    });

    it("API: pagination stays inside the owner's account and omits null-account events", async () => {
      await seed();
      const first = await apiApp().request("/audit-events?limit=1", {
        headers: { Cookie: await cookie("one@example.com") },
      });
      const page1 = (await first.json()) as {
        events: Array<{ id: string }>;
        nextCursor: string;
      };
      expect(page1.events.map((e) => e.id)).toEqual(["one-b"]);
      const second = await apiApp().request(
        `/audit-events?limit=5&cursor=${page1.nextCursor}`,
        { headers: { Cookie: await cookie("one@example.com") } },
      );
      const page2 = (await second.json()) as {
        events: Array<{ id: string }>;
        nextCursor: string | null;
      };
      expect(page2.events.map((e) => e.id)).toEqual(["one-a"]);
      expect(page2.nextCursor).toBeNull();
    });

    it("API: an admin still sees every account, including none, and can filter", async () => {
      await seed();
      const all = await apiIds("", "root@example.com", true);
      expect(all.ids).toEqual(["three-a", "one-b", "none-a", "two-a", "one-a"]);
      expect(
        (await apiIds("?accountId=acct-2", "root@example.com", true)).ids,
      ).toEqual(["two-a"]);
    });

    it("page: an owner sees only their account however the query is phrased", async () => {
      await seed();
      const app = new Hono<AdminUIEnv>();
      registerAdminAuditEventsRoutes(app, {
        requireAuth: async (c, next) => {
          c.set("userEmail", c.req.header("x-email") ?? "");
          c.set("isAdmin", false);
          await next();
        },
        reader,
        callerScopeResolver: resolve,
        defaultAccountId: async () => "acct-2",
        html: (content) => new Response(content),
      });
      for (const qs of [
        "",
        "?account=",
        "?accountId=",
        "?account=acct-2",
        "?accountId=acct-3",
      ]) {
        const res = await app.request(`/admin/audit-events${qs}`, {
          headers: { "x-email": "one@example.com" },
        });
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain("one-a");
        expect(html).toContain("one-b");
        for (const other of ["two-a", "none-a", "three-a"]) {
          expect(html).not.toContain(other);
        }
      }
    });
  });
});
