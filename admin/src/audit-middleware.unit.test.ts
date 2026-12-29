import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { auditContextMiddleware } from "./audit-context.ts";
import {
  type AuditActionEntry,
  auditDetail,
  auditMiddleware,
  auditOutcome,
  auditTarget,
  buildAuditActionIndex,
  extractPathParams,
  selectHandlerRoute,
} from "./audit-middleware.ts";
import type { AuditEventInput } from "./audit-recorder.ts";

describe("extractPathParams", () => {
  it("reads named params", () => {
    expect(
      extractPathParams("/agents/:id/tokens/:tokenId", "/agents/a1/tokens/t9"),
    ).toEqual({ id: "a1", tokenId: "t9" });
  });
  it("decodes values and strips constraints and optional marks", () => {
    expect(
      extractPathParams("/x/:key{[A-Z_]+}/:opt?", "/x/MY%5FKEY/v"),
    ).toEqual({ key: "MY_KEY", opt: "v" });
  });
  it("returns {} on a segment mismatch", () => {
    expect(extractPathParams("/a/:id/b", "/a/1/c")).toEqual({});
  });
  it("keeps a malformed escape as-is", () => {
    expect(extractPathParams("/a/:id", "/a/%E0")).toEqual({ id: "%E0" });
  });
});

describe("selectHandlerRoute", () => {
  const routes = [
    { method: "ALL", path: "*" },
    { method: "ALL", path: "/agents/*" },
    { method: "ALL", path: "/agents" },
    { method: "GET", path: "/agents/:id/tokens" },
    { method: "POST", path: "/agents/:id/tokens" },
    { method: "POST", path: "/agents/:id/:any" },
  ];
  it("picks the first handler for the request method", () => {
    expect(selectHandlerRoute(routes, "POST")?.path).toBe("/agents/:id/tokens");
  });
  it("ignores middleware (ALL) registrations", () => {
    expect(selectHandlerRoute(routes.slice(0, 3), "POST")).toBeUndefined();
  });
  it("compares methods case-insensitively", () => {
    expect(
      selectHandlerRoute([{ method: "post", path: "/p" }], "POST")?.path,
    ).toBe("/p");
  });
});

describe("buildAuditActionIndex", () => {
  const entry: AuditActionEntry = {
    method: "POST",
    path: "/agents/:id/tokens",
    action: "agent.token.create",
    targetType: "agent-token",
  };
  it("indexes by method and path", () => {
    expect(buildAuditActionIndex([entry]).get("POST /agents/:id/tokens")).toBe(
      entry,
    );
  });
  it("rejects a duplicate entry", () => {
    expect(() => buildAuditActionIndex([entry, { ...entry }])).toThrow(
      "duplicate audit action entry: POST /agents/:id/tokens",
    );
  });
});

describe("auditOutcome", () => {
  const o = (status: number, location?: string) =>
    auditOutcome({ status, location: location ?? null });
  it("2xx is success", () => {
    expect(o(200)).toBe("success");
    expect(o(201)).toBe("success");
    expect(o(204)).toBe("success");
  });
  it("403 is denied", () => expect(o(403)).toBe("denied"));
  it("5xx is failed", () => {
    expect(o(500)).toBe("failed");
    expect(o(502)).toBe("failed");
    expect(o(503)).toBe("failed");
  });
  it("401 and other 4xx are skipped", () => {
    for (const s of [400, 401, 404, 409, 415, 422, 429]) {
      expect(o(s)).toBeNull();
    }
  });
  it("a console redirect is success", () => {
    expect(o(302, "/admin/agents/a1/connections")).toBe("success");
    expect(o(303, "http://localhost/admin/agents/a1")).toBe("success");
  });
  it("a redirect to login is skipped (unauthenticated)", () => {
    expect(o(302, "/admin/login")).toBeNull();
    expect(o(302, "/admin/login?returnTo=%2Fadmin")).toBeNull();
  });
  it("a redirect carrying an error is skipped (validation)", () => {
    expect(o(302, "/admin/agents/a1/environment?error=bad")).toBeNull();
  });
  it("a redirect carrying a card-scoped routeError is skipped", () => {
    expect(
      o(302, "/admin/agents/a1/environment?routeError=upstream+is+required"),
    ).toBeNull();
  });
  it("honours a custom login path", () => {
    expect(
      auditOutcome({ status: 302, location: "/signin", loginPath: "/signin" }),
    ).toBeNull();
  });
});

interface Harness {
  app: Hono;
  events: AuditEventInput[];
  lookups: string[];
}

