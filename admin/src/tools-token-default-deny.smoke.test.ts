/**
 * admin/src/tools-token-default-deny.smoke.test.ts
 * Through the real auth middleware: a tools-kind token is denied on admin
 * routes outside /agents/** unless a rule allows it; admin keys and
 * runtime-kind tokens are unchanged.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  type AdminAuthEnv,
  createAdminAuthMiddleware,
  parseAdminApiKeys,
} from "./api-auth.ts";

const AGENT_ID = "agent-1";
const TOOLS = "tools-raw-token";
const RUNTIME = "runtime-raw-token";

function build() {
  const app = new Hono<AdminAuthEnv>();
  app.use(
    "*",
    createAdminAuthMiddleware({
      sessionSecret: "default-deny-smoke-secret-32-bytes!",
      agentTokenService: {
        validate: async (raw: string) =>
          raw === TOOLS
            ? { agentId: AGENT_ID, kind: "tools" as const }
            : raw === RUNTIME
              ? { agentId: AGENT_ID, kind: "runtime" as const }
              : null,
      },
      adminApiKeys: parseAdminApiKeys("admin:admin-key:*"),
      toolsTokenPolicy: [
        { method: "GET", path: "/allowed-thing", decision: "allow" },
      ],
    }),
  );
  app.all("*", (c) => c.json({ ok: true }));
  return app;
}

const call = (path: string, token: string, method = "GET") =>
  build().request(path, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });

describe("tools token default-deny outside /agents", () => {
  for (const path of ["/accounts/acct-1/images", "/github-enterprise/apps"]) {
    it(`tools token gets 403 on ${path}`, async () => {
      expect((await call(path, TOOLS)).status).toBe(403);
    });
    it(`admin key gets 200 on ${path}`, async () => {
      expect((await call(path, "admin-key")).status).toBe(200);
    });
    it(`runtime token is unchanged on ${path}`, async () => {
      expect((await call(path, RUNTIME)).status).toBe(200);
    });
  }

  it("tools token passes where a rule allows it", async () => {
    expect((await call("/allowed-thing", TOOLS)).status).toBe(200);
  });

  it("tools token can GET /doc (platform table rule) but not write it", async () => {
    expect((await call("/doc", TOOLS)).status).toBe(200);
    expect((await call("/doc", TOOLS, "POST")).status).toBe(403);
  });
});
