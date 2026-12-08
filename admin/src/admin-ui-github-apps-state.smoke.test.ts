/**
 * admin/src/admin-ui-github-apps-state.smoke.test.ts
 * Smoke tests (app.request()) for per-account GitHub Apps state on the agent
 * page: the real fallback-aware probe over a fake App service, the agent's
 * accountId passed through, an account's own App winning over the
 * deployment-wide one. No DB, no network.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { githubAppsStateProbe } from "./github-installation-wiring.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { "Content-Type": "application/json" },
  });

type Role = "lookup" | "installer";
/** key: `${role}:${accountId | "deployment"}` */
type Rows = Partial<Record<`${Role}:${string}`, true>>;

/** Fake App service with the real get() semantics: own row, else deployment-wide. */
function fakeAppService(rows: Rows) {
  const find = (role: Role, accountId?: string | null): boolean =>
    Boolean(
      (accountId && rows[`${role}:${accountId}`]) || rows[`${role}:deployment`],
    );
  return {
    get: async (role: Role, accountId?: string | null) =>
      find(role, accountId) ? { enterpriseSlug: "ent" } : null,
    getPrivateKey: async (role: Role, accountId?: string | null) =>
      find(role, accountId) ? "pem" : null,
  };
}

function setup(
  rows: Rows,
  accountId: string | null = "acct-1",
  enterpriseCalls?: string[],
) {
  const base = makeMockDeps();
  const deps = makeMockDeps({
    agentService: {
      ...base.agentService,
      getDetail: async () => ({
        id: AGENT_ID,
        name: "Test Agent",
        slackId: "U123456",
        selfHosted: false,
        specialty: resolveDefaultSpecialtyName(),
        accountId,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: [],
        githubUsername: "octo",
      }),
    },
    agentGitHubAppService: {
      getPrimary: async () => ({
        appId: "123",
        slug: null,
        clientId: null,
        installationId: null,
      }),
      applyAppPatch: async () => null,
      create: async () => ({}) as never,
    },
    githubAppsState: githubAppsStateProbe({
      appService: fakeAppService(rows) as never,
    }),
    // The old deployment-wide status path must no longer drive the state.
    githubEnterpriseApi: (path: string) => {
      if (path.startsWith("/github-enterprise/orgs")) {
        enterpriseCalls?.push(path);
        return json({ error: "stub" }, 502);
      }
      return json({ configured: false, installer: null, lookup: null });
    },
    agentsApi: () => json({ appId: 123, orgs: [{ org: "acme", repos: [] }] }),
  } as never);
  return createAdminUIApp(deps);
}

describe("admin UI — GitHub Apps state per account", () => {
  let admin: string;
  let member: string;
  beforeAll(async () => {
    admin = await makeSessionCookie();
    member = await makeSessionCookie(
      undefined,
      "sub-2",
      "other@example.com",
      false,
    );
  });
  const get = (app: ReturnType<typeof setup>, cookie: string) =>
    app.request(`/admin/agents/${AGENT_ID}/access`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });

  it("regression: lookup App only on the viewing account, nothing deployment-wide, still renders Apps and Sync cards", async () => {
    const res = await get(setup({ "lookup:acct-1": true }), admin);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="github-installation-card"');
    expect(html).toContain('id="github-install-card"');
    expect(html).toContain('data-reason="lookup-only"');
  });

  it("another account's lookup App does not leak to the viewed agent's account", async () => {
    const res = await get(setup({ "lookup:acct-1": true }, "acct-2"), admin);
    const html = await res.text();
    expect(html).toContain(
      "is not configured, so repo access cannot be checked",
    );
  });

  it("an account's own installer App plus deployment-wide lookup resolves per role to both", async () => {
    const res = await get(
      setup({ "lookup:deployment": true, "installer:acct-1": true }),
      admin,
    );
    const html = await res.text();
    expect(html).toContain('id="github-sync-btn"');
    expect(html).not.toContain('data-reason="lookup-only"');
  });

  it("falls back to the deployment-wide Apps when the account has none", async () => {
    const res = await get(
      setup({ "lookup:deployment": true, "installer:deployment": true }),
      admin,
    );
    const html = await res.text();
    expect(html).toContain('id="github-installation-card"');
    expect(html).toContain('id="github-sync-btn"');
  });

  it("no Apps configured anywhere: an admin still gets lookup_missing, not hidden cards", async () => {
    const res = await get(setup({}), admin);
    const html = await res.text();
    expect(html).toContain('id="github-installation-card"');
    expect(html).toContain(
      "is not configured, so repo access cannot be checked",
    );
    expect(html).not.toContain('id="github-sync-btn"');
  });

  it("non-admin gets no state", async () => {
    const res = await get(setup({ "lookup:acct-1": true }), member);
    const html = await res.text();
    expect(html).not.toContain('id="github-installation-card"');
  });
});

describe("admin UI — enterprise org calls carry the agent's account", () => {
  let admin: string;
  beforeAll(async () => {
    admin = await makeSessionCookie();
  });
  const send = (
    app: ReturnType<typeof setup>,
    path: string,
    method = "GET",
    body?: string,
  ) =>
    app.request(`/admin/agents/${AGENT_ID}${path}`, {
      method,
      headers: {
        Cookie: `admin_session=${admin}`,
        ...(body
          ? { "Content-Type": "application/x-www-form-urlencoded" }
          : {}),
      },
      ...(body ? { body } : {}),
    });
  const drive = async (accountId: string | null) => {
    const calls: string[] = [];
    const app = setup({ "installer:acct 1": true }, accountId, calls);
    await send(app, "/github-orgs?appId=7");
    await send(app, "/github-orgs/acme/install", "POST", "appId=7");
    await send(app, "/github-orgs/acme/uninstall-confirm?appId=7");
    await send(
      app,
      "/github-orgs/acme/uninstall",
      "POST",
      "confirmRemovals=true",
    );
    return calls;
  };

  it("an agent on an account passes its encoded accountId to the orgs, install and uninstall calls", async () => {
    expect(await drive("acct 1")).toEqual([
      `/github-enterprise/orgs?agentId=${AGENT_ID}&appId=7&accountId=acct%201`,
      "/github-enterprise/orgs/acme/install?accountId=acct%201",
      `/github-enterprise/orgs/acme/install?agentId=${AGENT_ID}&appId=7&accountId=acct%201&preview=true`,
      `/github-enterprise/orgs/acme/install?agentId=${AGENT_ID}&confirmRemovals=true&accountId=acct%201`,
    ]);
  });

  it("an agent with no account keeps the deployment-wide calls", async () => {
    expect(await drive(null)).toEqual([
      `/github-enterprise/orgs?agentId=${AGENT_ID}&appId=7`,
      "/github-enterprise/orgs/acme/install",
      `/github-enterprise/orgs/acme/install?agentId=${AGENT_ID}&appId=7&preview=true`,
      `/github-enterprise/orgs/acme/install?agentId=${AGENT_ID}&confirmRemovals=true`,
    ]);
  });
});
