/**
 * admin/src/admin-ui-github-identity.smoke.test.ts
 * Smoke tests (app.request()) for the GHE-2.5 GitHub username form post on the
 * agent detail page. The GHE-1.3 status and the agents
 * API are stubbed seams; no DB, no network.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function setup(opts: {
  configured?: boolean | "installer-only";
  agentsApi?: (path: string, init?: RequestInit) => Response;
  enterpriseApi?: (path: string, init?: RequestInit) => Response;
  installRepoChoices?: (
    agentId: string,
    orgs: string[],
  ) => Promise<Record<string, string[]>>;
  agentGitHubAppService?: unknown;
}) {
  const calls: { path: string; init?: RequestInit }[] = [];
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
    ...(opts.installRepoChoices
      ? { installRepoChoices: opts.installRepoChoices }
      : {}),
    ...(opts.agentGitHubAppService
      ? { agentGitHubAppService: opts.agentGitHubAppService }
      : {}),
    githubEnterpriseApi: (path: string, init?: RequestInit) => {
      if (path !== "/github-enterprise/apps" && opts.enterpriseApi) {
        calls.push({ path, init });
        return opts.enterpriseApi(path, init);
      }
      return json(
        opts.configured === false
          ? { configured: false, installer: null, lookup: null }
          : opts.configured === "installer-only"
            ? {
                configured: true,
                installer: { role: "installer" },
                lookup: null,
              }
            : {
                configured: true,
                installer: { role: "installer" },
                lookup: { role: "lookup" },
              },
      );
    },
    githubAppsState: async () =>
      opts.configured === false || opts.configured === "installer-only"
        ? "lookup_missing"
        : "both",
    agentsApi: (path: string, init?: RequestInit) => {
      calls.push({ path, init });
      return opts.agentsApi ? opts.agentsApi(path, init) : json({});
    },
  } as never);
  return { app: createAdminUIApp(deps), calls };
}

describe("admin UI — GitHub identity (GHE-2.5)", () => {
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
  // The username row is on Overview, the GitHub card on Connections.
  const get = async (app: ReturnType<typeof setup>["app"], cookie: string) => {
    const pages = await Promise.all(
      ["", "/connections"].map((tab) =>
        app.request(`/admin/agents/${AGENT_ID}${tab}`, {
          headers: { Cookie: `admin_session=${cookie}` },
        }),
      ),
    );
    return new Response(
      (await Promise.all(pages.map((p) => p.text()))).join("\n"),
    );
  };
  const post = (
    app: ReturnType<typeof setup>["app"],
    cookie: string,
    v: string,
  ) =>
    app.request(`/admin/agents/${AGENT_ID}/github-username`, {
      method: "POST",
      headers: {
        Cookie: `admin_session=${cookie}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ githubUsername: v }),
    });

  it("shows the username row to an admin when configured", async () => {
    const { app } = setup({});
    const html = await (await get(app, admin)).text();
    expect(html).toContain('<div class="card-title">People');
    expect(html).toContain("GitHub username");
    expect(html).not.toContain("github-access-btn");
  });

  it("shows the username row disabled with the reason when not configured", async () => {
    const { app } = setup({ configured: false });
    const html = await (await get(app, admin)).text();
    expect(html).toContain("GitHub username");
    expect(html).toContain('data-reason="github-username-disabled"');
    expect(html).toContain('id="github-apps-add"');
    expect(html).not.toContain("github-access-btn");
  });

  it("shows the username row disabled with the reason when only one App role is configured", async () => {
    const { app } = setup({ configured: "installer-only" });
    const html = await (await get(app, admin)).text();
    expect(html).toContain("GitHub username");
    expect(html).toContain('data-reason="github-username-disabled"');
    expect(html).toContain('id="github-apps-add"');
    expect(html).not.toContain("github-access-btn");
  });

  it("hides both from a non-admin", async () => {
    const { app } = setup({});
    const html = await (await get(app, member)).text();
    expect(html).not.toContain("GitHub username");
    expect(html).not.toContain("github-access-btn");
  });

  it("form post PATCHes githubUsername and redirects", async () => {
    const { app, calls } = setup({});
    const res = await post(app, admin, " Octo ");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain(
      "success=github_username_saved",
    );
    const c = calls.at(-1);
    expect(c?.path).toBe(`/agents/${AGENT_ID}`);
    expect(c?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(c?.init?.body))).toEqual({
      githubUsername: "Octo",
    });
  });

  it("empty post clears with null", async () => {
    const { app, calls } = setup({});
    const res = await post(app, admin, "");
    expect(res.headers.get("location")).toContain("github_username_cleared");
    expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
      githubUsername: null,
    });
  });

  it("surfaces an API validation error", async () => {
    const { app } = setup({
      agentsApi: () => json({ error: "githubUsername must be valid" }, 422),
    });
    const res = await post(app, admin, "-bad");
    expect(res.headers.get("location")).toContain(
      encodeURIComponent("githubUsername must be valid"),
    );
  });

  it("form post is forbidden for a non-admin and makes no call", async () => {
    const { app, calls } = setup({});
    const res = await post(app, member, "octo");
    expect(res.status).toBe(403);
    expect(calls.length).toBe(0);
  });

  describe("Install on org (GHC-1.2)", () => {
    const orgsUrl = `/admin/agents/${AGENT_ID}/github-orgs`;
    const installUrl = `${orgsUrl}/acme/install`;
    const opts = (cookie: string, method = "GET") => ({
      method,
      headers: { Cookie: `admin_session=${cookie}` },
    });

    it("fragment route calls the orgs API for the agent and renders", async () => {
      const { app, calls } = setup({
        enterpriseApi: () =>
          json({
            configured: true,
            agentAppReason: null,
            orgs: [
              {
                id: 1,
                login: "acme",
                lookupAppInstalled: true,
                agentAppInstalled: false,
              },
            ],
          }),
      });
      const res = await app.request(orgsUrl, opts(admin));
      expect(res.status).toBe(200);
      expect(calls.at(-1)?.path).toBe(
        `/github-enterprise/orgs?agentId=${AGENT_ID}`,
      );
      expect(await res.text()).toContain(`${orgsUrl}/acme/install`);
    });

    it("fragment route surfaces an upstream error", async () => {
      const { app } = setup({
        enterpriseApi: () => json({ error: "boom" }, 502),
      });
      const res = await app.request(orgsUrl, opts(admin));
      expect(res.status).toBe(502);
      expect(await res.text()).toContain("boom");
    });

    it("fragment route is forbidden for a non-admin", async () => {
      const { app, calls } = setup({});
      const res = await app.request(orgsUrl, opts(member));
      expect(res.status).toBe(403);
      expect(calls.length).toBe(0);
    });

    it("install: created redirects to the Connections tab with a banner", async () => {
      const { app, calls } = setup({
        enterpriseApi: () => json({ created: true }),
      });
      const res = await app.request(installUrl, opts(admin, "POST"));
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        `/admin/agents/${AGENT_ID}/connections?success=github_app_installed`,
      );
      const c = calls.at(-1);
      expect(c?.path).toBe("/github-enterprise/orgs/acme/install");
      expect(c?.init?.method).toBe("POST");
      expect(JSON.parse(String(c?.init?.body))).toEqual({ agentId: AGENT_ID });
    });

    const form = (body: URLSearchParams) => ({
      method: "POST",
      headers: {
        Cookie: `admin_session=${admin}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });

    it("install: selected passes repositorySelection and repositories", async () => {
      const { app, calls } = setup({
        enterpriseApi: () => json({ created: true }),
      });
      const body = new URLSearchParams();
      body.append("repositorySelection", "selected");
      body.append("repositories", "api");
      body.append("repositories", "web");
      const res = await app.request(installUrl, form(body));
      expect(res.headers.get("location")).toContain("github_app_installed");
      expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
        agentId: AGENT_ID,
        repositorySelection: "selected",
        repositories: ["api", "web"],
      });
    });

    it("install: all posts only the agent id", async () => {
      const { app, calls } = setup({
        enterpriseApi: () => json({ created: true }),
      });
      const res = await app.request(
        installUrl,
        form(new URLSearchParams({ repositorySelection: "all" })),
      );
      expect(res.status).toBe(302);
      expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
        agentId: AGENT_ID,
      });
    });

    it("install: selected with none or over 50 is refused before the API", async () => {
      const { app, calls } = setup({
        enterpriseApi: () => json({ created: true }),
      });
      const before = calls.length;
      const none = await app.request(
        installUrl,
        form(new URLSearchParams({ repositorySelection: "selected" })),
      );
      expect(none.headers.get("location")).toContain("error=");
      const many = new URLSearchParams({ repositorySelection: "selected" });
      for (let i = 0; i < 51; i++) many.append("repositories", `r${i}`);
      const over = await app.request(installUrl, form(many));
      expect(over.headers.get("location")).toContain("error=");
      expect(calls.length).toBe(before);
    });

    it("fragment pre-fills from the cached choices dep, no GitHub call", async () => {
      const calls2: string[] = [];
      const { app } = setup({
        enterpriseApi: () =>
          json({
            configured: true,
            agentAppReason: null,
            orgs: [
              {
                id: 1,
                login: "acme",
                lookupAppInstalled: true,
                agentAppInstalled: false,
              },
            ],
          }),
        installRepoChoices: async (_id, orgs) => {
          calls2.push(orgs.join(","));
          return { acme: ["api"] };
        },
      });
      const html = await (await app.request(orgsUrl, opts(admin))).text();
      expect(calls2).toEqual(["acme"]);
      // Cached repos are offered but none is pre-ticked (Install stays disabled until one is picked).
      expect(html).toContain('name="repositories" value="api">');
      expect(html).not.toContain('name="repositories" value="api" checked');
      expect(html).toContain('value="selected" checked');
      expect(html).toContain("0 of 50 selected");
    });

    it("install: already installed", async () => {
      const { app } = setup({
        enterpriseApi: () => json({ created: false }),
      });
      const res = await app.request(installUrl, opts(admin, "POST"));
      expect(res.headers.get("location")).toContain(
        "success=github_app_already_installed",
      );
    });

    it("install: upstream error redirects with the message", async () => {
      const { app } = setup({
        enterpriseApi: () => json({ error: "no client id" }, 422),
      });
      const res = await app.request(installUrl, opts(admin, "POST"));
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toContain(
        encodeURIComponent("no client id"),
      );
    });

    it("install is forbidden for a non-admin and makes no call", async () => {
      const { app, calls } = setup({});
      const res = await app.request(installUrl, opts(member, "POST"));
      expect(res.status).toBe(403);
      expect(calls.length).toBe(0);
    });

    it("uninstall-confirm proxies the preview and renders the lists", async () => {
      const { app, calls } = setup({
        enterpriseApi: () =>
          json({
            status: "preview",
            org: "acme",
            installationId: 9,
            repos: ["acme/web"],
            openWork: [{ id: "T-7", repo: "acme/web" }],
            warnings: [],
          }),
      });
      const res = await app.request(
        `${orgsUrl}/acme/uninstall-confirm`,
        opts(admin),
      );
      expect(res.status).toBe(200);
      const c = calls.at(-1);
      expect(c?.path).toBe(
        `/github-enterprise/orgs/acme/install?agentId=${AGENT_ID}&preview=true`,
      );
      expect(c?.init?.method).toBe("DELETE");
      const body = await res.text();
      expect(body).toContain("acme/web");
      expect(body).toContain("T-7");
      expect(body).toContain(`${orgsUrl}/acme/uninstall`);
    });

    it("uninstall POST calls the DELETE route and redirects with a banner", async () => {
      const { app, calls } = setup({
        enterpriseApi: () => json({ status: "uninstalled" }),
      });
      const res = await app.request(
        `${orgsUrl}/acme/uninstall`,
        opts(admin, "POST"),
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        `/admin/agents/${AGENT_ID}/connections?success=github_app_uninstalled`,
      );
      const c = calls.at(-1);
      expect(c?.path).toBe(
        `/github-enterprise/orgs/acme/install?agentId=${AGENT_ID}`,
      );
      expect(c?.init?.method).toBe("DELETE");
    });

    it("uninstall POST forwards confirmRemovals and surfaces errors", async () => {
      const { app, calls } = setup({
        enterpriseApi: () => json({ error: "GitHub refused" }, 502),
      });
      const res = await app.request(`${orgsUrl}/acme/uninstall`, {
        ...opts(admin, "POST"),
        headers: {
          Cookie: `admin_session=${admin}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "confirmRemovals=true",
      });
      expect(calls.at(-1)?.path).toContain("&confirmRemovals=true");
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toContain(
        encodeURIComponent("GitHub refused"),
      );
    });

    it("uninstall routes are forbidden for a non-admin and make no call", async () => {
      const { app, calls } = setup({});
      expect(
        (await app.request(`${orgsUrl}/acme/uninstall`, opts(member, "POST")))
          .status,
      ).toBe(403);
      expect(
        (await app.request(`${orgsUrl}/acme/uninstall-confirm`, opts(member)))
          .status,
      ).toBe(403);
      expect(calls.length).toBe(0);
    });

    it("banners render on the Connections tab", async () => {
      const { app } = setup({});
      const res = await app.request(
        `/admin/agents/${AGENT_ID}/connections?success=github_app_installed`,
        opts(admin),
      );
      expect(await res.text()).toContain("Agent app installed");
    });
  });
});

describe("admin UI — GitHub Apps card (multi-github-apps 1.9)", () => {
  let admin: string;
  beforeAll(async () => {
    admin = await makeSessionCookie();
  });
  const h = () => ({ Cookie: `admin_session=${admin}` });
  const APPS = [
    { id: "row-a", appId: "111", slug: "app-a", priority: 0 },
    { id: "row-b", appId: "222", slug: "app-b", priority: 1 },
  ];
  const agentsApi = (path: string) => {
    if (path.endsWith("/github-apps")) return json({ apps: APPS });
    if (path.endsWith("/github-installations")) {
      return json({
        snapshot: {
          installations: [
            { owner: "acme", state: "ok", appId: "111" },
            { owner: "acme", state: "shadowed", appId: "222" },
          ],
        },
      });
    }
    return json({});
  };

  it("renders a section per app with installs, shadowed badge and controls", async () => {
    const { app } = setup({ agentsApi });
    const html = await (
      await app.request(`/admin/agents/${AGENT_ID}/connections`, {
        headers: h(),
      })
    ).text();
    expect(html).toContain('id="github-apps-card"');
    expect(html.match(/class="github-app-section"/g)?.length).toBe(2);
    expect(html).toContain('data-badge="shadowed"');
    expect(html).toContain("app-b/installations/new");
    expect(html).toContain(`/admin/agents/${AGENT_ID}/github-orgs?appId=row-b`);
  });

  it("forwards appId to the orgs list, install and uninstall calls", async () => {
    const { app, calls } = setup({
      enterpriseApi: () =>
        json({
          configured: true,
          agentAppReason: null,
          orgs: [
            {
              id: 1,
              login: "acme",
              lookupAppInstalled: true,
              agentAppInstalled: true,
            },
            {
              id: 2,
              login: "beta",
              lookupAppInstalled: true,
              agentAppInstalled: false,
            },
          ],
        }),
    });
    const orgs = `/admin/agents/${AGENT_ID}/github-orgs`;
    const frag = await (
      await app.request(`${orgs}?appId=row-b`, { headers: h() })
    ).text();
    expect(calls.at(-1)?.path).toContain("&appId=row-b");
    expect(frag).toContain('name="appId" value="row-b"');
    expect(frag).toContain("uninstall-confirm?appId=row-b");

    await app.request(`${orgs}/beta/install`, {
      method: "POST",
      headers: { ...h(), "content-type": "application/x-www-form-urlencoded" },
      body: "appId=row-b&repositorySelection=all",
    });
    expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
      agentId: AGENT_ID,
      appId: "row-b",
    });

    await app.request(`${orgs}/acme/uninstall-confirm?appId=row-b`, {
      headers: h(),
    });
    expect(calls.at(-1)?.path).toBe(
      `/github-enterprise/orgs/acme/install?agentId=${AGENT_ID}&appId=row-b&preview=true`,
    );

    await app.request(`${orgs}/acme/uninstall`, {
      method: "POST",
      headers: { ...h(), "content-type": "application/x-www-form-urlencoded" },
      body: "appId=row-b",
    });
    expect(calls.at(-1)?.path).toBe(
      `/github-enterprise/orgs/acme/install?agentId=${AGENT_ID}&appId=row-b`,
    );
  });

  it("edit PATCHes and remove DELETEs the app row through the CRUD API", async () => {
    const { app, calls } = setup({});
    const base = `/admin/agents/${AGENT_ID}/github-apps/row-b`;
    const upd = await app.request(`${base}/update`, {
      method: "POST",
      headers: { ...h(), "content-type": "application/x-www-form-urlencoded" },
      body: "slug=new-slug&priority=3",
    });
    expect(upd.headers.get("location")).toContain("success=github_app_updated");
    expect(calls.at(-1)?.path).toBe(`/agents/${AGENT_ID}/github-apps/row-b`);
    expect(calls.at(-1)?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
      slug: "new-slug",
      priority: 3,
    });
    const del = await app.request(`${base}/remove`, {
      method: "POST",
      headers: h(),
    });
    expect(del.headers.get("location")).toContain("success=github_app_removed");
    expect(calls.at(-1)?.init?.method).toBe("DELETE");
  });
});

describe("admin UI — add a GitHub App (multi-github-apps 1.10)", () => {
  let admin: string;
  beforeAll(async () => {
    admin = await makeSessionCookie();
  });
  const form = () => ({
    Cookie: `admin_session=${admin}`,
    "content-type": "application/x-www-form-urlencoded",
  });

  it("the card offers Create new App and Add existing App", async () => {
    const { app } = setup({});
    const html = await (
      await app.request(`/admin/agents/${AGENT_ID}/connections`, {
        headers: { Cookie: `admin_session=${admin}` },
      })
    ).text();
    expect(html).toContain(`/admin/agents/${AGENT_ID}/github-apps/new`);
    expect(html).toContain(`/admin/agents/${AGENT_ID}/github-apps/add`);
  });

  it("add rejects a non-numeric App id before touching GitHub", async () => {
    const created: unknown[] = [];
    const { app } = setup({
      agentGitHubAppService: {
        create: async (...a: unknown[]) => created.push(a),
      },
    });
    const res = await app.request(`/admin/agents/${AGENT_ID}/github-apps/add`, {
      method: "POST",
      headers: form(),
      body: "appId=abc&privateKey=x",
    });
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain(
      "App ID must be a numeric value",
    );
    expect(created).toEqual([]);
  });

  it("new starts the manifest flow: private by default, state cookie set", async () => {
    const { app } = setup({
      agentGitHubAppService: { create: async () => ({}) },
    });
    const res = await app.request(`/admin/agents/${AGENT_ID}/github-apps/new`, {
      method: "POST",
      headers: form(),
      body: "githubOrg=my-org",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("github_provision_state=");
    const html = await res.text();
    expect(html).toContain("github-app-manifest-form");
    expect(html).toContain("&quot;public&quot;:false");
  });

  it("new rejects an invalid org", async () => {
    const { app } = setup({
      agentGitHubAppService: { create: async () => ({}) },
    });
    const res = await app.request(`/admin/agents/${AGENT_ID}/github-apps/new`, {
      method: "POST",
      headers: form(),
      body: "githubOrg=bad%20org",
    });
    expect(res.status).toBe(302);
  });
});
