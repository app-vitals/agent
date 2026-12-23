/**
 * admin/src/admin-auth-profiles.smoke.test.ts
 *
 * Characterization of the admin auth middleware as each module builds it.
 * For every module profile, one probe request per credential type must keep
 * its status (middleware 401/403, or whatever the module itself answers once
 * auth passes).
 * Uses app.request() — no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import { createAccountRepoLookupApp } from "./account-repo-lookup-api.ts";
import { createAccountsApp } from "./accounts-api.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import type { AgentTokenKind } from "./agent-tokens.ts";
import { createAdminApp } from "./agents-api.ts";
import { createAgentRuntimeApp } from "./api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { createGithubEnterpriseApp } from "./github-enterprise-api.ts";
import { createPrincipalsApp } from "./principals-api.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";
const adminApiKeys = parseAdminApiKeys(
  "root:tok-admin:*,ro:tok-read:platform.read,ops:tok-ops:platform.ops,bot:tok-agent:agent-1",
);
const agentTokenService = {
  validate: async (raw: string) => {
    const kinds: Record<string, AgentTokenKind> = {
      "tok-runtime": "runtime",
      "tok-tools": "tools",
    };
    const kind = kinds[raw];
    return kind ? ({ agentId: "agent-1", kind } as never) : null;
  },
};

const session = (isAdmin: boolean) =>
  sign(
    {
      isAdmin,
      userId: "u1",
      email: isAdmin ? "admin@example.com" : "member@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  );

type Cred =
  | "none"
  | "admin-cookie"
  | "member-cookie"
  | "admin-key"
  | "platform-read-key"
  | "platform-ops-key"
  | "agent-key"
  | "runtime-token"
  | "tools-token"
  | "bad-token";

async function headersFor(cred: Cred): Promise<Record<string, string>> {
  switch (cred) {
    case "none":
      return {};
    case "admin-cookie":
      return { Cookie: `admin_session=${await session(true)}` };
    case "member-cookie":
      return { Cookie: `admin_session=${await session(false)}` };
    case "admin-key":
      return { Authorization: "Bearer tok-admin" };
    case "platform-read-key":
      return { Authorization: "Bearer tok-read" };
    case "platform-ops-key":
      return { Authorization: "Bearer tok-ops" };
    case "agent-key":
      return { Authorization: "Bearer tok-agent" };
    case "runtime-token":
      return { Authorization: "Bearer tok-runtime" };
    case "tools-token":
      return { Authorization: "Bearer tok-tools" };
    case "bad-token":
      return { Authorization: "Bearer nope" };
  }
}

const stub = new Proxy({}, { get: () => async () => null }) as never;
const common = { sessionSecret: SECRET, adminApiKeys, agentTokenService };
const memberless = {
  listByEmail: async () => [],
};

interface Profile {
  name: string;
  build: () => {
    request: (p: string, i?: RequestInit) => Promise<Response> | Response;
  };
  method: string;
  path: string;
}

const profiles: Profile[] = [
  {
    name: "account-repo-lookup (admin or platform reader)",
    build: () => createAccountRepoLookupApp({ ...common, lookup: stub }),
    method: "POST",
    path: "/account-lookup/by-repos",
  },
  {
    name: "accounts (admin or platform reader reads)",
    build: () =>
      createAccountsApp({
        ...common,
        accountService: stub,
        accountLifecycle: stub,
      }),
    method: "GET",
    path: "/accounts/x",
  },
  {
    name: "principals (admin or platform reader)",
    build: () => createPrincipalsApp({ ...common, lookup: stub }),
    method: "GET",
    path: "/principals/x",
  },
  {
    name: "github-enterprise (admin-only)",
    build: () =>
      createGithubEnterpriseApp({
        ...common,
        appService: stub,
        agentService: stub,
        agentGitHubAppService: stub,
      }),
    method: "GET",
    path: "/github-enterprise/x",
  },
  {
    name: "templates (+callerScopeResolver)",
    build: () =>
      createAgentTemplatesApp({
        ...common,
        templateService: stub,
        callerScopeResolver: async () =>
          ({ kind: "agents", agentIds: [] }) as never,
      }),
    method: "GET",
    path: "/templates/x",
  },
  {
    name: "agents admin API (full)",
    build: () =>
      createAdminApp({
        ...common,
        agentService: stub,
        agentMemberService: memberless,
      } as never),
    method: "GET",
    path: "/agents/agent-1/x",
  },
  {
    name: "runtime API (agent-scoped)",
    build: () =>
      createAgentRuntimeApp({
        ...common,
        agentService: { getById: async () => null },
        agentCronJobService: stub,
        agentPluginService: stub,
      } as never),
    method: "GET",
    path: "/agent-1/config",
  },
];

const creds: Cred[] = [
  "none",
  "admin-cookie",
  "member-cookie",
  "admin-key",
  "platform-read-key",
  "platform-ops-key",
  "agent-key",
  "runtime-token",
  "tools-token",
  "bad-token",
];

// Exact status per credential (middleware 401/403, or the module answering).
async function matrix(p: Profile): Promise<Record<Cred, number>> {
  const app = p.build();
  const out = {} as Record<Cred, number>;
  for (const cred of creds) {
    const res = await app.request(p.path, {
      method: p.method,
      headers: await headersFor(cred),
      ...(p.method === "POST" ? { body: "{}" } : {}),
    });
    out[cred] = res.status;
  }
  return out;
}

const EXPECTED: Record<string, Record<Cred, number>> = {
  "account-repo-lookup (admin or platform reader)": {
    none: 401,
    "admin-cookie": 415,
    "member-cookie": 403,
    "admin-key": 415,
    "platform-read-key": 415,
    "platform-ops-key": 415,
    "agent-key": 415,
    "runtime-token": 415,
    "tools-token": 403,
    "bad-token": 401,
  },
  "accounts (admin or platform reader reads)": {
    none: 401,
    "admin-cookie": 404,
    "member-cookie": 403,
    "admin-key": 404,
    "platform-read-key": 404,
    "platform-ops-key": 404,
    "agent-key": 403,
    "runtime-token": 403,
    "tools-token": 403,
    "bad-token": 401,
  },
  "principals (admin or platform reader)": {
    none: 401,
    "admin-cookie": 404,
    "member-cookie": 403,
    "admin-key": 404,
    "platform-read-key": 404,
    "platform-ops-key": 404,
    "agent-key": 404,
    "runtime-token": 404,
    "tools-token": 403,
    "bad-token": 401,
  },
  "github-enterprise (admin-only)": {
    none: 401,
    "admin-cookie": 404,
    "member-cookie": 403,
    "admin-key": 404,
    "platform-read-key": 404,
    "platform-ops-key": 404,
    "agent-key": 404,
    "runtime-token": 404,
    "tools-token": 403,
    "bad-token": 401,
  },
  "templates (+callerScopeResolver)": {
    none: 401,
    "admin-cookie": 500,
    "member-cookie": 403,
    "admin-key": 500,
    "platform-read-key": 403,
    "platform-ops-key": 403,
    "agent-key": 403,
    "runtime-token": 403,
    "tools-token": 403,
    "bad-token": 401,
  },
  "agents admin API (full)": {
    none: 401,
    "admin-cookie": 404,
    "member-cookie": 403,
    "admin-key": 404,
    "platform-read-key": 404,
    "platform-ops-key": 404,
    "agent-key": 404,
    // An undeclared /agents/** route is refused for a runtime-kind token.
    "runtime-token": 403,
    "tools-token": 403,
    "bad-token": 401,
  },
  "runtime API (agent-scoped)": {
    none: 401,
    "admin-cookie": 404,
    "member-cookie": 403,
    "admin-key": 404,
    "platform-read-key": 404,
    "platform-ops-key": 404,
    "agent-key": 404,
    "runtime-token": 404,
    "tools-token": 403,
    "bad-token": 401,
  },
};

describe("admin auth profiles — characterization", () => {
  for (const p of profiles) {
    it(p.name, async () => {
      const actual = await matrix(p);
      if (process.env.PRINT_MATRIX) {
        console.log(p.name, JSON.stringify(actual));
      }
      expect(actual).toEqual(EXPECTED[p.name] as Record<Cred, number>);
    });
  }
});

// Per-module extras: each probe's status flips if the module stops passing
// that dependency to the middleware (the matrix above never exercises them).
describe("admin auth profiles — per-module extras", () => {
  const ownerScope = async () =>
    ({
      kind: "scoped",
      accountId: "acct-1",
      agentIds: ["agent-1"],
      role: "owner",
    }) as never;
  const agentServiceWithAccount = new Proxy(
    {},
    {
      get: (_, k) =>
        k === "getDetail"
          ? async () => ({ accountId: "acct-1" })
          : async () => null,
    },
  ) as never;
  const buildAgentsAdmin = () =>
    createAdminApp({
      ...common,
      agentService: agentServiceWithAccount,
      agentMemberService: memberless,
      callerScopeResolver: ownerScope,
      toolsTokenPolicy: [
        { method: "GET", path: "/agents/{id}/x", decision: "deny" },
      ],
    } as never);
  const probe = async (
    app: {
      request: (p: string, i?: RequestInit) => Promise<Response> | Response;
    },
    method: string,
    path: string,
    cred: Cred,
  ) =>
    (await app.request(path, { method, headers: await headersFor(cred) }))
      .status;

  it("agents admin API: toolsTokenPolicy denies the tools token", async () => {
    expect(
      await probe(
        buildAgentsAdmin(),
        "GET",
        "/agents/agent-1/x",
        "tools-token",
      ),
    ).toBe(403);
  });

  it("agents admin API: callerScopeResolver admits a scoped member", async () => {
    // Without it the middleware falls back to the member-only resolver
    // (no memberships) and denies the cookie.
    expect(
      await probe(
        buildAgentsAdmin(),
        "GET",
        "/agents/agent-1/x",
        "member-cookie",
      ),
    ).toBe(404);
  });

  it("agents admin API: getAgentAccountId lets the account owner manage", async () => {
    // Management (non-GET) route: without the account lookup, fail closed.
    expect(
      await probe(
        buildAgentsAdmin(),
        "PATCH",
        "/agents/agent-1/x",
        "member-cookie",
      ),
    ).toBe(404);
  });

  it("runtime API: toolsTokenPolicy denies the tools token", async () => {
    const app = createAgentRuntimeApp({
      ...common,
      agentService: { getById: async () => null },
      agentCronJobService: stub,
      agentPluginService: stub,
      toolsTokenPolicy: [
        { method: "GET", path: "/{id}/config", decision: "deny" },
      ],
    } as never);
    expect(await probe(app, "GET", "/agent-1/config", "tools-token")).toBe(403);
    expect(await probe(app, "GET", "/agent-1/config", "runtime-token")).toBe(
      404,
    );
  });
});
