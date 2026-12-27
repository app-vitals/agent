/**
 * MCP OAuth connect routes: configure access (member, owner, admin) on every route, response
 * shapes, 503 without the service, and no code or token in any response.
 * Fakes the connect service; real auth middleware.
 */
import { describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import type { CallerScope } from "./caller-scope.ts";
import { ApiError } from "./errors.ts";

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

interface Call {
  op: string;
  args: unknown[];
}

function build(opts: { withService?: boolean; failCallback?: boolean } = {}) {
  const calls: Call[] = [];
  const service = {
    probe: async (...args: unknown[]) => {
      calls.push({ op: "probe", args });
      return {
        authType: "oauth" as const,
        issuer: "https://auth.example.test",
        scopes: ["files:read"],
        supportsAutoRegistration: false,
      };
    },
    start: async (...args: unknown[]) => {
      calls.push({ op: "start", args });
      return {
        authorizationUrl: "https://auth.example.test/authorize?state=s1",
        expiresAt: new Date("2026-06-01T00:10:00Z"),
      };
    },
    callback: async (...args: unknown[]) => {
      calls.push({ op: "callback", args });
      if (opts.failCallback)
        throw new ApiError(400, "state is missing or invalid");
      return {
        serverId: "s1",
        status: "connected" as const,
        scopes: ["files:read"],
        expiresAt: null,
      };
    },
    disconnect: async (...args: unknown[]) => {
      calls.push({ op: "disconnect", args });
      return { disconnected: true as const, revoked: false, revokeError: "x" };
    },
  };
  const app = createAdminApp({
    agentService: {
      getDetail: async () => ({ id: AGENT, accountId: "acc1" }),
    },
    agentTokenService: { validate: async () => null },
    ...(opts.withService === false ? {} : { mcpOAuthConnectService: service }),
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
  const req = async (
    auth: { bearer?: string; email?: string },
    method: string,
    path: string,
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        ...(auth.bearer ? { Authorization: `Bearer ${auth.bearer}` } : {}),
        ...(auth.email ? { Cookie: await sessionCookie(auth.email) } : {}),
      },
    });
  return { calls, req };
}

const servers = `/agents/${AGENT}/mcp-servers/s1/oauth`;
const routes: [string, string, string, unknown?][] = [
  [
    "probe",
    "POST",
    `/agents/${AGENT}/mcp-oauth/probe`,
    { url: "https://m.example.test/mcp" },
  ],
  ["start", "POST", `${servers}/start`, { clientId: "cid" }],
  ["callback", "GET", `${servers}/callback?state=s1&code=c1`],
  ["disconnect", "DELETE", servers],
];

describe("MCP OAuth connect routes: access", () => {
  const allowed: [string, { bearer?: string; email?: string }][] = [
    ["platform admin key", { bearer: "tok-admin" }],
    ["account owner session", { email: "owner@example.com" }],
    ["member of the agent", { email: "member@example.com" }],
  ];
  for (const [label, auth] of allowed) {
    it(`${label} can call every route`, async () => {
      const { req, calls } = build();
      for (const [, method, path, body] of routes) {
        expect((await req(auth, method, path, body)).status).toBe(200);
      }
      expect(calls.map((c) => c.op)).toEqual([
        "probe",
        "start",
        "callback",
        "disconnect",
      ]);
    });
  }

  const denied: [string, { bearer?: string; email?: string }][] = [
    ["account member of a different agent", { email: "nonmember@example.com" }],
    ["owner of another account", { email: "other-owner@example.com" }],
    ["the agent's own key", { bearer: "tok-agent" }],
  ];
  for (const [label, auth] of denied) {
    it(`${label} gets 403 on every route and the service is never called`, async () => {
      const { req, calls } = build();
      for (const [name, method, path, body] of routes) {
        const res = await req(auth, method, path, body);
        expect([name, res.status]).toEqual([name, 403]);
      }
      expect(calls).toEqual([]);
    });
  }

  it("rejects unauthenticated requests", async () => {
    const { req } = build();
    for (const [, method, path, body] of routes) {
      expect([401, 403]).toContain((await req({}, method, path, body)).status);
    }
  });

  it("answers 503 when the service is not configured", async () => {
    const { req } = build({ withService: false });
    for (const [, method, path, body] of routes) {
      expect(
        (await req({ bearer: "tok-admin" }, method, path, body)).status,
      ).toBe(503);
    }
  });
});

describe("MCP OAuth connect routes: behaviour", () => {
  it("probe passes the url and returns the result", async () => {
    const { req, calls } = build();
    const res = await req(
      { bearer: "tok-admin" },
      "POST",
      routes[0]?.[2] as string,
      {
        url: "https://m.example.test/mcp",
      },
    );
    expect(await res.json()).toEqual({
      authType: "oauth",
      issuer: "https://auth.example.test",
      scopes: ["files:read"],
      supportsAutoRegistration: false,
    });
    expect(calls[0]?.args).toEqual(["https://m.example.test/mcp"]);
  });

  it("start sets createdBy from the caller, never the body", async () => {
    const { req, calls } = build();
    const res = await req(
      { email: "owner@example.com" },
      "POST",
      `${servers}/start`,
      {
        clientId: "cid",
        clientSecret: "sec",
        createdBy: "spoof@example.com",
      },
    );
    expect(await res.json()).toEqual({
      authorizationUrl: "https://auth.example.test/authorize?state=s1",
      expiresAt: "2026-06-01T00:10:00.000Z",
    });
    expect(calls[0]?.args).toEqual([
      AGENT,
      "s1",
      { clientId: "cid", clientSecret: "sec", createdBy: "owner@example.com" },
    ]);
  });

  it("callback passes the caller's identity to the service", async () => {
    const { req, calls } = build();
    await req(
      { email: "owner@example.com" },
      "GET",
      `${servers}/callback?state=s1&code=c1`,
    );
    expect(calls[0]?.args[3]).toEqual({
      email: "owner@example.com",
      isAdmin: false,
    });
  });

  it("a non-user caller starts with no createdBy", async () => {
    const { req, calls } = build();
    await req({ bearer: "tok-admin" }, "POST", `${servers}/start`, {});
    expect(calls[0]?.args[2]).toMatchObject({ createdBy: null });
  });

  it("callback never echoes the code, state or a token", async () => {
    const { req, calls } = build();
    const res = await req(
      { bearer: "tok-admin" },
      "GET",
      `${servers}/callback?state=state-secret&code=code-secret&iss=https%3A%2F%2Fauth.example.test`,
    );
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("code-secret");
    expect(text).not.toContain("state-secret");
    expect(res.headers.get("location")).toBeNull();
    const params = calls[0]?.args[2] as URLSearchParams;
    expect(params.get("code")).toBe("code-secret");
    expect(JSON.parse(text)).toEqual({
      serverId: "s1",
      status: "connected",
      scopes: ["files:read"],
      expiresAt: null,
    });
  });

  it("callback errors carry the safe message and no code", async () => {
    const { req } = build({ failCallback: true });
    const res = await req(
      { bearer: "tok-admin" },
      "GET",
      `${servers}/callback?state=x&code=code-secret`,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("code-secret");
  });

  it("disconnect reports a revoke failure", async () => {
    const { req } = build();
    const res = await req({ bearer: "tok-admin" }, "DELETE", servers);
    expect(await res.json()).toEqual({
      disconnected: true,
      revoked: false,
      revokeError: "x",
    });
  });
});
