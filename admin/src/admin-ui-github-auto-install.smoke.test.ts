/**
 * admin/src/admin-ui-github-auto-install.smoke.test.ts
 * Smoke tests (app.request()) for SWI-16.1: the connect-github callback
 * auto-installs the App on the cookie's org via the stubbed enterprise API.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
  SESSION_SECRET,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const GITHUB_PROVISION_STATE_COOKIE = "github_provision_state";

type Configured = "both" | "installer-only" | "none";

function setup(opts: {
  configured?: Configured;
  accountId?: string;
  install?: (path: string, init?: RequestInit) => Response | Promise<Response>;
}) {
  const installCalls: { path: string; body: unknown }[] = [];
  const base = makeMockDeps();
  const deps = makeMockDeps({
    ...(opts.accountId
      ? {
          agentService: {
            ...base.agentService,
            getDetail: async (id: string) => ({
              ...(await base.agentService.getDetail(id)),
              accountId: opts.accountId,
            }),
          },
        }
      : {}),
    githubAppClient: {
      exchangeManifestCode: async () => ({
        appId: "1",
        slug: "my-app",
        pem: "pem",
        clientId: "cid",
        clientSecret: "secret",
      }),
    },
    githubEnterpriseApi: async (path: string, init?: RequestInit) => {
      if (path === "/github-enterprise/apps") {
        const c = opts.configured ?? "both";
        return json(
          c === "none"
            ? { configured: false, installer: null, lookup: null }
            : {
                configured: true,
                installer: { role: "installer" },
                lookup: c === "both" ? { role: "lookup" } : null,
              },
        );
      }
      installCalls.push({
        path,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return opts.install ? opts.install(path, init) : json({ created: true });
    },
    githubAppsState: async () => {
      const c = opts.configured ?? "both";
      return c === "both" ? "both" : "lookup_missing";
    },
    agentsApi: () => json({}),
  } as never);
  return { app: createAdminUIApp(deps), installCalls };
}

describe("admin UI — connect-github callback auto-install (SWI-16.1)", () => {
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

  async function callback(
    app: ReturnType<typeof setup>["app"],
    cookie: string,
  ) {
    const now = Math.floor(Date.now() / 1000);
    const state = await sign(
      { agentId: AGENT_ID, githubOrg: "my-org", iat: now, exp: now + 300 },
      SESSION_SECRET,
      "HS256",
    );
    return app.request(
      `/admin/agents/${AGENT_ID}/connect-github/callback?code=c`,
      {
        headers: {
          Cookie: `admin_session=${cookie}; ${GITHUB_PROVISION_STATE_COOKIE}=${state}`,
        },
      },
    );
  }

  it("admin + both apps → installs on the cookie org and renders success", async () => {
    const { app, installCalls } = setup({});
    const res = await callback(app, admin);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("GitHub App installed!");
    expect(html).toContain(`href="/admin/agents/${AGENT_ID}/setup"`);
    expect(html).not.toContain("installations/new");
    expect(installCalls).toEqual([
      {
        path: "/github-enterprise/orgs/my-org/install",
        body: { agentId: AGENT_ID },
      },
    ]);
  });

  it("agent on an account → install call carries its encoded accountId", async () => {
    const { app, installCalls } = setup({ accountId: "acct 1" });
    const html = await (await callback(app, admin)).text();
    expect(html).toContain("GitHub App installed!");
    expect(installCalls).toEqual([
      {
        path: "/github-enterprise/orgs/my-org/install?accountId=acct%201",
        body: { agentId: AGENT_ID },
      },
    ]);
  });

  it("created:false → renders already installed", async () => {
    const { app } = setup({ install: () => json({ created: false }) });
    const html = await (await callback(app, admin)).text();
    expect(html).toContain("already installed");
    expect(html).not.toContain("installations/new");
  });

  it("non-2xx install → manual page with a warning", async () => {
    const { app } = setup({ install: () => json({ error: "nope" }, 502) });
    const html = await (await callback(app, admin)).text();
    expect(html).toContain("https://github.com/apps/my-app/installations/new");
    expect(html).toContain("Automatic installation failed");
  });

  it("thrown install (null response) → manual page with a warning", async () => {
    const { app } = setup({
      install: () => {
        throw new Error("boom");
      },
    });
    const html = await (await callback(app, admin)).text();
    expect(html).toContain("installations/new");
    expect(html).toContain("Automatic installation failed");
  });

  for (const configured of ["installer-only", "none"] as const) {
    it(`enterprise ${configured} → manual page, no install call, no warning`, async () => {
      const { app, installCalls } = setup({ configured });
      const html = await (await callback(app, admin)).text();
      expect(html).toContain("installations/new");
      expect(html).not.toContain("Automatic installation failed");
      expect(installCalls).toEqual([]);
    });
  }

  it("non-admin viewer → manual page, no install call", async () => {
    const { app, installCalls } = setup({});
    const res = await callback(app, member);
    if (res.status === 200) {
      const html = await res.text();
      expect(html).toContain("installations/new");
      expect(html).not.toContain("Automatic installation failed");
    }
    expect(installCalls).toEqual([]);
  });
});
