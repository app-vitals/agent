/**
 * admin/src/audit-credential-routes.smoke.test.ts
 * Credential route writes through the real API app record one audit event with
 * ids only, never a credential value; a rejected console form submit records
 * nothing. In-process, no DB, no network.
 */

import { beforeAll, describe, expect, it } from "bun:test";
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
import { AUDIT_ACTIONS_CREDENTIAL_ROUTES } from "./audit-actions-credential-routes.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { NotFoundError, UnprocessableEntityError } from "./errors.ts";

const SECRET = "ghp_LITERAL-credential-value-123";

function makeRecorder() {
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
  return { rows, logs, recorder };
}

function build() {
  const { rows, logs, recorder } = makeRecorder();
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

describe("credential route console audit events", () => {
  let cookie: string;
  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  function buildConsole() {
    const { rows, recorder } = makeRecorder();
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
    const now = new Date();
    root.route(
      "/",
      createAdminUIApp(
        makeMockDeps({
          agentCredentialRouteService: {
            list: async () => [],
            create: async (_a: string, input: { upstream: string }) => {
              if (!input.upstream) {
                throw new UnprocessableEntityError("upstream is required");
              }
              return {
                id: "r-new",
                agentId: AGENT_ID,
                name: "gadgets",
                kind: "http",
                upstream: input.upstream,
                credentialSource: "platform:groq",
                hasLiteral: false,
                policy: { methods: ["GET"], paths: ["/**"] },
                enabled: true,
                createdAt: now,
                updatedAt: now,
              };
            },
            update: async () => {
              throw new NotFoundError("nope");
            },
            delete: async () => {},
          } as never,
        }),
      ),
    );
    return { root, rows };
  }

  const submit = (root: Hono, path: string, fields: Record<string, string>) =>
    root.request(path, {
      method: "POST",
      body: new URLSearchParams(fields).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: `admin_session=${cookie}`,
      },
    });
  const base = `/admin/agents/${AGENT_ID}/credential-routes`;
  const fields = (upstream: string) => ({
    name: "gadgets",
    kind: "http",
    upstream,
    methods: "GET",
    paths: "/**",
    platformCredential: "groq",
    credentialValue: SECRET,
  });

  it("a successful create records one success event", async () => {
    const b = buildConsole();
    const res = await submit(b.root, base, fields("https://g.example.com"));
    expect(res.status).toBe(302);
    expect(b.rows).toHaveLength(1);
    expect(b.rows[0]).toMatchObject({
      action: "agent.credential-route.create",
      outcome: "success",
    });
    expect(JSON.stringify(b.rows)).not.toContain(SECRET);
  });

  it("a 422 create records no success event", async () => {
    const b = buildConsole();
    const res = await submit(b.root, base, fields(""));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("routeError=");
    expect(b.rows).toEqual([]);
  });

  it("a 404 update records no success event", async () => {
    const b = buildConsole();
    const res = await submit(
      b.root,
      `${base}/r-missing/update`,
      fields("https://g.example.com"),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("routeError=");
    expect(b.rows).toEqual([]);
  });
});
