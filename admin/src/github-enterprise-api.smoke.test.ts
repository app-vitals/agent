/**
 * admin/src/github-enterprise-api.smoke.test.ts
 * Smoke tests for the /github-enterprise admin routes via app.request(): every
 * route, auth, the private-App refusal and error mapping. In-memory app
 * service and a cassette-replaying fetchFn; no DB, no network.
 */

import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseAdminApiKeys } from "./api-auth.ts";
import {
  createGithubEnterpriseApp,
  type GithubEnterpriseApiDeps,
} from "./github-enterprise-api.ts";
import type {
  GitHubEnterpriseAppMetadata,
  GitHubEnterpriseAppRole,
  SaveGitHubEnterpriseAppInput,
} from "./github-enterprise-apps.ts";
import type { GithubRefreshAction } from "./github-refresh-action.ts";

interface CassetteEntry {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}
const cassette: Record<string, CassetteEntry> = JSON.parse(
  readFileSync(
    new URL("./fixtures/github-enterprise-cassette.json", import.meta.url)
      .pathname,
    "utf-8",
  ),
);

const { privateKey: PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const ADMIN = { Authorization: "Bearer tok-admin" };
const JSON_ADMIN = { ...ADMIN, "Content-Type": "application/json" };

function fakeAppService() {
  const rows = new Map<string, GitHubEnterpriseAppMetadata & { pem: string }>();
  const now = new Date("2026-11-09T12:00:00Z");
  return {
    rows,
    async list() {
      return [...rows.values()].map(({ pem: _p, ...m }) => m);
    },
    async get(role: GitHubEnterpriseAppRole) {
      const r = rows.get(role);
      if (!r) return null;
      const { pem: _p, ...m } = r;
      return m;
    },
    async save(input: SaveGitHubEnterpriseAppInput) {
      const row = {
        role: input.role,
        appId: input.appId,
        slug: input.slug,
        enterpriseSlug:
          input.role === "installer" ? (input.enterpriseSlug ?? null) : null,
        keySet: true,
        lastValidationStatus: null,
        lastValidatedAt: null,
        lastValidationError: null,
        createdAt: now,
        updatedAt: now,
        pem: input.privateKey,
      };
      rows.set(input.role, row);
      const { pem: _p, ...m } = row;
      return m;
    },
    async delete(role: GitHubEnterpriseAppRole) {
      rows.delete(role);
    },
    async getPrivateKey(role: GitHubEnterpriseAppRole) {
      return rows.get(role)?.pem ?? null;
    },
    async recordValidation(
      role: GitHubEnterpriseAppRole,
      r: { status: string; error?: string | null },
    ) {
      const row = rows.get(role);
      if (!row) return;
      row.lastValidationStatus = r.status;
      row.lastValidatedAt = now;
      row.lastValidationError = r.error ?? null;
    },
  };
}

function replayFetch(routes: Record<string, string>) {
  const calls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(input.toString());
    const base = `${init?.method ?? "GET"} ${u.pathname}`;
    calls.push(base);
    const key = routes[base];
    if (!key) throw new Error(`no route for ${base}`);
    const entry = cassette[key] as CassetteEntry;
    return new Response(
      entry.status === 204 ? null : JSON.stringify(entry.body),
      {
        status: entry.status,
        headers: {
          "Content-Type": "application/json",
          ...(entry.headers ?? {}),
        },
      },
    );
  }) as typeof fetch;
  return { fetchFn, calls };
}

const ENT = "GET /enterprises/acme/installation";
const MINT = "POST /app/installations/4242/access_tokens";
const ORGS = "GET /enterprises/acme/apps/installable_organizations";
const INSTS = "GET /enterprises/acme/apps/organizations/org-1/installations";
const INSTALL = "POST /enterprises/acme/apps/organizations/org-1/installations";

interface FakeAppRow {
  id: string;
  appId: string;
  slug: string | null;
  clientId: string | null;
}

function build(
  opts: {
    routes?: Record<string, string>;
    agents?: Record<string, { slug?: string; clientId?: string }>;
    refreshAction?: GithubRefreshAction;
    uninstall?: GithubEnterpriseApiDeps["uninstall"];
    apps?: Record<string, FakeAppRow[]>;
  } = {},
) {
  const appService = fakeAppService();
  const { fetchFn, calls } = replayFetch({
    [ENT]: "enterprise_installation_success",
    [MINT]: "access_token_success",
    ...opts.routes,
  });
  const agents = opts.agents ?? {
    "agent-1": { slug: "example-agent-app" },
    "agent-noslug": {},
  };
  // One AgentGitHubApp row per listed agent unless `apps` names them.
  const rowsFor = (id: string): FakeAppRow[] =>
    opts.apps
      ? (opts.apps[id] ?? [])
      : agents[id]
        ? [
            {
              id: `row-${id}`,
              appId: "1",
              slug: agents[id].slug ?? null,
              clientId: agents[id].clientId ?? null,
            },
          ]
        : [];
  const app = createGithubEnterpriseApp({
    appService,
    agentService: {
      getSummary: async (id: string) =>
        id in agents
          ? ({
              id,
              name: id,
              selfHosted: false,
              specialty: "specialist",
            } as never)
          : null,
    },
    agentGitHubAppService: {
      list: async (agentId: string) => rowsFor(agentId) as never,
    },
    sessionSecret: "test-secret-32chars-for-ghe-api!!",
    adminApiKeys: parseAdminApiKeys(
      "root:tok-admin:*,ro:tok-read:platform.read,bot:tok-agent:agent-1",
    ),
    agentTokenService: { validate: async () => null },
    ...(opts.refreshAction ? { refreshAction: opts.refreshAction } : {}),
    ...(opts.uninstall ? { uninstall: opts.uninstall } : {}),
    fetchFn,
    apiBase: "https://ghe.test",
  });
  return { app, appService, calls };
}

