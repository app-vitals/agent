/**
 * Configure-access matrix (member, owner, admin) for the per-agent MCP server write routes, and
 * server-side authorizedBy. Fakes the services; real auth middleware.
 */
import { describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import type { CallerScope } from "./caller-scope.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const AGENT = "agent-1";
const sessionCookie = async (email: string) =>
  `admin_session=${await sign(
    {
      userId: `u-${email}`,
      email,
      isAdmin: false,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  )}`;

const SCOPES: Record<string, CallerScope> = {
  "owner@example.com": {
    kind: "scoped",
    accountId: "acc1",
    agentIds: [AGENT],
    role: "owner",
  },
  "member@example.com": {
    kind: "scoped",
    accountId: "acc1",
    agentIds: [AGENT],
    role: "member",
  },
  "nonmember@example.com": {
    kind: "scoped",
    accountId: "acc1",
    agentIds: [],
    role: "member",
  },
  "other-owner@example.com": {
    kind: "scoped",
    accountId: "acc2",
    agentIds: [],
    role: "owner",
  },
};

function build() {
  const calls: { op: string; authorizedBy: string | null; body?: unknown }[] =
    [];
  const view = {
    id: "s1",
    agentId: AGENT,
    name: "files",
    transport: "stdio",
    command: "mcp-files",
    args: [],
    url: null,
    toolAllowlist: [],
    enabled: true,
    credentialKeys: [],
    authorizedBy: "x",
    identityLabel: "docs-bot",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const app = createAdminApp({
    agentService: {
      getDetail: async () => ({ id: AGENT, accountId: "acc1" }),
    },
    agentTokenService: { validate: async () => null },
    agentMcpServerService: {
      list: async () => [view],
      create: async (_a: string, body: unknown, by: string | null) => {
        calls.push({ op: "create", authorizedBy: by, body });
        return view;
      },
      update: async (
        _a: string,
        _i: string,
        body: unknown,
        by: string | null,
      ) => {
        calls.push({ op: "update", authorizedBy: by, body });
        return view;
      },
      delete: async () => {
        calls.push({ op: "delete", authorizedBy: null });
        return true;
      },
    },
    sessionSecret: SECRET,
    adminApiKeys: parseAdminApiKeys(
      "root-key-name:tok-admin:*,bot:tok-agent:agent-1",
    ),
    agentMemberService: {
      exists: async () => false,
      listByEmail: async () => [],
    },
    callerScopeResolver: async (email: string): Promise<CallerScope> =>
      SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
  } as never);
  const req = (
    auth: { bearer?: string; email?: string },
    method: string,
    path: string,
    body?: unknown,
  ) =>
    (async () =>
      app.request(path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: {
          "Content-Type": "application/json",
          ...(auth.bearer ? { Authorization: `Bearer ${auth.bearer}` } : {}),
          ...(auth.email ? { Cookie: await sessionCookie(auth.email) } : {}),
        },
      }))();
  return { calls, req };
}

const create = { name: "files", transport: "stdio", command: "mcp-files" };
const base = `/agents/${AGENT}/mcp-servers`;

describe("MCP server write access", () => {
  const writers: [string, { bearer?: string; email?: string }][] = [
    ["platform admin key", { bearer: "tok-admin" }],
    ["account owner session", { email: "owner@example.com" }],
    ["member of the agent", { email: "member@example.com" }],
  ];
  for (const [label, auth] of writers) {
    it(`${label} can create, edit and delete`, async () => {
      const { req, calls } = build();
      expect((await req(auth, "POST", base, create)).status).toBe(201);
      expect(
        (await req(auth, "PATCH", `${base}/s1`, { enabled: false })).status,
      ).toBe(200);
      expect((await req(auth, "DELETE", `${base}/s1`)).status).toBe(204);
      expect(calls.map((c) => c.op)).toEqual(["create", "update", "delete"]);
    });
  }

  const deniedCallers: [string, { bearer?: string; email?: string }][] = [
    ["account member of a different agent", { email: "nonmember@example.com" }],
    ["owner of another account", { email: "other-owner@example.com" }],
    ["the agent's own key", { bearer: "tok-agent" }],
  ];
  for (const [label, auth] of deniedCallers) {
    it(`${label} gets 403 on every write and nothing is stored`, async () => {
      const { req, calls } = build();
      expect((await req(auth, "POST", base, create)).status).toBe(403);
      expect(
        (await req(auth, "PATCH", `${base}/s1`, { enabled: false })).status,
      ).toBe(403);
      expect((await req(auth, "DELETE", `${base}/s1`)).status).toBe(403);
      expect(calls).toEqual([]);
    });
  }

  it("builtin Slack writes follow the same configure rule", async () => {
    const builtin = {
      name: "slack",
      transport: "builtin",
      builtin: "slack",
      settings: { allowBroadcast: true },
    };
    for (const auth of [
      { bearer: "tok-admin" },
      { email: "owner@example.com" },
      { email: "member@example.com" },
    ]) {
      const { req, calls } = build();
      expect((await req(auth, "POST", base, builtin)).status).toBe(201);
      expect(
        (
          await req(auth, "PATCH", `${base}/s1`, {
            settings: { allowBroadcast: false },
          })
        ).status,
      ).toBe(200);
      expect(calls.map((c) => c.op)).toEqual(["create", "update"]);
      expect(calls[0]?.body).toMatchObject({ builtin: "slack" });
    }
    for (const auth of [
      { email: "nonmember@example.com" },
      { email: "other-owner@example.com" },
      { bearer: "tok-agent" },
    ]) {
      const { req, calls } = build();
      expect((await req(auth, "POST", base, builtin)).status).toBe(403);
      expect(
        (await req(auth, "PATCH", `${base}/s1`, { settings: {} })).status,
      ).toBe(403);
      expect(calls).toEqual([]);
    }
  });

  it("an account member can still read", async () => {
    const { req } = build();
    const res = await req({ email: "member@example.com" }, "GET", base);
    expect(res.status).toBe(200);
  });
});

describe("authorizedBy", () => {
  it("is the session email, ignoring a client-supplied value", async () => {
    const { req, calls } = build();
    await req({ email: "owner@example.com" }, "POST", base, {
      ...create,
      authorizedBy: "spoof@example.com",
      identityLabel: "docs-bot",
    });
    expect(calls[0]?.authorizedBy).toBe("owner@example.com");
    expect(calls[0]?.body).not.toHaveProperty("authorizedBy");
    expect(calls[0]?.body).toHaveProperty("identityLabel", "docs-bot");
  });

  it("is the admin key name for a bearer admin", async () => {
    const { req, calls } = build();
    await req({ bearer: "tok-admin" }, "POST", base, create);
    expect(calls[0]?.authorizedBy).toBe("root-key-name");
  });
});
