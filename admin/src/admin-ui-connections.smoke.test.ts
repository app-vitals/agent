/**
 * admin/src/admin-ui-connections.smoke.test.ts
 * Smoke tests for the Connections tab and the Overview needs-setup list through
 * createAdminUIApp: each form (GitHub, Slack, built-in Slack MCP, generic MCP,
 * generic route, standalone secret, model sign-in) as a platform admin, the account owner, an
 * agent member and an outsider. The real secret, route and MCP services run
 * over an in-memory Prisma. No DB, no network.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  AGENT_ID,
  makeFakeRuntimeCredentials,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import type { CallerScope } from "./caller-scope.ts";
import { storeLiteralRoute } from "./credential-routes.fixtures.ts";
import { ModelSignInService } from "./model-sign-in-service.ts";
import { SecretStoreService } from "./secret-store.ts";
import type { TokenCrypto } from "./token-crypto.ts";

const ACCOUNT = "acct-1";
const VALUE = "sentinel-value-do-not-show";
const SHARED_VALUE = "sentinel-shared-do-not-show";
const BASE = `/admin/agents/${AGENT_ID}`;
const DATE = new Date("2026-01-01");

type Row = Record<string, unknown> & { id: string };

/** Equality, `{ in }`, `{ not }`, `OR` and compound-key `where` clauses. */
function matches(row: Row, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === "OR") {
      return (want as Record<string, unknown>[]).some((w) => matches(row, w));
    }
    if (key === "agentId_name") {
      return matches(row, want as Record<string, unknown>);
    }
    if (want && typeof want === "object") {
      const w = want as { in?: unknown[]; not?: unknown };
      if (w.in) return w.in.includes(row[key]);
      if ("not" in w) return row[key] !== w.not;
      const nested = row[key] as Row | undefined;
      return !!nested && matches(nested, want as Record<string, unknown>);
    }
    return row[key] === want;
  });
}

let seq = 0;

function table(defaults: Record<string, unknown> = {}) {
  const rows: Row[] = [];
  const find = (where?: Record<string, unknown>) =>
    rows.filter((r) => matches(r, where));
  type Args = {
    where?: Record<string, unknown>;
    data: Record<string, unknown>;
  };
  return {
    rows,
    findMany: async (a: Partial<Args> = {}) => find(a.where),
    findFirst: async (a: Partial<Args> = {}) => find(a.where)[0] ?? null,
    findUnique: async (a: Partial<Args>) => find(a.where)[0] ?? null,
    findUniqueOrThrow: async (a: Partial<Args>) => {
      const row = find(a.where)[0];
      if (!row) throw new Error("not found");
      return row;
    },
    create: async ({ data }: Args) => {
      const row: Row = {
        ...defaults,
        createdAt: DATE,
        updatedAt: DATE,
        ...data,
        id: `row-${++seq}`,
      };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }: Args) => {
      const row = find(where)[0] as Row;
      return Object.assign(row, data);
    },
    updateMany: async ({ where, data }: Args) => {
      const hit = find(where);
      for (const r of hit) Object.assign(r, data);
      return { count: hit.length };
    },
    deleteMany: async ({ where }: Partial<Args>) => {
      const hit = find(where);
      for (const r of hit) rows.splice(rows.indexOf(r), 1);
      return { count: hit.length };
    },
  };
}

const fakeCrypto = {
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.slice(4),
} as unknown as TokenCrypto;

function fakeDb() {
  const accountSecret = table();
  const agentSecret = table();
  const attachment = table();
  const route = table({ source: "custom", secretApproval: null });
  const server = table({
    source: "custom",
    authType: "header",
    secretApproval: null,
  });
  const agent = table();
  agent.rows.push({
    id: AGENT_ID,
    name: "Test Agent",
    accountId: ACCOUNT,
    specialty: "coding",
    templateDetached: false,
    repos: [],
    createdAt: DATE,
  });
  // The account's template for every agent type.
  const template = { id: "tpl-1", accountId: ACCOUNT, specialty: "coding" };
  /** Attachments with their secret and template, for nested filters. */
  const joined = () =>
    attachment.rows.map((a) => ({
      ...a,
      secret: accountSecret.rows.find((s) => s.id === a.secretId),
      template: a.templateId === template.id ? template : null,
    })) as Row[];
  const prisma = {
    account: { findUnique: async () => ({ id: ACCOUNT }) },
    agent,
    agentSecret,
    accountSecret: {
      ...accountSecret,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        accountSecret.rows
          .filter((s) => matches(s, where))
          .map((s) => ({
            ...s,
            attachments: attachment.rows
              .filter((a) => a.secretId === s.id)
              .map((a) => ({
                ...a,
                agent: agent.rows.find((g) => g.id === a.agentId) ?? null,
                template: a.templateId === template.id ? template : null,
              })),
          })),
    },
    accountSecretAttachment: {
      ...attachment,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        joined().filter((a) => matches(a, where)),
    },
    agentCredentialRoute: route,
    agentMcpServer: server,
    agentMarketplace: table(),
    // An npm route is written under a lock on the agent row.
    $queryRaw: async () => [],
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
  } as unknown as PrismaClient;
  return { prisma, accountSecret, agentSecret, attachment, route, server };
}

type Role = "admin" | "owner" | "member" | "outsider";

const cookies = new Map<Role, string>();
beforeAll(async () => {
  cookies.set("admin", await makeSessionCookie());
  for (const role of ["owner", "member", "outsider"] as const) {
    cookies.set(
      role,
      await makeSessionCookie(undefined, "sub", `${role}@example.com`, false),
    );
  }
});

interface SetupOptions {
  /** Shared Anthropic federation is on. */
  federated?: boolean;
  requiredEnvMissing?: string[];
  /** Names in the agent's runtime credential record. */
  runtimeCredentials?: string[];
  githubApp?: boolean;
  /** Wire the model sign-in setting, over these env vars. */
  signInEnv?: Record<string, string>;
}