const installerBody = {
  appId: "12345",
  slug: "example-installer",
  enterpriseSlug: "acme",
  privateKey: PEM,
};

async function seed(h: ReturnType<typeof build>) {
  await h.appService.save({ role: "installer", ...installerBody });
}

describe("auth", () => {
  const cases: Array<[string, string, string]> = [
    ["GET", "/github-enterprise/apps", ""],
    ["PUT", "/github-enterprise/apps/installer", JSON.stringify(installerBody)],
    ["DELETE", "/github-enterprise/apps/installer", ""],
    ["POST", "/github-enterprise/apps/installer/validate", ""],
    ["GET", "/github-enterprise/orgs", ""],
    ["POST", "/github-enterprise/refresh", ""],
    [
      "POST",
      "/github-enterprise/orgs/org-1/install",
      JSON.stringify({ agentId: "agent-1" }),
    ],
  ];
  it("rejects missing and unknown credentials with 401", async () => {
    const { app } = build();
    for (const [method, path, body] of cases) {
      const init = { method, ...(body ? { body } : {}) };
      expect((await app.request(path, init)).status).toBe(401);
      const bad = await app.request(path, {
        ...init,
        headers: { Authorization: "Bearer nope" },
      });
      expect(bad.status).toBe(401);
    }
  });
  it("rejects agent-scoped and platform.read callers with 403", async () => {
    const { app, calls } = build();
    for (const tok of ["tok-agent", "tok-read"]) {
      for (const [method, path, body] of cases) {
        const res = await app.request(path, {
          method,
          headers: {
            Authorization: `Bearer ${tok}`,
            "Content-Type": "application/json",
          },
          ...(body ? { body } : {}),
        });
        expect(res.status).toBe(403);
      }
    }
    expect(calls).toEqual([]);
  });
});

describe("unconfigured deployment", () => {
  it("GET /apps reports unconfigured with no side effects", async () => {
    const { app, appService, calls } = build();
    const res = await app.request("/github-enterprise/apps", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      configured: false,
      installer: null,
      lookup: null,
    });
    expect(appService.rows.size).toBe(0);
    expect(calls).toEqual([]);
  });
  it("GET /orgs returns an empty unconfigured result without calling GitHub", async () => {
    const { app, calls } = build();
    const res = await app.request("/github-enterprise/orgs", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: false, orgs: [] });
    expect(calls).toEqual([]);
  });
  it("validate and install refuse with 4xx and never call GitHub", async () => {
    const { app, calls } = build();
    const v = await app.request("/github-enterprise/apps/installer/validate", {
      method: "POST",
      headers: ADMIN,
    });
    expect(v.status).toBe(404);
    const i = await app.request("/github-enterprise/orgs/org-1/install", {
      method: "POST",
      headers: JSON_ADMIN,
      body: JSON.stringify({ agentId: "agent-1" }),
    });
    expect(i.status).toBe(409);
    expect(calls).toEqual([]);
  });
  it("DELETE of an absent role is a no-op 204", async () => {
    const { app } = build();
    const res = await app.request("/github-enterprise/apps/lookup", {
      method: "DELETE",
      headers: ADMIN,
    });
    expect(res.status).toBe(204);
  });
});

describe("PUT/GET/DELETE per role", () => {
  it("stores and returns metadata with keySet, never the key", async () => {
    const h = build();
    const put = await h.app.request("/github-enterprise/apps/installer", {
      method: "PUT",
      headers: JSON_ADMIN,
      body: JSON.stringify(installerBody),
    });
    expect(put.status).toBe(200);
    const text = await put.text();
    expect(text).not.toContain("PRIVATE KEY");
    expect(JSON.parse(text)).toMatchObject({
      role: "installer",
      appId: "12345",
      slug: "example-installer",
      enterpriseSlug: "acme",
      keySet: true,
    });

    const status = await h.app.request("/github-enterprise/apps", {
      headers: ADMIN,
    });
    const st = await status.text();
    expect(st).not.toContain("PRIVATE KEY");
    const parsed = JSON.parse(st);
    expect(parsed.configured).toBe(true);
    expect(parsed.installer.keySet).toBe(true);
    expect(parsed.lookup).toBeNull();

    const del = await h.app.request("/github-enterprise/apps/installer", {
      method: "DELETE",
      headers: ADMIN,
    });
    expect(del.status).toBe(204);
    expect(h.appService.rows.size).toBe(0);
  });

  it("rejects bad input with 4xx and never echoes the key", async () => {
    const h = build();
    const put = (role: string, body: unknown) =>
      h.app.request(`/github-enterprise/apps/${role}`, {
        method: "PUT",
        headers: JSON_ADMIN,
        body: JSON.stringify(body),
      });
    expect((await put("bogus", installerBody)).status).toBe(400);
    expect(
      (await put("installer", { ...installerBody, enterpriseSlug: undefined }))
        .status,
    ).toBe(422);
    const bad = await put("installer", {
      ...installerBody,
      privateKey: "not-a-pem-SECRETVALUE",
    });
    expect(bad.status).toBe(422);
    expect(await bad.text()).not.toContain("SECRETVALUE");
    expect((await put("installer", { appId: "1" })).status).toBe(400);
    expect(h.appService.rows.size).toBe(0);
  });
});

