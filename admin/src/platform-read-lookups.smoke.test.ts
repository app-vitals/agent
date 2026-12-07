/**
 * admin/src/platform-read-lookups.smoke.test.ts
 * The lookup and account-read routes a platform.read / platform.ops key may
 * call: status per route and caller kind. Account create/update and an
 * un-listed POST stay 403 for platform readers.
 * In-process app.request(); no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { createAccountRepoLookupApp } from "./account-repo-lookup-api.ts";
import { createAccountsApp } from "./accounts-api.ts";
import type { AgentTokenKind } from "./agent-tokens.ts";
import { createAdminApp } from "./agents-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { createPrincipalsApp } from "./principals-api.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const adminApiKeys = parseAdminApiKeys(
  "root:tok-admin:*,ro:tok-read:platform.read,ops:tok-ops:platform.ops,bot:tok-agent:agent-1",
);
const agentTokenService = {
  validate: async (raw: string) =>
    raw === "tok-tools"
      ? ({ agentId: "agent-1", kind: "tools" as AgentTokenKind } as never)
      : null,
};
const NOW = new Date("2026-01-01T00:00:00.000Z");
const account = {
  id: "acc1",
  name: "Acme",
  status: "active",
  maxAgents: 0,
  plan: null,
  trialExpiresAt: null,
  trialExpiryWarnedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
  agentCount: 1,
  memberCount: 1,
};

function buildApp() {
  const common = { sessionSecret: SECRET, adminApiKeys, agentTokenService };
  const app = new Hono();
  app.route(
    "/",
    createPrincipalsApp({
      ...common,
      lookup: {
        resolveMany: async () => ({ principals: [], notFound: [] }),
        findIdByEmail: async () => ({
          id: "m1",
          type: "user",
          email: "a@acme.test",
          accountId: null,
          role: null,
        }),
      } as never,
    }),
  );
  app.route(
    "/",
    createAccountRepoLookupApp({
      ...common,
      lookup: {
        lookupByRepos: async () => ({
          repos: [],
          singleAccount: true,
          singleAccountId: "acc1",
        }),
      } as never,
    }),
  );
  app.route(
    "/",
    createAccountsApp({
      ...common,
      accountService: {
        listWithCounts: async () => [account],
        getWithCounts: async () => account,
        create: async () => account,
      } as never,
      accountLifecycle: { update: async () => account } as never,
    }),
  );
  app.route(
    "/",
    createAdminApp({
      ...common,
      agentService: new Proxy({}, { get: () => async () => null }) as never,
      agentMemberService: { listByEmail: async () => [] },
    } as never),
  );
  return app;
}

const session = (isAdmin: boolean) =>
  sign(
    {
      isAdmin,
      userId: "u1",
      email: "someone@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  );

type Cred =
  | "admin-key"
  | "platform-read"
  | "platform-ops"
  | "agent-key"
  | "tools-token"
  | "member-session"
  | "none";

async function headersFor(cred: Cred): Promise<Record<string, string>> {
  switch (cred) {
    case "admin-key":
      return { Authorization: "Bearer tok-admin" };
    case "platform-read":
      return { Authorization: "Bearer tok-read" };
    case "platform-ops":
      return { Authorization: "Bearer tok-ops" };
    case "agent-key":
      return { Authorization: "Bearer tok-agent" };
    case "tools-token":
      return { Authorization: "Bearer tok-tools" };
    case "member-session":
      return { Cookie: `admin_session=${await session(false)}` };
    case "none":
      return {};
  }
}

interface RouteCase {
  method: string;
  path: string;
  body?: unknown;
  // Expected status per caller kind.
  expected: Partial<Record<Cred, number>>;
}

const allowed: Record<Cred, number> = {
  "admin-key": 200,
  "platform-read": 200,
  "platform-ops": 200,
  "agent-key": 403,
  "tools-token": 403,
  "member-session": 403,
  none: 401,
};
const adminOnly: Record<Cred, number> = {
  ...allowed,
  "platform-read": 403,
  "platform-ops": 403,
};

const cases: RouteCase[] = [
  {
    method: "POST",
    path: "/principals/lookup",
    body: { ids: ["m1"] },
    expected: allowed,
  },
  {
    method: "POST",
    path: "/account-lookup/by-repos",
    body: { repos: ["acme/web"] },
    expected: allowed,
  },
  {
    method: "GET",
    path: "/principals/by-email?email=a@acme.test",
    expected: allowed,
  },
  { method: "GET", path: "/accounts", expected: allowed },
  { method: "GET", path: "/accounts/acc1", expected: allowed },
  // Still admin-only.
  {
    method: "POST",
    path: "/accounts",
    body: { name: "X", ownerEmail: "o@acme.test", maxAgents: 1 },
    expected: { ...adminOnly, "admin-key": 201 },
  },
  {
    method: "PATCH",
    path: "/accounts/acc1",
    body: { name: "Y" },
    expected: adminOnly,
  },
  // An un-listed POST (an agent write) is not opened up for platform.read.
  {
    method: "POST",
    path: "/agents/agent-1/envs",
    body: { key: "A", value: "b" },
    expected: {
      "platform-read": 403,
      "platform-ops": 403,
      "tools-token": 403,
      "member-session": 403,
      none: 401,
    },
  },
];

describe("platform.read lookup and account-read routes", () => {
  for (const c of cases) {
    describe(`${c.method} ${c.path}`, () => {
      for (const cred of Object.keys(c.expected) as Cred[]) {
        it(`${cred}`, async () => {
          const res = await buildApp().request(c.path, {
            method: c.method,
            headers: {
              ...(await headersFor(cred)),
              ...(c.body ? { "Content-Type": "application/json" } : {}),
            },
            ...(c.body ? { body: JSON.stringify(c.body) } : {}),
          });
          expect(res.status).toBe(c.expected[cred] as number);
        });
      }
    });
  }
});
