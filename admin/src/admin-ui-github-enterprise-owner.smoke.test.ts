/**
 * admin/src/admin-ui-github-enterprise-owner.smoke.test.ts
 * Page and route matrix for owner-managed GitHub Enterprise apps: platform
 * admin, owner of the account, owner of another account and a member, through
 * browser sessions against the real /github-enterprise API and the settings
 * page (in-memory app service, stubbed fetch). No DB, no network. Also asserts
 * no key material or secret appears in any response.
 */

import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { verify } from "hono/jwt";
import { makeSessionCookie, SESSION_SECRET } from "./admin-ui.fixtures.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { registerAdminGithubEnterpriseRoutes } from "./admin-ui-github-enterprise.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import type { CallerScope } from "./caller-scope.ts";
import { createGithubEnterpriseApp } from "./github-enterprise-api.ts";
import type { InstallationAuditEntry } from "./installation-ports.ts";
import type {
  GitHubEnterpriseAppMetadata,
  GitHubEnterpriseAppRole,
  SaveGitHubEnterpriseAppInput,
} from "./github-enterprise-apps.ts";

const { privateKey: PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const PEM_BODY = PEM.split("\n")[1] as string;

const BASE = "/admin/settings/github-enterprise";
const A = "acct-a";
const B = "acct-b";

const SCOPES: Record<string, CallerScope> = {
  "admin@x.com": { kind: "all" },
  "owner-a@x.com": {
    kind: "scoped",
    accountId: A,
    agentIds: [],
    role: "owner",
  },
  "owner-b@x.com": {
    kind: "scoped",
    accountId: B,
    agentIds: [],
    role: "owner",
  },
  "member-a@x.com": {
    kind: "scoped",
    accountId: A,
    agentIds: [],
    role: "member",
  },
};

type Who = "admin" | "ownerA" | "ownerB" | "memberA";
const EMAIL: Record<Who, string> = {
  admin: "admin@x.com",
  ownerA: "owner-a@x.com",
  ownerB: "owner-b@x.com",
  memberA: "member-a@x.com",
};

function fakeAppService() {
  const rows = new Map<string, GitHubEnterpriseAppMetadata & { pem: string }>();
  const now = new Date("2026-11-09T12:00:00Z");
  const key = (role: string, accountId?: string | null) =>
    `${accountId ?? ""}/${role}`;
  const strip = ({
    pem: _p,
    ...m
  }: GitHubEnterpriseAppMetadata & { pem: string }) => m;
  return {
    rows,
    async list(accountId?: string | null) {
      if (!accountId) return [];
      return [...rows.values()]
        .filter((r) => r.accountId === accountId)
        .map(strip);
    },
    async get(role: GitHubEnterpriseAppRole, accountId?: string | null) {
      const r = rows.get(key(role, accountId));
      return r ? strip(r) : null;
    },
    async save(input: SaveGitHubEnterpriseAppInput) {
      const row = {
        accountId: input.accountId ?? null,
        role: input.role,
        appId: input.appId,
        slug: input.slug,
        enterpriseSlug: input.enterpriseSlug ?? null,
        keySet: true,
        lastValidationStatus: null,
        lastValidatedAt: null,
        lastValidationError: null,
        createdAt: now,
        updatedAt: now,
        pem: input.privateKey,
      } as GitHubEnterpriseAppMetadata & { pem: string };
      rows.set(key(input.role, input.accountId), row);
      return strip(row);
    },
    async delete(role: GitHubEnterpriseAppRole, accountId?: string | null) {
      rows.delete(key(role, accountId));
    },
    async getPrivateKey(
      role: GitHubEnterpriseAppRole,
      accountId?: string | null,
    ) {
      return rows.get(key(role, accountId))?.pem ?? null;
    },
    async recordValidation(
      role: GitHubEnterpriseAppRole,
      r: { status: string; error: string | null },
      accountId?: string | null,
    ) {
      const row = rows.get(key(role, accountId));
      if (row) {
        row.lastValidationStatus = r.status;
        row.lastValidationError = r.error;
        row.lastValidatedAt = now;
      }
    },
  };
}

// One agent per account, each with one stored App that is installed on org-1.
const AGENT_ACCOUNT: Record<string, string> = {
  "agent-a": A,
  "agent-b": B,
};
const ORG_INSTALLS = "/apps/organizations/org-1/installations";
const ORG_INSTALLATION = {
  id: 501,
  client_id: "Iv1.targetapp0001",
  app_id: 777,
  app_slug: "target-app",
  account: { login: "org-1", id: 5010, type: "Organization" },
  repository_selection: "all",
};

function setup() {
  const appService = fakeAppService();
  const calls: string[] = [];
  const audits: InstallationAuditEntry[] = [];
  const agentRepos: Record<string, string[]> = {
    "agent-a": ["org-1/a", "other/c"],
    "agent-b": ["org-1/b"],
  };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const path = new URL(url).pathname;
    calls.push(`${method} ${path}`);
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (url.includes("/access_tokens"))
      return json({
        token: "t",
        expires_at: "2099-01-01T00:00:00Z",
        permissions: { enterprise_organization_installations: "write" },
      });
    if (url.endsWith("/installation")) return json({ id: 1 });
    if (path.endsWith(ORG_INSTALLS)) {
      if (method === "POST")
        return new Response(JSON.stringify(ORG_INSTALLATION), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      return json([ORG_INSTALLATION]);
    }
    if (method === "DELETE" && path.endsWith(`${ORG_INSTALLS}/501`))
      return new Response(null, { status: 204 });
    return json({});
  }) as unknown as typeof fetch;
  const api = createGithubEnterpriseApp({
    appService,
    agentService: {
      getSummary: async (id: string) =>
        AGENT_ACCOUNT[id]
          ? { id, name: id, accountId: AGENT_ACCOUNT[id] }
          : null,
    } as never,
    agentGitHubAppService: {
      list: async (id: string) =>
        AGENT_ACCOUNT[id]
          ? [
              {
                id: `row-${id}`,
                appId: "777",
                slug: "target-app",
                clientId: "Iv1.targetapp0001",
              },
            ]
          : [],
    } as never,
    uninstall: {
      agents: {
        get: async (id: string) =>
          agentRepos[id]
            ? {
                id,
                repos: [...(agentRepos[id] as string[])],
                githubUsername: null,
              }
            : null,
        setRepos: async (id: string, repos: string[]) => {
          agentRepos[id] = repos;
        },
      },
      audit: {
        write: async (e: InstallationAuditEntry) => {
          audits.push(e);
          return `audit-${audits.length}`;
        },
      },
    } as never,
    sessionSecret: SESSION_SECRET,
    adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    agentTokenService: { validate: async () => null } as never,
    callerScopeResolver: async (email) =>
      SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
    isAdminSession: ({ email }) => email === EMAIL.admin,
    refreshAction: {
      requestRefresh: async () => ({ status: "requested" }) as never,
    },
    fetchFn,
  });
  const ui = new Hono<AdminUIEnv>();
  const requireAuth: MiddlewareHandler<AdminUIEnv> = async (c, next) => {
    const token = getCookie(c, "admin_session");
    if (!token) return c.redirect("/admin/login", 302);
    const p = (await verify(token, SESSION_SECRET, "HS256")) as {
      email: string;
    };
    c.set("userEmail", p.email);
    c.set("isAdmin", p.email === EMAIL.admin);
    await next();
  };
  registerAdminGithubEnterpriseRoutes(ui, {
    requireAuth,
    accounts: {
      listWithCounts: async () => [
        { id: A, name: "Alpha" },
        { id: B, name: "Beta" },
      ],
    },
    accountCookieName: "admin_account",
    callerScopeResolver: async (email) =>
      SCOPES[email] ?? { kind: "scoped", accountId: null, agentIds: [] },
    html: (content, o) =>
      new Response(content, {
        status: o?.status ?? 200,
        headers: { "Content-Type": "text/html" },
      }),
    // Forward the caller's own session cookie: the API enforces access.
    api: (path, init) => api.request(path, init),
  });
  return { api, ui, appService, calls, audits, agentRepos };
}

