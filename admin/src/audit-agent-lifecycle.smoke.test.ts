/**
 * admin/src/audit-agent-lifecycle.smoke.test.ts
 * Agent lifecycle, template and repo audit events through the real admin API
 * and console apps behind the audit middleware and the real recorder over a
 * fake table. In-process, no DB.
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
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";
import { singleAccountTx } from "./test-support/single-account-tx.ts";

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
  reviewAuthorAllowlist: ["alice"],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  missingRequiredEnv: [],
  autoPostReviews: false,
  minConfidence: 50,
};

/** A service double whose every method resolves to undefined. */
const noop = (): unknown =>
  new Proxy(
    {},
    { get: (_t, p) => (p === "then" ? undefined : async () => {}) },
  );

type Row = Record<string, unknown>;

const detailOf = (row: Row | undefined): Row => (row?.detail ?? {}) as Row;

function makeRoot(
  opts: {
    syncSettings?: { key: string; action: string }[];
    syncRotated?: { kind: string; key: string }[];
  } = {},
): { root: Hono; rows: Row[]; calls: string[] } {
  const rows: Row[] = [];
  const calls: string[] = [];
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

  const patched = (over: Row) => ({ ...baseAgent, ...over });
  const agentService = {
    exists: async () => true,
    getDetail: async () => baseAgent,
    list: async () => [baseAgent],
    create: async (input: Row) => ({ ...baseAgent, name: input.name }),
    updateFields: async (_id: string, input: Row) => ({
      ...baseAgent,
      ...input,
    }),
    runTransaction: async <T>(fn: (tx: never) => Promise<T>) =>
      fn(singleAccountTx()),
    delete: async () => {},
    getSummary: async () => ({ ...baseAgent, selfHosted: true }),
    updateSelfHosted: async (_id: string, input: Row) =>
      patched({
        ...(input.repos ? { repos: input.repos } : {}),
        ...(input.autoPostReviews !== undefined
          ? { autoPostReviews: input.autoPostReviews }
          : {}),
        ...(input.minConfidence !== undefined
          ? { minConfidence: input.minConfidence }
          : {}),
      }),
  };
  const engine = {
    reconcile: async () => ({ ok: true }),
    setDetached: async (id: string, v: boolean) => {
      calls.push(`detach:${id}:${v}`);
    },
    reset: async () => ({ ok: true }),
  };
  root.route(
    "/",
    createAdminApp({
      agentService,
      agentTemplateReconcileService: engine,
      agentMemberService: {
        listByEmail: async () => [],
        listByAgentId: async () => [],
      },
      agentEnvService: noop(),
      agentToolService: noop(),
      agentPluginService: noop(),
      agentCronJobService: noop(),
      specialtyRegistry: {
        getType: () => ({ name: "coding", tools: [], requiredEnv: [] }),
        tryGetType: () => ({ name: "coding", tools: [], requiredEnv: [] }),
        listTypes: () => [{ name: "coding", displayName: "Coding" }],
      },
      provisioner: {
        canProvision: true,
        reconcile: async () => ({
          recreated: [],
          migrated: [],
          noOwner: [],
          dryRun: true,
          updated: [],
          orphans: [],
          failed: [],
        }),
      },
      sessionSecret: "s".repeat(32),
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    } as unknown as AdminDeps),
  );

  const ui = makeMockDeps();
  root.route(
    "/",
    createAdminUIApp({
      ...ui,
      agentsApi: async (path: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        return Response.json({ ok: true });
      },
      agentService: {
        ...ui.agentService,
        getDetail: async () => baseAgent,
        updateFields: async (_id: string, input: Row) => {
          return { ...baseAgent, ...input };
        },
      },
      ...(opts.syncSettings
        ? {
            templateReconcile: {
              sync: async (id: string) => {
                calls.push(`sync:${id}`);
                return {
                  settings: opts.syncSettings,
                  ...(opts.syncRotated ? { rotated: opts.syncRotated } : {}),
                };
              },
            },
          }
        : {}),
    } as never),
  );
  return { root, rows, calls };
}

let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