describe("POST validate", () => {
  it("installer: valid when enterprise_organization_installations is granted", async () => {
    const h = build();
    await seed(h);
    const res = await h.app.request(
      "/github-enterprise/apps/installer/validate",
      { method: "POST", headers: ADMIN },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("ghs_cassette");
    expect(JSON.parse(text)).toMatchObject({
      role: "installer",
      ok: true,
      status: "valid",
      requiredPermission: "enterprise_organization_installations",
      error: null,
    });
    expect(h.appService.rows.get("installer")?.lastValidationStatus).toBe(
      "valid",
    );
  });

  it("installer: reports a missing permission and persists it", async () => {
    const h = build({
      routes: { [MINT]: "access_token_no_installer_permission" },
    });
    await seed(h);
    const res = await h.app.request(
      "/github-enterprise/apps/installer/validate",
      { method: "POST", headers: ADMIN },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: false,
      status: "missing_permission",
    });
    expect(h.appService.rows.get("installer")?.lastValidationStatus).toBe(
      "missing_permission",
    );
  });

  it("installer: GitHub errors are recorded as non-leaky failures", async () => {
    const h = build({ routes: { [ENT]: "enterprise_installation_403" } });
    await seed(h);
    const res = await h.app.request(
      "/github-enterprise/apps/installer/validate",
      { method: "POST", headers: ADMIN },
    );
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ ok: false, status: "error" });
    expect(text).not.toContain("PRIVATE KEY");
    expect(text).not.toContain("Resource not accessible");
    expect(h.appService.rows.get("installer")?.lastValidationStatus).toBe(
      "error",
    );
  });

  it("installer: a 404 on the installation lookup names the enterprise and the likely causes", async () => {
    const h = build({ routes: { [ENT]: "enterprise_installation_404" } });
    await seed(h);
    const res = await h.app.request(
      "/github-enterprise/apps/installer/validate",
      { method: "POST", headers: ADMIN },
    );
    const body = (await res.json()) as {
      ok: boolean;
      status: string;
      error: string;
    };
    expect(body).toMatchObject({ ok: false, status: "error" });
    expect(body.error).toContain("not installed on enterprise acme");
    expect(body.error).toContain("slug");
    expect(h.appService.rows.get("installer")?.lastValidationError).toBe(
      body.error,
    );
  });

  it("installer: a 404 on the token mint keeps the generic reason", async () => {
    const h = build({ routes: { [MINT]: "access_token_404" } });
    await seed(h);
    const res = await h.app.request(
      "/github-enterprise/apps/installer/validate",
      { method: "POST", headers: ADMIN },
    );
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe(
      "GitHub could not find the enterprise, organization or App for this request.",
    );
  });

  it("installer: warns (still valid) when the repositories permission is missing", async () => {
    const h = build();
    await seed(h);
    const res = await h.app.request(
      "/github-enterprise/apps/installer/validate",
      { method: "POST", headers: ADMIN },
    );
    const body = (await res.json()) as {
      ok: boolean;
      status: string;
      warnings: string[];
    };
    expect(body).toMatchObject({ ok: true, status: "valid" });
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain(
      "enterprise_organization_installation_repositories",
    );
  });

  it("installer: read-only repositories permission also warns; write does not", async () => {
    const ro = build({
      routes: { [MINT]: "access_token_repositories_read_only" },
    });
    await seed(ro);
    const r1 = await ro.app.request(
      "/github-enterprise/apps/installer/validate",
      {
        method: "POST",
        headers: ADMIN,
      },
    );
    expect(((await r1.json()) as { warnings: string[] }).warnings).toHaveLength(
      1,
    );

    const full = build({ routes: { [MINT]: "access_token_all_permissions" } });
    await seed(full);
    const r2 = await full.app.request(
      "/github-enterprise/apps/installer/validate",
      {
        method: "POST",
        headers: ADMIN,
      },
    );
    expect(await r2.json()).toMatchObject({
      ok: true,
      status: "valid",
      warnings: [],
    });
  });

  it("lookup: warns (still valid) without Organization Members read; none with it", async () => {
    const seedLookup = (h: ReturnType<typeof build>) =>
      h.appService.save({
        role: "lookup",
        appId: "555",
        slug: "example-lookup-app",
        privateKey: PEM,
      });
    const h = build({ routes: { "GET /app": "app_get_success" } });
    await seedLookup(h);
    const res = await h.app.request("/github-enterprise/apps/lookup/validate", {
      method: "POST",
      headers: ADMIN,
    });
    const body = (await res.json()) as { ok: boolean; warnings: string[] };
    expect(body.ok).toBe(true);
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain("Members");

    const h2 = build({ routes: { "GET /app": "app_get_all_permissions" } });
    await seedLookup(h2);
    const res2 = await h2.app.request(
      "/github-enterprise/apps/lookup/validate",
      {
        method: "POST",
        headers: ADMIN,
      },
    );
    expect(await res2.json()).toMatchObject({
      ok: true,
      status: "valid",
      warnings: [],
    });
  });

  it("warnings never flip validity: a missing required permission stays invalid, an error has none", async () => {
    const h = build({
      routes: { [MINT]: "access_token_no_installer_permission" },
    });
    await seed(h);
    const res = await h.app.request(
      "/github-enterprise/apps/installer/validate",
      {
        method: "POST",
        headers: ADMIN,
      },
    );
    expect(await res.json()).toMatchObject({
      ok: false,
      status: "missing_permission",
    });

    const e = build({ routes: { [ENT]: "enterprise_installation_403" } });
    await seed(e);
    const r = await e.app.request(
      "/github-enterprise/apps/installer/validate",
      {
        method: "POST",
        headers: ADMIN,
      },
    );
    expect(await r.json()).toMatchObject({
      ok: false,
      status: "error",
      warnings: [],
    });
  });

  it("lookup: checks metadata read via GET /app", async () => {
    const h = build({ routes: { "GET /app": "app_get_success" } });
    await h.appService.save({
      role: "lookup",
      appId: "555",
      slug: "example-lookup-app",
      privateKey: PEM,
    });
    const res = await h.app.request("/github-enterprise/apps/lookup/validate", {
      method: "POST",
      headers: ADMIN,
    });
    expect(await res.json()).toMatchObject({ ok: true, status: "valid" });

    const h2 = build({ routes: { "GET /app": "app_get_no_metadata" } });
    await h2.appService.save({
      role: "lookup",
      appId: "555",
      slug: "example-lookup-app",
      privateKey: PEM,
    });
    const res2 = await h2.app.request(
      "/github-enterprise/apps/lookup/validate",
      { method: "POST", headers: ADMIN },
    );
    expect(await res2.json()).toMatchObject({
      ok: false,
      status: "missing_permission",
    });
  });
});

