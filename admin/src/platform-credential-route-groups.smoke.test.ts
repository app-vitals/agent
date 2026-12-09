/**
 * admin/src/platform-credential-route-groups.smoke.test.ts
 *
 * The temporary operator endpoint that switches a platform credential route
 * group on or off for one agent (CREDENTIAL-HIDING-10.2), through the real
 * admin route table, auth middleware and audit middleware in-process
 * (app.request): the authorization matrix, input validation and the audit
 * entry. The group service is an in-memory double (no DB).
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { ApiError } from "./errors.ts";

const ID = "agent-1";
const OTHER = "agent-2";
const SECRET = "s".repeat(32);
const ADMIN = "admin-key";
const OPS = "ops-key";
const READ = "read-key";
const RUNTIME = "runtime-token";
const TOOLS = "tools-token";
const MEMBER_EMAIL = "member@example.com";
const url = (group: string, id = ID) =>
  `/agents/${id}/credential-route-groups/${group}`;

function build(opts: { configured?: boolean } = {}) {
  const calls: Array<[string, string, boolean]> = [];
  const on = new Set<string>();
  const rows: Array<Record<string, unknown>> = [];
  const recorder = new AuditRecorder({
    prisma: {
      adminAuditEvent: {
        create: (async ({ data }: { data: Record<string, unknown> }) => {
          rows.push(data);
          return data;
        }) as never,
      },
    },
    log: () => {},
    logError: () => {},
  });
  const agentCredentialRouteGroupService = {
    setPlatformGroup: async (id: string, group: string, enabled: boolean) => {
      calls.push([id, group, enabled]);
      if (group !== "api") throw new ApiError(422, "unknown group");
      if (enabled) on.add(group);
      else on.delete(group);
      return [...on];
    },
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
        getDetail: async (id: string) => ({
          id,
          selfHosted: false,
          accountId: "acct-1",
        }),
      },
      agentTokenService: {
        validate: async (raw: string) =>
          raw === RUNTIME
            ? { agentId: ID, kind: "runtime" as const }
            : raw === TOOLS
              ? { agentId: ID, kind: "tools" as const }
              : null,
      },
      agentMemberService: {
        exists: async (agentId: string, email: string) =>
          agentId === ID && email === MEMBER_EMAIL,
        listByEmail: async (email: string) =>
          email === MEMBER_EMAIL
            ? [
                {
                  id: "m1",
                  agentId: ID,
                  email,
                  memberId: "member-1",
                  createdAt: new Date(0),
                },
              ]
            : [],
      },
      ...(opts.configured === false
        ? {}
        : { agentCredentialRouteGroupService }),
      sessionSecret: SECRET,
      adminApiKeys: parseAdminApiKeys(
        `admin:${ADMIN}:*,ops:${OPS}:platform.ops,read:${READ}:platform.read`,
      ),
    } as unknown as AdminDeps),
  );
  return { root, calls, rows };
}

type Built = ReturnType<typeof build>;

const put = (
  b: Built,
  token: string | null,
  path: string,
  body: unknown = { enabled: true },
  cookie?: string,
) =>
  b.root.request(path, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: `admin_session=${cookie}` } : {}),
    },
    body: JSON.stringify(body),
  });

const session = (isAdmin: boolean) =>
  sign(
    {
      isAdmin,
      userId: "user-1",
      email: isAdmin ? "admin@example.com" : MEMBER_EMAIL,
      name: "User",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SECRET,
    "HS256",
  );

describe("PUT /agents/{id}/credential-route-groups/{group}", () => {
  it("an admin key and a platform.ops key switch a group on and off", async () => {
    for (const token of [ADMIN, OPS]) {
      const b = build();
      const on = await put(b, token, url("api"), { enabled: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toEqual({ groups: ["api"] });
      const off = await put(b, token, url("api"), { enabled: false });
      expect(off.status).toBe(200);
      expect(await off.json()).toEqual({ groups: [] });
      expect(b.calls).toEqual([
        [ID, "api", true],
        [ID, "api", false],
      ]);
    }
  });

  it("an admin session may switch a group", async () => {
    const b = build();
    const res = await put(
      b,
      null,
      url("api"),
      { enabled: true },
      await session(true),
    );
    expect(res.status).toBe(200);
    expect(b.calls).toEqual([[ID, "api", true]]);
  });

  it("403 for runtime and tools tokens, platform.read and a non-admin member; the service is never called", async () => {
    const b = build();
    for (const token of [RUNTIME, TOOLS, READ]) {
      expect((await put(b, token, url("api"))).status).toBe(403);
    }
    const member = await put(
      b,
      null,
      url("api"),
      { enabled: true },
      await session(false),
    );
    expect(member.status).toBe(403);
    expect(b.calls).toEqual([]);
    // Denied attempts are audited as 403s, with no group detail.
    expect(b.rows.map((r) => r.statusCode)).toEqual([403, 403, 403, 403]);
    expect(JSON.stringify(b.rows)).not.toContain("enabled");
  });

  it("an agent token cannot reach another agent's switch either", async () => {
    const b = build();
    expect((await put(b, RUNTIME, url("api", OTHER))).status).toBe(403);
    expect(b.calls).toEqual([]);
  });

  it("401 without credentials", async () => {
    const b = build();
    expect((await put(b, null, url("api"))).status).toBe(401);
  });

  it("422 on an unknown group; 400 on a body without a boolean enabled", async () => {
    const b = build();
    expect((await put(b, ADMIN, url("nope"))).status).toBe(422);
    for (const body of [{}, { enabled: "yes" }]) {
      expect((await put(b, ADMIN, url("api"), body)).status).toBe(400);
    }
  });

  it("503 when the credential route service is not configured", async () => {
    const b = build({ configured: false });
    expect((await put(b, ADMIN, url("api"))).status).toBe(503);
  });

  it("records one audit entry with the group and flag only", async () => {
    const b = build();
    expect((await put(b, OPS, url("api"), { enabled: true })).status).toBe(200);
    expect(b.rows).toHaveLength(1);
    expect(b.rows[0]).toMatchObject({
      action: "agent.credential-route-group.update",
      targetType: "credential-route-group",
      targetId: "api",
      agentId: ID,
    });
    expect(JSON.stringify(b.rows[0]?.detail)).toContain('"enabled":true');
  });

  it("a rejected call stages no group detail", async () => {
    const b = build();
    await put(b, ADMIN, url("nope"));
    expect(JSON.stringify(b.rows)).not.toContain("enabled");
  });
});
