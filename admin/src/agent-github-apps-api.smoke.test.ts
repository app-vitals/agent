/**
 * Smoke tests for the agent GitHub Apps admin CRUD routes and the `apps`
 * member of the config bundle (multi-github-apps 1.2). Uses app.request() with
 * the real AgentGitHubAppService over an in-memory Prisma double — no DB.
 */

import { describe, expect, it } from "bun:test";
import {
  AgentGitHubAppService,
  type AgentGitHubAppView,
} from "./agent-github-apps.ts";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import { createAgentRuntimeApp } from "./api.ts";
import { identityCrypto } from "./token-crypto.ts";

const SESSION_SECRET = "test-session-secret-32bytes!!!!!";
const ADMIN_KEY = "gh-apps-admin-key";
const AGENT_ID = "agent-1";
const PEM =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n-----END RSA PRIVATE KEY-----";

interface Row {
  id: string;
  agentId: string;
  appId: string;
  slug: string | null;
  clientId: string | null;
  privateKeyEncrypted: string;
  clientSecretEncrypted: string | null;
  installationId: string | null;
  priority: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Minimal in-memory stand-in for the slice of PrismaClient the service uses. */
function fakePrisma(agentIds: string[]) {
  const rows: Row[] = [];
  let seq = 0;
  const match = (r: Row, where: { id?: string; agentId?: string }) =>
    (where.id === undefined || r.id === where.id) &&
    (where.agentId === undefined || r.agentId === where.agentId);
  return {
    agent: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        agentIds.includes(where.id) ? { id: where.id } : null,
    },
    agentGitHubApp: {
      aggregate: async ({ where }: { where: { agentId: string } }) => {
        const ps = rows
          .filter((r) => r.agentId === where.agentId)
          .map((r) => r.priority);
        return { _max: { priority: ps.length ? Math.max(...ps) : null } };
      },
      create: async ({ data }: { data: Omit<Row, "id"> }) => {
        if (
          rows.some((r) => r.agentId === data.agentId && r.appId === data.appId)
        ) {
          throw Object.assign(new Error("unique"), { code: "P2002" });
        }
        const row = { id: `row${++seq}`, ...data };
        rows.push(row);
        return row;
      },
      findMany: async ({ where }: { where: { agentId: string } }) =>
        rows.filter((r) => match(r, where)),
      findFirst: async ({
        where,
      }: {
        where: { id: string; agentId: string };
      }) => rows.find((r) => match(r, where)) ?? null,
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; agentId: string };
        data: Partial<Row>;
      }) => {
        const hits = rows.filter((r) => match(r, where));
        for (const h of hits) Object.assign(h, data);
        return { count: hits.length };
      },
      deleteMany: async ({
        where,
      }: {
        where: { id: string; agentId: string };
      }) => {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (match(rows[i] as Row, where)) rows.splice(i, 1);
        }
        return { count: before - rows.length };
      },
    },
  };
}

function makeService() {
  return new AgentGitHubAppService(
    fakePrisma([AGENT_ID]) as never,
    identityCrypto,
  );
}

const adminKeys = parseAdminApiKeys(`admin:${ADMIN_KEY}:*`);

function makeAdminApp(service?: AgentGitHubAppService) {
  return createAdminApp({
    ...(service ? { agentGitHubAppService: service } : {}),
    sessionSecret: SESSION_SECRET,
    adminApiKeys: adminKeys,
    agentTokenService: { validate: async () => null },
    agentMemberService: {
      exists: async () => false,
      listByEmail: async () => [],
    },
    agentService: { exists: async () => true },
  } as never);
}