function harness(
  entries: AuditActionEntry[],
  resolve?: (agentId: string) => Promise<string | null | undefined>,
): Harness {
  const events: AuditEventInput[] = [];
  const lookups: string[] = [];
  const app = new Hono();
  app.use("*", auditContextMiddleware({ env: {} }));
  app.use(
    "*",
    auditMiddleware({
      recorder: {
        record: async (e) => {
          events.push(e);
        },
      },
      actions: entries,
      resolveAgentAccountId: async (id) => {
        lookups.push(id);
        return resolve ? resolve(id) : "acct-1";
      },
    }),
  );
  // Stand-in auth: an "x-caller" header becomes an admin caller; none -> 401.
  app.use("/agents/*", async (c, next) => {
    const who = c.req.header("x-caller");
    if (!who) return c.json({ error: "Unauthorized" }, 401);
    // biome-ignore lint/suspicious/noExplicitAny: test-only context vars
    const cx = c as any;
    cx.set("caller", { name: who, scope: "*" });
    cx.set("scope", { kind: "admin" });
    if (who === "denied") return c.json({ error: "Forbidden" }, 403);
    return next();
  });
  app.post("/agents/:id/tokens", (c) => {
    auditDetail(c, { tokenId: "tok-new" });
    return c.json({ ok: true }, 201);
  });
  app.delete("/agents/:id/tokens/:tokenId", (c) => c.body(null, 204));
  app.post("/agents/:id/boom", () => {
    throw new Error("boom");
  });
  app.post("/agents/:id/invalid", (c) => c.json({ error: "bad" }, 400));
  app.get("/agents/:id/tokens", (c) => c.json({ tokens: [] }));
  app.post("/agents/:id/unmapped", (c) => c.json({ ok: true }));
  app.patch("/accounts/:id", (c) => c.json({ ok: true }));
  return { app, events, lookups };
}

const ENTRIES: AuditActionEntry[] = [
  {
    method: "POST",
    path: "/agents/:id/tokens",
    action: "agent.token.create",
    targetType: "agent-token",
    agentParam: "id",
    describe: () => ({ keys: ["label"] }),
  },
  {
    method: "DELETE",
    path: "/agents/:id/tokens/:tokenId",
    action: "agent.token.revoke",
    targetType: "agent-token",
    targetParam: "tokenId",
    agentParam: "id",
    describe: ({ params }) => ({ tokenId: params.tokenId }),
  },
  {
    method: "POST",
    path: "/agents/:id/boom",
    action: "agent.boom",
    targetType: "agent",
    targetParam: "id",
    agentParam: "id",
  },
  {
    method: "POST",
    path: "/agents/:id/invalid",
    action: "agent.invalid",
    targetType: "agent",
    agentParam: "id",
  },
  {
    method: "PATCH",
    path: "/accounts/:id",
    action: "account.update",
    targetType: "account",
    targetParam: "id",
    accountParam: "id",
  },
];

const req = (
  h: Harness,
  method: string,
  path: string,
  caller: string | null = "root",
) =>
  h.app.request(path, {
    method,
    headers: {
      "user-agent": "unit/1",
      ...(caller ? { "x-caller": caller } : {}),
    },
  });

