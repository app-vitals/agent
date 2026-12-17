/**
 * admin/src/config-secrets-scope.smoke.test.ts
 *
 * GET /agents/:id/config returns env and GitHub App credentials only to an
 * admin, the agent's own runtime-kind token, or an env key scoped to that
 * agent. Everyone else gets env {} and no apps; the rest of the bundle is
 * unchanged. In-process app.request, in-memory fakes, no DB.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { sign } from "hono/jwt";
import { hashToken } from "./agent-tokens.ts";
import { createAgentRuntimeApp } from "./api.ts";

const ID = "agent-1";
const SESSION_SECRET = "s".repeat(32);

const agent = {
  id: ID,
  repos: ["org/repo"],
  reviewAuthorAllowlist: [],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  memberEmails: [],
  specialty: "general",
  autoPostReviews: false,
  allowSelfReview: false,
  minConfidence: 0,
  maxFindings: 0,
  cleanupMergedWorktrees: false,
  cleanupAfterDays: 0,
};

const keys = new Map([
  [hashToken("admin-key"), { name: "admin", scope: "*" }],
  [hashToken("read-key"), { name: "ro", scope: "platform.read" }],
  [hashToken("ops-key"), { name: "ops", scope: "platform.ops" }],
  [hashToken("own-key"), { name: "own", scope: ID }],
]);

const app = createAgentRuntimeApp({
  agentEnvService: {
    getConfigBundle: async () => ({
      env: { SECRET_KEY: "s3cr3t" },
      allowedTools: ["Read"],
    }),
  },
  agentCronJobService: { list: async () => [] },
  agentService: { getById: async () => agent },
  agentPluginService: { listEnabled: async () => [] },
  agentGitHubAppService: {
    listCredentials: async () => [
      { appId: "1", privateKey: "pem", installationId: "2" },
    ],
  },
  // Mounted at /{id}/config here (production: /agents/{id}/config, allowed for tools tokens).
  toolsTokenPolicy: [
    { method: "GET", path: "/{id}/config", decision: "allow" },
  ],
  agentTokenService: {
    validate: async (raw: string) =>
      raw === "runtime-token"
        ? { agentId: ID, kind: "runtime" as const }
        : raw === "tools-token"
          ? { agentId: ID, kind: "tools" as const }
          : null,
  },
  adminApiKeys: keys,
  sessionSecret: SESSION_SECRET,
} as unknown as Parameters<typeof createAgentRuntimeApp>[0]);

const get = (headers: Record<string, string>) =>
  app.request(`/${ID}/config`, { headers });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

type Bundle = {
  env: Record<string, string>;
  apps?: unknown[];
  allowedTools: string[];
  repos: string[];
};

async function bundleFor(headers: Record<string, string>): Promise<Bundle> {
  const res = await get(headers);
  expect(res.status).toBe(200);
  return (await res.json()) as Bundle;
}

const SECRET = { SECRET_KEY: "s3cr3t" };

afterEach(() => {
  /* spies restored per test */
});

describe("config secrets scope", () => {
  it("admin key, admin session, runtime token and own env key get env and apps", async () => {
    const adminSession = await sign(
      {
        isAdmin: true,
        userId: "u1",
        email: "a@example.com",
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    for (const h of [
      bearer("admin-key"),
      bearer("runtime-token"),
      bearer("own-key"),
      { Cookie: `admin_session=${adminSession}` },
    ]) {
      const b = await bundleFor(h);
      expect(b.env).toEqual(SECRET);
      expect(b.apps?.length).toBe(1);
    }
  });

  it("platform.read, platform.ops and tools tokens get env {} and no apps; rest unchanged", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const t of ["read-key", "tools-token"]) {
        const b = await bundleFor(bearer(t));
        expect(b.env).toEqual({});
        expect(b.apps).toEqual([]);
        expect(b.allowedTools).toEqual(["Read"]);
        expect(b.repos).toEqual(["org/repo"]);
      }
      // platform.ops is read-capable for GET too
      const ops = await get(bearer("ops-key"));
      expect(((await ops.json()) as Bundle).env).toEqual({});
    } finally {
      warn.mockRestore();
    }
  });

  // The runtime app wires no membership lookup, so a non-admin session never
  // reaches the handler: pin the 403. The handler's withholding branch for
  // sessions is pinned by canReadConfigSecrets(undefined, false) in
  // tools-token-policy.unit.test.ts.
  it("non-admin session gets 403 and no bundle", async () => {
    const cookie = await sign(
      {
        isAdmin: false,
        userId: "u2",
        email: "m@example.com",
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await get({ Cookie: `admin_session=${cookie}` });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).not.toContain("s3cr3t");
      expect(text).not.toContain("pem");
    } finally {
      warn.mockRestore();
    }
  });

  it("logs a warning with caller kind and agent id, never a value, for non-tools callers", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await get(bearer("read-key"));
      const msgs = warn.mock.calls.map((c) => String(c[0]));
      const hit = msgs.find((m) => m.includes("withheld"));
      expect(hit).toContain("platform-read");
      expect(hit).toContain(ID);
      expect(msgs.join("\n")).not.toContain("s3cr3t");
      warn.mockClear();
      await get(bearer("tools-token"));
      expect(warn.mock.calls.length).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });
});
