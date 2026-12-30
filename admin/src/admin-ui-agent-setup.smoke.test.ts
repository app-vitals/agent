/** Smoke tests (app.request()) for GET /admin/agents/:id/setup (SWI-17.1). */
import { describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeFakeRuntimeCredentials,
  makeMockDeps,
  makeSessionCookie,
  SESSION_SECRET,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";

function setup(
  env: Record<string, string>,
  hasApp = false,
  recordNames: string[] = [],
) {
  return createAdminUIApp(
    makeMockDeps({
      agentRuntimeCredentialService: makeFakeRuntimeCredentials(recordNames),
      agentGitHubAppService: {
        getPrimary: async () =>
          hasApp
            ? { appId: "1", slug: null, clientId: null, installationId: null }
            : null,
        applyAppPatch: async () => null,
        create: async () => ({}) as never,
      } as never,
      agentEnvService: {
        getByAgentId: async () => ({ env, secretKeys: [] }),
        upsert: async () => {},
        patch: async () => {},
        deleteKey: async () => {},
        getConfigBundle: async () => null,
      },
    }),
  );
}

const get = async (app: ReturnType<typeof setup>, cookie: string) =>
  app.request(`/admin/agents/${AGENT_ID}/setup`, {
    headers: { Cookie: `admin_session=${cookie}` },
  });

describe("GET /admin/agents/:id/setup", () => {
  it("lists outstanding steps for an unconnected agent", async () => {
    const res = await get(setup({}), await makeSessionCookie(SESSION_SECRET));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Slack: not connected");
    expect(body).toContain("GitHub: not connected");
    expect(body).toContain(`/admin/agents/${AGENT_ID}/connections`);
  });

  it("shows the all-done state when fully connected", async () => {
    const res = await get(
      setup({}, true, ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]),
      await makeSessionCookie(SESSION_SECRET),
    );
    const body = await res.text();
    expect(body).toContain("All set");
    expect(body).toContain(`/admin/agents/${AGENT_ID}"`);
  });

  it("a bundle-only SLACK_APP_TOKEN does not count as connected", async () => {
    const res = await get(
      setup({ SLACK_APP_TOKEN: "x" }, true),
      await makeSessionCookie(SESSION_SECRET),
    );
    const body = await res.text();
    expect(body).toContain("Slack: not connected");
    expect(body).not.toContain("All set");
  });

  it("403s a user without agent access", async () => {
    const cookie = await makeSessionCookie(
      SESSION_SECRET,
      "sub-2",
      "member@example.com",
      false,
    );
    const res = await get(setup({}), cookie);
    expect(res.status).toBe(403);
  });
});
