/**
 * admin/src/admin-ui-allowed-services.smoke.test.ts
 * Smoke tests (app.request()) for /admin/settings/allowed-services and the
 * agent services form (AENV-2.4). Services and the agents API are stubs; no
 * DB, no network.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AllowedServiceAdder } from "./account-allowed-services.ts";
import type { AllowedServiceView } from "./account-service-allowlist.ts";
import type { CallerScope } from "./caller-scope.ts";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { type AdminUIEnv, createAdminUIApp } from "./admin-ui.ts";
import { registerAdminAllowedServicesRoutes } from "./admin-ui-allowed-services.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const now = new Date("2026-11-14T00:00:00Z");

type Role = "admin" | "owner" | "other-owner" | "member";

/** The account the viewer belongs to; "other-owner" owns acct-2, not acct-1. */
const OWN_ACCOUNT: Record<Exclude<Role, "admin">, string> = {
  owner: "acct-1",
  "other-owner": "acct-2",
  member: "acct-1",
};

function setup(opts: { role?: Role; registries?: boolean } = {}) {
  const role = opts.role ?? "admin";
  const rows: AllowedServiceView[] = [];
  const added: unknown[] = [];
  const removed: string[] = [];
  let digest = D1;
  const adder: Pick<AllowedServiceAdder, "resolve" | "add"> = {
    async resolve(_a, input) {
      if (input.repository === "missing") throw new NotFoundError("no image");
      return {
        registryHost: "docker.io",
        repository: input.repository,
        tag: input.tag,
        digest,
      };
    },
    async add(accountId, input) {
      if (input.expectedDigest && input.expectedDigest !== digest) {
        throw new ConflictError("tag moved");
      }
      added.push(input);
      const row: AllowedServiceView = {
        id: `e${rows.length + 1}`,
        accountId,
        registryId: input.registryId,
        repository: input.repository,
        tag: input.tag,
        digest,
        scanStatus: "not_scanned",
        approvedAt: now,
        approvedBy: input.approvedBy ?? null,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(row);
      return row;
    },
  };
  const app = new Hono<AdminUIEnv>();
  const requireAuth = (async (c, next) => {
    c.set("userEmail", "u@x.com");
    c.set("isAdmin", role === "admin");
    await next();
  }) as MiddlewareHandler<AdminUIEnv>;
  registerAdminAllowedServicesRoutes(app, {
    requireAuth,
    allowlist: {
      list: async () => rows,
      remove: async (_a, id) => {
        removed.push(id);
      },
    },
    adder,
    registries: {
      list: async () =>
        opts.registries === false
          ? []
          : [
              {
                id: "r1",
                accountId: "acct-1",
                name: "hub",
                host: "docker.io",
                repositoryPrefix: null,
                hasCredential: false,
                createdAt: now,
                updatedAt: now,
              },
            ],
    },
    accounts: {
      listWithCounts: async () =>
        [
          { id: "acct-1", name: "Acme" },
          { id: "acct-2", name: "Other Co" },
        ] as never,
      getByMemberEmail: async () =>
        role === "admin"
          ? null
          : ({ id: OWN_ACCOUNT[role], name: "Mine" } as never),
    },
    members: {
      getByEmail: async () =>
        role === "admin"
          ? null
          : ({ role: role === "member" ? "member" : "owner" } as never),
    },
    html: (content, o) =>
      new Response(content, {
        status: o?.status ?? 200,
        headers: { "content-type": "text/html" },
      }),
  });
  return {
    app,
    rows,
    added,
    removed,
    moveTag: () => {
      digest = D2;
    },
  };
}

const BASE = "/admin/settings/allowed-services";
const form = (
  app: Hono<AdminUIEnv>,
  path: string,
  body: Record<string, string>,
) => app.request(path, { method: "POST", body: new URLSearchParams(body) });

describe("allowed services routes", () => {
  it("renders the page with suggestions for an admin", async () => {
    const { app } = setup();
    const res = await app.request(BASE);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Acme");
    expect(html).toContain('data-suggestion="postgres:16"');
  });

  it("a suggestion click (?ref=) pre-fills and approves nothing", async () => {
    const { app, added } = setup();
    const html = await (await app.request(`${BASE}?ref=postgres%3A16`)).text();
    expect(html).toContain('value="postgres:16"');
    expect(html).not.toContain('id="allowed-service-preview"');
    expect(added).toEqual([]);
  });

  it("a lookup shows the resolved digest and still approves nothing", async () => {
    const { app, added } = setup();
    const html = await (
      await app.request(`${BASE}?ref=postgres%3A16&lookup=1`)
    ).text();
    expect(html).toContain('id="allowed-service-preview"');
    expect(html).toContain(D1);
    expect(added).toEqual([]);
  });

  it("confirming adds the entry at the reviewed digest", async () => {
    const { app, added, rows } = setup();
    const res = await form(app, `${BASE}/add`, {
      accountId: "acct-1",
      registryId: "r1",
      repository: "postgres",
      tag: "16",
      digest: D1,
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("notice=added");
    expect(added[0]).toMatchObject({
      repository: "postgres",
      expectedDigest: D1,
      approvedBy: "u@x.com",
    });
    expect(rows).toHaveLength(1);
  });

  it("refuses to approve a digest that changed since the lookup", async () => {
    const { app, rows, moveTag } = setup();
    moveTag();
    const res = await form(app, `${BASE}/add`, {
      accountId: "acct-1",
      registryId: "r1",
      repository: "postgres",
      tag: "16",
      digest: D1,
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("tag moved");
    expect(rows).toEqual([]);
  });

  it("reports a bad reference, an unknown registry host and a missing image", async () => {
    const { app } = setup();
    const bad = await app.request(`${BASE}?ref=postgres&lookup=1`);
    expect(bad.status).toBe(422);
    expect(await bad.text()).toContain("has no tag");
    const host = await app.request(`${BASE}?ref=ghcr.io%2Fo%2Fa%3A1&lookup=1`);
    expect(host.status).toBe(422);
    expect(await host.text()).toContain("no registry for ghcr.io");
    const missing = await app.request(`${BASE}?ref=missing%3A1&lookup=1`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("no image");
  });

  it("removes an entry", async () => {
    const { app, removed } = setup();
    const res = await form(app, `${BASE}/delete`, {
      accountId: "acct-1",
      id: "e1",
    });
    expect(res.status).toBe(302);
    expect(removed).toEqual(["e1"]);
  });

  it("an unknown account on a write is 404", async () => {
    const { app } = setup();
    const res = await form(app, `${BASE}/delete`, {
      accountId: "nope",
      id: "e1",
    });
    expect(res.status).toBe(404);
  });

  it("an owner sees and edits only their own account", async () => {
    const { app, added, removed, rows } = setup({ role: "owner" });
    const page = await app.request(BASE);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Mine");
    expect(html).not.toContain("Other Co");
    const add = await form(app, `${BASE}/add`, {
      registryId: "r1",
      repository: "postgres",
      tag: "16",
      digest: D1,
    });
    expect(add.status).toBe(302);
    expect(added[0]).toMatchObject({ approvedBy: "u@x.com" });
    expect(rows[0]?.accountId).toBe("acct-1");
    const del = await form(app, `${BASE}/delete`, { id: "e1" });
    expect(del.status).toBe(302);
    expect(removed).toEqual(["e1"]);
  });

  it("an owner cannot target another account", async () => {
    const { app, added, removed } = setup({ role: "owner" });
    expect((await app.request(`${BASE}?account=acct-2`)).status).toBe(403);
    expect(
      (
        await form(app, `${BASE}/add`, {
          accountId: "acct-2",
          registryId: "r1",
          repository: "p",
          tag: "1",
        })
      ).status,
    ).toBe(403);
    expect(
      (await form(app, `${BASE}/delete`, { accountId: "acct-2", id: "e1" }))
        .status,
    ).toBe(403);
    expect(added).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("an owner of another account is confined to that account", async () => {
    const { app, added } = setup({ role: "other-owner" });
    const html = await (await app.request(BASE)).text();
    expect(html).toContain("Mine");
    expect(
      (
        await form(app, `${BASE}/add`, {
          accountId: "acct-1",
          registryId: "r1",
          repository: "p",
          tag: "1",
        })
      ).status,
    ).toBe(403);
    expect(added).toEqual([]);
  });

  it("members get 403 on the page and on every write", async () => {
    const { app, added, removed } = setup({ role: "member" });
    expect((await app.request(BASE)).status).toBe(403);
    expect(
      (
        await form(app, `${BASE}/add`, {
          registryId: "r1",
          repository: "p",
          tag: "1",
        })
      ).status,
    ).toBe(403);
    expect((await form(app, `${BASE}/delete`, { id: "e1" })).status).toBe(403);
    expect(added).toEqual([]);
    expect(removed).toEqual([]);
  });
});

// ─── Agent services form ──────────────────────────────────────────────────────

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { "Content-Type": "application/json" },
  });

type AgentCaller = "admin" | "owner" | "member" | "outsider";

/** Scopes for non-admin callers; "outsider" holds no AgentMember row for AGENT_ID. */
const AGENT_SCOPES: Record<Exclude<AgentCaller, "admin">, CallerScope> = {
  owner: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: [AGENT_ID],
    role: "owner",
  },
  member: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: [AGENT_ID],
    role: "member",
  },
  outsider: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: ["other-agent"],
    role: "member",
  },
};

function agentSetup(
  patch: (body: Record<string, unknown>) => Response,
  caller: AgentCaller = "admin",
) {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const base = makeMockDeps();
  const deps = makeMockDeps({
    ...(caller === "admin"
      ? {}
      : { callerScopeResolver: async () => AGENT_SCOPES[caller] }),
    agentService: {
      ...base.agentService,
      getDetail: async () => ({
        id: AGENT_ID,
        name: "Test Agent",
        slackId: null,
        selfHosted: false,
        specialty: resolveDefaultSpecialtyName(),
        createdAt: now,
        updatedAt: now,
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: [],
        accountId: "acct-1",
        services: {
          db: {
            image: `docker.io/postgres@${D1}`,
            environment: {},
            ports: [],
            volumes: [],
          },
        },
      }),
    },
    agentsApi: (path: string, init?: RequestInit) => {
      calls.push({ path, init });
      return patch(JSON.parse(String(init?.body ?? "{}")));
    },
  } as never);
  return { app: createAdminUIApp(deps), calls };
}

const ROLES = ["admin", "owner", "member"] as const;

describe("agent services form", () => {
  let admin: string;
  let nonAdmin: string;
  beforeAll(async () => {
    admin = await makeSessionCookie();
    nonAdmin = await makeSessionCookie(
      undefined,
      "sub-2",
      "other@example.com",
      false,
    );
  });
  const cookieFor = (caller: AgentCaller) =>
    caller === "admin" ? admin : nonAdmin;
  const post = (
    app: ReturnType<typeof agentSetup>["app"],
    cookie: string,
    services: string,
  ) =>
    app.request(`/admin/agents/${AGENT_ID}/services`, {
      method: "POST",
      headers: {
        Cookie: `admin_session=${cookie}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ services }),
    });
  const reset = (app: ReturnType<typeof agentSetup>["app"], cookie: string) =>
    app.request(`/admin/agents/${AGENT_ID}/services/db/reset`, {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
  const page = (
    app: ReturnType<typeof agentSetup>["app"],
    cookie: string,
    qs = "",
  ) =>
    app.request(`/admin/agents/${AGENT_ID}/environment${qs}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });

  const ALLOWLIST_REJECTION = (image: string) =>
    json(
      {
        error: `Image "${image}" (service "cache") is not on the account allowlist`,
        code: "image_not_allowlisted",
        image,
        action: { type: "add_to_allowlist", image },
      },
      422,
    );

  for (const caller of ROLES) {
    it(`${caller} sees the services card with the stored services`, async () => {
      const { app } = agentSetup(() => json({}), caller);
      const html = await (await page(app, cookieFor(caller))).text();
      expect(html).toContain('id="agent-services-card"');
      expect(html).toContain(`docker.io/postgres@${D1}`);
    });

    it(`${caller} saves through PATCH /agents/:id and redirects`, async () => {
      const { app, calls } = agentSetup(() => json({}), caller);
      const res = await post(
        app,
        cookieFor(caller),
        "services:\n  db:\n    image: postgres:16",
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toContain("success=services_saved");
      expect(calls.at(-1)?.path).toBe(`/agents/${AGENT_ID}`);
      expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
        services: "services:\n  db:\n    image: postgres:16",
      });
    });

    it(`${caller}: services save and reset land on the environment tab`, async () => {
      const { app } = agentSetup(() => json({}), caller);
      const saved = await post(
        app,
        cookieFor(caller),
        "services:\n  db:\n    image: postgres:16",
      );
      expect(saved.headers.get("location")).toStartWith(
        `/admin/agents/${AGENT_ID}/environment?`,
      );
      const res = await reset(app, cookieFor(caller));
      expect(res.headers.get("location")).toStartWith(
        `/admin/agents/${AGENT_ID}/environment`,
      );
    });

    it(`${caller}: retired /configuration and /extensions redirect with the query kept`, async () => {
      const { app } = agentSetup(() => json({}), caller);
      for (const [old, now] of [
        ["configuration", "environment"],
        ["extensions", "integrations"],
      ]) {
        const res = await app.request(
          `/admin/agents/${AGENT_ID}/${old}?error=boom&success=ok`,
          { headers: { Cookie: `admin_session=${cookieFor(caller)}` } },
        );
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe(
          `/admin/agents/${AGENT_ID}/${now}?error=boom&success=ok`,
        );
        const bare = await app.request(`/admin/agents/${AGENT_ID}/${old}`, {
          headers: { Cookie: `admin_session=${cookieFor(caller)}` },
        });
        expect(bare.headers.get("location")).toBe(
          `/admin/agents/${AGENT_ID}/${now}`,
        );
      }
    });

    it(`${caller}: all six tabs render with the new labels`, async () => {
      const { app } = agentSetup(() => json({}), caller);
      for (const sec of [
        "",
        "/automation",
        "/environment",
        "/integrations",
        "/access",
        "/policy",
      ]) {
        const res = await app.request(`/admin/agents/${AGENT_ID}${sec}`, {
          headers: { Cookie: `admin_session=${cookieFor(caller)}` },
        });
        expect(res.status).toBe(200);
        const html = await res.text();
        for (const l of [
          "Overview",
          "Automation",
          "Environment &amp; repos",
          "Integrations",
          "Access &amp; identity",
          "Policy",
        ]) {
          expect(html).toContain(`>${l}</a>`);
        }
        expect(html).not.toContain("Configuration tab");
      }
    });

    it(`${caller} resets a service through the API and redirects`, async () => {
      const { app, calls } = agentSetup(() => json({}), caller);
      const res = await reset(app, cookieFor(caller));
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toContain("success=service_reset");
      expect(calls.at(-1)?.path).toBe(`/agents/${AGENT_ID}/services/db/reset`);
      expect(calls.at(-1)?.init?.method).toBe("POST");
    });

    it(`${caller} is refused an off-allowlist image with the structured error and nothing is saved`, async () => {
      const { app, calls } = agentSetup(
        () => ALLOWLIST_REJECTION("redis:7"),
        caller,
      );
      const res = await post(
        app,
        cookieFor(caller),
        "services:\n  cache:\n    image: redis:7",
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init?.method).toBe("PATCH");
      const loc = res.headers.get("location") ?? "";
      expect(loc).toContain("servicesImage=redis%3A7");
      expect(loc).not.toContain("success=services_saved");
      const html = await (
        await page(app, cookieFor(caller), loc.slice(loc.indexOf("?")))
      ).text();
      if (caller === "member") {
        expect(html).not.toContain("data-add-to-allowlist");
        expect(html).toContain(
          "Ask an account owner or admin to approve this image",
        );
      } else {
        expect(html).toContain('data-add-to-allowlist="redis:7"');
      }
    });
  }

  it("a non-admin member of the agent sees readiness and a reset button", async () => {
    const { app } = agentSetup(
      () => json({ serviceReadiness: [{ service: "db", state: "not_ready" }] }),
      "member",
    );
    const html = await (await page(app, nonAdmin)).text();
    expect(html).toContain('data-service-readiness="db"');
    expect(html).toContain(`/admin/agents/${AGENT_ID}/services/db/reset`);
  });

  it("an empty block clears the services", async () => {
    const { app, calls } = agentSetup(() => json({}), "owner");
    await post(app, nonAdmin, "  ");
    expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
      services: null,
    });
  });

  it("an unsupported key names the key and offers no allowlist action", async () => {
    const { app } = agentSetup(() =>
      json(
        {
          error: 'service "db": unsupported key "build"',
          code: "invalid_services",
          errors: [{ code: "unsupported_key", service: "db", key: "build" }],
        },
        422,
      ),
    );
    const res = await post(app, admin, "services:\n  db:\n    build: .");
    const loc = res.headers.get("location") ?? "";
    expect(loc).not.toContain("servicesImage");
    const html = await (
      await page(app, admin, loc.slice(loc.indexOf("?")))
    ).text();
    expect(html).toContain("unsupported key &quot;build&quot;");
    expect(html).not.toContain("data-add-to-allowlist");
  });

  it("omits the readiness list when the status read fails", async () => {
    const { app } = agentSetup(() => json({ error: "boom" }, 500));
    const res = await page(app, admin);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("data-service-readiness");
  });

  it("a failed reset redirects with an error and the page shows it", async () => {
    const { app } = agentSetup(() => json({ error: "no pods" }, 503));
    const res = await reset(app, admin);
    const loc = res.headers.get("location") ?? "";
    expect(loc).toContain("servicesResetError");
    const html = await (
      await page(app, admin, loc.slice(loc.indexOf("?")))
    ).text();
    expect(html).toContain("data-services-reset-error");
  });

  it("a non-member sees no services card and is refused both writes without calling the API", async () => {
    const { app, calls } = agentSetup(() => json({}), "outsider");
    expect(await (await page(app, nonAdmin)).text()).not.toContain(
      'id="agent-services-card"',
    );
    const saved = await post(app, nonAdmin, "services:\n  db:\n    image: x:1");
    expect(saved.status).toBe(403);
    const resetRes = await reset(app, nonAdmin);
    expect(resetRes.status).toBe(403);
    expect(calls).toEqual([]);
  });
});
