/**
 * admin/src/audit-events-api.smoke.test.ts
 * GET /audit-events: status per caller kind, filter and pagination wiring,
 * strict query validation. In-process app.request(); no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import type { AgentTokenKind } from "./agent-tokens.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import type {
  AuditEventPage,
  AuditEventRecord,
  ListAuditEventsOptions,
} from "./audit-events.ts";
import { createAuditEventsApp } from "./audit-events-api.ts";
import { BadRequestError } from "./errors.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const adminApiKeys = parseAdminApiKeys(
  "root:tok-admin:*,ro:tok-read:platform.read,ops:tok-ops:platform.ops,bot:tok-agent:agent-1",
);
const agentTokenService = {
  validate: async (raw: string) =>
    raw === "tok-tools"
      ? ({ agentId: "agent-1", kind: "tools" as AgentTokenKind } as never)
      : null,
};

const row: AuditEventRecord = {
  id: "e1",
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  actorKind: "admin",
  actorName: "root",
  actorEmail: null,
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
  userAgent: "ua",
  requestId: "r1",
  detail: { envKeys: ["A"] },
};

function build(page: AuditEventPage = { events: [row], nextCursor: "next" }) {
  const calls: ListAuditEventsOptions[] = [];
  const app = new Hono();
  app.route(
    "/",
    createAuditEventsApp({
      sessionSecret: SECRET,
      adminApiKeys,
      agentTokenService,
      isAdminSession: ({ isAdmin }) => isAdmin === true,
      reader: {
        list: async (opts: ListAuditEventsOptions = {}) => {
          calls.push(opts);
          if (opts.cursor === "bad")
            throw new BadRequestError("invalid cursor");
          return page;
        },
      },
    }),
  );
  return { app, calls };
}

const session = (isAdmin: boolean) =>
  sign(
    {
      isAdmin,
      userId: "u1",
      email: "someone@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  );

const adminHeaders = { Authorization: "Bearer tok-admin" };

describe("GET /audit-events caller kinds", () => {
  const cases: Array<[string, () => Promise<Record<string, string>>, number]> =
    [
      ["admin key", async () => adminHeaders, 200],
      [
        "admin session",
        async () => ({ Cookie: `admin_session=${await session(true)}` }),
        200,
      ],
      [
        "platform.read key",
        async () => ({ Authorization: "Bearer tok-read" }),
        403,
      ],
      [
        "platform.ops key",
        async () => ({ Authorization: "Bearer tok-ops" }),
        403,
      ],
      ["agent key", async () => ({ Authorization: "Bearer tok-agent" }), 403],
      [
        "agent tools token",
        async () => ({ Authorization: "Bearer tok-tools" }),
        403,
      ],
      [
        "member session",
        async () => ({ Cookie: `admin_session=${await session(false)}` }),
        403,
      ],
      ["no auth", async () => ({}), 401],
    ];
  it.each(cases)("%s -> %d", async (_n, headers, status) => {
    const { app, calls } = build();
    const res = await app.request("/audit-events", {
      headers: await headers(),
    });
    expect(res.status).toBe(status);
    // A denied caller never reaches the reader.
    expect(calls.length).toBe(status === 200 ? 1 : 0);
  });
});

describe("GET /audit-events behaviour", () => {
  it("serializes events and the cursor", async () => {
    const { app } = build();
    const res = await app.request("/audit-events", { headers: adminHeaders });
    const body = (await res.json()) as {
      events: Array<Record<string, unknown>>;
      nextCursor: string | null;
    };
    expect(body.nextCursor).toBe("next");
    expect(body.events[0]?.createdAt).toBe("2026-12-01T10:00:00.000Z");
    expect(body.events[0]?.detail).toEqual({ envKeys: ["A"] });
  });

  it("defaults the page size to 50", async () => {
    const { app, calls } = build();
    await app.request("/audit-events", { headers: adminHeaders });
    expect(calls[0]).toEqual({ limit: 50 });
  });

  it.each([
    ["agentId", "agent-1"],
    ["accountId", "acct-1"],
    ["actorName", "root"],
    ["action", "agent.env.set"],
    ["outcome", "denied"],
  ])("passes the %s filter", async (key, value) => {
    const { app, calls } = build();
    const res = await app.request(`/audit-events?${key}=${value}`, {
      headers: adminHeaders,
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toEqual({ limit: 50, [key]: value });
  });

  it("passes the date range as Dates", async () => {
    const { app, calls } = build();
    const res = await app.request(
      "/audit-events?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z",
      { headers: adminHeaders },
    );
    expect(res.status).toBe(200);
    expect(calls[0]?.from).toEqual(new Date("2026-12-01T00:00:00Z"));
    expect(calls[0]?.to).toEqual(new Date("2026-12-02T00:00:00Z"));
  });

  it("passes limit and cursor", async () => {
    const { app, calls } = build();
    await app.request("/audit-events?limit=10&cursor=abc", {
      headers: adminHeaders,
    });
    expect(calls[0]).toEqual({ limit: 10, cursor: "abc" });
  });

  it.each([
    "limit=201",
    "limit=0",
    "limit=abc",
    "outcome=weird",
    "from=yesterday",
    "bogus=1",
    "agent=agent-1",
  ])("rejects %s with 400", async (qs) => {
    const { app, calls } = build();
    const res = await app.request(`/audit-events?${qs}`, {
      headers: adminHeaders,
    });
    expect(res.status).toBe(400);
    expect(calls.length).toBe(0);
  });

  it("maps an invalid cursor to 400", async () => {
    const { app } = build();
    const res = await app.request("/audit-events?cursor=bad", {
      headers: adminHeaders,
    });
    expect(res.status).toBe(400);
  });
});
