/**
 * admin/src/github-enterprise-api-apps.unit.test.ts
 * Unit tests for how install/uninstall pick the agent's App: several Apps need
 * an appId, one defaults, an unknown appId is 404. The installer App is absent
 * for the failing cases so a wrong resolution would surface as a 409, and the
 * fetch seam throws so no case can reach GitHub.
 */

import { describe, expect, it } from "bun:test";
import { parseAdminApiKeys } from "./api-auth.ts";
import {
  createGithubEnterpriseApp,
  type GithubEnterpriseApiDeps,
} from "./github-enterprise-api.ts";

const row = (id: string, appId: string) => ({
  id,
  appId,
  slug: `app-${appId}`,
  clientId: null,
});

function build(apps: ReturnType<typeof row>[]) {
  const deps = {
    appService: {
      get: async () => ({ role: "installer" }),
      getPrivateKey: async () => null,
    },
    agentService: { getSummary: async (id: string) => ({ id }) },
    agentEnvService: { getByAgentId: async () => null },
    agentGitHubAppService: { list: async () => apps },
    uninstall: {
      agents: { get: async () => null, setRepos: async () => {} },
      audit: { write: async () => "a" },
    },
    sessionSecret: "test-secret-32chars-for-ghe-api!!",
    adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    agentTokenService: { validate: async () => null },
    fetchFn: (async () => {
      throw new Error("network");
    }) as unknown as typeof fetch,
  } as unknown as GithubEnterpriseApiDeps;
  return createGithubEnterpriseApp(deps);
}

const H = { Authorization: "Bearer tok-admin" };
const install = (app: ReturnType<typeof build>, body: object) =>
  app.request("/github-enterprise/orgs/o/install", {
    method: "POST",
    headers: { ...H, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const uninstall = (app: ReturnType<typeof build>, q: string) =>
  app.request(`/github-enterprise/orgs/o/install?agentId=a${q}`, {
    method: "DELETE",
    headers: H,
  });

describe("agent App selection", () => {
  const two = [row("r1", "1"), row("r2", "2")];

  it("422 without appId when the agent has several Apps", async () => {
    const app = build(two);
    expect((await install(app, { agentId: "a" })).status).toBe(422);
    expect((await uninstall(app, "")).status).toBe(422);
  });

  it("404 for an appId the agent does not have", async () => {
    const app = build(two);
    expect((await install(app, { agentId: "a", appId: "9" })).status).toBe(404);
    expect((await uninstall(app, "&appId=9")).status).toBe(404);
  });

  it("a named or only App passes selection and reaches the lookup", async () => {
    // Past selection the missing client id leads to the public lookup, which
    // the throwing fetch turns into 504 (never 404 or the "pass appId" 422).
    const named = await install(build(two), { agentId: "a", appId: "2" });
    expect(named.status).toBe(504);
    const only = await install(build([row("r1", "1")]), { agentId: "a" });
    expect(only.status).toBe(504);
  });
});
