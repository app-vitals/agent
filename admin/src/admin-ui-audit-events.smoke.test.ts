/**
 * admin/src/admin-ui-audit-events.smoke.test.ts
 * Smoke tests for GET /admin/audit-events: admin vs non-admin, filters,
 * paging, escaping. In-memory reader double.
 */

import { describe, expect, it } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AdminUIEnv } from "./admin-ui.ts";
import {
  type AdminAuditEventsRouteDeps,
  registerAdminAuditEventsRoutes,
} from "./admin-ui-audit-events.ts";
import type {
  AuditEventRecord,
  ListAuditEventsOptions,
} from "./audit-events.ts";
import type { CallerScope } from "./caller-scope.ts";
import { BadRequestError } from "./errors.ts";

const makeEvent = (over: Partial<AuditEventRecord> = {}): AuditEventRecord => ({
  id: "ev1",
  createdAt: new Date("2026-03-04T05:06:07Z"),
  actorKind: "admin",
  actorName: "alice",
  actorEmail: "alice@example.com",
  actorScope: "*",
  action: "agent.env.set",
  targetType: "agent",
  targetId: "agent-1",
  agentId: "agent-1",
  accountId: "acct-1",
  outcome: "success",
  statusCode: 200,
  ip: "10.0.0.1",
  forwardedFor: null,
  userAgent: "UA",
  requestId: "req-1",
  detail: { key: "value" },
  ...over,
});

let currentCaller: string | undefined;

function setup(
  over: Partial<{
    events: AuditEventRecord[];
    next: string | null;
    noResolver: boolean;
  }> = {},
) {
  const calls: ListAuditEventsOptions[] = [];
  const deps: AdminAuditEventsRouteDeps = {
    requireAuth: (async (c, next) => {
      const kind = c.req.header("x-test-caller");
      c.set("userEmail", "user@example.com");
      c.set("isAdmin", kind === "admin");
      await next();
    }) as MiddlewareHandler<AdminUIEnv>,
    callerScopeResolver: async (): Promise<CallerScope> => {
      // The resolver is keyed by the caller header through this closure.
      const kind = currentCaller;
      const scoped = (accountId: string | null, role: "owner" | "member") => ({
        kind: "scoped" as const,
        accountId,
        agentIds: [],
        role,
      });
      if (kind === "owner") return scoped("acct-1", "owner");
      if (kind === "other-owner") return scoped("acct-2", "owner");
      if (kind === "member") return scoped("acct-1", "member");
      return scoped(null, "member");
    },
    reader: {
      async list(opts) {
        calls.push(opts ?? {});
        if (opts?.cursor === "bad") throw new BadRequestError("invalid cursor");
        return {
          events: over.events ?? [makeEvent()],
          nextCursor: over.next ?? null,
        };
      },
    },
    html: (content, o) =>
      new Response(content, {
        status: o?.status ?? 200,
        headers: { "Content-Type": "text/html" },
      }),
  };
  if (over.noResolver) deps.callerScopeResolver = undefined;
  const app = new Hono<AdminUIEnv>();
  registerAdminAuditEventsRoutes(app, deps);
  const get = (path: string, caller?: string) => {
    currentCaller = caller;
    return app.request(path, {
      headers: caller ? { "x-test-caller": caller } : {},
    });
  };
  const post = (path: string, caller?: string) => {
    currentCaller = caller;
    return app.request(path, {
      method: "POST",
      headers: caller ? { "x-test-caller": caller } : {},
    });
  };
  return { get, post, calls };
}