function setup(opts: SetupOptions = {}) {
  const db = fakeDb();
  const store = new SecretStoreService(db.prisma, fakeCrypto);
  const routes = new AgentCredentialRouteService(
    db.prisma,
    fakeCrypto,
    undefined,
    undefined,
    undefined,
    undefined,
    store,
  );
  const servers = new AgentMcpServerService(
    db.prisma,
    fakeCrypto,
    undefined,
    undefined,
    store,
  );
  const base = makeMockDeps();
  const envWrites: unknown[] = [];
  const env: Record<string, string> = { ...opts.signInEnv };
  const agentRow = () =>
    db.prisma.agent.findUnique({ where: { id: AGENT_ID } });
  const signIn = new ModelSignInService({
    agents: {
      getById: agentRow,
      setModelSignIn: async (
        id,
        modelSignIn,
        modelSignInSecret,
        modelSignInApprovedUrl,
      ) => {
        await db.prisma.agent.update({
          where: { id },
          data: { modelSignIn, modelSignInSecret, modelSignInApprovedUrl },
        });
      },
    },
    env: {
      getByAgentId: async () => ({ env }),
      patch: async (_id, vars) => {
        Object.assign(env, vars);
      },
      deleteKey: async (_id, key) => {
        delete env[key];
      },
    },
    secrets: store,
  });
  const deps = makeMockDeps({
    agentSecretStore: store,
    anthropicFederationEnabled: opts.federated ?? false,
    agentCredentialRouteService: routes,
    agentMcpServerService: servers,
    agentRuntimeCredentialService: makeFakeRuntimeCredentials(
      opts.runtimeCredentials,
    ),
    ...(opts.githubApp
      ? {
          agentGitHubAppService: {
            ...base.agentGitHubAppService,
            getPrimary: async () => ({
              appId: "123",
              slug: null,
              clientId: null,
              installationId: null,
            }),
          } as never,
        }
      : {}),
    agentService: {
      ...base.agentService,
      getDetail: async () => ({
        ...(await base.agentService.getDetail(AGENT_ID)),
        accountId: ACCOUNT,
        missingRequiredEnv: opts.requiredEnvMissing ?? [],
        ...(opts.signInEnv ? await agentRow() : {}),
      }),
    } as typeof base.agentService,
    agentEnvService: {
      ...base.agentEnvService,
      upsert: async (...a: unknown[]) => {
        envWrites.push(a);
      },
      patch: async (...a: unknown[]) => {
        envWrites.push(a);
      },
      ...(opts.signInEnv
        ? { getByAgentId: async () => ({ env, secretKeys: [] }) }
        : {}),
    },
    ...(opts.signInEnv
      ? { modelSignInService: signIn, secretStore: store }
      : {}),
    callerScopeResolver: async (email: string): Promise<CallerScope> => {
      if (email.startsWith("owner")) {
        return {
          kind: "scoped",
          accountId: ACCOUNT,
          agentIds: [AGENT_ID],
          role: "owner",
        };
      }
      if (email.startsWith("member")) {
        return {
          kind: "scoped",
          accountId: ACCOUNT,
          agentIds: [AGENT_ID],
          role: "member",
        };
      }
      return {
        kind: "scoped",
        accountId: "acct-other",
        agentIds: [],
        role: "member",
      };
    },
  });
  const events: Record<string, unknown>[] = [];
  const app = new Hono();
  // No account resolver: a recorded accountId is the one the handler staged.
  app.use(
    "*",
    auditMiddleware({
      recorder: {
        record: async (e) => {
          events.push({ ...e });
        },
      },
      actions: AUDIT_ACTIONS,
    }),
  );
  app.route("/", createAdminUIApp(deps));

  const get = async (role: Role, path = "/connections") =>
    (
      await app.request(`${BASE}${path}`, {
        headers: { Cookie: `admin_session=${cookies.get(role)}` },
      })
    ).text();

  const post = (
    role: Role,
    path: string,
    fields: Record<string, string | string[]>,
  ) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) {
      for (const one of Array.isArray(v) ? v : [v]) body.append(k, one);
    }
    return app.request(`${BASE}${path}`, {
      method: "POST",
      headers: {
        Cookie: `admin_session=${cookies.get(role)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
  };

  /** An account secret, optionally already attached to the agent. */
  const shared = async (name: string, attach = true) => {
    const secret = await store.createAccountSecret(ACCOUNT, {
      name,
      value: SHARED_VALUE,
    });
    if (attach) {
      await store.attachAccountSecret(ACCOUNT, secret.id, {
        agentId: AGENT_ID,
      });
    }
    return secret;
  };

  return {
    ...db,
    app,
    env,
    agentRow,
    store,
    routes,
    servers,
    get,
    post,
    shared,
    envWrites,
    events,
  };
}

/** The redirect target, decoded; asserts no value travels in it. */
function location(res: Response): string {
  const raw = decodeURIComponent(res.headers.get("location") ?? "");
  expect(raw).not.toContain(VALUE);
  expect(raw).not.toContain(SHARED_VALUE);
  return raw.replace(/\+/g, " ");
}

/** The markup of one table row or block, from its marker to `end`. */
function slice(html: string, marker: string, end = "</tr>"): string {
  const start = html.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf(end, start));
}

/** The value the approval checkbox in `row` posts. */
function approvalValue(row: string): string {
  const m = row.match(/name="approveSecret" value="([^"]+)"/);
  expect(m).not.toBeNull();
  return m?.[1] ?? "";
}

const routeForm = (over: Record<string, string> = {}) => ({
  name: "widgets",
  kind: "http",
  upstream: "https://widgets.example.com",
  methods: "GET",
  paths: "/**",
  secretMode: "new",
  secretName: "WIDGETS_TOKEN",
  credentialValue: VALUE,
  urlEnvVar: "WIDGETS_URL",
  tokenEnvVar: "WIDGETS_TOKEN",
  ...over,
});

describe("generic brokered service form", () => {
  for (const role of ["admin", "owner", "member"] as const) {
    it(`${role}: one submit creates the secret and the route, no placeholder env var`, async () => {
      const t = setup();
      const res = await t.post(role, "/credential-routes", routeForm());
      expect(res.status).toBe(302);
      expect(location(res)).not.toContain("routeError");
      expect(t.agentSecret.rows.map((r) => r.name)).toEqual(["WIDGETS_TOKEN"]);
      expect(t.route.rows[0]).toMatchObject({
        name: "widgets",
        sourceKind: "secret",
        sourceRef: "WIDGETS_TOKEN",
        urlEnvVar: "WIDGETS_URL",
        tokenEnvVar: "WIDGETS_TOKEN",
        literalEncrypted: null,
      });
      expect(t.envWrites).toEqual([]);
      const html = await t.get(role);
      expect(html).not.toContain(VALUE);
      const row = slice(html, 'data-credential-route="widgets"');
      expect(row).toContain('data-credential="available"');
      expect(row).toContain("Credential broker only");
      expect(row).toContain("Agent secret WIDGETS_TOKEN");
      expect(row).toContain('data-row-source="agent"');
      // Route internals and placeholders sit behind a details view.
      const details = slice(row, "data-route-details", "</details>");
      expect(details).toContain("WIDGETS_URL");
      expect(details).toContain("https://widgets.example.com");
      // The secret is replaced on the row.
      expect(row).toContain(`${BASE}/secrets/WIDGETS_TOKEN/replace`);
    });
  }

  it("the add form asks for the variable names, suggested from the route name", async () => {
    const t = setup();
    const form = slice(
      await t.get("member"),
      'id="add-credential-route-form"',
      "</form>",
    );
    for (const field of [
      "secretMode",
      "secretName",
      "credentialValue",
      "urlEnvVar",
      "tokenEnvVar",
    ]) {
      expect(form).toContain(`name="${field}"`);
    }
    expect(await t.get("member")).toContain("data-suggest-route-names");
  });

  it("uses an existing own secret without a value", async () => {
    const t = setup();
    await t.store.setAgentSecret(AGENT_ID, "OLD_TOKEN", { value: VALUE });
    const res = await t.post(
      "member",
      "/credential-routes",
      routeForm({
        secretMode: "existing",
        existingSecret: "OLD_TOKEN",
        secretName: "",
        credentialValue: "",
      }),
    );
    expect(location(res)).not.toContain("routeError");
    expect(t.route.rows[0]?.sourceRef).toBe("OLD_TOKEN");
    expect(t.agentSecret.rows).toHaveLength(1);
  });

  const refused: Array<[string, Record<string, string>, string]> = [
    ["a reserved URL variable", { urlEnvVar: "PATH" }, "urlEnvVar"],
    ["no URL variable", { urlEnvVar: "" }, "urlEnvVar"],
    ["an invalid upstream", { upstream: "nope" }, "upstream"],
    ["no value", { credentialValue: "" }, "value"],
  ];
  for (const [what, over, message] of refused) {
    it(`${what} is refused and leaves no secret behind`, async () => {
      const t = setup();
      const res = await t.post("member", "/credential-routes", routeForm(over));
      expect(location(res)).toContain(message);
      expect(t.agentSecret.rows).toEqual([]);
      expect(t.route.rows).toEqual([]);
    });
  }

  it("a duplicate route name removes the secret it just created", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", routeForm());
    t.route.create = async () => {
      throw Object.assign(new Error("dup"), { code: "P2002" });
    };
    const res = await t.post(
      "member",
      "/credential-routes",
      routeForm({
        secretName: "SECOND_TOKEN",
        urlEnvVar: "SECOND_URL",
        tokenEnvVar: "",
      }),
    );
    expect(location(res)).toContain("already has a credential route");
    expect(t.agentSecret.rows.map((r) => r.name)).toEqual(["WIDGETS_TOKEN"]);
  });

  it("never overwrites an existing secret through the new-secret path", async () => {
    const t = setup();
    await t.store.setAgentSecret(AGENT_ID, "WIDGETS_TOKEN", { value: "keep" });
    const res = await t.post("member", "/credential-routes", routeForm());
    expect(location(res)).toContain("already");
    expect(t.agentSecret.rows[0]?.valueEncrypted).toBe("enc:keep");
    expect(t.route.rows).toEqual([]);
  });

  it("platform mode needs a platform credential, never a typed value", async () => {
    const t = setup();
    const res = await t.post(
      "member",
      "/credential-routes",
      routeForm({ secretMode: "platform", platformCredential: "" }),
    );
    expect(location(res)).toContain("choose a platform credential");
    expect(t.route.rows).toEqual([]);
    expect(t.agentSecret.rows).toEqual([]);
  });

  it("member: cannot point a route at a shared secret; owner can", async () => {
    const t = setup();
    await t.shared("ORG_TOKEN");
    const form = routeForm({
      secretMode: "existing",
      existingSecret: "ORG_TOKEN",
      credentialValue: "",
    });
    const denied = await t.post("member", "/credential-routes", form);
    expect(denied.status).toBe(403);
    expect(t.route.rows).toEqual([]);
    // A member's picker does not offer shared secrets.
    expect(
      slice(await t.get("member"), 'name="existingSecret"', "</select>"),
    ).not.toContain("ORG_TOKEN");

    const ok = await t.post("owner", "/credential-routes", form);
    expect(location(ok)).not.toContain("routeError");
    const row = slice(await t.get("member"), 'data-credential-route="widgets"');
    expect(row).toContain('data-credential="available"');
    expect(row).toContain("Shared account secret ORG_TOKEN");
    expect(row).toContain("read-only");
    expect(row).not.toContain("/secrets/ORG_TOKEN/replace");
  });

  it("owner approves a shared secret attached after the route was written", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", routeForm());
    const id = t.route.rows[0]?.id as string;
    await t.store.deleteAgentSecret(AGENT_ID, "WIDGETS_TOKEN");
    await t.shared("WIDGETS_TOKEN");
    let row = slice(await t.get("owner"), 'data-credential-route="widgets"');
    expect(row).toContain('data-credential="missing"');
    expect(row).toContain('name="approveSecret"');
    expect(await t.get("member")).not.toContain('name="approveSecret"');

    await t.post("owner", `/credential-routes/${id}/update`, {
      ...routeForm(),
      secretMode: "",
      credentialValue: "",
      approveSecret: approvalValue(row),
    });
    row = slice(await t.get("owner"), 'data-credential-route="widgets"');
    expect(row).toContain('data-credential="available"');
  });

  it("the owner sees a route's extra rules, and approves only the ones shown", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", routeForm());
    const id = t.route.rows[0]?.id as string;
    const setRules = (path: string) =>
      t.routes.update(AGENT_ID, id, {
        policy: {
          methods: ["GET"],
          paths: ["/v1/**"],
          rules: [{ method: "DELETE", path }],
        },
      });
    await setRules("/v1/**");
    await t.store.deleteAgentSecret(AGENT_ID, "WIDGETS_TOKEN");
    await t.shared("WIDGETS_TOKEN");
    const ownerRow = async () =>
      slice(await t.get("owner"), 'data-credential-route="widgets"');
    const shown = await ownerRow();
    expect(slice(shown, "data-route-details", "</details>")).toContain(
      "DELETE /v1/**",
    );
    expect(slice(shown, 'name="approveSecret"', "</label>")).toContain(
      "DELETE /v1/**",
    );

    // The rules widen after the page was loaded: an own secret of the same
    // name lifts the shared-secret check while the route is changed.
    await t.store.setAgentSecret(AGENT_ID, "WIDGETS_TOKEN", { value: VALUE });
    await setRules("/**");
    await t.store.deleteAgentSecret(AGENT_ID, "WIDGETS_TOKEN");
    const approve = (approveSecret: string) =>
      t.post("owner", `/credential-routes/${id}/update`, {
        ...routeForm(),
        secretMode: "",
        credentialValue: "",
        approveSecret,
      });
    expect(location(await approve(approvalValue(shown)))).toContain(
      "approve again",
    );
    expect(t.route.rows[0]?.secretApproval).toBeNull();

    const current = await ownerRow();
    expect(slice(current, 'name="approveSecret"', "</label>")).toContain(
      "DELETE /**",
    );
    await approve(approvalValue(current));
    expect(await ownerRow()).toContain('data-credential="available"');
  });

  it("a shared secret on a row: owner changes delivery and detaches, member cannot", async () => {
    const t = setup();
    await t.shared("ORG_TOKEN");
    await t.post(
      "owner",
      "/credential-routes",
      routeForm({
        secretMode: "existing",
        existingSecret: "ORG_TOKEN",
        credentialValue: "",
      }),
    );
    const attachment = `${BASE}/secret-attachments/${t.attachment.rows[0]?.id}`;
    const marker = 'data-credential-route="widgets"';
    const owner = slice(await t.get("owner"), marker);
    expect(owner).toContain(`action="${attachment}/delivery"`);
    expect(owner).toContain(`action="${attachment}/delete"`);
    const member = slice(await t.get("member"), marker);
    expect(member).not.toContain(attachment);
  });

  it("an own secret on a row has delivery and delete controls", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", routeForm());
    const row = slice(await t.get("member"), 'data-credential-route="widgets"');
    for (const action of ["replace", "delivery", "delete"]) {
      expect(row).toContain(`${BASE}/secrets/WIDGETS_TOKEN/${action}`);
    }
    expect(row).toContain("it can read the value");
  });

  it("member: cannot move an approved shared-secret route elsewhere", async () => {
    const t = setup();
    await t.shared("ORG_TOKEN");
    await t.post(
      "owner",
      "/credential-routes",
      routeForm({
        secretMode: "existing",
        existingSecret: "ORG_TOKEN",
        credentialValue: "",
      }),
    );
    const id = t.route.rows[0]?.id as string;
    const res = await t.post("member", `/credential-routes/${id}/update`, {
      ...routeForm({ upstream: "https://elsewhere.example.com" }),
      secretMode: "",
      secretName: "",
      credentialValue: "",
    });
    expect(res.status).toBe(403);
    expect(t.route.rows[0]?.upstream).toBe("https://widgets.example.com/");
  });

  it("an update renames and clears the route's variables", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", routeForm());
    const id = t.route.rows[0]?.id as string;
    const res = await t.post("member", `/credential-routes/${id}/update`, {
      ...routeForm({ urlEnvVar: "RENAMED_URL", tokenEnvVar: "" }),
      secretMode: "",
      credentialValue: "",
    });
    expect(location(res)).not.toContain("routeError");
    expect(t.route.rows[0]).toMatchObject({
      urlEnvVar: "RENAMED_URL",
      tokenEnvVar: null,
      sourceRef: "WIDGETS_TOKEN",
    });
  });

  it("an update to a non-http kind drops both variables", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", routeForm());
    expect(t.route.rows[0]).toMatchObject({
      urlEnvVar: "WIDGETS_URL",
      tokenEnvVar: "WIDGETS_TOKEN",
    });
    const id = t.route.rows[0]?.id as string;
    // The form still posts the variables of the kind it switches from.
    const res = await t.post("member", `/credential-routes/${id}/update`, {
      ...routeForm({ kind: "git" }),
      secretMode: "",
      credentialValue: "",
    });
    expect(location(res)).not.toContain("routeError");
    expect(t.route.rows[0]).toMatchObject({
      kind: "git",
      urlEnvVar: null,
      tokenEnvVar: null,
    });
  });

  it("outsider: 403, nothing written", async () => {
    const t = setup();
    const res = await t.post("outsider", "/credential-routes", routeForm());
    expect(res.status).toBe(403);
    expect(t.agentSecret.rows).toEqual([]);
  });
});

describe("standalone secret forms", () => {
  for (const role of ["admin", "owner", "member"] as const) {
    it(`${role}: add, replace, change delivery and delete an own secret`, async () => {
      const t = setup();
      let res = await t.post(role, "/secrets", {
        name: "FREE_TOKEN",
        value: VALUE,
        delivery: "broker",
      });
      expect(res.status).toBe(302);
      location(res);
      let row = slice(await t.get(role), 'data-secret-row="FREE_TOKEN"');
      expect(row).toContain("Agent secret");
      expect(row).toContain("Not readable by the agent");

      res = await t.post(role, "/secrets/FREE_TOKEN/replace", {
        value: `${VALUE}-2`,
      });
      location(res);
      expect(t.agentSecret.rows[0]?.valueEncrypted).toBe(`enc:${VALUE}-2`);

      await t.post(role, "/secrets/FREE_TOKEN/delivery", {
        delivery: "exposed",
      });
      row = slice(await t.get(role), 'data-secret-row="FREE_TOKEN"');
      expect(row).toContain("The agent can read it");
      expect(row).not.toContain(VALUE);

      await t.post(role, "/secrets/FREE_TOKEN/delete", {});
      expect(t.agentSecret.rows).toEqual([]);
    });
  }

  it("an exposed GH_TOKEN reads as not delivered and can be switched back", async () => {
    const t = setup();
    await t.store.setAgentSecret(AGENT_ID, "GH_TOKEN", {
      value: VALUE,
      delivery: "exposed",
    });
    const row = slice(await t.get("member"), 'data-secret-row="GH_TOKEN"');
    expect(row).toContain("Not delivered");
    expect(row).not.toContain("The agent can read it");
    expect(row).toContain("Use the broker");
  });

  it("creating a name twice keeps the first value", async () => {
    const t = setup();
    const form = { name: "FREE_TOKEN", value: "first", delivery: "broker" };
    await t.post("member", "/secrets", form);
    const res = await t.post("member", "/secrets", { ...form, value: VALUE });
    expect(location(res)).toContain("already");
    expect(t.agentSecret.rows[0]?.valueEncrypted).toBe("enc:first");
  });

  it("member: shared secrets are read-only and cannot be overridden by replace", async () => {
    const t = setup();
    const secret = await t.shared("ORG_TOKEN");
    const html = await t.get("member");
    const row = slice(html, 'data-secret-row="ORG_TOKEN"');
    expect(row).toContain("read-only");
    expect(row).not.toContain("<form");
    expect(html).not.toContain('id="attach-secret-form"');

    const replace = await t.post("member", "/secrets/ORG_TOKEN/replace", {
      value: VALUE,
    });
    expect(replace.status).toBe(403);
    for (const path of ["delete", "delivery"]) {
      const res = await t.post("member", `/secrets/ORG_TOKEN/${path}`, {
        delivery: "exposed",
      });
      expect(res.status).toBe(403);
    }
    expect(t.agentSecret.rows).toEqual([]);

    const attachmentId = t.attachment.rows[0]?.id as string;
    const attempts: Array<[string, Record<string, string>]> = [
      ["/secret-attachments", { secretId: secret.id }],
      [
        `/secret-attachments/${attachmentId}/delivery`,
        { secretId: secret.id, delivery: "exposed" },
      ],
      [`/secret-attachments/${attachmentId}/delete`, { secretId: secret.id }],
    ];
    for (const [path, fields] of attempts) {
      expect((await t.post("member", path, fields)).status).toBe(403);
    }
    expect(t.attachment.rows).toHaveLength(1);
    expect(t.attachment.rows[0]?.delivery).toBe("broker");
  });

  for (const role of ["admin", "owner"] as const) {
    it(`${role}: attaches a shared secret, changes its delivery and detaches it`, async () => {
      const t = setup();
      const secret = await t.shared("ORG_TOKEN", false);
      expect(
        slice(await t.get(role), 'id="attach-secret-form"', "</form>"),
      ).toContain("ORG_TOKEN");
      await t.post(role, "/secret-attachments", {
        secretId: secret.id,
        delivery: "broker",
      });
      expect(t.attachment.rows).toHaveLength(1);
      const attachmentId = t.attachment.rows[0]?.id as string;
      await t.post(role, `/secret-attachments/${attachmentId}/delivery`, {
        secretId: secret.id,
        delivery: "exposed",
      });
      expect(t.attachment.rows[0]?.delivery).toBe("exposed");
      const res = await t.post(
        role,
        `/secret-attachments/${attachmentId}/delete`,
        { secretId: secret.id },
      );
      location(res);
      expect(t.attachment.rows).toEqual([]);
    });
  }

  it("audits attach, delivery and detach with the secret, account and delivery", async () => {
    const t = setup();
    const secret = await t.shared("ORG_TOKEN", false);
    await t.post("owner", "/secret-attachments", {
      secretId: secret.id,
      delivery: "broker",
    });
    const attachment = `/secret-attachments/${t.attachment.rows[0]?.id}`;
    await t.post("owner", `${attachment}/delivery`, { delivery: "exposed" });
    await t.post("owner", `${attachment}/delete`, {});
    const target = {
      targetType: "account-secret",
      targetId: secret.id,
      accountId: ACCOUNT,
      agentId: AGENT_ID,
      outcome: "success",
    };
    expect(t.events).toEqual([
      expect.objectContaining({
        ...target,
        action: "account.secret.attach",
        detail: { ids: [AGENT_ID, "broker"] },
      }),
      expect.objectContaining({
        ...target,
        action: "account.secret.delivery",
        detail: { label: "ORG_TOKEN", ids: [AGENT_ID, "exposed"] },
      }),
      expect.objectContaining({
        ...target,
        action: "account.secret.detach",
        detail: { label: "ORG_TOKEN", ids: [AGENT_ID] },
      }),
    ]);
    expect(JSON.stringify(t.events)).not.toContain(SHARED_VALUE);
  });

  for (const [whose, target] of [
    ["another agent's", { agentId: "agent-other", templateId: null }],
    ["a template's", { agentId: null, templateId: "tpl-1" }],
  ] as const) {
    it(`owner: cannot change or detach ${whose} attachment from this agent`, async () => {
      const t = setup();
      const secret = await t.shared("ORG_TOKEN", false);
      const row = await t.attachment.create({
        data: { secretId: secret.id, delivery: "broker", ...target },
      });
      // Only the template's reaches this agent, and so is listed for it.
      const listed = await t.store.listEffectiveSecrets(AGENT_ID);
      expect(listed.map((s) => s.attachmentId)).toEqual(
        target.templateId ? [row.id] : [],
      );
      const before = { ...row };
      for (const action of ["delivery", "delete"]) {
        const res = await t.post(
          "owner",
          `/secret-attachments/${row.id}/${action}`,
          { secretId: secret.id, delivery: "exposed" },
        );
        expect(location(res)).toContain("attachment not found");
        expect(t.attachment.rows).toEqual([before]);
      }
    });
  }

  it("outsider: 403 on every secret write", async () => {
    const t = setup();
    for (const path of [
      "/secrets",
      "/secrets/FREE_TOKEN/replace",
      "/secrets/FREE_TOKEN/delete",
      "/secrets/FREE_TOKEN/delivery",
      "/secret-attachments",
      "/secret-attachments/x/delete",
    ]) {
      const res = await t.post("outsider", path, {
        name: "FREE_TOKEN",
        value: VALUE,
      });
      expect(res.status).toBe(403);
    }
    expect(t.agentSecret.rows).toEqual([]);
  });
});

describe("MCP server forms", () => {
  for (const role of ["admin", "owner", "member"] as const) {
    it(`${role}: built-in Slack is added with no fields to fill`, async () => {
      const t = setup();
      const form = slice(
        await t.get(role),
        'id="add-mcp-builtin-slack-form"',
        "</form>",
      );
      expect(form).not.toContain("<textarea");
      expect(form).not.toContain('type="checkbox"');
      expect(form).not.toContain('type="text"');
      const hidden = [
        ...form.matchAll(/type="hidden" name="(\w+)" value="(\w+)"/g),
      ];
      const fields: Record<string, string[]> = {};
      for (const [, k, v] of hidden) {
        fields[k as string] = [...(fields[k as string] ?? []), v as string];
      }
      const res = await t.post(role, "/mcp-servers", fields);
      expect(location(res)).not.toContain("error");
      expect(t.server.rows[0]).toMatchObject({ builtin: "slack" });
      const row = slice(await t.get(role), 'data-mcp-server="slack"');
      expect(row).toContain("Platform runtime only");
      expect(row).toContain('data-row-source="agent"');
    });
  }

  const httpForm = (over: Record<string, string> = {}) => ({
    transport: "http",
    name: "docs",
    url: "https://mcp.example.com/mcp",
    secretMode: "new",
    secretHeader: "Authorization",
    secretScheme: "Bearer",
    secretName: "DOCS_TOKEN",
    secretValue: VALUE,
    ...over,
  });

  for (const role of ["admin", "owner", "member"] as const) {
    it(`${role}: a generic HTTP server stores its token as a secret`, async () => {
      const t = setup();
      const res = await t.post(role, "/mcp-servers", httpForm());
      expect(location(res)).not.toContain("error");
      expect(t.agentSecret.rows.map((r) => r.name)).toEqual(["DOCS_TOKEN"]);
      expect(t.server.rows[0]).toMatchObject({
        credentialsEncrypted: null,
        secretHeaders: {
          Authorization: { secret: "DOCS_TOKEN", scheme: "Bearer" },
        },
      });
      const html = await t.get(role);
      expect(html).not.toContain(VALUE);
      const row = slice(html, 'data-mcp-server="docs"');
      expect(row).toContain("MCP proxy only");
      expect(row).toContain("Agent secret DOCS_TOKEN");
      expect(row).toContain(`${BASE}/secrets/DOCS_TOKEN/replace`);
    });
  }

  it("a token pasted after a probe is stored as a secret sent as Bearer", async () => {
    const t = setup();
    const res = await t.post("member", "/mcp-servers", {
      transport: "http",
      name: "docs",
      url: "https://mcp.example.com/mcp",
      headerName: "Authorization",
      headerToken: VALUE,
      secretName: "DOCS_TOKEN",
    });
    expect(location(res)).not.toContain("error");
    expect(t.agentSecret.rows).toHaveLength(1);
    expect(t.agentSecret.rows[0]).toMatchObject({
      name: "DOCS_TOKEN",
      valueEncrypted: `enc:${VALUE}`,
      delivery: "broker",
    });
    expect(t.server.rows[0]).toMatchObject({
      credentialsEncrypted: null,
      secretHeaders: {
        Authorization: { secret: "DOCS_TOKEN", scheme: "Bearer" },
      },
    });
  });

  for (const [what, headerName, headerToken] of [
    ["another header", "X-Api-Key", VALUE],
    ["a token with its own scheme", "Authorization", "Token abc"],
  ] as const) {
    it(`a token pasted after a probe for ${what} gets no scheme`, async () => {
      const t = setup();
      const res = await t.post("member", "/mcp-servers", {
        transport: "http",
        name: "docs",
        url: "https://mcp.example.com/mcp",
        headerName,
        headerToken,
        secretName: "DOCS_TOKEN",
      });
      expect(location(res)).not.toContain("error");
      expect(t.agentSecret.rows[0]?.valueEncrypted).toBe(`enc:${headerToken}`);
      expect(t.server.rows[0]?.secretHeaders).toEqual({
        [headerName]: { secret: "DOCS_TOKEN" },
      });
    });
  }

  it("a blank token keeps the credential lines on the server and creates no secret", async () => {
    const t = setup();
    const res = await t.post(
      "member",
      "/mcp-servers",
      httpForm({ secretValue: "", credentials: `X-Api-Key=${VALUE}` }),
    );
    expect(location(res)).not.toContain("error");
    expect(t.agentSecret.rows).toEqual([]);
    expect(t.server.rows).toHaveLength(1);
    const row = t.server.rows[0];
    expect(row?.credentialsEncrypted).toBe(
      `enc:${JSON.stringify({ "X-Api-Key": VALUE })}`,
    );
    expect(row?.secretHeaders ?? null).toBeNull();
  });

  it("a refused server leaves no secret behind", async () => {
    const t = setup();
    const res = await t.post(
      "member",
      "/mcp-servers",
      httpForm({ url: "nope" }),
    );
    expect(location(res)).toContain("url");
    expect(t.agentSecret.rows).toEqual([]);
  });

  it("member: cannot send a shared secret to a new server; owner can", async () => {
    const t = setup();
    await t.shared("ORG_TOKEN");
    const form = httpForm({
      secretMode: "existing",
      existingSecret: "ORG_TOKEN",
      secretValue: "",
    });
    expect((await t.post("member", "/mcp-servers", form)).status).toBe(403);
    expect(t.server.rows).toEqual([]);
    const ok = await t.post("owner", "/mcp-servers", form);
    expect(location(ok)).not.toContain("error");
    const row = slice(await t.get("member"), 'data-mcp-server="docs"');
    expect(row).toContain("Shared account secret ORG_TOKEN");
    expect(row).not.toContain("/secrets/ORG_TOKEN/replace");
  });

  it("only an owner approves a shared secret attached after the server was written", async () => {
    const t = setup();
    await t.post("member", "/mcp-servers", httpForm());
    const id = t.server.rows[0]?.id as string;
    await t.store.deleteAgentSecret(AGENT_ID, "DOCS_TOKEN");
    await t.shared("DOCS_TOKEN");
    const marker = 'data-mcp-server="docs"';
    const waiting = slice(await t.get("owner"), marker);
    expect(waiting).toContain('data-state="needs-setup"');
    expect(slice(waiting, 'name="approveSecret"', "</label>")).toContain(
      "DOCS_TOKEN as ",
    );
    const needsSetup = async () =>
      slice(await t.get("owner", ""), 'id="needs-setup"', "</ul>");
    expect(await needsSetup()).toContain("docs");
    expect(await t.get("member")).not.toContain('name="approveSecret"');

    const update = `/mcp-servers/${id}/update`;
    const fields = {
      url: "https://mcp.example.com/mcp",
      approveSecret: approvalValue(waiting),
    };
    const stale = await t.post("owner", update, {
      ...fields,
      approveSecret: "true",
    });
    expect(location(stale)).toContain("approve again");
    expect(t.server.rows[0]?.secretApproval).toBeNull();
    await t.post("member", update, fields);
    expect(t.server.rows[0]?.secretApproval).toBeNull();
    await t.post("owner", update, fields);
    expect(t.server.rows[0]?.secretApproval).toEqual(expect.any(String));
    const approved = slice(await t.get("owner"), marker);
    expect(approved).toContain('data-state="ready"');
    expect(approved).not.toContain('name="approveSecret"');
    expect(await needsSetup()).not.toContain("docs");
  });

  it("an approval loaded before the secret headers changed is refused", async () => {
    const t = setup();
    await t.post("member", "/mcp-servers", httpForm());
    const id = t.server.rows[0]?.id as string;
    await t.store.deleteAgentSecret(AGENT_ID, "DOCS_TOKEN");
    await t.shared("DOCS_TOKEN");
    const ownerRow = async () =>
      slice(await t.get("owner"), 'data-mcp-server="docs"');
    const shown = approvalValue(await ownerRow());

    // An own secret of the same name lifts the shared-secret check while the
    // headers are changed.
    await t.store.setAgentSecret(AGENT_ID, "DOCS_TOKEN", { value: VALUE });
    await t.servers.update(AGENT_ID, id, {
      secretHeaders: { "X-Api-Key": { secret: "DOCS_TOKEN" } },
    });
    await t.store.deleteAgentSecret(AGENT_ID, "DOCS_TOKEN");
    const approve = (approveSecret: string) =>
      t.post("owner", `/mcp-servers/${id}/update`, {
        url: "https://mcp.example.com/mcp",
        approveSecret,
      });
    expect(location(await approve(shown))).toContain("approve again");
    expect(t.server.rows[0]?.secretApproval).toBeNull();

    const current = await ownerRow();
    expect(slice(current, 'name="approveSecret"', "</label>")).toContain(
      "DOCS_TOKEN as X-Api-Key",
    );
    await approve(approvalValue(current));
    expect(await ownerRow()).toContain('data-state="ready"');
  });

  it("outsider: 403, nothing written", async () => {
    const t = setup();
    const res = await t.post("outsider", "/mcp-servers", httpForm());
    expect(res.status).toBe(403);
    expect(t.agentSecret.rows).toEqual([]);
  });
});

describe("GitHub and Slack forms", () => {
  for (const role of ["admin", "owner", "member"] as const) {
    it(`${role}: each appears once with its status and dedicated form`, async () => {
      const t = setup();
      const html = await t.get(role);
      for (const [id, action] of [
        ["github", "connect-github"],
        ["slack", "connect-slack"],
      ]) {
        expect(html.split(`data-connection="${id}"`)).toHaveLength(2);
        const block = slice(html, `data-connection="${id}"`, "</dl>");
        expect(block).toContain("Not connected");
        expect(block).toContain("Delivery");
        expect(block).toContain("Read by");
        expect(html).toContain(`action="${BASE}/${action}"`);
      }
    });
  }

  const connected: Array<[string, SetupOptions, string[]]> = [
    [
      "stored tokens",
      {
        runtimeCredentials: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "GH_TOKEN"],
      },
      ["github", "slack"],
    ],
    ["a GitHub App", { githubApp: true }, ["github"]],
  ];
  for (const [what, opts, ready] of connected) {
    it(`${what}: connected rows are ready and need no setup`, async () => {
      // The missing variable keeps the needs-setup card on the page.
      const t = setup({ ...opts, requiredEnvMissing: ["API_URL"] });
      const html = await t.get("member");
      const list = slice(
        await t.get("member", ""),
        'id="needs-setup"',
        "</ul>",
      );
      for (const [id, label] of [
        ["github", "GitHub"],
        ["slack", "Slack"],
      ] as const) {
        const isReady = ready.includes(id);
        expect(slice(html, `data-connection="${id}"`, "</dl>")).toContain(
          `data-state="${isReady ? "ready" : "needs-setup"}"`,
        );
        expect(list.includes(`<strong>${label}</strong>`)).toBe(!isReady);
      }
    });
  }

  it("outsider: 403 on both connect forms", async () => {
    const t = setup();
    for (const path of ["/connect-slack", "/connect-github"]) {
      expect((await t.post("outsider", path, {})).status).toBe(403);
    }
  });
});

describe("exposed secrets the agent never receives", () => {
  const readable = async (name: string, federated = false) => {
    const t = setup({ federated });
    await t.store.setAgentSecret(AGENT_ID, name, {
      value: VALUE,
      delivery: "exposed",
    });
    return slice(await t.get("member"), `data-secret-row="${name}"`).includes(
      "The agent can read it",
    );
  };

  it("another runtime's key is not shown as readable", async () => {
    expect(await readable("CODEX_API_KEY")).toBe(false);
  });

  // FREE_TOKEN shows the rows do report a readable secret.
  for (const [name, isReadable] of [
    ["CODEX_API_KEY", false],
    ["FREE_TOKEN", true],
  ] as const) {
    it(`a route and an MCP server using ${name} ${isReadable ? "say" : "do not say"} the agent can read it`, async () => {
      const t = setup();
      await t.store.setAgentSecret(AGENT_ID, name, {
        value: VALUE,
        delivery: "exposed",
      });
      await t.routes.create(AGENT_ID, {
        name: "widgets",
        kind: "http",
        upstream: "https://widgets.example.com",
        credentialSource: `secret:${name}`,
        policy: { methods: ["GET"], paths: ["/**"] },
      });
      const added = await t.post("member", "/mcp-servers", {
        transport: "http",
        name: "docs",
        url: "https://mcp.example.com/mcp",
        secretMode: "existing",
        existingSecret: name,
        secretHeader: "Authorization",
        secretScheme: "Bearer",
      });
      expect(location(added)).not.toContain("error");
      const html = await t.get("member");
      for (const marker of [
        'data-credential-route="widgets"',
        'data-mcp-server="docs"',
      ]) {
        const row = slice(html, marker);
        expect(row).toContain(`Agent secret ${name}`);
        expect(row.includes("The agent can read it")).toBe(isReadable);
      }
    });
  }

  it("an Anthropic key is readable only without federation", async () => {
    expect(await readable("ANTHROPIC_API_KEY")).toBe(true);
    expect(await readable("ANTHROPIC_API_KEY", true)).toBe(false);
  });
});

describe("Overview needs-setup list", () => {
  it("leaves out a required variable an exposed secret supplies", async () => {
    const t = setup({ requiredEnvMissing: ["API_URL", "API_KEY"] });
    await t.store.setAgentSecret(AGENT_ID, "API_KEY", {
      value: VALUE,
      delivery: "exposed",
    });
    const list = slice(await t.get("member", ""), 'id="needs-setup"', "</ul>");
    expect(list).toContain("API_URL");
    expect(list).not.toContain("API_KEY");
  });

  it("leaves out an any-of variable when an exposed secret supplies one", async () => {
    const t = setup({
      requiredEnvMissing: [
        "CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY",
        "API_URL",
      ],
    });
    await t.store.setAgentSecret(AGENT_ID, "ANTHROPIC_API_KEY", {
      value: VALUE,
      delivery: "exposed",
    });
    const list = slice(await t.get("member", ""), 'id="needs-setup"', "</ul>");
    expect(list).toContain("API_URL");
    expect(list).not.toContain("ANTHROPIC_API_KEY");
  });

  it("every missing-variable notice leaves out what an exposed secret supplies", async () => {
    const anyOf = "CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY";
    const t = setup({ requiredEnvMissing: [anyOf] });
    const tile = async () =>
      slice(await t.get("member", ""), "missing env vars</div>", "</span>");
    expect(await tile()).toContain("<span>1");
    expect(await t.get("member", "")).toContain(`missing required: ${anyOf}`);
    expect(await t.get("member", "/environment")).toContain(
      "Missing required env var",
    );

    await t.store.setAgentSecret(AGENT_ID, "ANTHROPIC_API_KEY", {
      value: VALUE,
      delivery: "exposed",
    });
    expect(await tile()).toContain("<span>0");
    const overview = await t.get("member", "");
    expect(overview).not.toContain("missing required:");
    expect(overview).not.toContain(anyOf);
    expect(await t.get("member", "/environment")).not.toContain(
      "Missing required env var",
    );
  });

  it("keeps a required record-only variable an exposed secret cannot supply", async () => {
    const t = setup({ requiredEnvMissing: ["GH_TOKEN"] });
    await t.store.setAgentSecret(AGENT_ID, "GH_TOKEN", {
      value: VALUE,
      delivery: "exposed",
    });
    const overview = await t.get("member", "");
    expect(slice(overview, 'id="needs-setup"', "</ul>")).toContain("GH_TOKEN");
    expect(slice(overview, "missing env vars</div>", "</span>")).toContain(
      "<span>1",
    );
  });

  for (const role of ["admin", "owner", "member"] as const) {
    it(`${role}: lists unfinished connections and missing variables`, async () => {
      const t = setup({ requiredEnvMissing: ["API_URL"] });
      await t.routes.create(AGENT_ID, {
        name: "widgets",
        kind: "http",
        upstream: "https://widgets.example.com",
        credentialSource: "secret:WIDGETS_TOKEN",
        policy: { methods: ["GET"], paths: ["/**"] },
      });
      const list = slice(await t.get(role, ""), 'id="needs-setup"', "</ul>");
      for (const s of [
        "GitHub",
        "Slack",
        "widgets",
        "Secret WIDGETS_TOKEN has no value",
        "API_URL",
      ]) {
        expect(list).toContain(s);
      }
    });
  }
});

describe("model sign-in form", () => {
  const OAUTH = "sk-ant-oat01-made-up-pasted";
  const API_KEY = "sk-ant-api03-made-up-pasted";
  const METHODS = [
    "claude_subscription",
    "claude_api_key",
    "gateway",
    "workload_identity",
    "host",
  ];

  /** The opening tag of a method's fields. */
  const fields = (html: string, method: string) =>
    slice(html, `<fieldset data-sign-in-fields="${method}"`, ">");

  const card = async (t: ReturnType<typeof setup>, role: Role) =>
    slice(await t.get(role), 'id="model-sign-in"', "</form>");

  const save = (
    t: ReturnType<typeof setup>,
    role: Role,
    body: Record<string, string>,
  ) => t.post(role, "/model-sign-in", body);

  it("offers each method and enables only the selected one's fields", async () => {
    const t = setup({ signInEnv: { ANTHROPIC_API_KEY: "•••" } });
    const html = await card(t, "member");
    for (const method of METHODS.filter((m) => m !== "workload_identity")) {
      expect(html).toContain(`<option value="${method}"`);
      expect(fields(html, method).includes("hidden disabled")).toBe(
        method !== "claude_api_key",
      );
    }
    // Workload identity is offered only to a federated agent.
    expect(html).not.toContain('<option value="workload_identity"');
    expect(html).toContain("detected from what the agent has");
    expect(html).not.toContain('name="modelSignInSecretId"');
    const gateway = slice(
      html,
      '<fieldset data-sign-in-fields="gateway"',
      "</fieldset>",
    );
    expect(gateway).toContain('name="modelSignInBaseUrl"');
    expect(gateway).toContain('name="modelSignInValue"');
  });

  it("reports a missing value for a chosen method, not a detected one", async () => {
    const t = setup({
      signInEnv: {
        ANTHROPIC_BASE_URL: "https://gateway.example.com",
        ANTHROPIC_API_KEY: "•••",
      },
    });
    const detected = await card(t, "member");
    expect(detected).toContain("Gateway (detected from what the agent has)");
    expect(detected).not.toContain("value missing");

    const chosen = setup({ signInEnv: {} });
    await chosen.prisma.agent.update({
      where: { id: AGENT_ID },
      data: { modelSignIn: "gateway" },
    });
    expect(await card(chosen, "member")).toContain("Gateway: value missing");
  });

  it("saves a pasted value without rendering it back", async () => {
    const t = setup({ signInEnv: {} });
    const res = await save(t, "member", {
      modelSignIn: "claude_subscription",
      modelSignInValue: OAUTH,
    });
    expect(res.status).toBe(302);
    expect(location(res)).not.toContain("error");
    expect(await t.agentRow()).toMatchObject({
      modelSignIn: "claude_subscription",
    });
    expect(t.agentSecret.rows.map((r) => r.name)).toEqual([
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]);
    const html = await t.get("member");
    expect(html).not.toContain(OAUTH);
    expect(html).toContain("leave blank to keep the current value");
    expect(t.events.map((e) => e.action)).toContain("agent.model-sign-in.set");
    expect(JSON.stringify(t.events)).not.toContain(OAUTH);
  });

  it("rejects the wrong token type with a clear message and writes nothing", async () => {
    const t = setup({ signInEnv: {} });
    const res = await save(t, "member", {
      modelSignIn: "claude_subscription",
      modelSignInValue: API_KEY,
    });
    expect(res.status).toBe(302);
    expect(location(res)).toContain("subscription token");
    expect(location(res)).not.toContain(API_KEY);
    expect(t.agentSecret.rows).toEqual([]);
  });

  it("lets the owner, not a member, sign in with an account secret", async () => {
    const t = setup({ signInEnv: {} });
    const secret = await t.shared("TEAM_KEY", false);
    const body = {
      modelSignIn: "claude_api_key",
      modelSignInSecretId: secret.id,
    };
    expect(await card(t, "owner")).toContain('name="modelSignInSecretId"');
    expect((await save(t, "member", body)).status).toBe(403);
    expect(t.attachment.rows).toEqual([]);
    expect((await save(t, "owner", body)).status).toBe(302);
    expect(await t.agentRow()).toMatchObject({ modelSignInSecret: "TEAM_KEY" });
    expect(await t.get("owner")).not.toContain(SHARED_VALUE);
  });

  it("a removed account secret keeps its warning and links to this card", async () => {
    const t = setup({
      signInEnv: {},
      requiredEnvMissing: ["ANTHROPIC_API_KEY", "API_URL"],
    });
    await t.prisma.agent.update({
      where: { id: AGENT_ID },
      data: { modelSignIn: "claude_api_key", modelSignInSecret: "TEAM_KEY" },
    });
    // Not delivered while an account secret is chosen, so it clears nothing.
    await t.store.setAgentSecret(AGENT_ID, "ANTHROPIC_API_KEY", {
      value: VALUE,
      delivery: "exposed",
    });
    const link = `${BASE}/connections#model-sign-in`;
    const list = slice(await t.get("owner", ""), 'id="needs-setup"', "</ul>");
    expect(list).toContain("ANTHROPIC_API_KEY");
    expect(list).toContain(link);
    const notice = slice(
      await t.get("owner", "/environment"),
      "Missing required env var",
      "</div>",
    );
    expect(notice).toContain("ANTHROPIC_API_KEY");
    expect(notice).toContain(`href="${link}"`);
    expect(notice).toContain('<a href="#env-vars">set it below</a>');

    const html = await card(t, "owner");
    expect(html).toContain("Claude API key: value missing");
    expect(html).toContain("no longer available to this agent");
    const res = await save(t, "owner", { modelSignIn: "claude_api_key" });
    expect(location(res)).toContain("no longer available to this agent");
  });

  it("says when a changed gateway address withholds the account secret", async () => {
    const t = setup({ signInEnv: {} });
    const secret = await t.shared("TEAM_TOKEN", false);
    await save(t, "owner", {
      modelSignIn: "gateway",
      modelSignInSecretId: secret.id,
      modelSignInBaseUrl: "https://gateway.example.com",
    });
    expect(await card(t, "owner")).toContain("Signs in with account secret");
    t.env.ANTHROPIC_BASE_URL = "https://other.example.com";
    const html = await card(t, "owner");
    expect(html).toContain("Gateway: value missing");
    expect(html).toContain("is not delivered");
    expect(html).toContain("https://gateway.example.com");
  });

  it("asks nothing of a Claude method stored before federation", async () => {
    const t = setup({ signInEnv: {}, federated: true });
    await t.prisma.agent.update({
      where: { id: AGENT_ID },
      data: { modelSignIn: "claude_api_key" },
    });
    const html = await card(t, "owner");
    expect(html).toContain("Workload identity (detected");
    expect(html).not.toContain("value missing");
  });

  it("refuses an outsider", async () => {
    const t = setup({ signInEnv: {} });
    const res = await save(t, "outsider", { modelSignIn: "host" });
    expect(res.status).toBe(403);
    expect((await t.agentRow())?.modelSignIn).toBeUndefined();
  });

  const newAgent = async (t: ReturnType<typeof setup>, role: Role) =>
    (
      await t.app.request("/admin/agents/new", {
        headers: { Cookie: `admin_session=${cookies.get(role)}` },
      })
    ).text();

  const create = (
    t: ReturnType<typeof setup>,
    fields: Record<string, string>,
  ) =>
    t.app.request("/admin/agents", {
      method: "POST",
      headers: {
        Cookie: `admin_session=${cookies.get("admin")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        name: "New Agent",
        type: "specialist",
        ...fields,
      }).toString(),
    });

  it("the creation form has the same setting in place of credential rows", async () => {
    const t = setup({ signInEnv: {} });
    await t.shared("TEAM_KEY", false);
    const html = await newAgent(t, "owner");
    const offered = METHODS.filter((m) => m !== "workload_identity");
    for (const method of [...offered, "codex_api_key"]) {
      expect(html).toContain(`data-sign-in-fields="${method}"`);
      expect(fields(html, method)).toContain("hidden disabled");
    }
    expect(html).toContain("TEAM_KEY");
    expect(html).not.toContain(SHARED_VALUE);
    for (const old of [
      "claudeCodeOauthToken",
      "anthropicApiKey",
      "codexApiKey",
    ]) {
      expect(html).not.toContain(`name="${old}"`);
    }
  });

  it("creation checks the format first, then saves the choice", async () => {
    const t = setup({ signInEnv: {} });
    const bad = await create(t, {
      modelSignIn: "claude_api_key",
      modelSignInValue: OAUTH,
    });
    expect(location(bad)).toContain("/admin/agents/new?error=");
    expect(location(bad)).not.toContain(OAUTH);
    expect(t.agentSecret.rows).toEqual([]);

    const ok = await create(t, {
      modelSignIn: "claude_api_key",
      modelSignInValue: API_KEY,
    });
    expect(location(ok)).not.toContain("/admin/agents/new");
    expect(location(ok)).not.toContain(API_KEY);
    expect(await t.agentRow()).toMatchObject({
      modelSignIn: "claude_api_key",
    });
    expect(t.agentSecret.rows.map((r) => r.name)).toEqual([
      "ANTHROPIC_API_KEY",
    ]);
  });

  it("creation saves a gateway's account secret and approved address", async () => {
    const t = setup({ signInEnv: {} });
    const secret = await t.shared("TEAM_TOKEN", false);
    const res = await create(t, {
      modelSignIn: "gateway",
      modelSignInSecretId: secret.id,
      modelSignInBaseUrl: "https://gateway.example.com",
    });
    expect(res.status).toBe(302);
    expect(location(res)).not.toContain("error");
    expect(await t.agentRow()).toMatchObject({
      modelSignIn: "gateway",
      modelSignInSecret: "TEAM_TOKEN",
      modelSignInApprovedUrl: "https://gateway.example.com",
    });
    expect(t.agentSecret.rows).toEqual([]);
  });
});

const npmForm = (over: Record<string, string> = {}) => ({
  name: "packages",
  kind: "npm",
  upstream: "https://registry.example.com",
  scopes: "@example-scope, @other-scope",
  publicUpstream: "https://registry.npmjs.org",
  // The hidden http fields are still posted and are ignored for npm.
  methods: "POST",
  paths: "/v1/**",
  secretMode: "new",
  secretName: "PACKAGES_TOKEN",
  credentialValue: VALUE,
  urlEnvVar: "PACKAGES_URL",
  tokenEnvVar: "PACKAGES_TOKEN",
  ...over,
});

const routePath = (id: string, action: string) =>
  `/credential-routes/${id}/${action}`;

describe("npm route form", () => {
  it("offers npm with its fields and says all npm packages go through the broker", async () => {
    const t = setup();
    const form = slice(
      await t.get("member"),
      'id="add-credential-route-form"',
      "</form>",
    );
    expect(form).toContain('<option value="npm"');
    expect(form).toContain('name="scopes"');
    expect(form).toContain('name="publicUpstream"');
    expect(form).toContain('value="https://registry.npmjs.org"');
    expect(form).toContain(
      "All of the agent&#39;s npm packages will download through the broker",
    );
  });

  for (const role of ["admin", "owner", "member"] as const) {
    it(`${role}: creates, edits and removes an npm route`, async () => {
      const t = setup();
      const created = await t.post(role, "/credential-routes", npmForm());
      expect(location(created)).not.toContain("routeError");
      expect(t.route.rows[0]).toMatchObject({
        kind: "npm",
        upstream: "https://registry.example.com/",
        scopes: ["@example-scope", "@other-scope"],
        publicUpstream: "https://registry.npmjs.org/",
        sourceKind: "secret",
        sourceRef: "PACKAGES_TOKEN",
        policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
        urlEnvVar: null,
        tokenEnvVar: null,
      });
      const id = t.route.rows[0]?.id ?? "";
      const row = slice(await t.get(role), 'data-credential-route="packages"');
      expect(row).toContain("@example-scope, @other-scope");
      expect(row).toContain(routePath(id, "update"));

      const edited = await t.post(role, routePath(id, "update"), {
        ...npmForm({ scopes: "@third-scope", publicUpstream: "" }),
        secretMode: "keep",
        credentialValue: "",
      });
      expect(location(edited)).not.toContain("routeError");
      expect(t.route.rows[0]).toMatchObject({
        kind: "npm",
        scopes: ["@third-scope"],
        publicUpstream: "https://registry.npmjs.org/",
        sourceRef: "PACKAGES_TOKEN",
        policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
      });
      expect(t.agentSecret.rows).toHaveLength(1);

      const removed = await t.post(role, routePath(id, "delete"), {});
      expect(location(removed)).not.toContain("routeError");
      expect(t.route.rows).toEqual([]);
    });
  }

  it("edit keeps a policy set through the API", async () => {
    const t = setup();
    await t.post("admin", "/credential-routes", npmForm());
    const policy = { methods: ["GET"], paths: ["/a/**"] };
    Object.assign(t.route.rows[0] ?? {}, { policy });
    await t.post("admin", routePath(t.route.rows[0]?.id ?? "", "update"), {
      ...npmForm(),
      secretMode: "keep",
      credentialValue: "",
    });
    expect(t.route.rows[0]?.policy).toEqual(policy);
  });

  it("edit changes to an existing secret or adds a new one", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", npmForm());
    const path = routePath(t.route.rows[0]?.id ?? "", "update");
    await t.store.setAgentSecret(AGENT_ID, "OLD_TOKEN", { value: VALUE });
    const existing = await t.post("member", path, {
      ...npmForm({ secretName: "", credentialValue: "" }),
      secretMode: "existing",
      existingSecret: "OLD_TOKEN",
    });
    expect(location(existing)).not.toContain("routeError");
    expect(t.route.rows[0]?.sourceRef).toBe("OLD_TOKEN");
    const added = await t.post(
      "member",
      path,
      npmForm({ secretName: "NEW_TOKEN" }),
    );
    expect(location(added)).not.toContain("routeError");
    expect(t.route.rows[0]?.sourceRef).toBe("NEW_TOKEN");
    expect(t.agentSecret.rows.map((r) => r.name)).toContain("NEW_TOKEN");
  });

  it("uses a shared secret for an owner and refuses a member, on add and edit", async () => {
    const t = setup();
    await t.shared("TEAM_TOKEN");
    const fields = npmForm({
      secretMode: "existing",
      existingSecret: "TEAM_TOKEN",
      credentialValue: "",
    });
    const refused = await t.post("member", "/credential-routes", fields);
    expect(refused.status).toBe(403);
    expect(t.route.rows).toEqual([]);

    await t.post("member", "/credential-routes", npmForm());
    const path = routePath(t.route.rows[0]?.id ?? "", "update");
    expect((await t.post("member", path, fields)).status).toBe(403);
    expect(t.route.rows[0]?.sourceRef).toBe("PACKAGES_TOKEN");
    expect(location(await t.post("owner", path, fields))).not.toContain(
      "routeError",
    );
    expect(t.route.rows[0]?.sourceRef).toBe("TEAM_TOKEN");
  });

  it("refuses a member change that would move a shared secret, and an outsider", async () => {
    const t = setup();
    await t.shared("TEAM_TOKEN");
    await t.post(
      "owner",
      "/credential-routes",
      npmForm({
        secretMode: "existing",
        existingSecret: "TEAM_TOKEN",
        credentialValue: "",
      }),
    );
    const path = routePath(t.route.rows[0]?.id ?? "", "update");
    const keep = {
      ...npmForm({ scopes: "@third-scope", credentialValue: "" }),
      secretMode: "keep",
      secretName: "",
    };
    expect((await t.post("member", path, keep)).status).toBe(403);
    expect((await t.post("outsider", path, keep)).status).toBe(403);
    expect(t.route.rows[0]?.scopes).toEqual(["@example-scope", "@other-scope"]);
  });

  it("the owner approves only the npm methods and paths the page showed", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", npmForm());
    const id = t.route.rows[0]?.id ?? "";
    // An own secret of the same name lifts the shared-secret check while the
    // policy is changed; without it the route waits on the shared one.
    const waitOnShared = () =>
      t.store.deleteAgentSecret(AGENT_ID, "PACKAGES_TOKEN");
    await waitOnShared();
    await t.shared("PACKAGES_TOKEN");
    const ownerRow = async () =>
      slice(await t.get("owner"), 'data-credential-route="packages"');
    const shown = await ownerRow();
    expect(shown).toContain('data-credential="missing"');

    await t.store.setAgentSecret(AGENT_ID, "PACKAGES_TOKEN", { value: VALUE });
    const policy = { methods: ["GET"], paths: ["/a/**"] };
    await t.routes.update(AGENT_ID, id, { policy });
    await waitOnShared();
    const approve = (approveSecret: string) =>
      t.post("owner", routePath(id, "update"), {
        ...npmForm({ credentialValue: "" }),
        secretMode: "keep",
        approveSecret,
      });
    expect(location(await approve(approvalValue(shown)))).toContain(
      "approve again",
    );
    expect(t.route.rows[0]?.secretApproval).toBeNull();

    const fresh = await approve(approvalValue(await ownerRow()));
    expect(location(fresh)).not.toContain("routeError");
    expect(await ownerRow()).toContain('data-credential="available"');
    expect(t.route.rows[0]?.policy).toEqual(policy);
  });

  it("an http route changed to npm gets the npm policy, not the posted one", async () => {
    const t = setup();
    await t.post(
      "member",
      "/credential-routes",
      routeForm({ methods: "POST", paths: "/v1/**" }),
    );
    const res = await t.post(
      "member",
      routePath(t.route.rows[0]?.id ?? "", "update"),
      { ...npmForm({ secretName: "", credentialValue: "" }), secretMode: "" },
    );
    expect(location(res)).not.toContain("routeError");
    expect(t.route.rows[0]).toMatchObject({
      kind: "npm",
      policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
      scopes: ["@example-scope", "@other-scope"],
      sourceRef: "WIDGETS_TOKEN",
    });
  });

  it("an npm route changed to http gets the posted policy and no scopes", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", npmForm());
    const res = await t.post(
      "member",
      routePath(t.route.rows[0]?.id ?? "", "update"),
      { ...npmForm({ kind: "http", credentialValue: "" }), secretMode: "keep" },
    );
    expect(location(res)).not.toContain("routeError");
    expect(t.route.rows[0]).toMatchObject({
      kind: "http",
      policy: { methods: ["POST"], paths: ["/v1/**"] },
      scopes: [],
      publicUpstream: null,
      sourceRef: "PACKAGES_TOKEN",
    });
  });

  const dropped: Array<[string, Record<string, string>, string]> = [
    [
      "a value typed while keeping the credential",
      { secretMode: "keep" },
      "the typed value was not saved",
    ],
    [
      "a secret chosen while keeping the credential",
      {
        secretMode: "keep",
        credentialValue: "",
        existingSecret: "OLD_TOKEN",
      },
      "the route keeps its current credential",
    ],
    [
      "a value typed for an existing secret",
      { secretMode: "existing", existingSecret: "OLD_TOKEN" },
      "an existing secret keeps its own name and value",
    ],
    [
      "an existing secret chosen beside a new one",
      { secretName: "NEW_TOKEN", existingSecret: "OLD_TOKEN" },
      "clear the existing secret choice",
    ],
    [
      "a new secret on a change to http",
      { kind: "http", secretName: "NEW_TOKEN" },
      "only an npm route can move to another secret",
    ],
  ];
  for (const [what, over, message] of dropped) {
    it(`edit refuses ${what}, and changes nothing`, async () => {
      const t = setup();
      await t.post("member", "/credential-routes", npmForm());
      await t.store.setAgentSecret(AGENT_ID, "OLD_TOKEN", { value: VALUE });
      const before = { ...t.route.rows[0] };
      const secrets = t.agentSecret.rows.map((r) => ({ ...r }));
      const res = await t.post(
        "member",
        routePath(before.id ?? "", "update"),
        npmForm({ scopes: "@third-scope", ...over }),
      );
      expect(location(res)).toContain(message);
      expect(t.route.rows[0]).toEqual(before as Row);
      expect(t.agentSecret.rows).toEqual(secrets);
    });
  }

  it("a value typed on a route that stores its own is refused", async () => {
    const t = setup();
    const { id } = await storeLiteralRoute(t.prisma, fakeCrypto, AGENT_ID, {
      name: "packages",
      kind: "npm",
      upstream: "https://registry.example.com",
      policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
      scopes: ["@example-scope"],
      credentialSource: "literal",
      credentialValue: "before",
    });
    const res = await t.post("member", routePath(id, "update"), {
      ...npmForm({ secretName: "" }),
      secretMode: "keep",
    });
    expect(location(res)).toContain("routeError");
    expect(location(res)).not.toContain(VALUE);
    expect(t.route.rows[0]?.literalEncrypted).toBe("enc:before");
  });

  const invalid: Array<[string, Record<string, string>, string]> = [
    ["an upper-case scope", { scopes: "@Example" }, "npm scopes such as"],
    ["no scope", { scopes: " " }, "scopes must be a non-empty array"],
    [
      "a non-https registry",
      { upstream: "http://registry.example.com" },
      "upstream must be an https URL",
    ],
    [
      "a non-https public registry",
      { publicUpstream: "http://public.example.com" },
      "publicUpstream must be an https URL",
    ],
    [
      "a platform credential",
      { secretMode: "platform", platformCredential: "groq" },
      "npm routes take a literal or secret:NAME",
    ],
  ];
  for (const [what, over, message] of invalid) {
    it(`add refuses ${what} with a message and leaves no secret behind`, async () => {
      const t = setup();
      const res = await t.post("member", "/credential-routes", npmForm(over));
      const target = location(res);
      expect(target).toContain(message);
      expect(t.agentSecret.rows).toEqual([]);
      expect(t.route.rows).toEqual([]);
    });
  }

  for (const [what, over, message] of invalid.slice(0, 4)) {
    it(`edit refuses ${what} and leaves the route unchanged`, async () => {
      const t = setup();
      await t.post("member", "/credential-routes", npmForm());
      const before = { ...t.route.rows[0] };
      const res = await t.post(
        "member",
        routePath(before.id ?? "", "update"),
        npmForm({ secretName: "NEW_TOKEN", ...over }),
      );
      expect(location(res)).toContain(message);
      expect(t.route.rows[0]).toEqual(before as Row);
      expect(t.agentSecret.rows).toHaveLength(1);
    });
  }

  it("shows a second npm route's refusal on the card and keeps no secret", async () => {
    const t = setup();
    await t.post("member", "/credential-routes", npmForm());
    const res = await t.post(
      "member",
      "/credential-routes",
      npmForm({ name: "more", secretName: "MORE_TOKEN" }),
    );
    const target = location(res);
    expect(target).toContain("an agent can have only one");
    expect(t.route.rows).toHaveLength(1);
    expect(t.agentSecret.rows).toHaveLength(1);
    const html = await t.get(
      "member",
      `/connections${target.slice(target.indexOf("?"))}`,
    );
    expect(slice(html, 'id="credential-routes-error"', "</div>")).toContain(
      "an agent can have only one",
    );
  });
});