const call = (
  app: {
    request: (p: string, i?: RequestInit) => Response | Promise<Response>;
  },
  method: string,
  path: string,
  body?: unknown,
) =>
  app.request(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ADMIN_KEY}`,
    },
  });

const base = `/agents/${AGENT_ID}/github-apps`;

describe("agent GitHub Apps admin API", () => {
  it("creates an app and never echoes the keys", async () => {
    const app = makeAdminApp(makeService());
    const res = await call(app, "POST", base, {
      appId: "12345",
      slug: "my-app",
      clientId: "Iv1.abcdef0123456789",
      privateKey: PEM,
      clientSecret: "s3cret",
    });
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain("MIIfake");
    expect(text).not.toContain("s3cret");
    const { app: created } = JSON.parse(text) as { app: AgentGitHubAppView };
    expect(created.appId).toBe("12345");
    expect(created.hasPrivateKey).toBe(true);
    expect(created.hasClientSecret).toBe(true);
    expect(created.priority).toBe(0);
  });

  it("lists apps in priority order with masked keys", async () => {
    const app = makeAdminApp(makeService());
    await call(app, "POST", base, { appId: "1", privateKey: PEM, priority: 5 });
    await call(app, "POST", base, { appId: "2", privateKey: PEM, priority: 1 });
    const res = await call(app, "GET", base);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("MIIfake");
    const body = JSON.parse(text) as { apps: AgentGitHubAppView[] };
    expect(body.apps.map((a) => a.appId)).toEqual(["2", "1"]);
  });

  it("updates metadata, rotates the key write-only, and 404s an unknown app", async () => {
    const app = makeAdminApp(makeService());
    const created = (await (
      await call(app, "POST", base, { appId: "1", privateKey: PEM })
    ).json()) as { app: AgentGitHubAppView };
    const res = await call(app, "PATCH", `${base}/${created.app.id}`, {
      slug: "renamed",
      privateKey: "NEWKEY",
      priority: 3,
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("NEWKEY");
    const updated = (JSON.parse(text) as { app: AgentGitHubAppView }).app;
    expect(updated.slug).toBe("renamed");
    expect(updated.priority).toBe(3);
    expect(
      (await call(app, "PATCH", `${base}/nope`, { slug: "x" })).status,
    ).toBe(404);
  });

  it("answers 409 for a duplicate appId and 422 for invalid input", async () => {
    const app = makeAdminApp(makeService());
    await call(app, "POST", base, { appId: "1", privateKey: PEM });
    expect(
      (await call(app, "POST", base, { appId: "1", privateKey: PEM })).status,
    ).toBe(409);
    expect(
      (await call(app, "POST", base, { appId: "abc", privateKey: PEM })).status,
    ).toBe(422);
    expect((await call(app, "POST", base, { appId: "9" })).status).toBe(400);
  });

  it("deletes an app (204) and 404s a second delete", async () => {
    const app = makeAdminApp(makeService());
    const created = (await (
      await call(app, "POST", base, { appId: "1", privateKey: PEM })
    ).json()) as { app: AgentGitHubAppView };
    expect(
      (await call(app, "DELETE", `${base}/${created.app.id}`)).status,
    ).toBe(204);
    expect(
      (await call(app, "DELETE", `${base}/${created.app.id}`)).status,
    ).toBe(404);
    expect(
      ((await (await call(app, "GET", base)).json()) as { apps: unknown[] })
        .apps,
    ).toEqual([]);
  });

  it("answers 503 when the service is not wired", async () => {
    expect((await call(makeAdminApp(), "GET", base)).status).toBe(503);
  });

  it("requires auth", async () => {
    const res = await makeAdminApp(makeService()).request(base);
    expect(res.status).toBe(401);
  });
});

describe("config bundle apps", () => {
  const bundleEnv = { GH_APP_ID: "12345", GH_APP_PRIVATE_KEY: PEM };

  function makeRuntimeApp(opts: {
    withApps: boolean;
    service?: AgentGitHubAppService;
  }) {
    return createAgentRuntimeApp({
      agentEnvService: {
        getConfigBundle: async () => ({ env: bundleEnv, allowedTools: [] }),
      },
      agentCronJobService: { list: async () => [] },
      agentService: {
        getById: async () => ({
          id: AGENT_ID,
          repos: [],
          reviewAuthorAllowlist: [],
          patchAuthorAllowlist: [],
          restrictSlackToMembers: false,
          memberEmails: [],
          specialty: "coding",
          autoPostReviews: true,
          allowSelfReview: false,
          minConfidence: 75,
          maxFindings: 5,
          cleanupMergedWorktrees: true,
          cleanupAfterDays: 14,
        }),
      },
      agentPluginService: { listEnabled: async () => [] },
      ...(opts.withApps && opts.service
        ? { agentGitHubAppService: opts.service }
        : {}),
      sessionSecret: SESSION_SECRET,
      adminApiKeys: adminKeys,
      agentTokenService: { validate: async () => null },
    } as never);
  }

  it("carries apps with keys and still emits the legacy GH_APP_* env vars", async () => {
    const service = makeService();
    await service.create(AGENT_ID, {
      appId: "12345",
      privateKey: PEM,
      clientSecret: "s3cret",
      slug: "my-app",
    });
    await service.create(AGENT_ID, { appId: "67890", privateKey: "K2" });
    const res = await call(
      makeRuntimeApp({ withApps: true, service }),
      "GET",
      `/${AGENT_ID}/config`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      env: Record<string, string>;
      apps: Array<Record<string, unknown>>;
    };
    expect(body.env.GH_APP_ID).toBe("12345");
    expect(body.env.GH_APP_PRIVATE_KEY).toBe(PEM);
    expect(body.apps.map((a) => a.appId)).toEqual(["12345", "67890"]);
    expect(body.apps[0]).toMatchObject({
      privateKey: PEM,
      clientSecret: "s3cret",
      slug: "my-app",
      priority: 0,
    });
  });

  it("omits apps when the service is not wired (additive)", async () => {
    const res = await call(
      makeRuntimeApp({ withApps: false }),
      "GET",
      `/${AGENT_ID}/config`,
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect("apps" in body).toBe(false);
    expect((body.env as Record<string, string>).GH_APP_ID).toBe("12345");
  });

  it("returns apps: [] for an agent without apps", async () => {
    const res = await call(
      makeRuntimeApp({ withApps: true, service: makeService() }),
      "GET",
      `/${AGENT_ID}/config`,
    );
    expect(((await res.json()) as { apps: unknown[] }).apps).toEqual([]);
  });

  it("never exposes keys on the admin read route", async () => {
    const service = makeService();
    await service.create(AGENT_ID, { appId: "12345", privateKey: PEM });
    const text = await (await call(makeAdminApp(service), "GET", base)).text();
    expect(text).not.toContain("MIIfake");
    expect(text).not.toContain('privateKey"');
  });
});

describe("env routes mirror GH_APP_* into the table", () => {
  function makeEnvApp(service: AgentGitHubAppService) {
    return createAdminApp({
      agentGitHubAppService: service,
      agentEnvService: {
        upsert: async () => {},
        patch: async () => {},
        deleteKey: async () => {},
      },
      sessionSecret: SESSION_SECRET,
      adminApiKeys: adminKeys,
      agentTokenService: { validate: async () => null },
      agentMemberService: {
        exists: async () => false,
        listByEmail: async () => [],
      },
      agentService: { exists: async () => true },
    } as never);
  }
  const envs = `/agents/${AGENT_ID}/envs`;

  it("replace-all without the GH_APP_* keys removes the primary app", async () => {
    const service = makeService();
    const app = makeEnvApp(service);
    expect(
      (
        await call(app, "POST", envs, {
          GH_APP_ID: "12345",
          GH_APP_PRIVATE_KEY: PEM,
          GH_APP_SLUG: "my-app",
        })
      ).status,
    ).toBe(201);
    expect((await service.getPrimary(AGENT_ID))?.slug).toBe("my-app");

    expect((await call(app, "POST", envs, { FOO: "bar" })).status).toBe(201);
    expect(await service.getPrimary(AGENT_ID)).toBeNull();
  });

  it("replace-all without the GH_APP_* keys removes only the primary of several apps", async () => {
    const service = makeService();
    const app = makeEnvApp(service);
    await service.create(AGENT_ID, {
      appId: "11111",
      privateKey: PEM,
      slug: "app-a",
      installationId: "101",
    });
    await service.create(AGENT_ID, {
      appId: "22222",
      privateKey: "K2",
      slug: "app-b",
      clientId: "Iv1.b",
      clientSecret: "secret-b",
      installationId: "202",
    });
    await service.create(AGENT_ID, {
      appId: "33333",
      privateKey: "K3",
      slug: "app-c",
      installationId: "303",
    });

    expect((await call(app, "POST", envs, { FOO: "bar" })).status).toBe(201);

    const remaining = await service.list(AGENT_ID);
    expect(remaining.map((r) => r.appId)).toEqual(["22222", "33333"]);
    expect(remaining[0]).toMatchObject({
      slug: "app-b",
      clientId: "Iv1.b",
      installationId: "202",
    });
    expect(remaining[1]).toMatchObject({
      slug: "app-c",
      installationId: "303",
    });
    const creds = await service.listCredentials(AGENT_ID);
    expect(creds[0]?.clientSecret).toBe("secret-b");
    expect(creds[0]?.privateKey).toBe("K2");
  });

  it("replace-all omitting an optional GH_APP_* key clears its column", async () => {
    const service = makeService();
    const app = makeEnvApp(service);
    await call(app, "POST", envs, {
      GH_APP_ID: "12345",
      GH_APP_PRIVATE_KEY: PEM,
      GH_APP_SLUG: "my-app",
      GH_APP_INSTALLATION_ID: "999",
    });
    await call(app, "POST", envs, {
      GH_APP_ID: "12345",
      GH_APP_PRIVATE_KEY: PEM,
    });
    const primary = await service.getPrimary(AGENT_ID);
    expect(primary?.appId).toBe("12345");
    expect(primary?.slug).toBeNull();
    expect(primary?.installationId).toBeNull();
  });

  it("replace-all naming a non-primary GH_APP_ID clears that app's omitted columns, not the primary's", async () => {
    const service = makeService();
    const app = makeEnvApp(service);
    await service.create(AGENT_ID, {
      appId: "11111",
      privateKey: PEM,
      slug: "app-a",
      clientId: "Iv1.a",
      clientSecret: "secret-a",
      installationId: "101",
    });
    await service.create(AGENT_ID, {
      appId: "22222",
      privateKey: "K2",
      slug: "app-b",
      clientId: "Iv1.b",
      clientSecret: "secret-b",
      installationId: "202",
    });
    await service.create(AGENT_ID, {
      appId: "33333",
      privateKey: "K3",
      slug: "app-c",
      installationId: "303",
    });

    expect(
      (
        await call(app, "POST", envs, {
          GH_APP_ID: "22222",
          GH_APP_PRIVATE_KEY: "K2-rotated",
        })
      ).status,
    ).toBe(201);

    const rows = await service.list(AGENT_ID);
    expect(rows.map((r) => r.appId)).toEqual(["11111", "22222", "33333"]);
    expect(rows[0]).toMatchObject({
      slug: "app-a",
      clientId: "Iv1.a",
      installationId: "101",
    });
    expect(rows[1]).toMatchObject({
      slug: null,
      clientId: null,
      installationId: null,
    });
    expect(rows[2]).toMatchObject({ slug: "app-c", installationId: "303" });
    const creds = await service.listCredentials(AGENT_ID);
    expect(creds[0]?.clientSecret).toBe("secret-a");
    expect(creds[1]?.clientSecret).toBeNull();
    expect(creds[1]?.privateKey).toBe("K2-rotated");
  });
});
