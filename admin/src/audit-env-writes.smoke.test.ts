/**
 * admin/src/audit-env-writes.smoke.test.ts
 * Env writes through the real API and console apps record one audit event
 * listing key names and secret-flag changes, never a value. In-process, no DB.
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

const SECRET_VALUE = "sk-live-SUPER-secret-value-123";
const PLAIN_VALUE = "plain-value-xyz";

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
  // Existing env: EXISTING (plain), TOKEN_KEY (secret).
  const envService = {
    getByAgentId: async () => ({
      env: { EXISTING: PLAIN_VALUE, TOKEN_KEY: "***" },
      secretKeys: ["TOKEN_KEY"],
    }),
    upsert: async () => {},
    patch: async () => {},
    deleteKey: async () => {},
    getConfigBundle: async () => null,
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
      agentEnvService: envService,
      sessionSecret: "s".repeat(32),
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    } as unknown as AdminDeps),
  );
  const ui = makeMockDeps();
  root.route(
    "/",
    createAdminUIApp({ ...ui, agentEnvService: envService as never }),
  );
  return { root, rows, logs };
}

type Built = ReturnType<typeof build>;

const api = (b: Built, method: string, path: string, body?: unknown) =>
  b.root.request(path, {
    method,
    headers: {
      "content-type": "application/json",
      Authorization: "Bearer tok-admin",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const form = async (b: Built, path: string, fields: Record<string, string>) =>
  b.root.request(path, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Sec-Fetch-Mode": "navigate",
      "content-type": "application/x-www-form-urlencoded",
      Cookie: `admin_session=${await makeSessionCookie()}`,
    },
    body: new URLSearchParams(fields).toString(),
  });

function one(b: Built): Record<string, unknown> {
  expect(b.rows).toHaveLength(1);
  expect(b.logs.filter((l) => l.includes('"admin_audit"'))).toHaveLength(1);
  const everything = JSON.stringify(b.rows) + b.logs.join("\n");
  expect(everything).not.toContain(SECRET_VALUE);
  expect(everything).not.toContain(PLAIN_VALUE);
  return b.rows[0] as Record<string, unknown>;
}

describe("API env writes", () => {
  it("POST replaces all: created, updated and deleted keys", async () => {
    const b = build();
    const res = await api(b, "POST", "/agents/a1/envs", {
      EXISTING: PLAIN_VALUE,
      NEW_KEY: SECRET_VALUE,
    });
    expect(res.status).toBe(201);
    expect(one(b)).toMatchObject({
      action: "agent.env.replace",
      detail: {
        envCreated: ["NEW_KEY"],
        envUpdated: ["EXISTING"],
        envDeleted: ["TOKEN_KEY"],
      },
    });
  });

  it("PATCH creates and flips a secret flag, values redacted", async () => {
    const b = build();
    const res = await api(b, "PATCH", "/agents/a1/envs", {
      env: { EXISTING: SECRET_VALUE, FRESH: PLAIN_VALUE },
      secretKeys: ["EXISTING"],
    });
    expect(res.status).toBe(200);
    expect(one(b)).toMatchObject({
      action: "agent.env.update",
      detail: {
        envCreated: ["FRESH"],
        envUpdated: ["EXISTING"],
        envSecretOn: ["EXISTING"],
      },
    });
  });

  it("DELETE records the key name", async () => {
    const b = build();
    const res = await api(b, "DELETE", "/agents/a1/envs/EXISTING");
    expect(res.status).toBe(204);
    expect(one(b)).toMatchObject({
      action: "agent.env.delete",
      detail: { envDeleted: ["EXISTING"] },
    });
  });
});

describe("console env writes", () => {
  it("save: creates a secret key", async () => {
    const b = build();
    const res = await form(b, `/admin/agents/${AGENT_ID}/envs`, {
      key: "BRAND_NEW",
      value: SECRET_VALUE,
      secret: "true",
    });
    expect(res.status).toBe(302);
    expect(one(b)).toMatchObject({
      action: "agent.env.update",
      agentId: AGENT_ID,
      detail: { envCreated: ["BRAND_NEW"], envSecretOn: ["BRAND_NEW"] },
    });
  });

  it("save: unmarking an existing secret flips the flag", async () => {
    const b = build();
    await form(b, `/admin/agents/${AGENT_ID}/envs`, {
      key: "TOKEN_KEY",
      value: PLAIN_VALUE,
      secret: "false",
    });
    expect(one(b)).toMatchObject({
      detail: { envUpdated: ["TOKEN_KEY"], envSecretOff: ["TOKEN_KEY"] },
    });
  });

  it("delete: records the key name", async () => {
    const b = build();
    const res = await form(b, `/admin/agents/${AGENT_ID}/envs/delete`, {
      key: "EXISTING",
    });
    expect(res.status).toBe(302);
    expect(one(b)).toMatchObject({
      action: "agent.env.delete",
      detail: { envDeleted: ["EXISTING"] },
    });
  });
});
