/**
 * admin/src/api-auth.unit.test.ts
 * Unit tests for the combined admin auth middleware (bearer token + session cookie).
 *
 * Pure logic — mocks agentTokenService, injects a known sessionSecret.
 * No real DB, no real JWT library calls beyond what Hono's own helpers do.
 */

import { describe, expect, it } from "bun:test";
import type { Caller } from "@app-vitals/agent-lib/request-context";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import {
  type AgentTokenService,
  type AgentTokenValidated,
  hashToken,
  lookupAdminApiKey,
} from "./agent-tokens.ts";
import type { AdminAuthEnv, AdminScope } from "./api-auth.ts";
import {
  AGENT_CROSS_ROUTES,
  CHAT_API_PREFIX,
  CHAT_SCOPE,
  createAdminAuthMiddleware,
  createOwnerAwareAuthFactory,
  extractAgentId,
  isChatApiPath,
  isPlatformReadPostRoute,
  PLATFORM_OPS_ROUTES,
  PLATFORM_READ_POST_ROUTES,
  parseAdminApiKeys,
  requireAccountConfigure,
  requireAdminOrPlatformOps,
  requireScope,
} from "./api-auth.ts";
import { createCallerScopeResolver } from "./caller-scope.ts";

// ─── Constants ────────────────────────────────────────────────────────────────

