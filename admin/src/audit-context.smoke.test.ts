/**
 * admin/src/audit-context.smoke.test.ts
 * The audit context is populated for each caller kind, behind the real admin
 * auth middleware. Uses app.request() — no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { createAdminAuthMiddleware, parseAdminApiKeys } from "./api-auth.ts";
import {
  type AuditContextEnv,
  auditContextMiddleware,
  getAuditContext,
} from "./audit-context.ts";

const SECRET = "test-session-secret-exactly-32-bytes!";

function build() {
  const app = new Hono<AuditContextEnv>();
  app.use("*", auditContextMiddleware({ env: {} }));
  // biome-ignore lint/suspicious/noExplicitAny: env typing differs between the two middlewares
  (app as any).use(
    "/agents/*",
    createAdminAuthMiddleware({
      sessionSecret: SECRET,
      adminApiKeys: parseAdminApiKeys(
        "root:tok-admin:*,ro:tok-read:platform.read,ops:tok-ops:platform.ops,bot:tok-agent:agent-1",
      ),
      agentTokenService: { validate: async () => null },
    }),
  );
  app.get("/agents/agent-1/envs", (c) => c.json(getAuditContext(c)));
  app.get("/open", (c) => c.json(getAuditContext(c)));
  return app;
}

async function ctx(path: string, headers: Record<string, string> = {}) {
  const res = await build().request(path, {
    headers: { "user-agent": "smoke/1", ...headers },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("x-request-id")).toBeTruthy();
  return res.json();
}

describe("audit context per caller kind", () => {
  const cases: Array<[string, string]> = [
    ["admin", "tok-admin"],
    ["platform-read", "tok-read"],
    ["agent", "tok-agent"],
  ];
  for (const [kind, tok] of cases) {
    it(`bearer ${kind}`, async () => {
      const body = await ctx("/agents/agent-1/envs", {
        Authorization: `Bearer ${tok}`,
      });
      expect(body.actor.kind).toBe(kind);
      expect(body.actor.email).toBeNull();
      expect(body.userAgent).toBe("smoke/1");
      expect(body.requestId).toBeTruthy();
      expect(body.ip).toBeTruthy();
    });
  }

  it("session cookie carries the email", async () => {
    const jwt = await sign(
      {
        isAdmin: true,
        userId: "u1",
        email: "admin@example.com",
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SECRET,
      "HS256",
    );
    const body = await ctx("/agents/agent-1/envs", {
      Cookie: `admin_session=${jwt}`,
    });
    expect(body.actor.kind).toBe("session");
    expect(body.actor.email).toBe("admin@example.com");
  });

  it("no auth still has a context", async () => {
    const body = await ctx("/open");
    expect(body.actor.kind).toBe("system");
    expect(body.requestId).toBeTruthy();
  });
});