describe("GET /admin/audit-events", () => {
  it("renders for a platform admin", async () => {
    const { get, calls } = setup();
    const res = await get("/admin/audit-events", "admin");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("agent.env.set");
    expect(html).toContain("req-1");
    expect(calls).toHaveLength(1);
  });

  for (const caller of ["member", "no-account", undefined] as const) {
    it(`denies a non-admin caller (${caller ?? "none"}) without reading`, async () => {
      const { get, calls } = setup();
      const res = await get("/admin/audit-events", caller);
      expect(res.status).toBe(403);
      expect(calls).toHaveLength(0);
    });
  }

  it("passes filters through to the reader", async () => {
    const { get, calls } = setup();
    await get(
      "/admin/audit-events?agentId=a1&accountId=c1&actorName=bob&action=x.y&outcome=denied&from=2026-01-01&to=2026-02-01&limit=10&cursor=abc",
      "admin",
    );
    expect(calls[0]).toEqual({
      agentId: "a1",
      accountId: "c1",
      actorName: "bob",
      action: "x.y",
      outcome: "denied",
      from: new Date("2026-01-01T00:00:00Z"),
      to: new Date("2026-02-01T00:00:00Z"),
      limit: 10,
      cursor: "abc",
    });
  });

  it("drops blank filters", async () => {
    const { get, calls } = setup();
    await get("/admin/audit-events?agentId=&actorName=%20&outcome=", "admin");
    expect(calls[0]).toEqual({});
  });

  it("rejects an invalid outcome, date or limit with a 400 and no read", async () => {
    for (const q of [
      "outcome=nope",
      "from=garbage",
      "to=2026-13-45",
      "limit=0",
      "limit=201",
      "limit=x",
    ]) {
      const { get, calls } = setup();
      const res = await get(`/admin/audit-events?${q}`, "admin");
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    }
  });

  it("renders a 400 for an invalid cursor", async () => {
    const { get } = setup();
    const res = await get("/admin/audit-events?cursor=bad", "admin");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("invalid cursor");
  });

  it("links to the next page with filters and cursor", async () => {
    const { get } = setup({ next: "next-1" });
    const html = await (
      await get("/admin/audit-events?outcome=failed", "admin")
    ).text();
    expect(html).toContain("outcome=failed&amp;cursor=next-1");
  });

  it("escapes stored detail", async () => {
    const { get } = setup({
      events: [makeEvent({ detail: { v: "<script>alert(1)</script>" } })],
    });
    const html = await (await get("/admin/audit-events", "admin")).text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  describe("account owner", () => {
    const urls = [
      "/admin/audit-events",
      "/admin/audit-events?account=",
      "/admin/audit-events?accountId=",
      "/admin/audit-events?account=acct-2",
      "/admin/audit-events?accountId=acct-2",
      "/admin/audit-events?account=acct-2&accountId=acct-3",
    ];
    for (const url of urls) {
      it(`pins the reader to the owner's account for ${url}`, async () => {
        const { get, calls } = setup();
        const res = await get(url, "owner");
        expect(res.status).toBe(200);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.accountId).toBe("acct-1");
      });
    }

    it("keeps the forced account with other filters and a cursor", async () => {
      const { get, calls } = setup({ next: "n1" });
      const res = await get(
        "/admin/audit-events?accountId=acct-2&outcome=failed&limit=5",
        "owner",
      );
      expect(calls[0]).toEqual({
        accountId: "acct-1",
        outcome: "failed",
        limit: 5,
      });
      const html = await res.text();
      expect(html).toContain("outcome=failed");
      expect(html).not.toContain("acct-2");
      expect(html).not.toContain('name="accountId"');
    });

    it("is pinned for an owner of another account too", async () => {
      const { get, calls } = setup();
      await get("/admin/audit-events?accountId=acct-1", "other-owner");
      expect(calls[0]?.accountId).toBe("acct-2");
    });

    it("renders detail with the same escaping and stays read-only", async () => {
      const { get } = setup({
        events: [makeEvent({ detail: { v: "<b>x</b>" } })],
      });
      const html = await (await get("/admin/audit-events", "owner")).text();
      expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    });

    it("registers no write route", async () => {
      const { post } = setup();
      const res = await post("/admin/audit-events", "owner");
      expect(res.status).toBe(404);
    });

    it("still returns 403 for an admin-only deployment without a resolver", async () => {
      const { get, calls } = setup({ noResolver: true });
      const res = await get("/admin/audit-events", "owner");
      expect(res.status).toBe(403);
      expect(calls).toHaveLength(0);
    });
  });

  it("an admin keeps the account filter and the all-accounts choice", async () => {
    const { get, calls } = setup();
    await get("/admin/audit-events?accountId=acct-9", "admin");
    expect(calls[0]?.accountId).toBe("acct-9");
    await get("/admin/audit-events?account=", "admin");
    expect(calls[1]?.accountId).toBeUndefined();
  });
});
