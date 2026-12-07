/**
 * admin/src/audit-middleware.smoke.test.ts
 * The audit middleware through the real admin API and console apps, mounted
 * on one root behind the audit context like startAdmin does, with the real
 * recorder over a fake Prisma table: success, 403 and 5xx on mapped routes
 * write one log line and one row; 401, a login redirect and a validation
 * error write nothing. In-process, no DB.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";

const SESSION_SECRET = "s".repeat(32);

interface Built {
  root: Hono;
  rows: Array<Record<string, unknown>>;
  logs: string[];
}

function build(opts: { revokeThrows?: boolean } = {}): Built {
  const rows: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const recorder = new AuditRecorder({
    prisma: {
      adminAuditEvent: {
        create: (async ({ data }: { data: Record<string, unknown> }) => {
          rows.push(data);
          return data;
        }) as never,
      },
    },
    log: (line) => logs.push(line),
    logError: () => {},
  });

  const tokenService = {
    validate: async () => null,
    create: async (agentId: string) => ({
      token: {
        id: "tok-new",
        agentId,
        label: null,
        kind: "runtime",
        token: "hash",
        createdAt: new Date(),
        revokedAt: null,
      },
      rawToken: "raw-secret-value",
    }),
    revoke: async () => {
      if (opts.revokeThrows) throw new Error("db down");
      return null;
    },
    listForAgent: async () => [],
  };

  const root = new Hono();
  root.use("*", auditContextMiddleware({ env: {} }));
  root.use(
    "*",
    auditMiddleware({
      recorder,
      actions: AUDIT_ACTIONS,
      resolveAgentAccountId: async () => "acct-1",
    }),
  );
  root.route(
    "/",
    createAdminApp({
      agentService: {
        exists: async () => true,
        getDetail: async () => ({
          id: "a1",
          selfHosted: false,
          accountId: "acct-1",
        }),
      },
      agentTokenService: tokenService,
      agentMemberService: { listByEmail: async () => [] },
      agentEnvService: {},
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(
        "root:tok-admin:*,ro:tok-read:platform.read",
      ),
    } as unknown as AdminDeps),
  );
  const ui = makeMockDeps();
  root.route(
    "/",
    createAdminUIApp({
      ...ui,
      agentTokenService: {
        ...ui.agentTokenService,
        revoke: tokenService.revoke,
      },
    }),
  );
  return { root, rows, logs };
}

const api = (
  b: Built,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
) =>
  b.root.request(path, {
    method,
    headers: {
      "user-agent": "smoke/1",
      "content-type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

function expectOne(b: Built) {
  expect(b.rows).toHaveLength(1);
  const audit = b.logs.filter((l) => l.includes('"admin_audit"'));
  expect(audit).toHaveLength(1);
  return b.rows[0] as Record<string, unknown>;
}

describe("audit middleware through the real API app", () => {
  it("success: one log line and one row with handler detail, never the token", async () => {
    const b = build();
    const res = await api(b, "POST", "/agents/a1/tokens", "tok-admin", {});
    expect(res.status).toBe(201);
    const row = expectOne(b);
    expect(row).toMatchObject({
      actorKind: "admin",
      actorName: "root",
      action: "agent.token.create",
      targetType: "agent-token",
      agentId: "a1",
      accountId: "acct-1",
      outcome: "success",
      statusCode: 201,
      userAgent: "smoke/1",
      requestId: res.headers.get("x-request-id"),
      detail: { tokenId: "tok-new" },
    });
    expect(row.ip).toBeTruthy();
    expect(b.logs.join("\n")).not.toContain("raw-secret-value");
  });

  it("403: denied", async () => {
    const b = build();
    const res = await api(b, "POST", "/agents/a1/tokens", "tok-read", {});
    expect(res.status).toBe(403);
    expect(expectOne(b)).toMatchObject({
      actorKind: "platform-read",
      action: "agent.token.create",
      outcome: "denied",
      statusCode: 403,
    });
  });

  it("5xx: failed", async () => {
    const b = build({ revokeThrows: true });
    const res = await api(b, "DELETE", "/agents/a1/tokens/t9", "tok-admin");
    expect(res.status).toBe(500);
    expect(expectOne(b)).toMatchObject({
      action: "agent.token.revoke",
      targetId: "t9",
      outcome: "failed",
      statusCode: 500,
      detail: { tokenId: "t9" },
    });
  });

  it("401: nothing recorded", async () => {
    const b = build();
    const res = await api(b, "POST", "/agents/a1/tokens", undefined, {});
    expect(res.status).toBe(401);
    expect(b.rows).toHaveLength(0);
    expect(b.logs).toHaveLength(0);
  });

  it("validation error: nothing recorded", async () => {
    const b = build();
    const res = await api(b, "POST", "/agents/a1/tokens", "tok-admin", {
      kind: "not-a-kind",
    });
    expect(res.status).toBe(400);
    expect(b.rows).toHaveLength(0);
  });
});

describe("audit middleware through the real console app", () => {
  const revoke = async (b: Built, cookie: string | null) =>
    b.root.request(`/admin/agents/${AGENT_ID}/tokens/t1/revoke`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Sec-Fetch-Mode": "navigate",
        ...(cookie ? { Cookie: `admin_session=${cookie}` } : {}),
      },
    });

  it("success: a redirecting form post records the session actor", async () => {
    const b = build();
    const res = await revoke(b, await makeSessionCookie());
    expect(res.status).toBe(302);
    expect(expectOne(b)).toMatchObject({
      actorKind: "session",
      actorEmail: "admin@example.com",
      action: "agent.token.revoke",
      targetId: "t1",
      agentId: AGENT_ID,
      outcome: "success",
      statusCode: 302,
    });
  });

  it("unauthenticated: the login redirect records nothing", async () => {
    const b = build();
    const res = await revoke(b, null);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toStartWith("/admin/login");
    expect(b.rows).toHaveLength(0);
  });
});