async function cookieFor(who: Who): Promise<string> {
  const token = await makeSessionCookie(
    SESSION_SECRET,
    `id-${who}`,
    EMAIL[who],
    who === "admin",
  );
  return `admin_session=${token}`;
}

const json = (body: unknown) => ({
  "Content-Type": "application/json",
  body: JSON.stringify(body),
});
const putBody = {
  appId: "12345",
  slug: "example-installer",
  enterpriseSlug: "acme",
  privateKey: PEM,
};
const formPost = (cookie: string, fields: Record<string, string>) => ({
  method: "POST",
  headers: {
    cookie,
    "Content-Type": "application/x-www-form-urlencoded",
  },
  body: new URLSearchParams(fields).toString(),
});

async function seed(
  appService: ReturnType<typeof fakeAppService>,
  accountId: string | null,
  role: GitHubEnterpriseAppRole = "installer",
) {
  await appService.save({
    accountId,
    role,
    appId: "999",
    slug: `seed-${accountId ?? "deployment"}`,
    enterpriseSlug: "acme",
    privateKey: PEM,
  });
}

describe("API route matrix (browser sessions)", () => {
  it("owner of the account: status, save, validate, orgs, refresh and delete succeed", async () => {
    const { api, appService } = setup();
    const headers = { cookie: await cookieFor("ownerA") };
    const put = await api.request(
      `/github-enterprise/apps/installer?accountId=${A}`,
      {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(putBody),
      },
    );
    expect(put.status).toBe(200);
    const putText = await put.text();
    expect(putText).not.toContain(PEM_BODY);
    expect(appService.rows.get(`${A}/installer`)?.accountId).toBe(A);

    const list = await api.request(`/github-enterprise/apps?accountId=${A}`, {
      headers,
    });
    expect(list.status).toBe(200);
    expect(await list.text()).not.toContain(PEM_BODY);
    // The stubbed GitHub has no org list, so a 502 still proves access.
    const orgs = await api.request(`/github-enterprise/orgs?accountId=${A}`, {
      headers,
    });
    expect(orgs.status).not.toBe(403);
    expect(await orgs.text()).not.toContain(PEM_BODY);
    const val = await api.request(
      `/github-enterprise/apps/installer/validate?accountId=${A}`,
      { method: "POST", headers },
    );
    expect(val.status).toBe(200);
    expect(await val.text()).not.toContain(PEM_BODY);
    expect(
      (
        await api.request("/github-enterprise/refresh", {
          method: "POST",
          headers,
        })
      ).status,
    ).toBe(202);
    const del = await api.request(
      `/github-enterprise/apps/installer?accountId=${A}`,
      { method: "DELETE", headers },
    );
    expect(del.status).toBe(204);
    expect(appService.rows.size).toBe(0);
  });

  const forbidden: Array<[Who, string]> = [
    ["ownerB", "owner of another account"],
    ["memberA", "member of the account"],
  ];
  for (const [who, label] of forbidden) {
    it(`${label}: every route is 403 and nothing changes`, async () => {
      const { api, appService, calls, audits, agentRepos } = setup();
      await seed(appService, A);
      const headers = { cookie: await cookieFor(who) };
      const reqs: Array<[string, string, unknown?]> = [
        ["GET", `/github-enterprise/apps?accountId=${A}`],
        ["PUT", `/github-enterprise/apps/installer?accountId=${A}`, putBody],
        ["POST", `/github-enterprise/apps/installer/validate?accountId=${A}`],
        ["DELETE", `/github-enterprise/apps/installer?accountId=${A}`],
        ["GET", `/github-enterprise/orgs?accountId=${A}`],
        ["GET", `/github-enterprise/orgs?accountId=${A}&agentId=agent-a`],
        [
          "POST",
          `/github-enterprise/orgs/org-1/install?accountId=${A}`,
          { agentId: "agent-a", repositorySelection: "all" },
        ],
        [
          "DELETE",
          `/github-enterprise/orgs/org-1/install?accountId=${A}&agentId=agent-a`,
        ],
        ["GET", "/github-enterprise/apps"],
      ];
      for (const [method, path, body] of reqs) {
        const res = await api.request(path, {
          method,
          headers:
            body === undefined
              ? headers
              : { ...headers, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        // A member (or an owner of another account) never gets a body.
        const expected = who === "memberA" ? 403 : path.includes(A) ? 403 : 200;
        expect([method, path, res.status]).toEqual([method, path, expected]);
        expect(await res.text()).not.toContain(PEM_BODY);
      }
      expect(appService.rows.get(`${A}/installer`)?.appId).toBe("999");
      // No GitHub install/uninstall call was made and nothing was audited.
      expect(calls.filter((x) => !x.startsWith("GET"))).toEqual([]);
      expect(audits).toEqual([]);
      expect(agentRepos["agent-a"]).toEqual(["org-1/a", "other/c"]);
    });
  }

  it("owner of the account: install, orgs and uninstall of their own agent succeed and the uninstall is audited as the owner", async () => {
    const { api, appService, calls, audits, agentRepos } = setup();
    await seed(appService, A);
    const headers = { cookie: await cookieFor("ownerA") };
    const install = await api.request(
      `/github-enterprise/orgs/org-1/install?accountId=${A}`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: "agent-a",
          repositorySelection: "all",
        }),
      },
    );
    expect(install.status).toBe(200);
    expect(calls).toContain(
      "POST /enterprises/acme/apps/organizations/org-1/installations",
    );
    const del = await api.request(
      `/github-enterprise/orgs/org-1/install?accountId=${A}&agentId=agent-a`,
      { method: "DELETE", headers },
    );
    expect(del.status).toBe(200);
    expect(calls).toContain(
      "DELETE /enterprises/acme/apps/organizations/org-1/installations/501",
    );
    expect(agentRepos["agent-a"]).toEqual(["other/c"]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      agentId: "agent-a",
      caller: EMAIL.ownerA,
      planHash: "uninstall:org",
      result: { status: "applied" },
    });
  });

  it("owner of account A naming account B's agent is 404 on orgs, install and uninstall; nothing changes", async () => {
    const { api, appService, calls, audits, agentRepos } = setup();
    await seed(appService, A);
    const headers = { cookie: await cookieFor("ownerA") };
    const reqs: Array<[string, string, unknown?]> = [
      ["GET", `/github-enterprise/orgs?accountId=${A}&agentId=agent-b`],
      ["GET", "/github-enterprise/orgs?agentId=agent-b"],
      [
        "POST",
        `/github-enterprise/orgs/org-1/install?accountId=${A}`,
        { agentId: "agent-b", repositorySelection: "all" },
      ],
      [
        "DELETE",
        `/github-enterprise/orgs/org-1/install?accountId=${A}&agentId=agent-b`,
      ],
      [
        "DELETE",
        `/github-enterprise/orgs/org-1/install?accountId=${A}&agentId=agent-b&preview=true`,
      ],
    ];
    for (const [method, path, body] of reqs) {
      const res = await api.request(path, {
        method,
        headers:
          body === undefined
            ? headers
            : { ...headers, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect([method, path, res.status]).toEqual([method, path, 404]);
      const text = await res.text();
      expect(text).not.toContain("target-app");
      expect(text).not.toContain(PEM_BODY);
    }
    expect(calls.filter((x) => !x.startsWith("GET"))).toEqual([]);
    expect(audits).toEqual([]);
    expect(agentRepos["agent-b"]).toEqual(["org-1/b"]);
  });

  it("platform admin still reaches any account's agent", async () => {
    const { api, appService, audits } = setup();
    await seed(appService, B);
    const headers = { cookie: await cookieFor("admin") };
    const orgs = await api.request(
      `/github-enterprise/orgs?accountId=${B}&agentId=agent-b`,
      { headers },
    );
    expect(orgs.status).not.toBe(404);
    expect(orgs.status).not.toBe(403);
    const del = await api.request(
      `/github-enterprise/orgs/org-1/install?accountId=${B}&agentId=agent-b`,
      { method: "DELETE", headers },
    );
    expect(del.status).toBe(200);
    expect(audits[0]).toMatchObject({
      agentId: "agent-b",
      caller: EMAIL.admin,
      planHash: "uninstall:org",
    });
  });

  it("owner naming another account is 403 for every verb; omitting it targets their own", async () => {
    const { api, appService } = setup();
    await seed(appService, B);
    const headers = { cookie: await cookieFor("ownerA") };
    const other = await api.request(`/github-enterprise/apps?accountId=${B}`, {
      headers,
    });
    expect(other.status).toBe(403);
    expect(
      (
        await api.request(`/github-enterprise/apps/installer?accountId=${B}`, {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(403);
    expect(appService.rows.has(`${B}/installer`)).toBe(true);

    // Omitted accountId defaults to the owner's own account.
    const put = await api.request("/github-enterprise/apps/lookup", {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        appId: "1",
        slug: "example-lookup",
        privateKey: PEM,
      }),
    });
    expect(put.status).toBe(200);
    expect(appService.rows.get(`${A}/lookup`)?.accountId).toBe(A);
    const status = await api.request("/github-enterprise/apps", { headers });
    const body = (await status.json()) as { lookup: { slug: string } | null };
    expect(body.lookup?.slug).toBe("example-lookup");
  });

  it("the deployment-wide app (no account) is never shown or editable to an owner", async () => {
    const { api, appService } = setup();
    await seed(appService, null);
    const headers = { cookie: await cookieFor("ownerA") };
    const status = (await (
      await api.request("/github-enterprise/apps", { headers })
    ).json()) as { configured: boolean; installer: unknown };
    expect(status.configured).toBe(false);
    expect(status.installer).toBeNull();
    await api.request("/github-enterprise/apps/installer", {
      method: "DELETE",
      headers,
    });
    expect(appService.rows.has("/installer")).toBe(true);
  });

  it("platform admin keeps the account selection", async () => {
    const { api, appService } = setup();
    await seed(appService, B);
    const headers = { cookie: await cookieFor("admin") };
    const res = await api.request(`/github-enterprise/apps?accountId=${B}`, {
      headers,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { configured: boolean }).configured).toBe(
      true,
    );
    const bearer = await api.request(`/github-enterprise/apps?accountId=${A}`, {
      headers: { Authorization: "Bearer tok-admin" },
    });
    expect(bearer.status).toBe(200);
  });

  it("an owner with a bearer key (not admin) or no credentials is denied", async () => {
    const { api } = setup();
    expect((await api.request("/github-enterprise/apps")).status).toBe(401);
    expect(
      (
        await api.request("/github-enterprise/apps", {
          headers: { Authorization: "Bearer nope" },
        })
      ).status,
    ).toBe(401);
  });
});

describe("page matrix", () => {
  it("admin and owner of the account render; other-account owner and member get 403", async () => {
    const { ui, appService } = setup();
    await seed(appService, A);
    for (const [who, status] of [
      ["admin", 200],
      ["ownerA", 200],
      ["memberA", 403],
    ] as const) {
      const res = await ui.request(BASE, {
        headers: { cookie: await cookieFor(who) },
      });
      expect([who, res.status]).toEqual([who, status]);
      expect(await res.text()).not.toContain(PEM_BODY);
    }
    // Owner B only ever sees their own (empty) account, never account A.
    const b = await ui.request(BASE, {
      headers: { cookie: await cookieFor("ownerB") },
    });
    expect(b.status).toBe(200);
    expect(await b.text()).not.toContain("seed-acct-a");
    for (const q of [`?accountId=${A}`, `?account=${A}`]) {
      const res = await ui.request(`${BASE}${q}`, {
        headers: { cookie: await cookieFor("ownerB") },
      });
      expect(res.status).toBe(403);
    }
    // A navbar cookie naming another account is rejected too.
    const cookie = `${await cookieFor("ownerB")}; admin_account=${A}`;
    expect((await ui.request(BASE, { headers: { cookie } })).status).toBe(403);
  });

  it("owner page is pinned to their account and lists their app, not another's", async () => {
    const { ui, appService } = setup();
    await seed(appService, A);
    await seed(appService, B, "lookup");
    await seed(appService, null, "lookup");
    const html = await (
      await ui.request(BASE, { headers: { cookie: await cookieFor("ownerA") } })
    ).text();
    expect(html).toContain("seed-acct-a");
    expect(html).not.toContain("seed-acct-b");
    expect(html).not.toContain("seed-deployment");
    expect(html).not.toContain(PEM_BODY);
  });

  it("owner posts save under their own account; a forged accountId field is 403", async () => {
    const { ui, appService } = setup();
    const cookie = await cookieFor("ownerA");
    const ok = await ui.request(
      `${BASE}/apps/installer`,
      formPost(cookie, {
        appId: "5",
        slug: "example-installer",
        enterpriseSlug: "acme",
        privateKey: PEM,
      }),
    );
    expect(ok.status).toBe(302);
    expect(appService.rows.get(`${A}/installer`)?.appId).toBe("5");

    const forged = await ui.request(
      `${BASE}/apps/installer`,
      formPost(cookie, {
        accountId: B,
        appId: "6",
        slug: "example-installer",
        enterpriseSlug: "acme",
        privateKey: PEM,
      }),
    );
    expect(forged.status).toBe(403);
    expect(appService.rows.has(`${B}/installer`)).toBe(false);

    const validated = await ui.request(
      `${BASE}/apps/installer/validate`,
      formPost(cookie, {}),
    );
    expect(validated.status).toBe(302);
    const deleted = await ui.request(
      `${BASE}/apps/installer/delete`,
      formPost(cookie, {}),
    );
    expect(deleted.status).toBe(302);
    expect(appService.rows.size).toBe(0);
  });

  it("member and other-account owner posts are 403 and change nothing", async () => {
    const { ui, appService } = setup();
    await seed(appService, A);
    for (const who of ["memberA"] as const) {
      const res = await ui.request(
        `${BASE}/apps/installer/delete`,
        formPost(await cookieFor(who), {}),
      );
      expect(res.status).toBe(403);
    }
    const res = await ui.request(
      `${BASE}/apps/installer/delete`,
      formPost(await cookieFor("ownerB"), { accountId: A }),
    );
    expect(res.status).toBe(403);
    expect(appService.rows.get(`${A}/installer`)?.appId).toBe("999");
  });

  it("the sidebar shows GitHub Enterprise to the owner", async () => {
    const { ui } = setup();
    const html = await (
      await ui.request(BASE, { headers: { cookie: await cookieFor("ownerA") } })
    ).text();
    expect(html).toContain(
      'class="settings-nav-link" href="/admin/settings/github-enterprise"',
    );
  });
});
