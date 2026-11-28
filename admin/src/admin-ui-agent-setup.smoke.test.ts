/** Smoke tests (app.request()) for GET /admin/agents/:id/setup (SWI-17.1). */
import { describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
  SESSION_SECRET,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";

function setup(env: Record<string, string>) {
  return createAdminUIApp(
    makeMockDeps({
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
    expect(body).toContain(`/admin/agents/${AGENT_ID}/access`);
  });

  it("shows the all-done state when fully connected", async () => {
    const res = await get(
      setup({ SLACK_APP_TOKEN: "x", GH_APP_ID: "1" }),
      await makeSessionCookie(SESSION_SECRET),
    );
    const body = await res.text();
    expect(body).toContain("All set");
    expect(body).toContain(`/admin/agents/${AGENT_ID}"`);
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
