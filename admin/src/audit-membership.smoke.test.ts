/**
 * admin/src/audit-membership.smoke.test.ts
 * Agent member and account membership audit events through the real route
 * modules behind the audit middleware and the real recorder over a fake
 * table. In-process, no DB.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { Hono, type MiddlewareHandler } from "hono";
import {
  AccountMemberNotFoundError,
  LastOwnerError,
} from "./account-members.ts";
import { createAccountsApp } from "./accounts-api.ts";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { type AdminUIEnv, createAdminUIApp } from "./admin-ui.ts";
import { registerAccountRoutes } from "./admin-ui-account.ts";
import { registerAdminAccountsRoutes } from "./admin-ui-accounts.ts";
import { parseAdminApiKeys } from "./agents-api.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";

type Row = Record<string, unknown>;
const detailOf = (row: Row | undefined): Row => (row?.detail ?? {}) as Row;

const d = new Date("2026-01-01T00:00:00Z");
const SECRET = "membership-audit-secret-32-bytes!";

function makeRecorder(rows: Row[]): AuditRecorder {
  return new AuditRecorder({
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
}

function makeRoot(rows: Row[]): Hono {
  const root = new Hono();
  root.use("*", auditContextMiddleware({ env: {} }));
  root.use(
    "*",
    auditMiddleware({
      recorder: makeRecorder(rows),
      actions: AUDIT_ACTIONS,
      resolveAgentAccountId: async () => "acct-1",
    }),
  );
  return root;
}

// ─── Account console (/admin/account) ────────────────────────────────────────

function ownerConsole() {
  const rows: Row[] = [];
  const account: Record<string, unknown> = {
    id: "a1",
    name: "Acme",
    status: "active",
    maxAgents: 2,
    plan: null,
    trialExpiresAt: null,
    createdAt: d,
    updatedAt: d,
  };
  let members = [
    { id: "m0", accountId: "a1", email: "owner@x.com", role: "owner" },
    { id: "m1", accountId: "a1", email: "member@x.com", role: "member" },
  ];
  const app = new Hono<AdminUIEnv>();
  registerAccountRoutes(app, {
    requireAuth: (async (c, next) => {
      c.set("userEmail", c.req.header("x-test-user-email") ?? "owner@x.com");
      c.set("isAdmin", c.req.header("x-test-admin") === "1");
      await next();
    }) as MiddlewareHandler<AdminUIEnv>,
    html: (content: string, o?: { status?: number }) =>
      new Response(content, { status: o?.status ?? 200 }),
    accounts: {
      getByMemberEmail: async (email: string) =>
        members.some((m) => m.email === email.toLowerCase())
          ? (account as never)
          : null,
      update: async (_id: string, data: Record<string, unknown>) => {
        Object.assign(account, data);
        return account as never;
      },
      countAgents: async () => 1,
    },
    members: {
      listByAccount: async () => members as never,
      getByEmail: async (email: string) =>
        (members.find((m) => m.email === email) ?? null) as never,
      remove: async (_a: string, email: string) => {
        const m = members.find((x) => x.email === email);
        if (!m) throw new AccountMemberNotFoundError("a1", email);
        if (m.role === "owner") throw new LastOwnerError("a1");
        members = members.filter((x) => x !== m);
      },
      promote: async (_a: string, email: string) => {
        const m = members.find((x) => x.email === email);
        if (!m) throw new AccountMemberNotFoundError("a1", email);
        m.role = "owner";
        return m as never;
      },
      demote: async (_a: string, email: string) => {
        const m = members.find((x) => x.email === email);
        if (!m) throw new AccountMemberNotFoundError("a1", email);
        m.role = "member";
        return m as never;
      },
    },
    invites: {
      create: async () => ({}) as never,
      listPending: async () => [] as never,
      revoke: async () => {},
    },
  } as never);
  const root = makeRoot(rows);
  root.route("/", app as never);
  return { root, rows, members: () => members, account };
}

const formPost = (
  root: Hono,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) =>
  root.request(path, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });

describe("account membership audit: owner console", () => {
  it("invite and revoke record the invitee email and the account", async () => {
    const { root, rows } = ownerConsole();
    expect(
      (await formPost(root, "/admin/account/invite", { email: "new@x.com" }))
        .status,
    ).toBe(302);
    expect(
      (
        await formPost(root, "/admin/account/invites/revoke", {
          email: "new@x.com",
        })
      ).status,
    ).toBe(302);
    expect(rows.map((r) => r.action)).toEqual([
      "account.invite.create",
      "account.invite.revoke",
    ]);
    expect(rows[0]).toMatchObject({
      accountId: "a1",
      actorKind: expect.any(String),
      outcome: "success",
    });
    expect(detailOf(rows[0]).member).toBe("new@x.com");
    expect(detailOf(rows[1]).member).toBe("new@x.com");
  });

  it("promote and demote record role before and after", async () => {
    const { root, rows } = ownerConsole();
    await formPost(root, "/admin/account/members/promote", {
      email: "member@x.com",
    });
    await formPost(root, "/admin/account/members/demote", {
      email: "member@x.com",
    });
    expect(rows.map((r) => r.action)).toEqual([
      "account.member.promote",
      "account.member.demote",
    ]);
    expect(rows[0]).toMatchObject({
      accountId: "a1",
      targetId: "member@x.com",
    });
    expect(detailOf(rows[0])).toMatchObject({
      member: "member@x.com",
      changes: { role: { before: "member", after: "owner" } },
    });
    expect(detailOf(rows[1]).changes).toEqual({
      role: { before: "owner", after: "member" },
    });
  });

  it("remove records the role the member held", async () => {
    const { root, rows } = ownerConsole();
    await formPost(root, "/admin/account/members/remove", {
      email: "member@x.com",
    });
    expect(rows[0]).toMatchObject({
      action: "account.member.remove",
      accountId: "a1",
    });
    expect(detailOf(rows[0])).toMatchObject({
      member: "member@x.com",
      changes: { role: { before: "member", after: null } },
    });
  });

  it("rename records the name before and after", async () => {
    const { root, rows } = ownerConsole();
    await formPost(root, "/admin/account/rename", { name: "Acme 2" });
    expect(rows[0]).toMatchObject({
      action: "account.update",
      accountId: "a1",
    });
    expect(detailOf(rows[0]).changes).toEqual({
      name: { before: "Acme", after: "Acme 2" },
    });
  });

  it("a platform admin who is not an owner is denied and the event is recorded as denied", async () => {
    const { root, rows } = ownerConsole();
    const res = await formPost(
      root,
      "/admin/account/members/remove",
      { email: "owner@x.com" },
      { "x-test-user-email": "member@x.com", "x-test-admin": "1" },
    );
    expect(res.status).toBe(403);
    expect(rows[0]).toMatchObject({
      action: "account.member.remove",
      outcome: "denied",
      accountId: "a1",
    });
    expect(detailOf(rows[0]).changes).toBeUndefined();
  });
});

describe("account membership audit: denied on every owner-console route", () => {
  const cases: Array<[string, string, Record<string, string>]> = [
    ["invite", "account.invite.create", { email: "new@x.com" }],
    ["invites/revoke", "account.invite.revoke", { email: "new@x.com" }],
    ["members/remove", "account.member.remove", { email: "member@x.com" }],
    ["members/promote", "account.member.promote", { email: "member@x.com" }],
    ["members/demote", "account.member.demote", { email: "owner@x.com" }],
    ["rename", "account.update", { name: "Hijacked" }],
  ];
  for (const [path, action, fields] of cases) {
    it(`/admin/account/${path} is denied for a non-owner and changes nothing`, async () => {
      const { root, rows, members, account } = ownerConsole();
      const res = await formPost(root, `/admin/account/${path}`, fields, {
        "x-test-user-email": "member@x.com",
        "x-test-admin": "1",
      });
      expect(res.status).toBe(403);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action,
        outcome: "denied",
        statusCode: 403,
        accountId: "a1",
      });
      expect(detailOf(rows[0]).changes).toBeUndefined();
      expect(members().map((m) => [m.email, m.role])).toEqual([
        ["owner@x.com", "owner"],
        ["member@x.com", "member"],
      ]);
      expect(account.name).toBe("Acme");
    });
  }
});

// ─── Platform admin console (/admin/accounts/:id) ────────────────────────────

function adminConsole() {
  const rows: Row[] = [];
  const account: Record<string, unknown> = {
    id: "a1",
    name: "Acme",
    status: "active",
    maxAgents: 2,
    plan: null,
    trialExpiresAt: null,
    createdAt: d,
    updatedAt: d,
  };
  let members = [
    { id: "m1", accountId: "a1", email: "owner@x.com", role: "owner" },
    { id: "m2", accountId: "a1", email: "member@x.com", role: "member" },
  ];
  const agentAccounts: Record<string, string | null> = { g1: "a1", free: null };
  const withCounts = () =>
    ({ ...account, agentCount: 1, memberCount: members.length }) as never;
  const app = new Hono<AdminUIEnv>();
  registerAdminAccountsRoutes(app, {
    requireAuth: (async (c, next) => {
      c.set("userEmail", "admin@x.com");
      c.set("isAdmin", c.req.header("x-test-admin") === "1");
      await next();
    }) as MiddlewareHandler<AdminUIEnv>,
    html: (content: string, o?: { status?: number }) =>
      new Response(content, { status: o?.status ?? 200 }),
    accounts: {
      listWithCounts: async () => [withCounts()],
      getWithCounts: async (id: string) => (id === "a1" ? withCounts() : null),
      listAgents: async () => [],
    },
    lifecycle: {
      update: async (_id: string, data: Record<string, unknown>) => {
        Object.assign(account, data);
        return account as never;
      },
    },
    members: {
      listByAccount: async () => members,
      getByEmail: async (email: string) =>
        members.find((m) => m.email === email) ?? null,
      add: async (_id: string, email: string, role = "member") => {
        const m = { id: "m9", accountId: "a1", email, role };
        members.push(m);
        return m as never;
      },
      remove: async (_id: string, email: string) => {
        const m = members.find((x) => x.email === email);
        if (!m) throw new AccountMemberNotFoundError("a1", email);
        members = members.filter((x) => x !== m);
      },
      promote: async (_id: string, email: string) => {
        const m = members.find((x) => x.email === email);
        if (!m) throw new AccountMemberNotFoundError("a1", email);
        m.role = "owner";
        return m as never;
      },
      demote: async (_id: string, email: string) => {
        const m = members.find((x) => x.email === email);
        if (!m) throw new AccountMemberNotFoundError("a1", email);
        m.role = "member";
        return m as never;
      },
    },
    invites: { listPending: async () => [] },
    agents: {
      getDetail: async (id: string) =>
        id in agentAccounts
          ? ({ id, accountId: agentAccounts[id] } as never)
          : null,
      updateFields: async (
        id: string,
        input: { accountId?: string | null },
      ) => {
        agentAccounts[id] = input.accountId ?? null;
        return { id, accountId: agentAccounts[id] } as never;
      },
    },
    provisioner: {
      reconcile: async () => ({
        recreated: [],
        migrated: [],
        noOwner: [],
        dryRun: false,
        orphans: [],
        failed: [],
        updated: [],
      }),
    },
  } as never);
  const root = makeRoot(rows);
  root.route("/", app as never);
  return { root, rows, members: () => members, account, agentAccounts };
}

const ADMIN = { "x-test-admin": "1" };

describe("account membership audit: platform admin console", () => {
  it("member add records the email and the role granted", async () => {
    const { root, rows } = adminConsole();
    const res = await formPost(
      root,
      "/admin/accounts/a1/members/add",
      { email: "new@x.com", role: "owner" },
      ADMIN,
    );
    expect(res.status).toBe(302);
    expect(rows[0]).toMatchObject({
      action: "account.member.add",
      accountId: "a1",
      targetId: "new@x.com",
      outcome: "success",
    });
    expect(detailOf(rows[0])).toMatchObject({
      member: "new@x.com",
      changes: { role: { before: null, after: "owner" } },
    });
  });

  it("member remove, promote and demote record roles before and after", async () => {
    const { root, rows } = adminConsole();
    await formPost(
      root,
      "/admin/accounts/a1/members/promote",
      { email: "member@x.com" },
      ADMIN,
    );
    await formPost(
      root,
      "/admin/accounts/a1/members/demote",
      { email: "member@x.com" },
      ADMIN,
    );
    await formPost(
      root,
      "/admin/accounts/a1/members/remove",
      { email: "member@x.com" },
      ADMIN,
    );
    expect(rows.map((r) => r.action)).toEqual([
      "account.member.promote",
      "account.member.demote",
      "account.member.remove",
    ]);
    expect(detailOf(rows[0]).changes).toEqual({
      role: { before: "member", after: "owner" },
    });
    expect(detailOf(rows[1]).changes).toEqual({
      role: { before: "owner", after: "member" },
    });
    expect(detailOf(rows[2]).changes).toEqual({
      role: { before: "member", after: null },
    });
    expect(rows.every((r) => r.accountId === "a1")).toBe(true);
  });

  it("update, suspend and reactivate record the account changes", async () => {
    const { root, rows } = adminConsole();
    await formPost(
      root,
      "/admin/accounts/a1/update",
      { name: "Acme 2", maxAgents: "5" },
      ADMIN,
    );
    await formPost(root, "/admin/accounts/a1/suspend", {}, ADMIN);
    await formPost(root, "/admin/accounts/a1/reactivate", {}, ADMIN);
    expect(rows.map((r) => r.action)).toEqual([
      "account.update",
      "account.suspend",
      "account.reactivate",
    ]);
    expect(detailOf(rows[0]).changes).toMatchObject({
      name: { before: "Acme", after: "Acme 2" },
      maxAgents: { before: 2, after: 5 },
    });
    expect(detailOf(rows[1]).changes).toEqual({
      status: { before: "active", after: "suspended" },
    });
    expect(detailOf(rows[2]).changes).toEqual({
      status: { before: "suspended", after: "active" },
    });
  });

  it("agent assign and unassign record the agent id", async () => {
    const { root, rows } = adminConsole();
    await formPost(
      root,
      "/admin/accounts/a1/agents/assign",
      { agentId: "free" },
      ADMIN,
    );
    await formPost(
      root,
      "/admin/accounts/a1/agents/unassign",
      { agentId: "free" },
      ADMIN,
    );
    expect(rows.map((r) => r.action)).toEqual([
      "account.agent.assign",
      "account.agent.unassign",
    ]);
    expect(detailOf(rows[0]).ids).toEqual(["free"]);
    expect(rows[0]).toMatchObject({ accountId: "a1" });
  });

  it("a non-admin is denied and the denial is recorded", async () => {
    const { root, rows } = adminConsole();
    const res = await formPost(root, "/admin/accounts/a1/members/remove", {
      email: "owner@x.com",
    });
    expect(res.status).toBe(403);
    expect(rows[0]).toMatchObject({
      action: "account.member.remove",
      outcome: "denied",
      accountId: "a1",
    });
    expect(detailOf(rows[0]).changes).toBeUndefined();
  });
});

describe("account membership audit: denied on every platform-admin route", () => {
  const cases: Array<[string, string, Record<string, string>]> = [
    ["update", "account.update", { name: "Hijacked", maxAgents: "9" }],
    ["suspend", "account.suspend", {}],
    ["reactivate", "account.reactivate", {}],
    ["agents/assign", "account.agent.assign", { agentId: "free" }],
    ["agents/unassign", "account.agent.unassign", { agentId: "g1" }],
    [
      "members/add",
      "account.member.add",
      { email: "new@x.com", role: "owner" },
    ],
    ["members/remove", "account.member.remove", { email: "member@x.com" }],
    ["members/promote", "account.member.promote", { email: "member@x.com" }],
    ["members/demote", "account.member.demote", { email: "owner@x.com" }],
  ];
  for (const [path, action, fields] of cases) {
    it(`/admin/accounts/a1/${path} is denied for a non-admin and changes nothing`, async () => {
      const { root, rows, members, account, agentAccounts } = adminConsole();
      const res = await formPost(root, `/admin/accounts/a1/${path}`, fields);
      expect(res.status).toBe(403);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action,
        outcome: "denied",
        statusCode: 403,
        accountId: "a1",
      });
      expect(detailOf(rows[0]).changes).toBeUndefined();
      expect(members().map((m) => [m.email, m.role])).toEqual([
        ["owner@x.com", "owner"],
        ["member@x.com", "member"],
      ]);
      expect(account.name).toBe("Acme");
      expect(account.status).toBe("active");
      expect(agentAccounts).toEqual({ g1: "a1", free: null });
    });
  }
});

// ─── Accounts API ────────────────────────────────────────────────────────────

function accountsApi() {
  const rows: Row[] = [];
  const store = new Map<string, Record<string, unknown>>([
    [
      "acc1",
      {
        id: "acc1",
        name: "Acme",
        status: "active",
        maxAgents: 0,
        plan: null,
        trialExpiresAt: null,
        trialExpiryWarnedAt: null,
        createdAt: d,
        updatedAt: d,
        agentCount: 0,
        memberCount: 1,
      },
    ],
  ]);
  const app = createAccountsApp({
    selfServe: { enabled: true, defaultMaxAgents: 0, contactEmail: "c@x.com" },
    sessionSecret: SECRET,
    adminApiKeys: parseAdminApiKeys(
      "admin:admin-key:*,scoped:scoped-key:agent-1",
    ),
    agentTokenService: { validate: async () => null } as never,
    accountService: {
      listWithCounts: async () => [...store.values()],
      getWithCounts: async (id: string) => store.get(id) ?? null,
      create: async (name: string, ownerEmail: string) => {
        const a = {
          ...store.get("acc1"),
          id: "new1",
          name,
          ownerEmail,
          memberCount: 1,
        };
        store.set("new1", a);
        return a;
      },
    } as never,
    accountLifecycle: {
      update: async (id: string, data: Record<string, unknown>) => {
        Object.assign(store.get(id) ?? {}, data);
        return store.get(id);
      },
    } as never,
  } as never);
  const root = makeRoot(rows);
  root.route("/", app as never);
  return { root, rows };
}

const apiReq = (
  root: Hono,
  method: string,
  path: string,
  key: string,
  body: unknown,
) =>
  root.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

describe("account membership audit: accounts API", () => {
  it("POST /accounts records the created account id and the owner", async () => {
    const { root, rows } = accountsApi();
    const res = await apiReq(root, "POST", "/accounts", "admin-key", {
      name: "Newco",
      ownerEmail: "boss@x.com",
      maxAgents: 3,
    });
    expect(res.status).toBe(201);
    expect(rows[0]).toMatchObject({
      action: "account.create",
      targetId: "new1",
      accountId: "new1",
      actorName: "admin",
      outcome: "success",
    });
    expect(detailOf(rows[0])).toMatchObject({
      member: "boss@x.com",
      changes: { name: { before: null, after: "Newco" } },
    });
  });

  it("PATCH /accounts/:id records the changed fields before and after", async () => {
    const { root, rows } = accountsApi();
    const res = await apiReq(root, "PATCH", "/accounts/acc1", "admin-key", {
      name: "Acme 2",
      maxAgents: 4,
    });
    expect(res.status).toBe(200);
    expect(rows[0]).toMatchObject({
      action: "account.update",
      accountId: "acc1",
      targetId: "acc1",
    });
    expect(detailOf(rows[0]).changes).toEqual({
      name: { before: "Acme", after: "Acme 2" },
      maxAgents: { before: 0, after: 4 },
    });
  });

  it("a non-admin key is denied on create and update", async () => {
    const { root, rows } = accountsApi();
    expect(
      (
        await apiReq(root, "POST", "/accounts", "scoped-key", {
          name: "X",
          ownerEmail: "x@x.com",
          maxAgents: 1,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiReq(root, "PATCH", "/accounts/acc1", "scoped-key", {
          name: "Y",
        })
      ).status,
    ).toBe(403);
    expect(rows.map((r) => [r.action, r.outcome])).toEqual([
      ["account.create", "denied"],
      ["account.update", "denied"],
    ]);
  });
});

// ─── Agent members (console) ─────────────────────────────────────────────────

describe("agent member audit: console", () => {
  let adminCookie: string;
  let memberCookie: string;
  beforeAll(async () => {
    adminCookie = await makeSessionCookie();
    memberCookie = await makeSessionCookie(
      undefined,
      "sub-member",
      "member@example.com",
      false,
    );
  });

  function build() {
    const rows: Row[] = [];
    const root = makeRoot(rows);
    root.route("/", createAdminUIApp(makeMockDeps()));
    return { root, rows };
  }
  const post = (
    root: Hono,
    path: string,
    fields: Record<string, string>,
    cookie: string,
  ) =>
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

  it("add records the member email, the agent and the account", async () => {
    const { root, rows } = build();
    const res = await post(
      root,
      `/admin/agents/${AGENT_ID}/members`,
      { email: "New@Example.com" },
      adminCookie,
    );
    expect(res.status).toBe(302);
    expect(rows[0]).toMatchObject({
      action: "agent.member.add",
      agentId: AGENT_ID,
      accountId: "acct-1",
      outcome: "success",
    });
    expect(detailOf(rows[0]).member).toBe("new@example.com");
  });

  it("remove records the membership id", async () => {
    const { root, rows } = build();
    await post(
      root,
      `/admin/agents/${AGENT_ID}/members/delete`,
      { memberId: "m1" },
      adminCookie,
    );
    expect(rows[0]).toMatchObject({
      action: "agent.member.remove",
      agentId: AGENT_ID,
      targetId: "m1",
    });
    expect(detailOf(rows[0]).member).toBe("m1");
  });

  it("a non-admin member is denied on add and remove", async () => {
    const { root, rows } = build();
    expect(
      (
        await post(
          root,
          `/admin/agents/${AGENT_ID}/members`,
          { email: "x@example.com" },
          memberCookie,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          root,
          `/admin/agents/${AGENT_ID}/members/delete`,
          { memberId: "m1" },
          memberCookie,
        )
      ).status,
    ).toBe(403);
    expect(rows.map((r) => [r.action, r.outcome])).toEqual([
      ["agent.member.add", "denied"],
      ["agent.member.remove", "denied"],
    ]);
  });
});