const api = (root: Hono, method: string, path: string, body?: unknown) =>
  root.request(path, {
    method,
    headers: {
      Authorization: "Bearer tok-admin",
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const form = (root: Hono, path: string, fields: Record<string, string> = {}) =>
  root.request(path, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Sec-Fetch-Mode": "navigate",
      Cookie: `admin_session=${cookie}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields).toString(),
  });

describe("agent lifecycle audit: API", () => {
  it("PATCH /agents/:id records before and after for allowlisted fields", async () => {
    const { root, rows } = makeRoot();
    const res = await api(root, "PATCH", `/agents/${AGENT_ID}`, {
      selfHosted: false,
      autoPostReviews: true,
      minConfidence: 80,
    });
    expect(res.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "agent.update",
      targetId: AGENT_ID,
      agentId: AGENT_ID,
      accountId: "acct-1",
      actorName: "root",
      outcome: "success",
    });
    const detail = rows[0]?.detail as Row;
    expect(detail.changes).toEqual({
      autoPostReviews: { before: false, after: true },
      minConfidence: { before: 50, after: 80 },
    });
    expect(detail.keys).toEqual([
      "selfHosted",
      "autoPostReviews",
      "minConfidence",
    ]);
  });

  it("POST and DELETE repos record the repo id and the count change", async () => {
    const { root, rows } = makeRoot();
    expect(
      (
        await api(root, "POST", `/agents/${AGENT_ID}/repos`, {
          repos: ["org/two"],
        })
      ).status,
    ).toBe(200);
    expect(rows[0]).toMatchObject({ action: "agent.repo.add" });
    expect(detailOf(rows[0]).ids).toEqual(["org/two"]);
    expect(detailOf(rows[0]).changes).toEqual({
      repoCount: { before: 1, after: 2 },
    });
    expect(
      (await api(root, "DELETE", `/agents/${AGENT_ID}/repos/org/one`)).status,
    ).toBe(200);
    expect(rows[1]).toMatchObject({ action: "agent.repo.remove" });
    expect(detailOf(rows[1]).ids).toEqual(["org/one"]);
  });

  it("template detach, reattach, reset and reconcile are audited", async () => {
    const { root, rows } = makeRoot();
    for (const a of ["detach", "reattach", "reset", "reconcile"]) {
      const res = await api(
        root,
        "POST",
        `/agents/${AGENT_ID}/template/${a}`,
        a === "reset" ? { kind: "tool", key: "Read" } : {},
      );
      expect(res.status).toBe(200);
    }
    expect(rows.map((r) => r.action)).toEqual([
      "agent.template.detach",
      "agent.template.reattach",
      "agent.template.reset",
      "agent.template.reconcile",
    ]);
    expect(rows[2]?.detail).toEqual({ keys: ["tool"], ids: ["Read"] });
    expect(rows.every((r) => r.agentId === AGENT_ID)).toBe(true);
  });

  it("POST /agents/:id/provision is audited with the target agent", async () => {
    const { root, rows } = makeRoot();
    const res = await api(root, "POST", `/agents/${AGENT_ID}/provision`);
    expect(res.status).toBe(200);
    expect(rows[0]).toMatchObject({
      action: "agent.provision",
      targetId: AGENT_ID,
      agentId: AGENT_ID,
    });
  });
});

describe("agent lifecycle audit: console", () => {
  it("settings records changed field names with before and after", async () => {
    const { root, rows } = makeRoot();
    const res = await form(root, `/admin/agents/${AGENT_ID}/settings`, {
      autoPostReviews: "true",
      minConfidence: "70",
    });
    expect(res.status).toBe(302);
    expect(rows[0]).toMatchObject({
      action: "agent.settings.update",
      actorKind: "session",
      agentId: AGENT_ID,
      outcome: "success",
    });
    expect(detailOf(rows[0]).changes).toEqual({
      autoPostReviews: { before: false, after: true },
      minConfidence: { before: 50, after: 70 },
    });
  });

  it("repo add records the repo and count; reviewer allowlist records counts only", async () => {
    const { root, rows } = makeRoot();
    await form(root, `/admin/agents/${AGENT_ID}/repos/add`, {
      repo: "org/two",
    });
    expect(rows[0]).toMatchObject({ action: "agent.repo.add" });
    expect(detailOf(rows[0]).ids).toEqual(["org/two"]);

    await form(root, `/admin/agents/${AGENT_ID}/review-author-allowlist/add`, {
      login: "bob",
    });
    expect(rows[1]).toMatchObject({ action: "agent.review-allowlist.add" });
    expect(JSON.stringify(rows[1]?.detail)).not.toContain("bob");
    expect(detailOf(rows[1]).changes).toEqual({
      reviewAuthorAllowlistCount: { before: 1, after: 2 },
    });
  });

  it("template detach, reattach and reset are audited", async () => {
    const { root, rows, calls } = makeRoot();
    await form(root, `/admin/agents/${AGENT_ID}/template/detach`);
    await form(root, `/admin/agents/${AGENT_ID}/template/reattach`);
    await form(root, `/admin/agents/${AGENT_ID}/template/reset`);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.template.detach",
      "agent.template.reattach",
      "agent.template.reset",
    ]);
    expect(calls).toHaveLength(3);
  });

  it("template sync audits only the settings it wrote (apply and adopt)", async () => {
    const { root, rows, calls } = makeRoot({
      syncSettings: [
        { key: "restrictSlackToMembers", action: "apply" },
        { key: "autoPostReviews", action: "leave" },
        { key: "minConfidence", action: "adopt" },
        { key: "reviewAuthorAllowlist", action: "unchanged" },
      ],
    });
    const res = await form(root, `/admin/agents/${AGENT_ID}/template/sync`);
    expect(res.status).toBe(302);
    expect(calls).toEqual([`sync:${AGENT_ID}`]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "agent.template.sync",
      agentId: AGENT_ID,
      outcome: "success",
    });
    expect(detailOf(rows[0]).keys).toEqual([
      "restrictSlackToMembers",
      "minConfidence",
    ]);
  });

  it("template sync audits rotated shared credentials by key, even with no settings written", async () => {
    const { root, rows, calls } = makeRoot({
      syncSettings: [{ key: "autoPostReviews", action: "leave" }],
      syncRotated: [{ kind: "credentialRoute", key: "widgets" }],
    });
    const res = await form(root, `/admin/agents/${AGENT_ID}/template/sync`);
    expect(res.status).toBe(302);
    expect(calls).toEqual([`sync:${AGENT_ID}`]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "agent.template.sync" });
    expect(detailOf(rows[0]).rotated).toEqual(["widgets"]);
  });

  it("template sync without a rotation records no rotated detail", async () => {
    const { root, rows } = makeRoot({
      syncSettings: [{ key: "restrictSlackToMembers", action: "apply" }],
    });
    await form(root, `/admin/agents/${AGENT_ID}/template/sync`);
    expect(detailOf(rows[0]).rotated).toBeUndefined();
  });

  it("create records the new agent as the target; delete records the agent", async () => {
    const { root, rows } = makeRoot();
    await form(root, "/admin/agents", {
      name: "Fresh",
      type: resolveDefaultSpecialtyName(),
    });
    const created = rows.find((r) => r.action === "agent.create");
    expect(created).toMatchObject({
      targetId: AGENT_ID,
      agentId: AGENT_ID,
      accountId: "acct-1",
    });
    await form(root, `/admin/agents/${AGENT_ID}/delete`);
    expect(rows.find((r) => r.action === "agent.delete")).toMatchObject({
      targetId: AGENT_ID,
      agentId: AGENT_ID,
    });
  });
});

describe("agent lifecycle audit: detail guard", () => {
  it("drops a non-allowlisted field from the recorded detail", async () => {
    const rows: Row[] = [];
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
    await recorder.record({
      actorKind: "admin",
      actorName: "root",
      action: "agent.update",
      targetType: "agent",
      outcome: "success",
      statusCode: 200,
      actorScope: "*",
      ip: "127.0.0.1",
      userAgent: "smoke/1",
      requestId: "req-1",
      detail: {
        changes: {
          autoPostReviews: { before: false, after: true },
          slackBotToken: { before: "xoxb-old", after: "xoxb-new" },
        },
      },
    } as never);
    const detail = rows[0]?.detail as Row;
    expect(detail.changes).toEqual({
      autoPostReviews: { before: false, after: true },
    });
    expect(detail.dropped).toEqual(["changes.slackBotToken"]);
    expect(JSON.stringify(detail)).not.toContain("xoxb");
  });
});

describe("agent lifecycle audit: remaining actions", () => {
  it("POST /agents/reconcile is audited with no agent target", async () => {
    const { root, rows } = makeRoot();
    const res = await api(root, "POST", "/agents/reconcile?dryRun=true");
    expect(res.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "agent.reconcile",
      actorName: "root",
      agentId: null,
      outcome: "success",
    });
  });

  it("API POST /agents records the new agent and no body secret", async () => {
    const { root, rows } = makeRoot();
    await api(root, "POST", "/agents", {
      name: "Fresh",
      specialty: "coding",
      anthropicApiKey: "sk-ant-secret-value",
    });
    expect(rows[0]).toMatchObject({
      action: "agent.create",
      actorName: "root",
      targetId: AGENT_ID,
      agentId: AGENT_ID,
      accountId: "acct-1",
    });
    expect(JSON.stringify(rows)).not.toContain("sk-ant-secret-value");
  });

  it("console connect-slack, app-token and connect-github never record a secret", async () => {
    const { root, rows } = makeRoot();
    const secrets = {
      xoxpToken: "xoxe.xoxp-secret-value",
      xappToken: "xapp-secret-value",
      ghPat: "ghp_secretvalue123",
    };
    await form(root, `/admin/agents/${AGENT_ID}/connect-slack`, {
      xoxpToken: secrets.xoxpToken,
    });
    await form(root, `/admin/agents/${AGENT_ID}/connect-slack/app-token`, {
      xappToken: secrets.xappToken,
    });
    await form(root, `/admin/agents/${AGENT_ID}/connect-github`, {
      ghAuthMode: "pat",
      ghPat: secrets.ghPat,
    });
    expect(rows.map((r) => r.action)).toEqual([
      "agent.slack.connect",
      "agent.slack.connect",
      "agent.github.connect",
    ]);
    for (const r of rows) {
      expect(r).toMatchObject({
        actorKind: "session",
        agentId: AGENT_ID,
        targetId: AGENT_ID,
      });
    }
    const dump = JSON.stringify(rows);
    for (const v of Object.values(secrets)) expect(dump).not.toContain(v);
  });

  it("review and patch allowlist delete record counts and no login", async () => {
    const { root, rows } = makeRoot();
    await form(
      root,
      `/admin/agents/${AGENT_ID}/review-author-allowlist/delete`,
      {
        login: "alice",
      },
    );
    await form(
      root,
      `/admin/agents/${AGENT_ID}/patch-author-allowlist/delete`,
      {
        login: "alice",
      },
    );
    expect(rows.map((r) => r.action)).toEqual([
      "agent.review-allowlist.delete",
      "agent.patch-allowlist.delete",
    ]);
    expect(detailOf(rows[0]).changes).toEqual({
      reviewAuthorAllowlistCount: { before: 1, after: 0 },
    });
    expect(JSON.stringify(rows)).not.toContain("alice");
  });

  it("console repos/remove-confirmed records the repo id and actor", async () => {
    const { root, rows } = makeRoot();
    await root.request(`/admin/agents/${AGENT_ID}/repos/remove-confirmed`, {
      method: "POST",
      headers: {
        "Sec-Fetch-Mode": "navigate",
        Cookie: `admin_session=${cookie}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ repo: "org/one" }),
    });
    expect(rows[0]).toMatchObject({
      action: "agent.repo.remove",
      actorKind: "session",
      agentId: AGENT_ID,
    });
    expect(detailOf(rows[0]).ids).toEqual(["org/one"]);
  });
});