describe("GET orgs", () => {
  it("lists installable orgs with lookup and agent App installation flags", async () => {
    const h = build({
      routes: {
        [ORGS]: "installable_orgs_success",
        [INSTS]: "org_installations_success",
        "GET /enterprises/acme/apps/organizations/org-2/installations":
          "installable_orgs_empty",
      },
    });
    await seed(h);
    await h.appService.save({
      role: "lookup",
      appId: "555",
      slug: "example-lookup-app",
      privateKey: PEM,
    });
    const res = await h.app.request("/github-enterprise/orgs?agentId=agent-1", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      configured: boolean;
      agentAppSlug: string | null;
      orgs: Array<{
        login: string;
        lookupAppInstalled: boolean | null;
        agentAppInstalled: boolean | null;
      }>;
    };
    expect(body.configured).toBe(true);
    expect(body.agentAppSlug).toBe("example-agent-app");
    expect(body.orgs.map((o) => o.login)).toEqual(["org-1", "org-2"]);
    expect(body.orgs[1]).toMatchObject({
      lookupAppInstalled: false,
      agentAppInstalled: false,
    });
  });

  it("check agent reports the private-App reason when no client id is stored", async () => {
    const h = build({
      routes: {
        [ORGS]: "installable_orgs_success",
        [INSTS]: "org_installations_success",
        "GET /enterprises/acme/apps/organizations/org-2/installations":
          "installable_orgs_empty",
        "GET /apps/example-agent-app": "public_app_private_404",
      },
    });
    await seed(h);
    const res = await h.app.request("/github-enterprise/orgs?agentId=agent-1", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { agentAppReason: string | null };
    expect(body.agentAppReason).toMatch(/private/i);
  });

  it("check agent has no reason when a client id is stored (no public lookup)", async () => {
    const h = build({
      agents: {
        "agent-1": {
          slug: "example-agent-app",
          clientId: "Iv1.targetapp0001",
        },
      },
      routes: {
        [ORGS]: "installable_orgs_success",
        [INSTS]: "org_installations_success",
        "GET /enterprises/acme/apps/organizations/org-2/installations":
          "installable_orgs_empty",
      },
    });
    await seed(h);
    const res = await h.app.request("/github-enterprise/orgs?agentId=agent-1", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { agentAppReason: string | null }).agentAppReason,
    ).toBeNull();
    expect(h.calls.some((k) => k.includes("/apps/example-agent-app"))).toBe(
      false,
    );
  });

  it("without agentId or lookup app the flags are null", async () => {
    const h = build({
      routes: {
        [ORGS]: "installable_orgs_success",
        [INSTS]: "installable_orgs_empty",
        "GET /enterprises/acme/apps/organizations/org-2/installations":
          "installable_orgs_empty",
      },
    });
    await seed(h);
    const res = await h.app.request("/github-enterprise/orgs", {
      headers: ADMIN,
    });
    const body = (await res.json()) as { orgs: Array<Record<string, unknown>> };
    expect(body.orgs[0]).toMatchObject({
      lookupAppInstalled: null,
      agentAppInstalled: null,
    });
  });

  it("404 for an unknown agentId", async () => {
    const h = build({ routes: { [ORGS]: "installable_orgs_empty" } });
    await seed(h);
    const res = await h.app.request("/github-enterprise/orgs?agentId=nope", {
      headers: ADMIN,
    });
    expect(res.status).toBe(404);
  });
});

