/**
 * admin/src/cron-run-transcripts-removed.smoke.test.ts
 *
 * The cron-run transcript API (PUT/GET
 * /agents/{id}/crons/{cronId}/runs/{runId}/transcript) was removed
 * (prompt-audit-removal 2.3). The routes are no longer registered, so every
 * caller gets 404 — including on a deployment that still sets the old
 * SHIPWRIGHT_TRANSCRIPT_API_ENABLED / SHIPWRIGHT_LOOP_TRANSCRIPT_AGENT_IDS envs.
 * Uses app.request() — no real server, no real DB.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";

const ADMIN = "admin-key";
const READ = "platform-read-token";
const OPS = "platform-ops-token";
const AGENT_KEY = "agent-1-key";
const PATH = "/agents/agent-1/crons/cron-1/runs/run-1/transcript";

const LEGACY_ENV = {
  SHIPWRIGHT_TRANSCRIPT_API_ENABLED: "enabled",
  SHIPWRIGHT_LOOP_TRANSCRIPT_AGENT_IDS: "agent-1",
} as const;

function makeApp() {
  const deps = {
    agentService: { exists: async () => true },
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    adminApiKeys: parseAdminApiKeys(
      `root:${ADMIN}:*,reader:${READ}:platform.read,operator:${OPS}:platform.ops,a1:${AGENT_KEY}:agent-1`,
    ),
    sessionSecret: "s".repeat(32),
  } as unknown as AdminDeps;
  return createAdminApp(deps);
}

describe("removed cron-run transcript routes", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const [k, v] of Object.entries(LEGACY_ENV)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });

  afterEach(() => {
    for (const k of Object.keys(LEGACY_ENV)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("registers no transcript route", () => {
    const app = makeApp();
    expect(app.routes.some((r) => r.path.endsWith("/transcript"))).toBe(false);
  });

  it("404s GET for every caller and PUT for every write-capable caller, even with the legacy envs set", async () => {
    const app = makeApp();
    for (const token of [ADMIN, READ, OPS, AGENT_KEY]) {
      const auth = { Authorization: `Bearer ${token}` };
      expect((await app.request(PATH, { headers: auth })).status).toBe(404);
      // platform.read and platform.ops are refused this write by the scope
      // middleware (403) before routing, as for any unknown agent path, so
      // only write-capable callers can observe the 404.
      if (token === READ || token === OPS) continue;
      const put = await app.request(PATH, {
        method: "PUT",
        body: JSON.stringify({ body: "x", truncated: false, redactions: 0 }),
        headers: { ...auth, "Content-Type": "application/json" },
      });
      expect(put.status).toBe(404);
    }
  });
});
