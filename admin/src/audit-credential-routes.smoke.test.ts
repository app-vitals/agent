/**
 * admin/src/audit-credential-routes.smoke.test.ts
 * Credential route writes through the real API app record one audit event with
 * ids only, never a credential value. In-process, no DB, no network.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { AUDIT_ACTIONS_CREDENTIAL_ROUTES } from "./audit-actions-credential-routes.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";

const SECRET = "ghp_LITERAL-credential-value-123";

function build() {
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
  const now = new Date();
  const view = {
    id: "r1",
    agentId: "a1",
    name: "gh",
    kind: "http",
    upstream: "https://api.example.com",
    credentialSource: "literal",
    hasLiteral: true,
    policy: { methods: ["GET"], paths: ["/"] },
    enabled: true,
    createdAt: now,
    updatedAt: now,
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
      agentTokenService: { validate: async () => null },
      agentMemberService: { listByEmail: async () => [] },
      agentCredentialRouteService: {
        create: async () => view,
        update: async () => view,
        delete: async () => true,
      },
      sessionSecret: "s".repeat(32),
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    } as unknown as AdminDeps),
  );
  return { root, rows, logs };
}

type Built = ReturnType<typeof build>;

const call = (b: Built, method: string, path: string, body?: unknown) =>
  b.root.request(path, {
    method,
    headers: {
      "content-type": "application/json",
      Authorization: "Bearer tok-admin",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

function one(b: Built): Record<string, unknown> {
  expect(b.rows).toHaveLength(1);
  const everything = JSON.stringify(b.rows) + b.logs.join("\n");
  expect(everything).not.toContain(SECRET);
  return b.rows[0] as Record<string, unknown>;
}

describe("credential route audit events", () => {
  it("create with a literal records the action, no secret", async () => {
    const b = build();
    const res = await call(b, "POST", "/agents/a1/credential-routes", {
      name: "gh",
      kind: "http",
      upstream: "https://api.example.com",
      credentialSource: "literal",
      credentialValue: SECRET,
      policy: { methods: ["GET"], paths: ["/"] },
    });
    expect(res.status).toBe(201);
    expect(one(b)).toMatchObject({
      action: "agent.credential-route.create",
      targetType: "credential-route",
    });
  });

  it("update records the action and route id, no secret", async () => {
    const b = build();
    const res = await call(b, "PATCH", "/agents/a1/credential-routes/r1", {
      credentialValue: SECRET,
    });
    expect(res.status).toBe(200);
    expect(one(b)).toMatchObject({
      action: "agent.credential-route.update",
      targetId: "r1",
    });
  });

  it("delete records the action and route id", async () => {
    const b = build();
    const res = await call(b, "DELETE", "/agents/a1/credential-routes/r1");
    expect(res.status).toBe(204);
    expect(one(b)).toMatchObject({
      action: "agent.credential-route.delete",
      targetId: "r1",
    });
  });

  it("describe output is ids only", () => {
    for (const entry of AUDIT_ACTIONS_CREDENTIAL_ROUTES) {
      const detail = entry.describe?.({
        params: { id: "a1", routeId: "r1" },
        body: { credentialValue: SECRET, credentialSource: "literal" },
      } as never);
      expect(JSON.stringify(detail ?? {})).not.toContain(SECRET);
      expect(JSON.stringify(detail ?? {})).not.toContain("literal");
    }
  });
});