describe("POST install", () => {
  const post = (h: ReturnType<typeof build>, body: unknown, org = "org-1") =>
    h.app.request(`/github-enterprise/orgs/${org}/install`, {
      method: "POST",
      headers: JSON_ADMIN,
      body: JSON.stringify(body),
    });

  it("resolves the client id from the agent's slug and installs", async () => {
    const h = build({
      routes: {
        "GET /apps/example-agent-app": "public_app_success",
        [INSTALL]: "install_created",
      },
    });
    await seed(h);
    const res = await post(h, { agentId: "agent-1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      created: true,
      org: "org-1",
      installation: { id: 601 },
    });
    expect(h.calls).toContain(INSTALL);
  });

  it("rejects selected with no repositories and over 50 with a clear 400", async () => {
    const h = build({
      routes: { "GET /apps/example-agent-app": "public_app_success" },
    });
    await seed(h);
    const empty = await post(h, {
      agentId: "agent-1",
      repositorySelection: "selected",
      repositories: [],
    });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toMatch(
      /at least one repository/,
    );
    const many = await post(h, {
      agentId: "agent-1",
      repositorySelection: "selected",
      repositories: Array.from({ length: 51 }, (_, i) => `r${i}`),
    });
    expect(many.status).toBe(400);
    expect(((await many.json()) as { error: string }).error).toMatch(
      /at most 50/,
    );
    expect(h.calls).not.toContain(INSTALL);
  });

  it("refuses a private App (public lookup 404) with a clear 422", async () => {
    const h = build({
      routes: { "GET /apps/example-agent-app": "public_app_private_404" },
    });
    await seed(h);
    const res = await post(h, { agentId: "agent-1" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toMatch(/private/i);
    expect(h.calls).not.toContain(INSTALL);
  });

  it("uses the agent's stored client id and skips the public lookup", async () => {
    const h = build({
      agents: {
        "agent-1": {
          slug: "example-agent-app",
          clientId: "Iv1.targetapp0001",
        },
      },
      routes: { [INSTALL]: "install_created" },
    });
    await seed(h);
    const res = await post(h, { agentId: "agent-1" });
    expect(res.status).toBe(200);
    expect(h.calls).toContain(INSTALL);
    expect(h.calls.some((k) => k.includes("/apps/example-agent-app"))).toBe(
      false,
    );
  });

  it("installs a slug-less agent that has a stored client id", async () => {
    const h = build({
      agents: { "agent-1": { clientId: "Iv1.targetapp0001" } },
      routes: { [INSTALL]: "install_created" },
    });
    await seed(h);
    expect((await post(h, { agentId: "agent-1" })).status).toBe(200);
  });

  it("refuses an App with no client id", async () => {
    const h = build({
      routes: { "GET /apps/example-agent-app": "public_app_no_client_id" },
    });
    await seed(h);
    expect((await post(h, { agentId: "agent-1" })).status).toBe(422);
  });

  it("refuses an agent with no slug, and an unknown agent", async () => {
    const h = build();
    await seed(h);
    const res = await post(h, { agentId: "agent-noslug" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /slug or client id/,
    );
    expect((await post(h, { agentId: "ghost" })).status).toBe(404);
    expect(h.calls).toEqual([]);
  });

  it("rejects an invalid stored slug before any outbound call", async () => {
    const h = build({ agents: { a: { slug: "../evil" } } });
    await seed(h);
    expect((await post(h, { agentId: "a" })).status).toBe(422);
    expect(h.calls).toEqual([]);
  });

  it("validates the body and the org", async () => {
    const h = build();
    await seed(h);
    expect((await post(h, {})).status).toBe(400);
    expect((await post(h, { agentId: "agent-1" }, "bad_org!")).status).toBe(
      400,
    );
  });

  const MAPPED: Array<[string, number, RegExp]> = [
    ["install_403", 424, /permission/i],
    ["install_404", 404, /could not find/i],
    ["install_422", 422, /rejected/i],
    ["install_429", 429, /rate/i],
    ["install_500", 502, /unavailable|error/i],
  ];
  for (const [key, status, msg] of MAPPED) {
    it(`maps GitHub ${key} to ${status} without leaking`, async () => {
      const h = build({
        routes: {
          "GET /apps/example-agent-app": "public_app_success",
          [INSTALL]: key,
        },
      });
      await seed(h);
      const res = await post(h, { agentId: "agent-1" });
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(JSON.parse(text).error).toMatch(msg);
      expect(text).not.toContain("PRIVATE KEY");
      expect(text).not.toContain("ghs_cassette");
      expect(text).not.toContain("Resource not accessible");
      expect(text).not.toContain("documentation_url");
    });
  }

  it("secondary rate limit 403 maps to 429", async () => {
    const h = build({
      routes: {
        "GET /apps/example-agent-app": "public_app_success",
        [INSTALL]: "install_403_secondary_rate_limit",
      },
    });
    await seed(h);
    expect((await post(h, { agentId: "agent-1" })).status).toBe(429);
  });
});

const APP_ONE: FakeAppRow = {
  id: "row-1",
  appId: "777",
  slug: "target-app",
  clientId: "Iv1.targetapp0001",
};
const APP_TWO: FakeAppRow = {
  id: "row-2",
  appId: "888",
  slug: "second-app",
  clientId: "Iv1.secondapp0002",
};

describe("POST install with several apps", () => {
  const post = (h: ReturnType<typeof build>, body: unknown) =>
    h.app.request("/github-enterprise/orgs/org-1/install", {
      method: "POST",
      headers: JSON_ADMIN,
      body: JSON.stringify(body),
    });

  it("requires appId when the agent has more than one app and calls nothing", async () => {
    const h = build({ apps: { "agent-1": [APP_ONE, APP_TWO] } });
    await seed(h);
    const res = await post(h, { agentId: "agent-1" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toContain("appId");
    expect(h.calls).not.toContain(INSTALL);
  });

  it("installs the named app (by app id or row id)", async () => {
    for (const appId of ["888", "row-2"]) {
      const h = build({
        apps: { "agent-1": [APP_ONE, APP_TWO] },
        routes: { [INSTALL]: "install_second_created" },
      });
      await seed(h);
      const res = await post(h, { agentId: "agent-1", appId });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        created: true,
        installation: { id: 602, appSlug: "second-app" },
      });
    }
  });

  it("an app the agent does not have is 404", async () => {
    const h = build({ apps: { "agent-1": [APP_ONE, APP_TWO] } });
    await seed(h);
    const res = await post(h, { agentId: "agent-1", appId: "999" });
    expect(res.status).toBe(404);
    expect(h.calls).not.toContain(INSTALL);
  });

  it("defaults to the only app, using its stored client id", async () => {
    const h = build({
      apps: { "agent-1": [APP_ONE] },
      routes: { [INSTALL]: "install_created" },
    });
    await seed(h);
    const res = await post(h, { agentId: "agent-1" });
    expect(res.status).toBe(200);
    expect(h.calls).not.toContain("GET /apps/target-app");
    expect(h.calls).toContain(INSTALL);
  });

  it("an agent with no app rows has no App to install (422, or 404 for a named appId)", async () => {
    const h = build({ apps: {} });
    await seed(h);
    expect((await post(h, { agentId: "agent-1" })).status).toBe(422);
    expect((await post(h, { agentId: "agent-1", appId: "5" })).status).toBe(
      404,
    );
    expect(h.calls).not.toContain(INSTALL);
  });
});

describe("DELETE install with several apps", () => {
  const INSTS_ROUTE =
    "GET /enterprises/acme/apps/organizations/org-1/installations";
  const DEL_ONE =
    "DELETE /enterprises/acme/apps/organizations/org-1/installations/501";
  const DEL_TWO =
    "DELETE /enterprises/acme/apps/organizations/org-1/installations/503";

  function harness(apps: FakeAppRow[]) {
    const state = { repos: ["org-1/a", "other/c"], blocked: [] as string[] };
    const h = build({
      apps: { "agent-1": apps },
      routes: {
        [INSTS_ROUTE]: "org_installations_two_apps",
        [DEL_ONE]: "uninstall_success",
        [DEL_TWO]: "uninstall_success",
      },
      uninstall: {
        agents: {
          get: async (id: string) => ({
            id,
            repos: [...state.repos],
            githubUsername: null,
          }),
          setRepos: async (_id: string, repos: string[]) => {
            state.repos = repos;
          },
        },
        audit: { write: async () => "audit-1" },
        openWork: {
          listOpenWork: async () => [],
          blockOpenWork: async (_a: string, repos: readonly string[]) => {
            state.blocked.push(...repos);
          },
        },
      },
    });
    return { h, state };
  }

  const del = (h: ReturnType<typeof build>, query: string) =>
    h.app.request(
      `/github-enterprise/orgs/org-1/install?agentId=agent-1${query}`,
      { method: "DELETE", headers: ADMIN },
    );

  it("requires appId when the agent has more than one app", async () => {
    const { h } = harness([APP_ONE, APP_TWO]);
    await seed(h);
    const res = await del(h, "");
    expect(res.status).toBe(422);
    expect(h.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  it("deletes only the named app's installation and keeps repos a sibling app still serves", async () => {
    const { h, state } = harness([APP_ONE, APP_TWO]);
    await seed(h);
    const res = await del(h, "&appId=888");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "uninstalled",
      installationId: 503,
      repos: [],
    });
    expect(h.calls).toContain(DEL_TWO);
    expect(h.calls).not.toContain(DEL_ONE);
    expect(state.repos).toEqual(["org-1/a", "other/c"]);
    expect(state.blocked).toEqual([]);
  });

  it("an unknown appId is 404 and deletes nothing", async () => {
    const { h } = harness([APP_ONE, APP_TWO]);
    await seed(h);
    const res = await del(h, "&appId=999");
    expect(res.status).toBe(404);
    expect(h.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  it("cleans up the org's repos and open work when no other app remains installed", async () => {
    // Only the sibling is absent from the org: the named app is the last one.
    const { h, state } = harness([
      APP_ONE,
      { ...APP_TWO, appId: "999", slug: "absent-app", clientId: null },
    ]);
    await seed(h);
    const res = await del(h, "&appId=777");
    expect(res.status).toBe(200);
    expect(h.calls).toContain(DEL_ONE);
    expect(state.repos).toEqual(["other/c"]);
    expect(state.blocked).toEqual(["org-1/a"]);
  });

  it("a single app uninstalls as before", async () => {
    const { h, state } = harness([APP_ONE]);
    await seed(h);
    const res = await del(h, "");
    expect(res.status).toBe(200);
    expect(h.calls).toContain(DEL_ONE);
    expect(state.repos).toEqual(["other/c"]);
  });
});

describe("account-scoped routes", () => {
  /** Records the accountId every appService method receives. */
  function spied() {
    const h = build();
    const seen: Record<string, unknown[]> = {};
    for (const m of [
      "list",
      "get",
      "save",
      "delete",
      "getPrivateKey",
    ] as const) {
      const orig = (
        h.appService as never as Record<string, (...a: unknown[]) => unknown>
      )[m];
      (h.appService as never as Record<string, unknown>)[m] = async (
        ...args: unknown[]
      ) => {
        const acct =
          m === "save"
            ? (args[0] as { accountId?: string }).accountId
            : args[m === "list" ? 0 : 1];
        seen[m] = [...(seen[m] ?? []), acct];
        return orig.apply(h.appService, args);
      };
    }
    return { ...h, seen };
  }

  it("GET /apps, PUT, DELETE and validate pass the accountId query param", async () => {
    const h = spied();
    await h.app.request("/github-enterprise/apps?accountId=acct-1", {
      headers: ADMIN,
    });
    expect(h.seen.list).toEqual(["acct-1"]);

    const put = await h.app.request(
      "/github-enterprise/apps/installer?accountId=acct-1",
      {
        method: "PUT",
        headers: JSON_ADMIN,
        body: JSON.stringify(installerBody),
      },
    );
    expect(put.status).toBe(200);
    expect(h.seen.save).toEqual(["acct-1"]);

    const del = await h.app.request(
      "/github-enterprise/apps/installer?accountId=acct-1",
      { method: "DELETE", headers: ADMIN },
    );
    expect(del.status).toBe(204);
    expect(h.seen.delete).toEqual(["acct-1"]);

    await h.app.request(
      "/github-enterprise/apps/installer/validate?accountId=acct-1",
      { method: "POST", headers: ADMIN },
    );
    expect(h.seen.get?.[0]).toBe("acct-1");
  });

  it("omitting accountId passes no account through (the service then finds nothing)", async () => {
    const h = spied();
    await h.app.request("/github-enterprise/apps", { headers: ADMIN });
    await h.app.request("/github-enterprise/orgs", { headers: ADMIN });
    expect(h.seen.list).toEqual([undefined]);
    expect(h.seen.get).toEqual([undefined]);
  });

  it("orgs and install read the account's installer App", async () => {
    const h = spied();
    await h.app.request("/github-enterprise/orgs?accountId=acct-1", {
      headers: ADMIN,
    });
    expect(h.seen.get).toEqual(["acct-1"]);
    const res = await h.app.request(
      "/github-enterprise/orgs/org-1/install?accountId=acct-1",
      {
        method: "POST",
        headers: JSON_ADMIN,
        body: JSON.stringify({ agentId: "agent-1" }),
      },
    );
    expect(res.status).toBe(409);
    expect(h.seen.get).toEqual(["acct-1", "acct-1"]);
  });

  it("stays admin-only with an account param", async () => {
    const h = spied();
    const res = await h.app.request("/github-enterprise/apps?accountId=a", {
      headers: { Authorization: "Bearer tok-read" },
    });
    expect(res.status).toBe(403);
  });
});

describe("refresh action (GLC-2.4)", () => {
  const stub = () => {
    const calls: string[] = [];
    const action: GithubRefreshAction = {
      requestRefresh: async () => {
        calls.push("refresh");
        return { snapshots: 2, accessPairs: 1 };
      },
    };
    return { calls, action };
  };

  it("returns 202 for an admin and makes no GitHub call", async () => {
    const { calls: marks, action } = stub();
    const h = build({ refreshAction: action });
    const res = await h.app.request("/github-enterprise/refresh", {
      method: "POST",
      headers: ADMIN,
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      status: "accepted",
      snapshots: 2,
      accessPairs: 1,
    });
    expect(marks).toEqual(["refresh"]);
    expect(h.calls).toEqual([]);
  });

  it("is 503 when refresh is not wired", async () => {
    const h = build();
    const res = await h.app.request("/github-enterprise/refresh", {
      method: "POST",
      headers: ADMIN,
    });
    expect(res.status).toBe(503);
    expect(h.calls).toEqual([]);
  });

  it("marks stale after an App is saved, and a failed mark does not fail the save", async () => {
    const { calls: marks, action } = stub();
    const h = build({ refreshAction: action });
    const res = await h.app.request("/github-enterprise/apps/installer", {
      method: "PUT",
      headers: JSON_ADMIN,
      body: JSON.stringify(installerBody),
    });
    expect(res.status).toBe(200);
    expect(marks).toEqual(["refresh"]);

    const failing = build({
      refreshAction: {
        requestRefresh: async () => {
          throw new Error("db down");
        },
      },
    });
    const res2 = await failing.app.request(
      "/github-enterprise/apps/installer",
      {
        method: "PUT",
        headers: JSON_ADMIN,
        body: JSON.stringify(installerBody),
      },
    );
    expect(res2.status).toBe(200);
  });
});

describe("DELETE install (uninstall)", () => {
  const DELETE_INST =
    "DELETE /enterprises/acme/apps/organizations/org-1/installations/501";
  const INSTS_ROUTE =
    "GET /enterprises/acme/apps/organizations/org-1/installations";

  function harness(
    opts: {
      repos?: string[];
      deleteStatus?: number;
      openWorkFails?: boolean;
      noInstall?: boolean;
    } = {},
  ) {
    const state = {
      repos: opts.repos ?? ["org-1/a", "org-1/b", "other/c"],
      audits: [] as {
        caller: string;
        planHash: string;
        diff: unknown;
        result: { status: string };
      }[],
      blocked: [] as string[],
      deleted: 0,
    };
    const h = build({
      agents: {
        "agent-1": {
          slug: "target-app",
          clientId: "Iv1.targetapp0001",
        },
      },
      routes: {
        [DELETE_INST]:
          opts.deleteStatus === 403 ? "uninstall_403" : "uninstall_success",
        [INSTS_ROUTE]: opts.noInstall
          ? "installable_orgs_empty"
          : "org_installations_success",
      },
      uninstall: {
        agents: {
          get: async (id: string) => ({
            id,
            repos: [...state.repos],
            githubUsername: null,
          }),
          setRepos: async (_id: string, repos: string[]) => {
            state.repos = repos;
          },
        },
        audit: {
          write: async (e: never) => {
            state.audits.push(e);
            return `audit-${state.audits.length}`;
          },
        },
        openWork: {
          listOpenWork: async (_a: string, repos: readonly string[]) => {
            if (opts.openWorkFails) throw new Error("port down");
            return repos.map((repo) => ({ id: `t-${repo}`, repo }));
          },
          blockOpenWork: async (_a: string, repos: readonly string[]) => {
            if (opts.openWorkFails) throw new Error("port down");
            state.blocked.push(...repos);
          },
        },
      },
    });
    return { h, state, del: DELETE_INST, status: opts.deleteStatus ?? 204 };
  }

  async function run(
    o: ReturnType<typeof harness>,
    query: string,
    headers: Record<string, string> = ADMIN,
  ) {
    return o.h.app.request(
      `/github-enterprise/orgs/org-1/install?agentId=agent-1${query}`,
      {
        method: "DELETE",
        headers,
      },
    );
  }

  it("uninstalls, removes the org's repos, blocks open work and audits", async () => {
    const o = harness();
    await seed(o.h);
    const res = await run(o, "");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "uninstalled",
      org: "org-1",
      installationId: 501,
      repos: ["org-1/a", "org-1/b"],
      auditId: "audit-1",
    });
    expect(o.h.calls).toContain(o.del);
    expect(o.state.repos).toEqual(["other/c"]);
    expect(o.state.blocked.sort()).toEqual(["org-1/a", "org-1/b"]);
    expect(o.state.audits[0]).toMatchObject({
      caller: "root",
      planHash: "uninstall:org",
      result: { status: "applied" },
    });
  });

  it("preview lists repos and open work and changes nothing", async () => {
    const o = harness();
    await seed(o.h);
    const res = await run(o, "&preview=true");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; openWork: unknown[] };
    expect(body.status).toBe("preview");
    expect(body.openWork).toHaveLength(2);
    expect(o.h.calls).not.toContain(o.del);
    expect(o.state.repos).toHaveLength(3);
    expect(o.state.audits).toHaveLength(0);
    expect(o.state.blocked).toHaveLength(0);
  });

  it("a port failure on preview is a warning", async () => {
    const o = harness({ openWorkFails: true });
    await seed(o.h);
    const body = (await (await run(o, "&preview=true")).json()) as {
      warnings: string[];
    };
    expect(body.warnings.join()).toContain("port down");
  });

  it("not installed is a distinct 404 and changes nothing", async () => {
    const o = harness({ noInstall: true });
    await seed(o.h);
    const res = await run(o, "");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain(
      "not installed",
    );
    expect(o.state.audits).toHaveLength(0);
    expect(o.state.repos).toHaveLength(3);
  });

  it("a GitHub refusal is 502 with a failed audit row and repos untouched", async () => {
    const o = harness({ deleteStatus: 403 });
    await seed(o.h);
    const res = await run(o, "");
    expect(res.status).toBe(502);
    expect(o.state.audits[0]?.result.status).toBe("failed");
    expect(o.state.repos).toHaveLength(3);
    expect(o.state.blocked).toHaveLength(0);
  });

  it("more than 10 repos need confirmRemovals", async () => {
    const many = Array.from({ length: 11 }, (_, i) => `org-1/r${i}`);
    const o = harness({ repos: many });
    await seed(o.h);
    const refused = await run(o, "");
    expect(refused.status).toBe(422);
    expect(o.h.calls).not.toContain(o.del);
    const ok = await run(o, "&confirmRemovals=true");
    expect(ok.status).toBe(200);
    expect(o.state.repos).toEqual([]);
  });

  it("non-admin callers get 403 and nothing is called", async () => {
    const o = harness();
    await seed(o.h);
    const res = await run(o, "", { Authorization: "Bearer tok-read" });
    expect(res.status).toBe(403);
    expect(o.h.calls).toHaveLength(0);
  });
});
