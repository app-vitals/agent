/**
 * admin/src/agent-config-fix-links.unit.test.ts
 * The `fixLinks` of GET /agents/{id}/config: set only with a configured public
 * base URL, and pointing where the agent overview points.
 */

import { describe, expect, it } from "bun:test";
import { conditionRows } from "./admin-ui-agent-configured.ts";
import { agentSectionPath } from "./admin-ui-pages.ts";
import { type AgentRuntimeDeps, createAgentRuntimeApp } from "./api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";

const BASE = "https://admin.example.com";

async function configBundle(extra: Partial<AgentRuntimeDeps>) {
  const app = createAgentRuntimeApp({
    agentEnvService: { getConfigBundle: async () => null },
    agentCronJobService: { list: async () => [] },
    agentService: {
      getById: async (id: string) => ({ id, repos: [], specialty: "coding" }),
    },
    agentPluginService: { listEnabled: async () => [] },
    sessionSecret: "test-admin-session-secret-32-bytes!",
    adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    agentTokenService: { validate: async () => null },
    ...extra,
  } as never);
  const res = await app.request("/a1/config", {
    headers: { Authorization: "Bearer tok-admin" },
  });
  expect(res.status).toBe(200);
  return res.json();
}

describe("GET /agents/:id/config fixLinks", () => {
  it("is absent without a configured base URL", async () => {
    expect(await configBundle({})).not.toHaveProperty("fixLinks");
    expect(await configBundle({ adminAppBaseUrl: "" })).not.toHaveProperty(
      "fixLinks",
    );
  });

  for (const modelSignInAvailable of [true, false]) {
    it(`matches the overview links with model sign-in ${modelSignInAvailable ? "available" : "unavailable"}`, async () => {
      const rows = conditionRows(
        {
          conditions: [
            { type: "model-login-rejected", runtime: "claude" },
            { type: "github-login-missing" },
          ],
          reportedAt: new Date(0),
          now: new Date(0),
          timezone: "UTC",
          modelSignInAvailable,
        },
        (section) => agentSectionPath("a1", section),
      );

      const { fixLinks } = await configBundle({
        adminAppBaseUrl: `${BASE}/`,
        modelSignInAvailable,
      });

      expect(fixLinks).toEqual({
        modelLogin: `${BASE}${rows[0]?.href}`,
        githubLogin: `${BASE}${rows[1]?.href}`,
      });
    });
  }
});