describe("auditMiddleware", () => {
  it("records a success with actor, request, target and merged detail", async () => {
    const h = harness(ENTRIES);
    const res = await req(h, "POST", "/agents/a1/tokens");
    expect(res.status).toBe(201);
    expect(h.events).toHaveLength(1);
    const e = h.events[0];
    expect(e).toMatchObject({
      actorKind: "admin",
      actorName: "root",
      actorScope: "*",
      action: "agent.token.create",
      targetType: "agent-token",
      targetId: null,
      agentId: "a1",
      accountId: "acct-1",
      outcome: "success",
      statusCode: 201,
      userAgent: "unit/1",
    });
    expect(e?.requestId).toBe(res.headers.get("x-request-id") ?? "");
    expect(e?.ip).toBeTruthy();
    // describe() and auditDetail() merge; the handler's detail wins on a clash.
    expect(e?.detail).toEqual({ keys: ["label"], tokenId: "tok-new" });
  });

  it("uses the target param and describe()", async () => {
    const h = harness(ENTRIES);
    await req(h, "DELETE", "/agents/a1/tokens/t9");
    expect(h.events[0]).toMatchObject({
      action: "agent.token.revoke",
      targetId: "t9",
      agentId: "a1",
      detail: { tokenId: "t9" },
    });
  });

  it("records 403 as denied", async () => {
    const h = harness(ENTRIES);
    const res = await req(h, "POST", "/agents/a1/tokens", "denied");
    expect(res.status).toBe(403);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ outcome: "denied", statusCode: 403 });
  });

  it("records 5xx as failed", async () => {
    const h = harness(ENTRIES);
    const res = await req(h, "POST", "/agents/a1/boom");
    expect(res.status).toBe(500);
    expect(h.events[0]).toMatchObject({
      outcome: "failed",
      statusCode: 500,
      targetId: "a1",
    });
  });

  it("records nothing for 401 or a validation error", async () => {
    const h = harness(ENTRIES);
    expect((await req(h, "POST", "/agents/a1/tokens", null)).status).toBe(401);
    expect((await req(h, "POST", "/agents/a1/invalid")).status).toBe(400);
    expect(h.events).toHaveLength(0);
  });

  it("records nothing for reads, unmapped routes or 404", async () => {
    const h = harness(ENTRIES);
    await req(h, "GET", "/agents/a1/tokens");
    await req(h, "POST", "/agents/a1/unmapped");
    await req(h, "POST", "/nowhere");
    expect(h.events).toHaveLength(0);
    expect(h.lookups).toHaveLength(0);
  });

  it("takes the account from the account path param without a lookup", async () => {
    const h = harness(ENTRIES);
    await req(h, "PATCH", "/accounts/acct-9");
    expect(h.events[0]).toMatchObject({
      action: "account.update",
      targetId: "acct-9",
      accountId: "acct-9",
      agentId: null,
      actorKind: "system",
    });
    expect(h.lookups).toHaveLength(0);
  });

  it("resolves the account before the handler runs (deletes)", async () => {
    let deleted = false;
    const h = harness(
      [
        {
          method: "DELETE",
          path: "/agents/:id/gone",
          action: "agent.delete",
          targetType: "agent",
          agentParam: "id",
        },
      ],
      async () => (deleted ? null : "acct-before"),
    );
    h.app.delete("/agents/:id/gone", (c) => {
      deleted = true;
      return c.body(null, 204);
    });
    await req(h, "DELETE", "/agents/a1/gone");
    expect(deleted).toBe(true);
    expect(h.events[0]?.accountId).toBe("acct-before");
  });

  it("a failing account lookup never fails the request", async () => {
    const h = harness(ENTRIES, async () => {
      throw new Error("db down");
    });
    const res = await req(h, "POST", "/agents/a1/tokens");
    expect(res.status).toBe(201);
    expect(h.events[0]).toMatchObject({ agentId: "a1", accountId: null });
  });

  it("a throwing describe() still records, without detail from it", async () => {
    const h = harness([
      {
        method: "POST",
        path: "/agents/:id/tokens",
        action: "agent.token.create",
        targetType: "agent-token",
        agentParam: "id",
        describe: () => {
          throw new Error("bad describe");
        },
      },
    ]);
    const res = await req(h, "POST", "/agents/a1/tokens");
    expect(res.status).toBe(201);
    expect(h.events[0]?.detail).toEqual({ tokenId: "tok-new" });
  });

  it("a throwing recorder never fails the request", async () => {
    const app = new Hono();
    app.use(
      "*",
      auditMiddleware({
        recorder: {
          record: async () => {
            throw new Error("recorder broke");
          },
        },
        actions: [
          {
            method: "POST",
            path: "/p",
            action: "p.create",
            targetType: "p",
          },
        ],
        logError: () => {},
      }),
    );
    app.post("/p", (c) => c.json({ ok: true }, 201));
    expect((await app.request("/p", { method: "POST" })).status).toBe(201);
  });
});

describe("recorder ownership", () => {
  // A second caller inside a request would audit it twice. The all-types
  // template conversion runs at boot, outside any request.
  const NOT_REQUESTS = ["agent-template-all-types.ts"];
  it("the audit middleware is the only caller of the recorder for requests", () => {
    const dir = import.meta.dir;
    const offenders: string[] = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".ts") || f.includes(".test.")) continue;
      if (f === "audit-middleware.ts" || f === "audit-recorder.ts") continue;
      if (NOT_REQUESTS.includes(f)) continue;
      const src = readFileSync(join(dir, f), "utf8");
      if (src.includes("audit-recorder") && /\.record\(/.test(src)) {
        offenders.push(f);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("auditTarget", () => {
  it("fills agent, target and account for a route without ids in its path", async () => {
    const events: AuditEventInput[] = [];
    const app = new Hono();
    app.use("*", auditContextMiddleware({ env: {} }));
    app.use(
      "*",
      auditMiddleware({
        recorder: {
          record: async (e: AuditEventInput) => void events.push(e),
        } as never,
        actions: [
          {
            method: "POST",
            path: "/agents",
            action: "agent.create",
            targetType: "agent",
          },
        ],
        resolveAgentAccountId: async (id) => (id === "new-1" ? "acct-9" : null),
      }),
    );
    app.post("/agents", (c) => {
      auditTarget(c, { agentId: "new-1", targetId: "new-1" });
      return c.json({ id: "new-1" }, 201);
    });
    await app.request("/agents", { method: "POST" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "agent.create",
      agentId: "new-1",
      targetId: "new-1",
      accountId: "acct-9",
    });
  });
});
