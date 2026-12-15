/**
 * admin/src/agent-public-repo-fetch.smoke.test.ts
 * The admin-only per-agent public repo fetch setting through the real admin
 * API behind the audit middleware: who may change it (admin key and session
 * admin only), what is persisted, and the audit detail. In-process, no DB.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { AGENT_ID, makeMockDeps } from "./admin-ui.fixtures.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";

type Row = Record<string, unknown>;

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN = "pr-fetch-admin-token";
const OPS = "pr-fetch-ops-token";
const RUNTIME_KEY = "pr-fetch-runtime-token";
const TOOLS_KEY = "pr-fetch-tools-token";

const d = new Date("2024-01-01");
const baseAgent = {
  id: AGENT_ID,
  name: "Test Agent",
  slackId: null,
  selfHosted: false,
  specialty: "coding",
  createdAt: d,
  updatedAt: d,
  repos: ["org/one"],
  reviewAuthorAllowlist: [],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  missingRequiredEnv: [],
  publicRepoFetch: null as boolean | null,
};

function setup() {
  const rows: Row[] = [];
  const updated: Row[] = [];
  const recorder = new AuditRecorder({
    prisma: {
      adminAuditEvent: {
        create: (async ({ data }: { data: Row }) => {
          rows.push(data);
          return data;
        }) as never,
      },
    },
    log: () => {},
    logError: () => {},
  });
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
  const base = makeMockDeps();
  let current: boolean | null = null;
  root.route(
    "/",
    createAdminApp({
      ...base,
      agentService: {
        ...base.agentService,
        exists: async () => true,
        getDetail: async () => ({ ...baseAgent, publicRepoFetch: current }),
        updateSelfHosted: async (_id: string, input: Row) => {
          updated.push(input);
          if (input.publicRepoFetch !== undefined) {
            current = input.publicRepoFetch as boolean | null;
          }
          return { ...baseAgent, publicRepoFetch: current };
        },
      },
      agentTokenService: {
        ...base.agentTokenService,
        validate: async (t: string) =>
          t === RUNTIME_KEY
            ? { agentId: AGENT_ID, kind: "runtime" as const }
            : t === TOOLS_KEY
              ? { agentId: AGENT_ID, kind: "tools" as const }
              : null,
      },
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(
        `root:${ADMIN}:*,operator:${OPS}:platform.ops`,
      ),
    } as unknown as AdminDeps),
  );
  return { root, rows, updated };
}

const patch = (root: Hono, body: unknown, headers: Record<string, string>) =>
  root.request(`/agents/${AGENT_ID}`, {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });

describe("PATCH /agents/:id publicRepoFetch", () => {
  it("an admin key sets, reads back and clears it", async () => {
    const { root, updated } = setup();
    const auth = { Authorization: `Bearer ${ADMIN}` };
    const on = await patch(root, { publicRepoFetch: true }, auth);
    expect(on.status).toBe(200);
    expect(((await on.json()) as Row).publicRepoFetch).toBe(true);
    expect(updated[0]).toMatchObject({ publicRepoFetch: true });
    const got = await root.request(`/agents/${AGENT_ID}`, { headers: auth });
    expect(((await got.json()) as Row).publicRepoFetch).toBe(true);
    const cleared = await patch(root, { publicRepoFetch: null }, auth);
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as Row).publicRepoFetch).toBeNull();
  });

  it("a signed-in admin may change it", async () => {
    const { root, updated } = setup();
    const cookie = await sign(
      {
        isAdmin: true,
        userId: "u1",
        email: "admin@example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const res = await patch(
      root,
      { publicRepoFetch: true },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect(updated[0]).toMatchObject({ publicRepoFetch: true });
  });

  it("platform.ops and agent keys of every kind get 403, nothing written", async () => {
    for (const key of [OPS, RUNTIME_KEY, TOOLS_KEY]) {
      const { root, updated, rows } = setup();
      for (const value of [true, false, null]) {
        const res = await patch(
          root,
          { publicRepoFetch: value },
          { Authorization: `Bearer ${key}` },
        );
        expect(res.status).toBe(403);
      }
      expect(updated).toEqual([]);
      expect(rows.filter((r) => r.outcome === "success")).toEqual([]);
    }
  });

  it("is audited with before and after, never the caller key", async () => {
    const { root, rows } = setup();
    const res = await patch(
      root,
      { publicRepoFetch: true },
      { Authorization: `Bearer ${ADMIN}` },
    );
    expect(res.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "agent.update",
      targetId: AGENT_ID,
      actorName: "root",
      outcome: "success",
    });
    const detail = rows[0]?.detail as Row;
    expect(detail.changes).toEqual({
      publicRepoFetch: { before: null, after: true },
    });
    expect(detail.keys).toEqual(["publicRepoFetch"]);
    expect(JSON.stringify(rows)).not.toContain(ADMIN);
  });
});
