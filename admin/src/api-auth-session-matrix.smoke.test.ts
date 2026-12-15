/**
 * Session-middleware allow/deny matrix for agent routes: member of the agent,
 * non-member, account owner, other-account owner and platform admin, over
 * representative settings, delete and create routes. Real auth middleware.
 */
import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { type AdminAuthEnv, createAdminAuthMiddleware } from "./api-auth.ts";
import type { CallerScope } from "./caller-scope.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const AGENT = "agent-1";
const base = `/agents/${AGENT}`;

const SCOPES: Record<string, CallerScope> = {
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
  "owner@example.com": {
    kind: "scoped",
    accountId: "acc1",
    agentIds: [AGENT],
    role: "owner",
  },
  "other-owner@example.com": {
    kind: "scoped",
    accountId: "acc2",
    agentIds: [],
    role: "owner",
  },
};

const cookie = async (email: string, isAdmin: boolean) =>
  `admin_session=${await sign(
    {
      userId: `u-${email}`,
      email,
      isAdmin,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  )}`;

const app = new Hono<AdminAuthEnv>();
app.use(
  "*",
  createAdminAuthMiddleware({
    sessionSecret: SECRET,
    agentTokenService: { validate: async () => null },
    callerScopeResolver: async (email: string) =>
      SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
    getAgentAccountId: async () => "acc1",
  }),
);
app.all("*", (c) => c.json({ ok: true }));

const status = async (
  email: string,
  isAdmin: boolean,
  method: string,
  path: string,
) =>
  (
    await app.request(path, {
      method,
      headers: { Cookie: await cookie(email, isAdmin) },
    })
  ).status;

const settingsRoutes: [string, string][] = [
  ["PATCH", base],
  ["PUT", `${base}/env`],
  ["PUT", `${base}/tools`],
  ["POST", `${base}/plugins`],
  ["POST", `${base}/marketplaces`],
  ["POST", `${base}/crons`],
  ["POST", `${base}/repos`],
  ["POST", `${base}/members`],
  ["POST", `${base}/tokens`],
  ["POST", `${base}/mcp-servers`],
];
const OTHER = "/agents/agent-2";

describe("session middleware allow/deny matrix", () => {
  const allowed: [string, string, boolean][] = [
    ["member of the agent", "member@example.com", false],
    ["account owner", "owner@example.com", false],
    ["platform admin", "member@example.com", true],
  ];
  for (const [label, email, isAdmin] of allowed) {
    it(`${label} reaches every settings route`, async () => {
      for (const [method, path] of settingsRoutes) {
        expect([
          method,
          path,
          await status(email, isAdmin, method, path),
        ]).toEqual([method, path, 200]);
      }
    });
  }

  const denied: [string, string][] = [
    ["non-member of the agent", "nonmember@example.com"],
    ["owner of another account", "other-owner@example.com"],
  ];
  for (const [label, email] of denied) {
    it(`${label} gets 403 on every settings route`, async () => {
      for (const [method, path] of settingsRoutes) {
        expect([
          method,
          path,
          await status(email, false, method, path),
        ]).toEqual([method, path, 403]);
      }
    });
  }

  it("a member of agent A gets 403 on agent B's settings routes", async () => {
    for (const [method] of settingsRoutes) {
      expect(await status("member@example.com", false, method, OTHER)).toBe(
        403,
      );
    }
  });

  it("DELETE /agents/{id}: owner and admin pass, member and others get 403", async () => {
    expect(await status("owner@example.com", false, "DELETE", base)).toBe(200);
    expect(await status("member@example.com", true, "DELETE", base)).toBe(200);
    for (const email of [
      "member@example.com",
      "nonmember@example.com",
      "other-owner@example.com",
    ]) {
      expect(await status(email, false, "DELETE", base)).toBe(403);
    }
  });

  it("DELETE on a nested route is configuration, not administration", async () => {
    expect(
      await status("member@example.com", false, "DELETE", `${base}/crons/c1`),
    ).toBe(200);
  });
});