const SESSION_SECRET = "test-session-secret-exactly-32-bytes!";
const VALID_RAW_TOKEN = "valid-raw-token-hex-string";
const AGENT_ID = "agent-abc-123";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Build a valid session JWT */
async function makeSessionJwt(secret = SESSION_SECRET): Promise<string> {
  return sign(
    {
      isAdmin: true,
      userId: "user-1",
      email: "admin@example.com",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    secret,
    "HS256",
  );
}

/** Build a minimal Hono app protected by the middleware under test */
function buildApp(
  validateFn: (raw: string) => Promise<AgentTokenValidated | null>,
  adminApiKeys?: Map<string, { name: string; scope: string }>,
): Hono<AdminAuthEnv> {
  const mockTokenService: Pick<AgentTokenService, "validate"> = {
    validate: validateFn,
  };

  const app = new Hono<AdminAuthEnv>();
  app.use(
    "*",
    createAdminAuthMiddleware({
      sessionSecret: SESSION_SECRET,
      agentTokenService: mockTokenService,
      adminApiKeys,
      runtimeTokenPolicy: DEMO_RUNTIME_RULES,
    }),
  );
  app.get("/test", (c) => c.json({ ok: true, caller: c.get("caller") }));
  // Scoped agent route — mirrors real admin API pattern
  app.get("/agents/:id/envs", (c) =>
    c.json({ agentId: c.req.param("id"), caller: c.get("caller") }),
  );
  return app;
}

// Demo /agents/** routes the runtime allow table does not list; declared here
// as an extension would, since an undeclared runtime route is refused.
const DEMO_RUNTIME_RULES = [
  { method: "GET", path: "/agents/{id}/envs" },
  { method: "POST", path: "/agents/{id}/ask" },
];

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("createAdminAuthMiddleware — no auth", () => {
  it("returns 401 when no Authorization header and no cookie", async () => {
    const app = buildApp(async () => null);
    const res = await app.request("/test");
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
  });
});

describe("createAdminAuthMiddleware — session cookie", () => {
  it("passes when a valid session cookie is present", async () => {
    const app = buildApp(async () => null);
    const jwt = await makeSessionJwt();
    const res = await app.request("/test", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  it("returns 401 when session cookie is signed with wrong secret", async () => {
    const app = buildApp(async () => null);
    const jwt = await makeSessionJwt("wrong-secret-32-bytes-exactly!!!");
    const res = await app.request("/test", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 when session cookie is not a valid JWT", async () => {
    const app = buildApp(async () => null);
    const res = await app.request("/test", {
      headers: { Cookie: "admin_session=not.a.valid.jwt" },
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 when session cookie JWT is missing required fields", async () => {
    // Sign a JWT missing userId/email
    const jwt = await sign(
      {
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const app = buildApp(async () => null);
    const res = await app.request("/test", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(401);
  });
});

describe("createAdminAuthMiddleware — bearer token", () => {
  it("passes when a valid bearer token is provided", async () => {
    const app = buildApp(async (raw) =>
      raw === VALID_RAW_TOKEN
        ? { agentId: AGENT_ID, kind: "runtime" as const }
        : null,
    );
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${VALID_RAW_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  it("exposes the token kind on the caller scope", async () => {
    for (const kind of ["runtime", "tools"] as const) {
      let seen: AdminScope | undefined;
      const mock: Pick<AgentTokenService, "validate"> = {
        validate: async () => ({ agentId: AGENT_ID, kind }),
      };
      const app = new Hono<AdminAuthEnv>();
      app.use(
        "*",
        createAdminAuthMiddleware({
          sessionSecret: SESSION_SECRET,
          agentTokenService: mock,
          toolsTokenPolicy: [
            { method: "GET", path: "/test", decision: "allow" },
          ],
        }),
      );
      app.get("/test", (c) => {
        seen = c.get("scope");
        return c.json({ ok: true });
      });
      const res = await app.request("/test", {
        headers: { Authorization: `Bearer ${VALID_RAW_TOKEN}` },
      });
      expect(res.status).toBe(200);
      expect(seen).toEqual({
        kind: "agent",
        agentId: AGENT_ID,
        tokenKind: kind,
      });
    }
  });

  it("does not set tokenKind for env-key callers", async () => {
    let seen: AdminScope | undefined;
    const app = new Hono<AdminAuthEnv>();
    app.use(
      "*",
      createAdminAuthMiddleware({
        sessionSecret: SESSION_SECRET,
        agentTokenService: { validate: async () => null },
        adminApiKeys: parseAdminApiKeys(`env:env-key:${AGENT_ID}`),
      }),
    );
    app.get("/test", (c) => {
      seen = c.get("scope");
      return c.json({ ok: true });
    });
    const res = await app.request("/test", {
      headers: { Authorization: "Bearer env-key" },
    });
    expect(res.status).toBe(200);
    expect(seen?.tokenKind).toBeUndefined();
  });

  it("returns 401 when bearer token is invalid (validate returns null)", async () => {
    const app = buildApp(async () => null);
    const res = await app.request("/test", {
      headers: { Authorization: "Bearer invalid-token" },
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
  });

  it("returns 401 when bearer token is revoked (validate returns null for revoked)", async () => {
    // validate() returns null for revoked tokens — same branch
    const app = buildApp(async () => null);
    const res = await app.request("/test", {
      headers: { Authorization: "Bearer revoked-token-value" },
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 immediately when Authorization header is present but invalid — does NOT fall through to cookie", async () => {
    // Authorization header present + invalid → reject, even if a valid cookie is also present
    const jwt = await makeSessionJwt();
    const app = buildApp(async () => null);
    const res = await app.request("/test", {
      headers: {
        Authorization: "Bearer invalid-token",
        Cookie: `admin_session=${jwt}`,
      },
    });
    expect(res.status).toBe(401);
  });

  it("falls through to session cookie when Authorization header is absent", async () => {
    // No Authorization header → try cookie path → should succeed
    const app = buildApp(async () => null);
    const jwt = await makeSessionJwt();
    const res = await app.request("/test", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(200);
  });

  it("returns 401 with WWW-Authenticate when Authorization header is malformed", async () => {
    const app = buildApp(async () => null);
    const res = await app.request("/test", {
      headers: { Authorization: "Basic dXNlcjpwYXNz" },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it("returns 401 with WWW-Authenticate when bearer token is invalid", async () => {
    const app = buildApp(async () => null);
    const res = await app.request("/test", {
      headers: { Authorization: "Bearer bad-token" },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      'Bearer error="invalid_token"',
    );
  });
});

describe("createAdminAuthMiddleware — bearer token scope enforcement", () => {
  it("passes when token agentId matches the :id route param", async () => {
    const app = buildApp(async (raw) =>
      raw === VALID_RAW_TOKEN
        ? { agentId: AGENT_ID, kind: "runtime" as const }
        : null,
    );
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Authorization: `Bearer ${VALID_RAW_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentId).toBe(AGENT_ID);
  });

  it("returns 403 when token agentId does not match the :id route param", async () => {
    const app = buildApp(async (raw) =>
      raw === VALID_RAW_TOKEN
        ? { agentId: AGENT_ID, kind: "runtime" as const }
        : null,
    );
    const res = await app.request("/agents/agent-different-id/envs", {
      headers: { Authorization: `Bearer ${VALID_RAW_TOKEN}` },
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Forbidden");
  });

  it("passes for routes without an :id param (no scope to enforce)", async () => {
    // Unscoped route — token is valid, no :id to compare against
    const app = buildApp(async (raw) =>
      raw === VALID_RAW_TOKEN
        ? { agentId: AGENT_ID, kind: "runtime" as const }
        : null,
    );
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${VALID_RAW_TOKEN}` },
    });
    expect(res.status).toBe(200);
  });
});

// ─── Admin API key tests ───────────────────────────────────────────────────────

const ADMIN_TOKEN = "admin-key-scope-star";
const SCOPED_TOKEN = "scoped-key-for-agent";

describe("parseAdminApiKeys", () => {
  it("returns empty map for undefined input", () => {
    const map = parseAdminApiKeys(undefined);
    expect(map.size).toBe(0);
  });

  it("returns empty map for empty string", () => {
    const map = parseAdminApiKeys("");
    expect(map.size).toBe(0);
  });

  it("parses a single admin key with scope=*", () => {
    const map = parseAdminApiKeys("admin:admin-key-scope-star:*");
    expect(map.size).toBe(1);
    const entry = lookupAdminApiKey(map, "admin-key-scope-star");
    expect(entry).toEqual({ name: "admin", scope: "*" });
  });

  it("parses a scoped key with agentId scope", () => {
    const map = parseAdminApiKeys(`svc:${SCOPED_TOKEN}:${AGENT_ID}`);
    expect(map.size).toBe(1);
    expect(lookupAdminApiKey(map, SCOPED_TOKEN)).toEqual({
      name: "svc",
      scope: AGENT_ID,
    });
  });

  it("parses multiple keys from comma-separated string", () => {
    const map = parseAdminApiKeys(
      `admin:${ADMIN_TOKEN}:*,svc:${SCOPED_TOKEN}:${AGENT_ID}`,
    );
    expect(map.size).toBe(2);
    expect(lookupAdminApiKey(map, ADMIN_TOKEN)).toEqual({
      name: "admin",
      scope: "*",
    });
    expect(lookupAdminApiKey(map, SCOPED_TOKEN)).toEqual({
      name: "svc",
      scope: AGENT_ID,
    });
  });

  it("handles tokens with embedded colons", () => {
    const map = parseAdminApiKeys("admin:sk:abc:def:*");
    expect(map.size).toBe(1);
    expect(lookupAdminApiKey(map, "sk:abc:def")).toEqual({
      name: "admin",
      scope: "*",
    });
  });

  it("keys the map by SHA-256 hash, never the raw token", () => {
    const map = parseAdminApiKeys("admin:raw-secret:*");
    expect(map.has("raw-secret")).toBe(false);
    expect(map.has(hashToken("raw-secret"))).toBe(true);
  });

  it("lookupAdminApiKey finds by raw token and rejects wrong/undefined", () => {
    const map = parseAdminApiKeys("admin:raw-secret:*");
    expect(lookupAdminApiKey(map, "raw-secret")).toEqual({
      name: "admin",
      scope: "*",
    });
    expect(lookupAdminApiKey(map, "wrong")).toBeUndefined();
    expect(lookupAdminApiKey(map, hashToken("raw-secret"))).toBeUndefined();
    expect(lookupAdminApiKey(undefined, "raw-secret")).toBeUndefined();
  });

  it("skips malformed entries with fewer than 3 parts", () => {
    const map = parseAdminApiKeys("bad-entry,admin:token:*");
    expect(map.size).toBe(1);
    expect(lookupAdminApiKey(map, "token")).toEqual({
      name: "admin",
      scope: "*",
    });
  });
});

describe("createAdminAuthMiddleware — admin API keys", () => {
  it("admin key with scope=* bypasses all scope enforcement", async () => {
    const adminApiKeys = parseAdminApiKeys(`admin:${ADMIN_TOKEN}:*`);
    // validateFn always returns null — should NOT be called
    let validateCalled = false;
    const app = buildApp(async () => {
      validateCalled = true;
      return null;
    }, adminApiKeys);

    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(validateCalled).toBe(false);
  });

  it("admin key accepted for any route (no agent ID in path)", async () => {
    const adminApiKeys = parseAdminApiKeys(`admin:${ADMIN_TOKEN}:*`);
    const app = buildApp(async () => null, adminApiKeys);

    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  it("scoped admin key enforces agentId match on agent routes", async () => {
    const adminApiKeys = parseAdminApiKeys(`svc:${SCOPED_TOKEN}:${AGENT_ID}`);
    const app = buildApp(async () => null, adminApiKeys);

    const res = await app.request("/agents/different-agent/envs", {
      headers: { Authorization: `Bearer ${SCOPED_TOKEN}` },
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Forbidden");
  });

  it("scoped admin key allows access when agentId matches scope", async () => {
    const adminApiKeys = parseAdminApiKeys(`svc:${SCOPED_TOKEN}:${AGENT_ID}`);
    const app = buildApp(async () => null, adminApiKeys);

    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Authorization: `Bearer ${SCOPED_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentId).toBe(AGENT_ID);
  });

  it("invalid bearer 401 when neither env key nor DB token matches", async () => {
    const adminApiKeys = parseAdminApiKeys(`admin:${ADMIN_TOKEN}:*`);
    const app = buildApp(async () => null, adminApiKeys);

    const res = await app.request("/test", {
      headers: { Authorization: "Bearer unknown-token" },
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
  });

  it("absent SHIPWRIGHT_ADMIN_API_KEYS env var is a no-op (falls through to DB path)", async () => {
    // No adminApiKeys provided — should fall through to validateFn (DB path)
    let validateCalled = false;
    const app = buildApp(async (raw) => {
      validateCalled = true;
      return raw === VALID_RAW_TOKEN
        ? { agentId: AGENT_ID, kind: "runtime" as const }
        : null;
    });

    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${VALID_RAW_TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(validateCalled).toBe(true);
  });
});

// ─── Shared Caller tests (AOB-3.4) ─────────────────────────────────────────────

describe("createAdminAuthMiddleware — shared Caller", () => {
  it("sets caller = {name, scope: '*'} for an admin env key", async () => {
    const adminApiKeys = parseAdminApiKeys(`admin:${ADMIN_TOKEN}:*`);
    const app = buildApp(async () => null, adminApiKeys);

    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { caller: Caller };
    expect(body.caller).toEqual({ name: "admin", scope: "*" });
  });

  it("sets caller = {name, scope: agentId} for a scoped env key", async () => {
    const adminApiKeys = parseAdminApiKeys(`svc:${SCOPED_TOKEN}:${AGENT_ID}`);
    const app = buildApp(async () => null, adminApiKeys);

    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Authorization: `Bearer ${SCOPED_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { caller: Caller };
    expect(body.caller).toEqual({ name: "svc", scope: AGENT_ID });
  });

  it("sets caller = {name: agentId, scope: agentId} for a DB agent token", async () => {
    const app = buildApp(async (raw) =>
      raw === VALID_RAW_TOKEN
        ? { agentId: AGENT_ID, kind: "runtime" as const }
        : null,
    );

    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${VALID_RAW_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { caller: Caller };
    expect(body.caller).toEqual({ name: AGENT_ID, scope: AGENT_ID });
  });

  it("sets caller = {name: email, scope: 'session'} for a session cookie", async () => {
    const app = buildApp(async () => null);
    const jwt = await makeSessionJwt();

    const res = await app.request("/test", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { caller: Caller };
    expect(body.caller).toEqual({
      name: "admin@example.com",
      scope: "session",
    });
  });
});

// ─── Non-admin cookie scoping ─────────────────────────────────────────────────

async function makeMemberJwt(
  email = "Member@Example.com",
  isAdmin?: boolean,
): Promise<string> {
  return sign(
    {
      ...(isAdmin === undefined ? {} : { isAdmin }),
      userId: "user-2",
      email,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );
}

function buildScopedApp(
  memberOf: Array<[string, string]>,
  manage?: {
    scope?: Parameters<
      typeof createAdminAuthMiddleware
    >[0]["callerScopeResolver"];
    agentAccountId?: string | null;
  },
) {
  const app = new Hono<AdminAuthEnv>();
  app.use(
    "*",
    createAdminAuthMiddleware({
      sessionSecret: SESSION_SECRET,
      agentTokenService: { validate: async () => null },
      agentMemberService: {
        listByEmail: async (email) =>
          memberOf
            .filter(([, e]) => e === email)
            .map(([agentId]) => ({ agentId }) as never),
      },
      ...(manage?.scope ? { callerScopeResolver: manage.scope } : {}),
      ...(manage && "agentAccountId" in manage
        ? { getAgentAccountId: async () => manage.agentAccountId }
        : {}),
    }),
  );
  app.all("*", (c) =>
    c.json({
      isAdmin: c.get("isAdmin"),
      callerEmail: c.get("callerEmail"),
    }),
  );
  return app;
}

describe("createAdminAuthMiddleware — non-admin session cookie scoping", () => {
  const member: Array<[string, string]> = [[AGENT_ID, "member@example.com"]];

  it("treats a cookie without the isAdmin claim as non-admin and exposes the lowercased email", async () => {
    const app = buildScopedApp(member);
    const jwt = await makeMemberJwt();
    const res = await app.request("/agents", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      isAdmin: false,
      callerEmail: "member@example.com",
    });
  });

  it("treats isAdmin: false the same as a missing claim", async () => {
    const app = buildScopedApp(member);
    const jwt = await makeMemberJwt("member@example.com", false);
    const res = await app.request("/agents/other-agent/envs", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(403);
  });

  it("lets a member agent read /agents/:id/** and ask, but not manage it", async () => {
    const app = buildScopedApp(member);
    const jwt = await makeMemberJwt();
    const allowed: Array<[string, string]> = [
      ["GET", `/agents/${AGENT_ID}`],
      ["GET", `/agents/${AGENT_ID}/crons`],
      ["POST", `/agents/${AGENT_ID}/ask`],
    ];
    for (const [method, path] of allowed) {
      const res = await app.request(path, {
        method,
        headers: { Cookie: `admin_session=${jwt}` },
      });
      expect([method, path, res.status]).toEqual([method, path, 200]);
    }
    const denied: Array<[string, string]> = [
      ["PATCH", `/agents/${AGENT_ID}`],
      ["DELETE", `/agents/${AGENT_ID}`],
      ["PATCH", `/agents/${AGENT_ID}/crons`],
      ["POST", `/agents/${AGENT_ID}/envs`],
      ["POST", `/agents/${AGENT_ID}/tokens`],
      ["DELETE", `/agents/${AGENT_ID}/tokens/t1`],
      ["POST", `/agents/${AGENT_ID}/tools`],
      ["POST", `/agents/${AGENT_ID}/chat-credentials`],
      ["PUT", `/agents/${AGENT_ID}/github-installations`],
    ];
    for (const [method, path] of denied) {
      const res = await app.request(path, {
        method,
        headers: { Cookie: `admin_session=${jwt}` },
      });
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
  });

  describe("management (platform admin or owner of the agent's account)", () => {
    const scopeOf =
      (accountId: string | null, role: "owner" | "member" | null) =>
      async () => ({
        kind: "scoped" as const,
        accountId,
        agentIds: [AGENT_ID],
        ...(role ? { role } : {}),
      });
    const manageStatus = async (
      scope: ReturnType<typeof scopeOf>,
      agentAccountId: string | null,
      withLookup = true,
    ) => {
      const app = buildScopedApp(
        member,
        withLookup ? { scope, agentAccountId } : { scope },
      );
      const jwt = await makeMemberJwt();
      const res = await app.request(`/agents/${AGENT_ID}`, {
        method: "PATCH",
        headers: { Cookie: `admin_session=${jwt}` },
      });
      return res.status;
    };

    it("allows the owner of the agent's account", async () => {
      expect(await manageStatus(scopeOf("acct-1", "owner"), "acct-1")).toBe(
        200,
      );
    });
    it("denies an owner of another account", async () => {
      expect(await manageStatus(scopeOf("acct-2", "owner"), "acct-1")).toBe(
        403,
      );
    });
    it("allows a member of the agent to configure it", async () => {
      expect(await manageStatus(scopeOf("acct-1", "member"), "acct-1")).toBe(
        200,
      );
    });
    it("denies a member of the agent on DELETE /agents/{id} and allows the owner", async () => {
      const del = async (role: "owner" | "member") => {
        const app = buildScopedApp(member, {
          scope: scopeOf("acct-1", role),
          agentAccountId: "acct-1",
        });
        const jwt = await makeMemberJwt();
        const res = await app.request(`/agents/${AGENT_ID}`, {
          method: "DELETE",
          headers: { Cookie: `admin_session=${jwt}` },
        });
        return res.status;
      };
      expect(await del("member")).toBe(403);
      expect(await del("owner")).toBe(200);
    });
    it("denies a member of the agent when the account lookup is not wired", async () => {
      expect(
        await manageStatus(scopeOf("acct-1", "member"), "acct-1", false),
      ).toBe(403);
    });
    it("denies an owner when the agent has no account", async () => {
      expect(await manageStatus(scopeOf("acct-1", "owner"), null)).toBe(403);
    });
    it("denies an owner when the account lookup is not wired (fail closed)", async () => {
      expect(
        await manageStatus(scopeOf("acct-1", "owner"), "acct-1", false),
      ).toBe(403);
    });
    it("denies when self-serve is off (resolver yields no accountId)", async () => {
      expect(await manageStatus(scopeOf(null, "owner"), "acct-1")).toBe(403);
    });
    it("allows a platform admin cookie", async () => {
      const app = buildScopedApp([]);
      const jwt = await makeMemberJwt("admin@example.com", true);
      const res = await app.request(`/agents/${AGENT_ID}`, {
        method: "DELETE",
        headers: { Cookie: `admin_session=${jwt}` },
      });
      expect(res.status).toBe(200);
    });
  });

  it("returns 403 for an agent outside the membership", async () => {
    const app = buildScopedApp(member);
    const jwt = await makeMemberJwt();
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const res = await app.request("/agents/other-agent", {
        method,
        headers: { Cookie: `admin_session=${jwt}` },
      });
      expect(res.status).toBe(403);
    }
  });

  it("lets a scoped cookie reach POST /agents (handler enforces the account) but not other collection routes", async () => {
    const app = buildScopedApp(member);
    const jwt = await makeMemberJwt();
    const create = await app.request("/agents", {
      method: "POST",
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(create.status).toBe(200);
    const cases: Array<[string, string]> = [
      ["POST", "/agents/reconcile"],
      ["GET", "/agents/all/cron-runs/stats"],
      ["GET", "/agents/all/cron-runs/recovery"],
      ["GET", "/agents/chat-tokens/daily/stats"],
    ];
    for (const [method, path] of cases) {
      const res = await app.request(path, {
        method,
        headers: { Cookie: `admin_session=${jwt}` },
      });
      expect(res.status).toBe(403);
    }
  });

  it("returns 403 for non-agent paths", async () => {
    const app = buildScopedApp(member);
    const jwt = await makeMemberJwt();
    const res = await app.request("/other", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(403);
  });

  it("denies agent routes when no agentMemberService is wired (fail closed)", async () => {
    const app = new Hono<AdminAuthEnv>();
    app.use(
      "*",
      createAdminAuthMiddleware({
        sessionSecret: SESSION_SECRET,
        agentTokenService: { validate: async () => null },
      }),
    );
    app.all("*", (c) => c.json({ ok: true }));
    const jwt = await makeMemberJwt();
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(403);
  });

  it("admin cookie bypasses membership checks", async () => {
    const app = buildScopedApp([]);
    const jwt = await makeMemberJwt("admin@example.com", true);
    const res = await app.request("/agents/reconcile", {
      method: "POST",
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as { isAdmin: boolean }).toMatchObject({
      isAdmin: true,
    });
  });
});

describe("createAdminAuthMiddleware — account-scoped callers (SSP-2.1)", () => {
  function buildAccountApp() {
    const app = new Hono<AdminAuthEnv>();
    app.use(
      "*",
      createAdminAuthMiddleware({
        sessionSecret: SESSION_SECRET,
        agentTokenService: { validate: async () => null },
        callerScopeResolver: createCallerScopeResolver(
          {
            getAccountIdByEmail: async (e) =>
              e === "a@example.com" ? "acct-a" : null,
            listAgentIdsByAccount: async (id) =>
              id === "acct-a" ? ["agent-in-a"] : [],
            listMemberAgentIds: async () => [],
          },
          true,
        ),
      }),
    );
    app.all("*", (c) => c.json({ ok: true }));
    return app;
  }

  it("allows an account member on their account's agent", async () => {
    const jwt = await makeMemberJwt("a@example.com");
    const res = await buildAccountApp().request("/agents/agent-in-a/envs", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(200);
  });

  it("denies the same caller on another account's agent", async () => {
    const jwt = await makeMemberJwt("a@example.com");
    const res = await buildAccountApp().request("/agents/agent-in-b/envs", {
      headers: { Cookie: `admin_session=${jwt}` },
    });
    expect(res.status).toBe(403);
  });
});

describe("extractAgentId", () => {
  it("returns the first segment after /agents/", () => {
    expect(extractAgentId("/agents/abc/crons/x")).toBe("abc");
    expect(extractAgentId("/agents/abc")).toBe("abc");
  });

  it("returns null when there is no agent segment", () => {
    expect(extractAgentId("/agents")).toBeNull();
    expect(extractAgentId("/other/abc")).toBeNull();
  });
});

// ─── Platform scopes (COS-28.1) ──────────────────────────────────────────────

describe("parseAdminApiKeys — platform scopes", () => {
  it("parses svc:tok:platform.read with scope platform.read and token tok", () => {
    const keys = parseAdminApiKeys("svc:tok:platform.read");
    expect(lookupAdminApiKey(keys, "tok")).toEqual({
      name: "svc",
      scope: "platform.read",
    });
  });

  it("parses platform.ops", () => {
    expect(
      lookupAdminApiKey(parseAdminApiKeys("ops:tok2:platform.ops"), "tok2")
        ?.scope,
    ).toBe("platform.ops");
  });
});

describe("createAdminAuthMiddleware — platform scopes", () => {
  const READ = "read-token";
  const OPS = "ops-token";

  function buildPlatformApp(): Hono<AdminAuthEnv> {
    const app = buildApp(
      async () => null,
      parseAdminApiKeys(`r:${READ}:platform.read,o:${OPS}:platform.ops`),
    );
    app.patch("/agents/:id", (c) => {
      requireScope(c, "ops");
      return c.json({ scope: c.get("scope"), isAdmin: c.get("isAdmin") });
    });
    app.delete("/agents/:id", (c) => c.json({ ok: true }));
    app.patch("/agents/:id/envs", (c) => c.json({ ok: true }));
    app.get("/agents", (c) => c.json({ scope: c.get("scope") }));
    return app;
  }

  const call = (
    app: Hono<AdminAuthEnv>,
    token: string,
    method: string,
    path: string,
  ) =>
    app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}` },
    });

  it("platform.read: 200 on GET /agents, scope kind platform-read, isAdmin false", async () => {
    const res = await call(buildPlatformApp(), READ, "GET", "/agents");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { scope: unknown }).scope).toEqual({
      kind: "platform-read",
    });
  });

  it("platform.read: 200 on GET of an agent-scoped route", async () => {
    const res = await call(
      buildPlatformApp(),
      READ,
      "GET",
      `/agents/${AGENT_ID}/envs`,
    );
    expect(res.status).toBe(200);
  });

  it("platform.read: 403 on PATCH /agents/{id}", async () => {
    const res = await call(
      buildPlatformApp(),
      READ,
      "PATCH",
      `/agents/${AGENT_ID}`,
    );
    expect(res.status).toBe(403);
  });

  it("platform.ops: 200 on PATCH /agents/{id} with isAdmin false and scope platform-ops", async () => {
    const res = await call(
      buildPlatformApp(),
      OPS,
      "PATCH",
      `/agents/${AGENT_ID}`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      scope: { kind: "platform-ops" },
      isAdmin: false,
    });
  });

  it("platform.ops: 403 on PATCH /agents/{id}/envs and DELETE /agents/{id}", async () => {
    const app = buildPlatformApp();
    expect(
      (await call(app, OPS, "PATCH", `/agents/${AGENT_ID}/envs`)).status,
    ).toBe(403);
    expect((await call(app, OPS, "DELETE", `/agents/${AGENT_ID}`)).status).toBe(
      403,
    );
  });

  it("platform.ops: subpath entries match deeper paths but not look-alike prefixes", async () => {
    const app = buildApp(
      async () => null,
      parseAdminApiKeys(`o:${OPS}:platform.ops`),
    );
    app.delete("/agents/:id/repos/:repo", (c) => c.json({ ok: true }));
    app.delete("/agents/:id/reposx", (c) => c.json({ ok: true }));
    expect(
      (await call(app, OPS, "DELETE", `/agents/${AGENT_ID}/repos/r`)).status,
    ).toBe(200);
    expect(
      (await call(app, OPS, "DELETE", `/agents/${AGENT_ID}/reposx`)).status,
    ).toBe(403);
  });

  it("agent and admin keys get scope kinds agent / admin", async () => {
    const app = buildApp(
      async () => null,
      parseAdminApiKeys(`a:adm:*,s:svc:${AGENT_ID}`),
    );
    app.get("/who", (c) => c.json(c.get("scope")));
    expect(await (await call(app, "adm", "GET", "/who")).json()).toEqual({
      kind: "admin",
    });
    expect(await (await call(app, "svc", "GET", "/who")).json()).toEqual({
      kind: "agent",
      agentId: AGENT_ID,
    });
  });

  it("requireAdminOrPlatformOps passes admin and platform-ops, rejects platform-read and agent scopes", () => {
    const ctx = (isAdmin: boolean, kind: string) => ({
      get: (k: string) => (k === "isAdmin" ? isAdmin : { kind }),
    });
    expect(() =>
      requireAdminOrPlatformOps(ctx(true, "admin") as never, "no"),
    ).not.toThrow();
    expect(() =>
      requireAdminOrPlatformOps(ctx(false, "platform-ops") as never, "no"),
    ).not.toThrow();
    for (const kind of ["platform-read", "agent"]) {
      expect(() =>
        requireAdminOrPlatformOps(ctx(false, kind) as never, "no"),
      ).toThrow();
    }
  });

  it("PLATFORM_OPS_ROUTES lists the allowlisted mutating routes", () => {
    expect(PLATFORM_OPS_ROUTES.map((r) => `${r.method} ${r.path}`)).toContain(
      "POST /agents/reconcile",
    );
    expect(PLATFORM_OPS_ROUTES.map((r) => `${r.method} ${r.path}`)).toContain(
      "PATCH /agents/{id}",
    );
    expect(
      PLATFORM_OPS_ROUTES.map((r) => `${r.method} ${r.path}`),
    ).not.toContain("PUT /agents/{id}/credential-route-groups/{group}");
    const accounts = PLATFORM_OPS_ROUTES.filter((r) =>
      r.path.startsWith("/accounts"),
    ).map((r) => `${r.method} ${r.path}`);
    expect(accounts).toEqual([
      "POST /accounts/{accountId}/images/{imageId}/re-resolve",
    ]);
  });
});

// ─── Read-only POST allowlist ───────────────────────────────────────────────

describe("isPlatformReadPostRoute", () => {
  it("lists exactly the two read-only POST routes", () => {
    expect(
      PLATFORM_READ_POST_ROUTES.map((r) => `${r.method} ${r.path}`),
    ).toEqual(["POST /principals/lookup", "POST /account-lookup/by-repos"]);
  });

  it("matches the listed routes", () => {
    expect(isPlatformReadPostRoute("POST", "/principals/lookup")).toBe(true);
    expect(isPlatformReadPostRoute("POST", "/account-lookup/by-repos")).toBe(
      true,
    );
  });

  it("matches a trailing slash", () => {
    expect(isPlatformReadPostRoute("POST", "/principals/lookup/")).toBe(true);
  });

  it("does not match an un-listed POST", () => {
    expect(isPlatformReadPostRoute("POST", `/agents/${AGENT_ID}/envs`)).toBe(
      false,
    );
    expect(isPlatformReadPostRoute("POST", "/accounts")).toBe(false);
  });

  it("does not match another method on a listed path", () => {
    for (const method of ["GET", "PATCH", "PUT", "DELETE"]) {
      expect(isPlatformReadPostRoute(method, "/principals/lookup")).toBe(false);
    }
  });

  it("does not match a subpath or look-alike prefix", () => {
    expect(isPlatformReadPostRoute("POST", "/principals/lookup/x")).toBe(false);
    expect(isPlatformReadPostRoute("POST", "/principals/lookupx")).toBe(false);
    expect(isPlatformReadPostRoute("POST", "/x/principals/lookup")).toBe(false);
  });
});

describe("createAdminAuthMiddleware — platform read POST routes", () => {
  const READ = "read-token";
  const OPS = "ops-token";
  const buildLookupApp = () => {
    const app = buildApp(
      async () => null,
      parseAdminApiKeys(`r:${READ}:platform.read,o:${OPS}:platform.ops`),
    );
    app.post("/principals/lookup", (c) => c.json({ ok: true }));
    app.post("/accounts", (c) => c.json({ ok: true }));
    app.post("/agents/:id/envs", (c) => c.json({ ok: true }));
    return app;
  };
  const post = (token: string, path: string) =>
    buildLookupApp().request(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

  it.each([READ, OPS])("%s: 200 on a listed POST", async (token) => {
    expect((await post(token, "/principals/lookup")).status).toBe(200);
  });

  it.each([READ, OPS])("%s: 403 on an un-listed POST", async (token) => {
    expect((await post(token, "/accounts")).status).toBe(403);
    expect((await post(token, `/agents/${AGENT_ID}/envs`)).status).toBe(403);
  });
});

// ─── Agent cross routes (COS-31.1) ──────────────────────────────────────────

describe("createAdminAuthMiddleware — agent cross routes", () => {
  function crossApp() {
    const app = new Hono<AdminAuthEnv>();
    app.use(
      "*",
      createAdminAuthMiddleware({
        sessionSecret: SESSION_SECRET,
        agentTokenService: {
          validate: async (raw) =>
            raw === VALID_RAW_TOKEN
              ? { agentId: AGENT_ID, kind: "runtime" as const }
              : null,
        },
        adminApiKeys: parseAdminApiKeys(`svc:${SCOPED_TOKEN}:${AGENT_ID}`),
        runtimeTokenPolicy: DEMO_RUNTIME_RULES,
      }),
    );
    app.post("/agents/:id/ask", (c) => c.json({ scope: c.get("scope") }));
    app.post("/agents/:id/envs", (c) => c.json({ ok: true }));
    return app;
  }

  it("lists POST /agents/{id}/ask", () => {
    expect(AGENT_CROSS_ROUTES).toEqual([
      { method: "POST", path: "/agents/{id}/ask" },
    ]);
  });

  for (const [label, token, expectedScope] of [
    ["env-scoped key", SCOPED_TOKEN, { kind: "agent", agentId: AGENT_ID }],
    [
      "DB token",
      VALID_RAW_TOKEN,
      { kind: "agent", agentId: AGENT_ID, tokenKind: "runtime" },
    ],
  ] as const) {
    it(`${label} may POST another agent's /ask (handler binds from)`, async () => {
      const res = await crossApp().request("/agents/other-agent/ask", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        scope: expectedScope,
      });
    });

    it(`${label} is still 403 on another agent's other routes`, async () => {
      const res = await crossApp().request("/agents/other-agent/envs", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
    });
  }
});

describe("createOwnerAwareAuthFactory", () => {
  const ADMIN_TOKEN = "admin-token";
  const MEMBER_KEY = "scoped-token";
  const adminApiKeys = parseAdminApiKeys(
    `root:${ADMIN_TOKEN}:*,svc:${MEMBER_KEY}:${AGENT_ID}`,
  );
  const roles: Record<string, { accountId: string; role: string }> = {
    "owner@x.com": { accountId: "acct-a", role: "owner" },
    "mem@x.com": { accountId: "acct-a", role: "member" },
  };
  const resolver = createCallerScopeResolver({
    getAccountIdByEmail: async (e) => roles[e]?.accountId ?? null,
    listAgentIdsByAccount: async () => [],
    listMemberAgentIds: async () => [],
    getAccountMembershipByEmail: async (e) => roles[e] ?? null,
  });
  const make = (isAdminSession?: (s: { email: string }) => boolean) => {
    const mw = createOwnerAwareAuthFactory({
      sessionSecret: SESSION_SECRET,
      agentTokenService: {
        validate: async (raw: string) =>
          raw === VALID_RAW_TOKEN
            ? ({ agentId: AGENT_ID, kind: "runtime" } as AgentTokenValidated)
            : null,
      },
      adminApiKeys,
      isAdminSession,
    })({ callerScopeResolver: resolver });
    const app = new Hono<AdminAuthEnv>();
    app.use("*", mw);
    app.get("/accounts/:id/x", (c) => {
      try {
        requireAccountConfigure(c, c.req.param("id"));
      } catch {
        return c.json({ error: "no" }, 403);
      }
      return c.json({
        isAdmin: c.get("isAdmin"),
        owned: c.get("ownedAccountId") ?? null,
      });
    });
    return app;
  };
  const jwt = (email: string, isAdmin = false) =>
    sign(
      {
        isAdmin,
        userId: "u",
        email,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
  const get = (
    app: Hono<AdminAuthEnv>,
    path: string,
    headers: Record<string, string> = {},
  ) => app.request(path, { headers });

  it("admits an admin key", async () => {
    const res = await get(make(), "/accounts/acct-b/x", {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { isAdmin: boolean }).isAdmin).toBe(true);
  });
  it("admits an admin session", async () => {
    const res = await get(make(), "/accounts/acct-b/x", {
      Cookie: `admin_session=${await jwt("root@x.com", true)}`,
    });
    expect(res.status).toBe(200);
  });
  it("admits an owner session and records the owned account", async () => {
    const res = await get(make(), "/accounts/acct-a/x", {
      Cookie: `admin_session=${await jwt("owner@x.com")}`,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isAdmin: false, owned: "acct-a" });
  });
  it("owner of another account is admitted but refused by requireAccountConfigure", async () => {
    const res = await get(make(), "/accounts/acct-b/x", {
      Cookie: `admin_session=${await jwt("owner@x.com")}`,
    });
    expect(res.status).toBe(403);
  });
  it("denies a member session and an account-less session", async () => {
    for (const email of ["mem@x.com", "nobody@x.com"]) {
      const res = await get(make(), "/accounts/acct-a/x", {
        Cookie: `admin_session=${await jwt(email)}`,
      });
      expect(res.status).toBe(403);
    }
  });
  it("denies non-admin bearer keys and agent tokens", async () => {
    for (const tok of [MEMBER_KEY, VALID_RAW_TOKEN]) {
      const res = await get(make(), "/accounts/acct-a/x", {
        Authorization: `Bearer ${tok}`,
      });
      expect(res.status).toBe(403);
    }
    expect(
      (
        await get(make(), "/accounts/acct-a/x", {
          Authorization: "Bearer nope",
        })
      ).status,
    ).toBe(401);
  });
  it("401 with no credentials or a bad session", async () => {
    expect((await get(make(), "/accounts/acct-a/x")).status).toBe(401);
    expect(
      (
        await get(make(), "/accounts/acct-a/x", {
          Cookie: "admin_session=garbage",
        })
      ).status,
    ).toBe(401);
  });
});

describe("requireAccountConfigure", () => {
  const ctx = (v: Record<string, unknown>) =>
    ({ get: (k: string) => v[k] }) as never;
  it("admin or matching owned account only", () => {
    expect(() =>
      requireAccountConfigure(ctx({ isAdmin: true }), "a"),
    ).not.toThrow();
    expect(() =>
      requireAccountConfigure(ctx({ ownedAccountId: "a" }), "a"),
    ).not.toThrow();
    expect(() =>
      requireAccountConfigure(ctx({ ownedAccountId: "a" }), "b"),
    ).toThrow();
    expect(() =>
      requireAccountConfigure(ctx({ ownedAccountId: "a" }), undefined),
    ).toThrow();
    expect(() => requireAccountConfigure(ctx({}), "a")).toThrow();
  });
});

describe("createAdminAuthMiddleware — chat scope", () => {
  const CHAT = "chat-token";

  function buildChatApp(): Hono<AdminAuthEnv> {
    const app = buildApp(
      async () => null,
      parseAdminApiKeys(`mcp:${CHAT}:chat`),
    );
    app.get("/chat-api/agents", (c) =>
      c.json({ scope: c.get("scope"), isAdmin: c.get("isAdmin") }),
    );
    app.post("/chat-api/agents/:agentId/threads", (c) => c.json({ ok: true }));
    app.get("/agents", (c) => c.json({ ok: true }));
    app.get("/accounts", (c) => c.json({ ok: true }));
    app.get("/chat-apix", (c) => c.json({ ok: true }));
    return app;
  }

  const call = (method: string, path: string) =>
    buildChatApp().request(path, {
      method,
      headers: { Authorization: `Bearer ${CHAT}` },
    });

  it("is admitted on chat API routes with scope kind chat, never admin", async () => {
    const res = await call("GET", "/chat-api/agents");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      scope: { kind: "chat" },
      isAdmin: false,
    });
    expect((await call("POST", "/chat-api/agents/a1/threads")).status).toBe(
      200,
    );
  });

  it("is refused with 403 on every other route, including agent paths", async () => {
    for (const path of [
      "/agents",
      `/agents/${AGENT_ID}/envs`,
      "/accounts",
      "/test",
      "/chat-apix",
    ]) {
      expect((await call("GET", path)).status).toBe(403);
    }
  });

  it("is not treated as an agent id named chat", async () => {
    const res = await call("GET", "/agents/chat/envs");
    expect(res.status).toBe(403);
  });

  it("isChatApiPath matches the prefix and its subpaths only", () => {
    expect(isChatApiPath(CHAT_API_PREFIX)).toBe(true);
    expect(isChatApiPath(`${CHAT_API_PREFIX}/agents`)).toBe(true);
    expect(isChatApiPath(`${CHAT_API_PREFIX}x`)).toBe(false);
    expect(isChatApiPath("/agents/x/chat-api")).toBe(false);
    expect(CHAT_SCOPE).not.toContain(":");
  });
});
