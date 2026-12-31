/**
 * admin/src/admin-ui-templates.smoke.test.ts
 * Smoke tests for /admin/settings/templates (ATP-2.3) via app.request(), over
 * a stateful in-memory template service that reuses the real item validation
 * (denylist, payload shapes) and secret masking. No DB, no network.
 */

import { describe, expect, it } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { assertOneTemplateNpmRoute } from "./agent-template-credential-routes.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { registerAdminTemplatesRoutes } from "./admin-ui-templates.ts";
import {
  type AgentTemplateService,
  normalizeTemplateItem,
  SECRET_MASK,
  type TemplateActor,
  type TemplateItemInput,
  type TemplateView,
} from "./agent-templates.ts";
import type { CallerScope } from "./caller-scope.ts";
import {
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import { validateSecretName, validateSecretValue } from "./secret-store.ts";

const now = new Date("2026-11-14T00:00:00Z");
const SPECIALTIES = ["specialist", "reviewer"];

function fakeService() {
  const rows: TemplateView[] = [];
  const secrets = new Map<string, string>();
  let seq = 0;
  const mask = (t: TemplateView): TemplateView => t;
  const apply = (t: TemplateView, raw: TemplateItemInput) => {
    const item = normalizeTemplateItem(raw);
    const payload = { ...item.payload };
    if (item.kind === "env" && payload.secret === true) {
      secrets.set(`${t.id}:${item.key}`, String(payload.value));
      payload.value = SECRET_MASK;
    }
    const next = [
      ...t.items.filter((i) => !(i.kind === item.kind && i.key === item.key)),
      { kind: item.kind, key: item.key, payload, updatedAt: now },
    ];
    assertOneTemplateNpmRoute(next);
    t.items = next;
  };
  const visible = (a: TemplateActor, t: TemplateView) =>
    a.kind === "admin" || t.accountId === a.accountId;
  const service: Pick<
    AgentTemplateService,
    "list" | "replace" | "putItem" | "deleteItem" | "delete"
  > = {
    async list(actor, f = {}) {
      return rows
        .filter((t) => visible(actor, t))
        .filter((t) => f.accountId === undefined || t.accountId === f.accountId)
        .filter((t) => f.specialty === undefined || t.specialty === f.specialty)
        .map(mask);
    },
    async replace(actor, scope, items) {
      const accountId =
        actor.kind === "account" ? actor.accountId : (scope.accountId ?? null);
      const specialty = scope.specialty ?? null;
      if (specialty === null) {
        throw new UnprocessableEntityError("a template needs an agent type");
      }
      if (!SPECIALTIES.includes(specialty)) {
        throw new UnprocessableEntityError(`unknown specialty ${specialty}`);
      }
      const t: TemplateView = {
        id: `t${++seq}`,
        accountId,
        specialty,
        createdAt: now,
        updatedAt: now,
        items: [],
      };
      for (const i of items) apply(t, i);
      rows.push(t);
      return { template: t, created: true };
    },
    async putItem(actor, id, input) {
      const t = rows.find((r) => r.id === id && visible(actor, r));
      if (!t) throw new NotFoundError("nope");
      apply(t, input);
      return t;
    },
    async deleteItem(actor, id, kind, key) {
      const t = rows.find((r) => r.id === id && visible(actor, r));
      if (!t) throw new NotFoundError("nope");
      t.items = t.items.filter((i) => !(i.kind === kind && i.key === key));
    },
    async delete(actor, id) {
      const i = rows.findIndex((r) => r.id === id && visible(actor, r));
      if (i < 0) throw new NotFoundError("nope");
      rows.splice(i, 1);
    },
  };
  return { service, rows, secrets };
}

/** The account-secret calls of the store, in memory. Keeps names only. */
function fakeSecretStore() {
  const secrets: { id: string; accountId: string; name: string }[] = [];
  let seq = 0;
  return {
    secrets,
    store: {
      listAccountSecrets: async (accountId: string) =>
        secrets.filter((s) => s.accountId === accountId) as never,
      createAccountSecret: async (
        accountId: string,
        input: { name: string; value: string },
      ) => {
        const name = validateSecretName(input.name);
        validateSecretValue(input.value);
        if (secrets.some((s) => s.accountId === accountId && s.name === name)) {
          throw new ConflictError(`the account already has a secret ${name}`);
        }
        const secret = { id: `s${++seq}`, accountId, name };
        secrets.push(secret);
        return secret as never;
      },
      deleteAccountSecret: async (_accountId: string, id: string) => {
        secrets.splice(
          secrets.findIndex((s) => s.id === id),
          1,
        );
        return {} as never;
      },
    },
  };
}

function setup(
  opts: {
    /** Wire the account secret store. */
    secretStore?: ReturnType<typeof fakeSecretStore>["store"];
    isAdmin?: boolean;
    scope?: CallerScope;
    /** Role of u@x.com in acct-1; default "owner" (a non-admin is an owner). */
    role?: "owner" | "member";
    /** Number of accounts listed; default 2. */
    accounts?: number;
    /** Extension defaults for "specialist" (else the built-in type). */
    withDefaults?: boolean;
    /** Images of acct-1 for the image select (CFGUX-8.5); absent = not wired. */
    images?: {
      id: string;
      repository: string;
      tag: string;
      digest: string | null;
    }[];
  } = {},
): { app: Hono<AdminUIEnv> } & ReturnType<typeof fakeService> {
  const svc = fakeService();
  const app = new Hono<AdminUIEnv>();
  const requireAuth = (async (c, next) => {
    c.set("userEmail", "u@x.com");
    c.set("isAdmin", opts.isAdmin ?? true);
    await next();
  }) as MiddlewareHandler<AdminUIEnv>;
  registerAdminTemplatesRoutes(app, {
    requireAuth,
    templateService: svc.service,
    callerScopeResolver: async () =>
      opts.scope ?? { kind: "scoped", accountId: null, agentIds: [] },
    members: {
      getByEmail: async () =>
        ({
          id: "m1",
          accountId: "acct-1",
          email: "u@x.com",
          role: opts.role ?? "owner",
          createdAt: now,
        }) as never,
    },
    accounts: {
      listWithCounts: async () =>
        [
          { id: "acct-1", name: "Acme" },
          { id: "acct-2", name: "Globex" },
        ].slice(0, opts.accounts ?? 2) as never,
      getWithCounts: async (id: string) =>
        ({ id, name: id === "acct-1" ? "Acme" : "Globex" }) as never,
    },
    accountCookieName: "admin_account",
    ...(opts.secretStore ? { secretStore: opts.secretStore } : {}),
    ...(opts.images
      ? {
          accountImages: {
            list: async (accountId: string) =>
              (accountId === "acct-1" ? opts.images : []) as never,
          },
        }
      : {}),
    specialtyRegistry: {
      listTypes: () =>
        SPECIALTIES.map((name) => ({ name, displayName: `Type ${name}` })),
      tryGetType: (name: string) =>
        SPECIALTIES.includes(name)
          ? ({ name, displayName: `Type ${name}`, tools: [] } as never)
          : undefined,
    },
    ...(opts.withDefaults
      ? {
          specialtyDefaults: (name: string) =>
            name === "specialist"
              ? {
                  tools: ["Bash(ls *)"],
                  plugins: ["demo@market"],
                  crons: [
                    {
                      name: "daily-digest",
                      schedule: "0 9 * * *",
                      prompt: "Summarize <b>work</b>",
                    },
                  ],
                }
              : undefined,
        }
      : {}),
    html: (content, o) =>
      new Response(content, {
        status: o?.status ?? 200,
        headers: { "Content-Type": "text/html" },
      }),
  });
  return { app, ...svc };
}

const BASE = "/admin/settings/templates";
const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});
const SECTIONS = [
  "general",
  "automation",
  "connections",
  "environment",
  "tools",
  "policy",
] as const;
type Section = (typeof SECTIONS)[number];
type App = ReturnType<typeof setup>["app"];

/** One tab of an account's specialist template. */
const tab = async (
  app: App,
  section: Section,
  query = "accountId=acct-1&specialty=specialist",
): Promise<string> => {
  const res = await app.request(`${BASE}?${query}&section=${section}`);
  expect(res.status).toBe(200);
  return res.text();
};

/** Every tab, joined. */
const allTabs = async (app: App, query?: string): Promise<string> =>
  (await Promise.all(SECTIONS.map((s) => tab(app, s, query)))).join("\n");

const ownerScope: CallerScope = {
  kind: "scoped",
  accountId: "acct-1",
  agentIds: [],
};

describe("/admin/settings/templates smoke", () => {
  it("opens the default type's Overview tab with the type picker", async () => {
    const { app } = setup();
    const res = await app.request(BASE);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("Deployment-wide");
    expect(html).not.toContain('<select name="accountId"');
    expect(html).toContain("Acme");
    expect(html).toContain(
      '<option value="specialist" selected>Type specialist</option>',
    );
    expect(html).toContain("Type reviewer");
    expect(html).toContain('id="template-section-general"');
    for (const h of [
      "Overview",
      "Automation",
      "Connections",
      "Environment &amp; repos",
      "Tools &amp; plugins",
      "Policy",
    ]) {
      expect(html).toContain(`>${h}</a>`);
    }
  });

  it("creates an account secret env var and shows it masked", async () => {
    const { app, rows, secrets } = setup({ accounts: 1 });
    const res = await app.request(
      `${BASE}/items`,
      form({
        accountId: "acct-1",
        specialty: "specialist",
        kind: "env",
        key: "API_KEY",
        value: "s3cr3t",
        secret: "1",
        section: "environment",
      }),
    );
    expect(res.status).toBe(302);
    expect(rows[0]).toMatchObject({
      accountId: "acct-1",
      specialty: "specialist",
    });
    expect(secrets.get("t1:API_KEY")).toBe("s3cr3t");
    const page = await app.request(res.headers.get("location") as string);
    const html = await page.text();
    expect(html).toContain("API_KEY");
    expect(html).toContain('value="***"');
    expect(html).not.toContain("s3cr3t");
  });

  it("updates, then removes an item, then deletes the template", async () => {
    const { app, rows } = setup();
    const scope = { accountId: "acct-2", specialty: "reviewer" };
    await app.request(
      `${BASE}/items`,
      form({ ...scope, kind: "tool", key: "Bash", enabled: "1" }),
    );
    await app.request(
      `${BASE}/items`,
      form({ ...scope, kind: "plugin", key: "p@m", version: "1.2" }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.items.map((i) => i.key).sort()).toEqual(["Bash", "p@m"]);
    const rm = await app.request(
      `${BASE}/items/delete`,
      form({ ...scope, kind: "tool", key: "Bash" }),
    );
    expect(rm.status).toBe(302);
    expect(rows[0]?.items.map((i) => i.key)).toEqual(["p@m"]);
    const del = await app.request(`${BASE}/delete`, form(scope));
    expect(del.status).toBe(302);
    expect(rows).toHaveLength(0);
  });

  it("creates a cron item", async () => {
    const { app, rows } = setup();
    await app.request(
      `${BASE}/items`,
      form({
        accountId: "acct-1",
        specialty: "specialist",
        kind: "cron",
        key: "digest",
        schedule: "0 9 * * *",
        prompt: "Summarize",
        enabled: "1",
      }),
    );
    expect(rows[0]?.items[0]).toMatchObject({
      kind: "cron",
      key: "digest",
      payload: { schedule: "0 9 * * *", prompt: "Summarize", enabled: true },
    });
  });

  it("shows a denylisted env key error inline", async () => {
    const { app, rows } = setup();
    const res = await app.request(
      `${BASE}/items`,
      form({
        accountId: "acct-1",
        specialty: "specialist",
        kind: "env",
        key: "SLACK_BOT_TOKEN",
        value: "x",
      }),
    );
    expect(res.status).toBe(422);
    const html = await res.text();
    expect(html).toContain("alert-error");
    expect(html).toContain("per-agent credential");
    expect(rows).toHaveLength(0);
  });

  it("shows an unknown specialty error inline", async () => {
    const { app } = setup();
    const res = await app.request(
      `${BASE}/items`,
      form({
        accountId: "acct-1",
        specialty: "ghost",
        kind: "tool",
        key: "Bash",
      }),
    );
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("unknown specialty ghost");
  });

  it("offers an account owner only their own account", async () => {
    const { app } = setup({ isAdmin: false, scope: ownerScope });
    const html = await (await app.request(BASE)).text();
    expect(html).toContain("Acme");
    expect(html).not.toContain("Globex");
    expect(html).not.toContain("Deployment-wide");
  });

  it("pins owner writes to their account and rejects other accounts", async () => {
    const { app, rows } = setup({ isAdmin: false, scope: ownerScope });
    const ok = await app.request(
      `${BASE}/items`,
      form({
        accountId: "",
        specialty: "specialist",
        kind: "tool",
        key: "Bash",
      }),
    );
    expect(ok.status).toBe(302);
    expect(rows[0]?.accountId).toBe("acct-1");
    const other = await app.request(
      `${BASE}/items`,
      form({
        accountId: "acct-2",
        specialty: "specialist",
        kind: "tool",
        key: "Bash",
      }),
    );
    expect(other.status).toBe(403);
    expect((await app.request(`${BASE}?accountId=acct-2`)).status).toBe(403);
  });

  it('shows a "from Helm values" badge only on seeded items (TMK-3.2)', async () => {
    const { app, rows } = setup({ accounts: 1 });
    rows.push({
      id: "t-seed",
      accountId: "acct-1",
      specialty: "specialist",
      createdAt: now,
      updatedAt: now,
      items: [
        {
          kind: "plugin",
          key: "seeded@example-plugins",
          payload: {},
          updatedAt: now,
          managedBy: "helm",
        },
        {
          kind: "plugin",
          key: "manual@example-plugins",
          payload: {},
          updatedAt: now,
        },
      ],
    });
    const html = await tab(app, "tools");
    // The header help text and its tooltip also name the badge; count only badge spans.
    expect(html.match(/badge-template">from Helm values</g)).toHaveLength(1);
    const at = html.indexOf('data-key="seeded@example-plugins"');
    const seeded = html.slice(at, html.indexOf("</tr>", at));
    expect(seeded).toContain("from Helm values");
    // Still editable: the seeded row keeps its Save and Remove buttons.
    expect(seeded).toContain("Save");
    expect(seeded).toContain("Remove");
  });

  it("shows the collapsed not-in-templates note to an owner and a platform admin (CFGUX-8.2)", async () => {
    for (const opts of [
      { isAdmin: true },
      { isAdmin: false, scope: ownerScope },
    ]) {
      const { app } = setup(opts);
      const html = await (await app.request(BASE)).text();
      expect(html).toContain(
        '<details class="card" id="template-not-included"',
      );
      expect(html).toContain("Not in templates, and why");
      expect(html).toContain("<code>slackBotToken</code>");
      expect(html).not.toContain("<details open");
    }
  });

  it("403s a plain account member on GET and every mutating route (ACM-7.2)", async () => {
    const { app, rows } = setup({
      isAdmin: false,
      scope: ownerScope,
      role: "member",
    });
    expect((await app.request(BASE)).status).toBe(403);
    for (const path of ["items", "items/delete", "delete"]) {
      const res = await app.request(
        `${BASE}/${path}`,
        form({
          accountId: "acct-1",
          specialty: "specialist",
          kind: "tool",
          key: "Bash",
        }),
      );
      expect(res.status).toBe(403);
    }
    expect(rows).toHaveLength(0);
  });

  it("lets an account owner in, scoped to their own account (ACM-7.2)", async () => {
    const { app } = setup({ isAdmin: false, scope: ownerScope });
    expect((await app.request(BASE)).status).toBe(200);
  });

  it("403s a non-admin without an account", async () => {
    const { app } = setup({ isAdmin: false });
    expect((await app.request(BASE)).status).toBe(403);
    expect(
      (await app.request(`${BASE}/items`, form({ kind: "tool", key: "x" })))
        .status,
    ).toBe(403);
  });
});

describe("/admin/settings/templates marketplace items (TMK-3.1)", () => {
  const scope = { accountId: "acct-1", specialty: "specialist" };

  it("creates a marketplace item with name, source and ref and lists it", async () => {
    const { app, rows } = setup({ accounts: 1 });
    const res = await app.request(
      `${BASE}/items`,
      form({
        ...scope,
        kind: "marketplace",
        key: "acme-plugins",
        source: "acme/plugins",
        ref: "v1",
      }),
    );
    expect(res.status).toBe(302);
    expect(rows[0]?.items[0]).toMatchObject({
      kind: "marketplace",
      key: "acme-plugins",
      payload: { source: "acme/plugins", ref: "v1" },
    });
    const html = await tab(app, "tools");
    expect(html).toContain('data-kind="marketplace" data-key="acme-plugins"');
    expect(html).toContain('value="acme/plugins"');
    expect(html).toContain('value="v1"');
  });

  it("stores an empty ref as null", async () => {
    const { app, rows } = setup();
    await app.request(
      `${BASE}/items`,
      form({
        ...scope,
        kind: "marketplace",
        key: "m",
        source: "acme/plugins",
        ref: "",
      }),
    );
    expect(rows[0]?.items[0]?.payload).toMatchObject({ ref: null });
  });

  it("shows an invalid source as an inline 422 and creates nothing", async () => {
    const { app, rows } = setup();
    const res = await app.request(
      `${BASE}/items`,
      form({
        ...scope,
        kind: "marketplace",
        key: "m",
        source: "/etc/passwd",
        ref: "",
      }),
    );
    expect(res.status).toBe(422);
    const html = await res.text();
    expect(html).toContain("alert-error");
    expect(html).toContain("source must be a GitHub");
    expect(rows).toHaveLength(0);
  });

  it("removes a marketplace item", async () => {
    const { app, rows } = setup();
    await app.request(
      `${BASE}/items`,
      form({
        ...scope,
        kind: "marketplace",
        key: "m",
        source: "acme/plugins",
      }),
    );
    const res = await app.request(
      `${BASE}/items/delete`,
      form({ ...scope, kind: "marketplace", key: "m" }),
    );
    expect(res.status).toBe(302);
    expect(rows[0]?.items).toHaveLength(0);
  });
});

describe("/admin/settings/templates with several accounts", () => {
  it("opens the first account when none is named; no deployment-wide option", async () => {
    const { app } = setup();
    const html = await (await app.request(BASE)).text();
    expect(html).not.toContain('<select name="accountId"');
    expect(html).toContain(
      '<input type="hidden" name="accountId" value="acct-1" />',
    );
    expect(html).not.toContain("Deployment-wide");
    expect(html).not.toContain("cannot be created or changed");
  });

  const withCookie = (v: string) => ({
    headers: { Cookie: `admin_account=${v}` },
  });
  const hidden = (id: string) =>
    `<input type="hidden" name="accountId" value="${id}" />`;

  it("follows the navbar account cookie", async () => {
    const { app } = setup();
    const html = await (await app.request(BASE, withCookie("acct-2"))).text();
    expect(html).toContain(hidden("acct-2"));
    expect(html).toContain("Globex");
  });

  it("an explicit accountId overrides the cookie", async () => {
    const { app } = setup();
    const html = await (
      await app.request(`${BASE}?accountId=acct-1`, withCookie("acct-2"))
    ).text();
    expect(html).toContain(hidden("acct-1"));
    expect(html).not.toContain(hidden("acct-2"));
  });

  it("all accounts (empty param) falls back to the first account by name", async () => {
    const { app } = setup();
    const html = await (
      await app.request(`${BASE}?accountId=`, withCookie("acct-2"))
    ).text();
    expect(html).toContain(hidden("acct-1"));
  });

  it("a form post with the hidden field edits that account", async () => {
    const { app, rows } = setup();
    await app.request(`${BASE}/items`, {
      ...form({
        accountId: "acct-2",
        specialty: "specialist",
        kind: "tool",
        key: "Bash",
      }),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: "admin_account=acct-1",
      },
    });
    expect(rows[0]?.accountId).toBe("acct-2");
  });

  it("a stale form naming a deleted account 404s and writes nothing", async () => {
    const { app, rows } = setup();
    const res = await app.request(
      `${BASE}/items`,
      form({
        accountId: "acct-gone",
        specialty: "specialist",
        kind: "tool",
        key: "Bash",
      }),
    );
    expect(res.status).toBe(404);
    expect(rows).toEqual([]);
  });

  it("edits one account at a time and keeps the other untouched", async () => {
    const { app, rows } = setup();
    await app.request(
      `${BASE}/items`,
      form({
        accountId: "acct-2",
        specialty: "specialist",
        kind: "tool",
        key: "ZedTool",
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.accountId).toBe("acct-2");
    const one = await tab(app, "tools", "accountId=acct-1");
    const two = await tab(app, "tools", "accountId=acct-2");
    expect(one).not.toContain("ZedTool");
    expect(two).toContain("ZedTool");
  });
});

describe("/admin/settings/templates phaseMethodology items", () => {
  const scope = { accountId: "acct-1", specialty: "specialist" };

  it("adds, edits and removes a phaseMethodology item", async () => {
    const { app, rows } = setup({ accounts: 1 });
    const add = await app.request(
      `${BASE}/items`,
      form({
        ...scope,
        kind: "phaseMethodology",
        key: "review",
        subagentType: "base:code-reviewer",
      }),
    );
    expect(add.status).toBe(302);
    expect(rows[0]?.items[0]).toMatchObject({
      kind: "phaseMethodology",
      key: "review",
      payload: { subagentType: "base:code-reviewer" },
    });
    let html = await tab(app, "policy");
    expect(html).toContain('data-kind="phaseMethodology" data-key="review"');
    expect(html).toContain('value="base:code-reviewer"');

    const edit = await app.request(
      `${BASE}/items`,
      form({
        ...scope,
        kind: "phaseMethodology",
        key: "review",
        subagentType: "base:code-reviewer,extra:deploy-reviewer@opus",
      }),
    );
    expect(edit.status).toBe(302);
    expect(rows[0]?.items).toHaveLength(1);
    expect(rows[0]?.items[0]?.payload).toEqual({
      subagentType: "base:code-reviewer,extra:deploy-reviewer@opus",
    });
    html = await tab(app, "policy");
    expect(html).toContain(
      'value="base:code-reviewer,extra:deploy-reviewer@opus"',
    );

    const del = await app.request(
      `${BASE}/items/delete`,
      form({ ...scope, kind: "phaseMethodology", key: "review" }),
    );
    expect(del.status).toBe(302);
    expect(rows[0]?.items).toHaveLength(0);
  });

  it("shows an invalid value as an inline 422 and creates nothing", async () => {
    const { app, rows } = setup();
    const res = await app.request(
      `${BASE}/items`,
      form({
        ...scope,
        kind: "phaseMethodology",
        key: "review",
        subagentType: "",
      }),
    );
    expect(res.status).toBe(422);
    const html = await res.text();
    expect(html).toContain("alert-error");
    expect(rows).toHaveLength(0);
  });
});

describe("/admin/settings/templates Default rows of a type", () => {
  const q = (extra = "") =>
    `${BASE}?accountId=acct-1&specialty=specialist${extra}`;

  for (const [label, opts] of [
    ["admin", { withDefaults: true }],
    [
      "account owner",
      { withDefaults: true, isAdmin: false, scope: ownerScope },
    ],
  ] as const) {
    it(`shows Default rows with Override for a ${label}, none of them for another type`, async () => {
      const { app } = setup(opts);
      const html = await allTabs(app);
      expect(html).toContain('data-kind="cron" data-key="daily-digest"');
      expect(html).toContain('data-kind="tool" data-key="Bash(ls *)"');
      expect(html).toContain('data-kind="plugin" data-key="demo@market"');
      expect(
        html.match(/data-source="built-in">Default</g)?.length,
      ).toBeGreaterThanOrEqual(3);
      expect(html).toContain("Summarize &lt;b&gt;work&lt;/b&gt;");
      expect(html).toContain("override=cron%3Adaily-digest");
      const none = await allTabs(app, "accountId=acct-1&specialty=reviewer");
      expect(none).not.toContain("demo@market");
    });
  }

  it("prefills the add form from Override and saving creates an account item", async () => {
    const { app, rows } = setup({ withDefaults: true });
    const html = await (
      await app.request(q("&section=automation&override=cron:daily-digest"))
    ).text();
    expect(html).toContain('name="key" class="form-input" required');
    expect(html).toContain('value="daily-digest"');
    expect(html).toContain('value="0 9 * * *"');
    const res = await app.request(
      `${BASE}/items`,
      form({
        accountId: "acct-1",
        specialty: "specialist",
        kind: "cron",
        key: "daily-digest",
        schedule: "0 9 * * *",
        prompt: "mine",
        enabled: "1",
      }),
    );
    expect(res.status).toBe(302);
    expect(rows[0]?.items.map((i) => i.key)).toEqual(["daily-digest"]);
    const after = await tab(app, "automation");
    expect(after).toContain("data-replaces-default");
    expect(after).not.toContain("override=cron%3Adaily-digest");
  });

  it("ignores an unknown override", async () => {
    const { app } = setup({ withDefaults: true });
    const html = await (
      await app.request(q("&section=automation&override=cron:nope&x=1"))
    ).text();
    expect(html).not.toContain('value="nope"');
    const bad = await (
      await app.request(q("&section=environment&override=env:K"))
    ).text();
    expect(bad).not.toContain('value="K"');
  });
});

describe("/admin/settings/templates policy settings (CFGUX-8.3)", () => {
  const save = (key: string, value: string) =>
    form({
      accountId: "acct-1",
      specialty: "specialist",
      kind: "setting",
      key,
      value,
    });

  it("saves an integer policy field as a number and a boolean as a flag", async () => {
    const { app, rows } = setup();
    expect(
      (await app.request(`${BASE}/items`, save("minConfidence", "80"))).status,
    ).toBe(302);
    expect(
      (await app.request(`${BASE}/items`, save("autoPostReviews", "false")))
        .status,
    ).toBe(302);
    expect(rows[0]?.items).toMatchObject([
      { key: "minConfidence", payload: { value: 80 } },
      { key: "autoPostReviews", payload: { value: false } },
    ]);
  });

  it("rejects the values the agent update API rejects with an inline error", async () => {
    for (const [key, value] of [
      ["minConfidence", "101"],
      ["maxFindings", "0"],
      ["cleanupAfterDays", "-1"],
      ["reviewRetentionDays", "3651"],
      ["minConfidence", "abc"],
      ["minConfidence", ""],
      ["maxFindings", "2.5"],
    ] as const) {
      const { app, rows } = setup();
      const res = await app.request(`${BASE}/items`, save(key, value));
      expect(res.status).toBe(422);
      expect(await res.text()).toContain(`invalid setting ${key}`);
      expect(rows).toHaveLength(0);
    }
  });

  it("renders the saved values in the Policy section's policy card", async () => {
    const { app } = setup();
    await app.request(`${BASE}/items`, save("minConfidence", "80"));
    const html = await allTabs(app);
    const policy = html.slice(html.indexOf('id="template-section-policy"'));
    const card = policy.slice(policy.indexOf('id="template-setting-policy"'));
    expect(card).toContain('data-setting="minConfidence"');
    expect(card).toMatch(/type="number"[^>]*name="value"[^>]*value="80"/);
  });
});

describe("/admin/settings/templates repos (CFGUX-8.4)", () => {
  const save = (key: string) =>
    form({ accountId: "acct-1", specialty: "specialist", kind: "repo", key });

  it("saves a repo item and renders it in the Environment & repos section", async () => {
    const { app, rows } = setup();
    expect((await app.request(`${BASE}/items`, save("acme/app"))).status).toBe(
      302,
    );
    expect(rows[0]?.items).toMatchObject([
      { kind: "repo", key: "acme/app", payload: {} },
    ]);
    const html = await allTabs(app);
    const env = html.slice(html.indexOf('id="template-section-environment"'));
    const card = env.slice(env.indexOf('id="template-repo"'));
    expect(card).toContain('data-kind="repo" data-key="acme/app"');
    expect(card).toContain('placeholder="org/repo"');
  });

  it("rejects an invalid repo name with a 422 and saves nothing", async () => {
    for (const key of ["acme", "a/b/c", "acme/"]) {
      const { app, rows } = setup();
      const res = await app.request(`${BASE}/items`, save(key));
      expect(res.status).toBe(422);
      expect(await res.text()).toContain(`repo ${key} must be in org/repo`);
      expect(rows).toHaveLength(0);
    }
  });
});

describe("/admin/settings/templates image select (CFGUX-8.5)", () => {
  const IMAGES = [
    { id: "img-1", repository: "acme/agent", tag: "1.0", digest: "sha256:a" },
    { id: "img-2", repository: "acme/agent", tag: "2.0", digest: null },
  ];
  const envSection = (html: string) => {
    const from = html.slice(html.indexOf('id="template-section-environment"'));
    return from.slice(0, from.indexOf("</section>"));
  };
  const saveImage = (value: string) =>
    form({
      accountId: "acct-1",
      specialty: "specialist",
      kind: "setting",
      key: "imageId",
      value,
    });

  it("lists the account's resolved images plus the platform default on the Environment card", async () => {
    const { app } = setup({ images: IMAGES });
    const html = await allTabs(app);
    const card = envSection(html);
    expect(card).toContain('id="template-setting-image"');
    expect(card).toContain(
      '<option value="" selected>Platform default</option>',
    );
    expect(card).toContain('<option value="img-1">acme/agent:1.0</option>');
    // No digest yet: it cannot be assigned, so it is not offered.
    expect(card).not.toContain("img-2");
  });

  it("saves the chosen image and shows it selected", async () => {
    const { app, rows } = setup({ images: IMAGES });
    expect(
      (await app.request(`${BASE}/items`, saveImage("img-1"))).status,
    ).toBe(302);
    expect(rows[0]?.items).toMatchObject([
      { key: "imageId", payload: { value: "img-1" } },
    ]);
    const html = await allTabs(app);
    expect(envSection(html)).toContain(
      '<option value="img-1" selected>acme/agent:1.0</option>',
    );
  });

  it("choosing Platform default removes the image from the template", async () => {
    const { app, rows } = setup({ images: IMAGES });
    await app.request(`${BASE}/items`, saveImage("img-1"));
    expect((await app.request(`${BASE}/items`, saveImage(""))).status).toBe(
      302,
    );
    expect(rows[0]?.items).toEqual([]);
    // With no template at all, Platform default is a no-op, not an error.
    const fresh = setup({ images: IMAGES });
    expect(
      (await fresh.app.request(`${BASE}/items`, saveImage(""))).status,
    ).toBe(302);
    expect(fresh.rows).toHaveLength(0);
  });

  it("marks a saved image that was since deleted from the account", async () => {
    const { app } = setup({ images: [IMAGES[0] as (typeof IMAGES)[number]] });
    await app.request(`${BASE}/items`, saveImage("img-gone"));
    const html = await allTabs(app);
    expect(envSection(html)).toContain("Deleted image (img-gone)");
  });

  it("hides the select when no image service is wired", async () => {
    const { app } = setup();
    const html = await allTabs(app);
    expect(html).not.toContain("template-setting-image");
  });
});

describe("/admin/settings/templates services editor (CFGUX-8.6)", () => {
  const TEXT = "services:\n  db:\n    image: ghcr.io/acme/db:1\n";
  const envSection = (html: string) => {
    const from = html.slice(html.indexOf('id="template-section-environment"'));
    return from.slice(0, from.indexOf("</section>"));
  };
  const saveServices = (value: string) =>
    form({
      accountId: "acct-1",
      specialty: "specialist",
      kind: "setting",
      key: "services",
      value,
    });
  const page = (app: App) => tab(app, "environment");

  it("shows an empty services editor on the Environment card", async () => {
    const { app } = setup();
    const card = envSection(await page(app));
    expect(card).toContain('id="template-setting-services"');
    expect(card).toContain('id="template-services"');
  });

  it("saves the text as typed (indentation kept) and shows it back", async () => {
    const { app, rows } = setup();
    expect(
      (await app.request(`${BASE}/items`, saveServices(TEXT))).status,
    ).toBe(302);
    expect(rows[0]?.items).toMatchObject([
      { key: "services", payload: { value: TEXT.trimEnd() } },
    ]);
    expect(envSection(await page(app))).toContain("image: ghcr.io/acme/db:1");
  });

  it("saving it empty removes the item", async () => {
    const { app, rows } = setup();
    await app.request(`${BASE}/items`, saveServices(TEXT));
    expect((await app.request(`${BASE}/items`, saveServices(""))).status).toBe(
      302,
    );
    expect(rows[0]?.items).toEqual([]);
  });
});

describe("/admin/settings/templates author allowlists (CFGUX-10.1)", () => {
  const save = (key: string, value: string) =>
    form({
      accountId: "acct-1",
      specialty: "specialist",
      kind: "setting",
      key,
      value,
    });

  it("saves one login per line as a list and renders it under Policy", async () => {
    const { app, rows } = setup();
    expect(
      (
        await app.request(
          `${BASE}/items`,
          save("reviewAuthorAllowlist", "octocat\r\n\n  hubot  \n"),
        )
      ).status,
    ).toBe(302);
    expect(rows[0]?.items).toMatchObject([
      {
        key: "reviewAuthorAllowlist",
        payload: { value: ["octocat", "hubot"] },
      },
    ]);
    const html = await allTabs(app);
    const policy = html.slice(html.indexOf('id="template-section-policy"'));
    const card = policy.slice(
      policy.indexOf('id="template-setting-reviewAuthorAllowlist"'),
    );
    expect(card).toContain('<td class="mono">octocat</td>');
    expect(card).toContain('data-key="reviewAuthorAllowlist"');
    expect(card).toContain('data-key="patchAuthorAllowlist"');
    expect(card).toMatch(
      /<textarea[^>]*name="value"[^>]*>octocat\nhubot<\/textarea>/,
    );
  });

  it("rejects an invalid login with a 422 and saves nothing", async () => {
    for (const value of ["-bad", "octocat\na--b", "has space"]) {
      const { app, rows } = setup();
      const res = await app.request(
        `${BASE}/items`,
        save("patchAuthorAllowlist", value),
      );
      expect(res.status).toBe(422);
      expect(await res.text()).toContain(
        "invalid setting patchAuthorAllowlist",
      );
      expect(rows).toHaveLength(0);
    }
  });

  it("an emptied editor removes the item", async () => {
    const { app, rows } = setup();
    await app.request(`${BASE}/items`, save("patchAuthorAllowlist", "octocat"));
    expect(rows[0]?.items).toHaveLength(1);
    expect(
      (await app.request(`${BASE}/items`, save("patchAuthorAllowlist", "  \n")))
        .status,
    ).toBe(302);
    expect(rows[0]?.items ?? []).toHaveLength(0);
  });
});

describe("/admin/settings/templates members (CFGUX-10.2)", () => {
  const save = (key: string) =>
    form({ accountId: "acct-1", specialty: "specialist", kind: "member", key });

  it("saves a lowercased member and renders the editor with a warning in Overview", async () => {
    const { app, rows } = setup();
    expect(
      (await app.request(`${BASE}/items`, save(" Pat@Example.com "))).status,
    ).toBe(302);
    expect(rows[0]?.items).toMatchObject([
      { kind: "member", key: "pat@example.com", payload: {} },
    ]);
    const html = await allTabs(app);
    const overview = html.slice(html.indexOf('id="template-section-general"'));
    const card = overview.slice(overview.indexOf('id="template-member"'));
    expect(card).toContain('data-kind="member" data-key="pat@example.com"');
    expect(card).toContain("Members can configure the agent");
    expect(html.indexOf('id="template-member"')).toBeLessThan(
      html.indexOf('id="template-section-automation"'),
    );
  });

  it("rejects an invalid email with a 422 and saves nothing", async () => {
    for (const key of ["pat", "pat@", "@example.com"]) {
      const { app, rows } = setup();
      const res = await app.request(`${BASE}/items`, save(key));
      expect(res.status).toBe(422);
      expect(await res.text()).toContain(`member ${key} must be an email`);
      expect(rows).toHaveLength(0);
    }
  });
});

describe("/admin/settings/templates tabs", () => {
  const viewers: { name: string; opts: Parameters<typeof setup>[0] }[] = [
    { name: "admin", opts: { isAdmin: true } },
    { name: "owner", opts: { isAdmin: false, scope: ownerScope, accounts: 1 } },
  ];
  /** Ids of the tabs a page renders. */
  const openTabs = (html: string): string[] =>
    [...html.matchAll(/id="template-section-(\w+)"/g)].map(
      (m) => m[1] as string,
    );

  for (const v of viewers) {
    describe(v.name, () => {
      it("serves each tab by its section query, and Overview for an unknown one", async () => {
        const { app } = setup(v.opts);
        for (const s of SECTIONS) {
          expect(openTabs(await tab(app, s))).toEqual([s]);
        }
        const bad = await (await app.request(`${BASE}?section=nope`)).text();
        expect(openTabs(bad)).toEqual(["general"]);
      });

      it("returns to the tab a save was made on, with the row there", async () => {
        const { app } = setup(v.opts);
        const res = await app.request(
          `${BASE}/items`,
          form({
            accountId: "acct-1",
            specialty: "reviewer",
            kind: "tool",
            key: "Bash",
            enabled: "1",
            section: "tools",
          }),
        );
        expect(res.status).toBe(302);
        const loc = res.headers.get("location") as string;
        const params = new URL(loc, "http://x").searchParams;
        expect(params.get("section")).toBe("tools");
        expect(params.get("specialty")).toBe("reviewer");
        const html = await (await app.request(loc)).text();
        expect(openTabs(html)).toEqual(["tools"]);
        expect(html).toContain('data-kind="tool" data-key="Bash"');
        expect(html).toContain('data-source="template">Template<');
        expect(html).toContain('<option value="reviewer" selected>');
      });

      it("stays on the tab of a card that fails to save", async () => {
        const { app } = setup(v.opts);
        const res = await app.request(
          `${BASE}/items`,
          form({
            accountId: "acct-1",
            specialty: "specialist",
            kind: "env",
            key: "bad key!",
            value: "x",
            section: "environment",
          }),
        );
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        const html = await res.text();
        expect(html).toContain("alert-error");
        expect(openTabs(html)).toEqual(["environment"]);
      });

      it("Use default drops a setting from the template", async () => {
        const { app, rows } = setup(v.opts);
        const scope = { accountId: "acct-1", specialty: "specialist" };
        const item = { ...scope, kind: "setting", key: "maxFindings" };
        await app.request(`${BASE}/items`, form({ ...item, value: "9" }));
        expect(await tab(app, "policy")).toContain("Use default");
        await app.request(`${BASE}/items/delete`, form(item));
        expect(rows[0]?.items).toEqual([]);
        expect(await tab(app, "policy")).not.toContain("Use default");
      });
    });
  }
});

describe("/admin/settings/templates: no template for all types", () => {
  const save = (specialty: string) =>
    form({ accountId: "acct-1", specialty, kind: "tool", key: "Bash" });

  for (const [name, opts] of [
    ["admin", {}],
    ["account owner", { isAdmin: false, scope: ownerScope }],
  ] as const) {
    it(`does not offer it to an ${name}, and an empty type opens the default one`, async () => {
      const { app } = setup(opts);
      const html = await (await app.request(`${BASE}?specialty=`)).text();
      expect(html).not.toContain("All agent types");
      expect(html).not.toContain('<option value=""');
      expect(html).toContain('<option value="specialist" selected>');
      expect(html).toContain('name="specialty" value="specialist"');
    });

    it(`answers 422 to an ${name} posting an item without a type`, async () => {
      const { app, rows } = setup(opts);
      const res = await app.request(`${BASE}/items`, save(""));
      expect(res.status).toBe(422);
      const html = await res.text();
      expect(html).toContain("alert-error");
      expect(html).toContain("a template needs an agent type");
      expect(rows).toEqual([]);
    });
  }

  it("offers a type the account has a template for that is no longer registered", async () => {
    const { app, rows } = setup();
    rows.push({
      id: "t-old",
      accountId: "acct-1",
      specialty: "retired",
      createdAt: now,
      updatedAt: now,
      items: [{ kind: "tool", key: "SharedTool", payload: {}, updatedAt: now }],
    });
    const html = await tab(app, "tools", "accountId=acct-1&specialty=retired");
    expect(html).toContain('<option value="retired" selected>retired</option>');
    expect(html).toContain('data-key="SharedTool"');
  });
});

describe("/admin/settings/templates npm credential routes", () => {
  const VALUE = "sentinel-npm-token-do-not-show";
  const npmFields = (over: Record<string, string> = {}) => ({
    accountId: "acct-1",
    specialty: "specialist",
    section: "connections",
    kind: "credentialRoute",
    key: "packages",
    routeKind: "npm",
    upstream: "https://registry.example.com",
    scopes: "@example-scope, @other-scope",
    publicUpstream: "https://registry.npmjs.org",
    // The hidden http fields are still posted and are ignored for npm.
    methods: "POST",
    paths: "/v1/**",
    secretMode: "new",
    secretName: "PACKAGES_TOKEN",
    credentialValue: VALUE,
    enabled: "1",
    ...over,
  });

  function npmSetup(opts: Parameters<typeof setup>[0] = {}) {
    const account = fakeSecretStore();
    const t = setup({ secretStore: account.store, ...opts });
    const save = (over: Record<string, string> = {}) =>
      t.app.request(`${BASE}/items`, form(npmFields(over)));
    const payloads = () =>
      (t.rows[0]?.items ?? [])
        .filter((i) => i.kind === "credentialRoute")
        .map(
          (i): Record<string, unknown> => ({
            key: i.key,
            ...(i.payload as Record<string, unknown>),
          }),
        );
    return { ...t, account, save, payloads };
  }

  it("the add form offers npm, its fields, the secrets and the broker note", async () => {
    const t = npmSetup();
    await t.account.store.createAccountSecret("acct-1", {
      name: "TEAM_TOKEN",
      value: VALUE,
    });
    const html = await tab(t.app, "connections");
    const card = html.slice(html.indexOf('id="template-credentialRoute"'));
    for (const s of [
      '<option value="npm"',
      'name="scopes"',
      'name="publicUpstream"',
      'name="secretMode"',
      'name="secretName"',
      '<option value="TEAM_TOKEN"',
      "All of the agent&#39;s npm packages will download through the broker",
    ]) {
      expect(card).toContain(s);
    }
    expect(html).not.toContain(VALUE);
  });

  for (const isAdmin of [true, false]) {
    const who = isAdmin ? "admin" : "owner";
    it(`${who}: creates with a new account secret, edits and removes`, async () => {
      const t = npmSetup(isAdmin ? {} : { isAdmin, scope: ownerScope });
      expect((await t.save()).status).toBe(302);
      expect(t.account.secrets.map((s) => s.name)).toEqual(["PACKAGES_TOKEN"]);
      expect(t.payloads()).toEqual([
        {
          key: "packages",
          kind: "npm",
          upstream: "https://registry.example.com/",
          policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
          enabled: true,
          scopes: ["@example-scope", "@other-scope"],
          publicUpstream: "https://registry.npmjs.org/",
          credentialSource: "secret:PACKAGES_TOKEN",
          secretScope: "shared",
          urlEnvVar: null,
          tokenEnvVar: null,
        },
      ]);

      const html = await tab(t.app, "connections");
      const row = html.slice(
        html.indexOf('data-kind="credentialRoute" data-key="packages"'),
      );
      expect(row).toContain('name="routeKind"');
      expect(row).toContain('<option value="PACKAGES_TOKEN" selected');
      expect(html).not.toContain(VALUE);

      const edited = await t.save({
        secretMode: "existing",
        existingSecret: "PACKAGES_TOKEN",
        secretName: "",
        credentialValue: "",
        scopes: "@third-scope",
        publicUpstream: "",
      });
      expect(edited.status).toBe(302);
      expect(t.payloads()[0]).toMatchObject({
        scopes: ["@third-scope"],
        publicUpstream: "https://registry.npmjs.org/",
        credentialSource: "secret:PACKAGES_TOKEN",
      });

      const removed = await t.app.request(
        `${BASE}/items/delete`,
        form({
          accountId: "acct-1",
          specialty: "specialist",
          kind: "credentialRoute",
          key: "packages",
        }),
      );
      expect(removed.status).toBe(302);
      expect(t.payloads()).toEqual([]);
    });
  }

  for (const routeKind of ["http", "git", "npm"]) {
    const other: Record<string, string> =
      routeKind === "npm" ? {} : { methods: "GET" };

    it(`${routeKind}: takes a new, an existing and a per-agent secret`, async () => {
      const t = npmSetup();
      const add = (over: Record<string, string>) =>
        t.save({ routeKind, ...other, ...over });
      expect((await add({})).status).toBe(302);
      expect(t.account.secrets.map((s) => s.name)).toEqual(["PACKAGES_TOKEN"]);
      expect(t.payloads()[0]).toMatchObject({
        kind: routeKind,
        credentialSource: "secret:PACKAGES_TOKEN",
        secretScope: "shared",
      });
      const existing = await add({
        secretMode: "existing",
        existingSecret: "PACKAGES_TOKEN",
        secretName: "",
        credentialValue: "",
      });
      expect(existing.status).toBe(302);
      const own = await add({
        secretMode: "agent",
        secretName: "OWN_TOKEN",
        credentialValue: "",
      });
      expect(own.status).toBe(302);
      expect(t.payloads()[0]).toMatchObject({
        credentialSource: "secret:OWN_TOKEN",
        secretScope: "agent",
      });
      expect(await tab(t.app, "connections")).toContain('value="OWN_TOKEN"');
    });

    it(`${routeKind}: keeps a stored value, refuses a new one and moves to a secret`, async () => {
      const t = npmSetup();
      const save = (over: Record<string, string>) =>
        t.save({ routeKind, ...other, secretName: "", ...over });
      await save({
        secretMode: "agent",
        secretName: "OWN_TOKEN",
        credentialValue: "",
      });
      // As an earlier version stored it.
      const stored = t.rows[0]?.items[0]?.payload as Record<string, unknown>;
      delete stored.credentialSource;
      delete stored.secretScope;
      stored.credentialValue = "***";

      const keep = { secretMode: "keep", keepCredential: "1" };
      expect((await save({ ...keep, credentialValue: "" })).status).toBe(302);
      expect(t.payloads()[0]).toMatchObject({ credentialValue: "***" });

      const typed = await save(keep);
      expect(typed.status).toBe(422);
      const html = await typed.text();
      expect(html).toContain("a value can no longer be stored on a route");
      expect(html).not.toContain(VALUE);

      const moved = await save({
        secretMode: "new",
        secretName: "MOVED_TOKEN",
        keepCredential: "1",
      });
      expect(moved.status).toBe(302);
      expect(t.payloads()[0]).toMatchObject({
        credentialSource: "secret:MOVED_TOKEN",
      });
      expect(t.payloads()[0]).not.toHaveProperty("credentialValue");
    });
  }

  it("refuses an add with no secret chosen", async () => {
    const t = npmSetup();
    const res = await t.save({ secretMode: "", secretName: "" });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain(
      "choose a new or existing account secret",
    );
    expect(t.payloads()).toEqual([]);
  });

  it("an http edit keeps extra rules set through the API", async () => {
    const t = npmSetup();
    await t.save({ routeKind: "http" });
    const rules = [{ method: "POST", path: "/extra" }];
    const payload = t.rows[0]?.items[0]?.payload as { policy: object };
    payload.policy = { ...payload.policy, rules };
    const res = await t.save({
      routeKind: "http",
      secretMode: "agent",
      secretName: "OWN_TOKEN",
      credentialValue: "",
    });
    expect(res.status).toBe(302);
    expect(t.payloads()[0]).toMatchObject({ policy: { rules } });
  });

  it("edit keeps a policy set through the API", async () => {
    const t = npmSetup();
    await t.save();
    const policy = { methods: ["GET"], paths: ["/a/**"] };
    const item = t.rows[0]?.items[0];
    Object.assign(item?.payload as object, { policy });
    await t.save({ secretMode: "agent", credentialValue: "" });
    expect(t.payloads()[0]).toMatchObject({ policy });
  });

  const dropped: Array<[string, Record<string, string>, string]> = [
    [
      "a value typed for an existing secret",
      { secretMode: "existing", existingSecret: "TEAM_TOKEN", secretName: "" },
      "an existing secret keeps its own name and value",
    ],
    [
      "a new name beside an existing secret",
      {
        secretMode: "existing",
        existingSecret: "TEAM_TOKEN",
        secretName: "NEW_TOKEN",
        credentialValue: "",
      },
      "an existing secret keeps its own name and value",
    ],
    [
      "an existing secret chosen beside a new one",
      { secretName: "NEW_TOKEN", existingSecret: "OTHER_TOKEN" },
      "clear the existing secret choice",
    ],
    [
      "a value typed for a secret each agent supplies",
      { secretMode: "agent", secretName: "OWN_TOKEN" },
      "each agent supplies its own value",
    ],
    [
      "an existing secret chosen beside one each agent supplies",
      {
        secretMode: "agent",
        secretName: "OWN_TOKEN",
        existingSecret: "OTHER_TOKEN",
        credentialValue: "",
      },
      "each agent supplies its own value",
    ],
    [
      "a secret name beside a stored value",
      { secretMode: "literal", secretName: "NEW_TOKEN" },
      "the value is stored on this route",
    ],
  ];
  for (const [what, over, message] of dropped) {
    for (const path of ["add", "edit"]) {
      it(`${path} refuses ${what}, and changes nothing`, async () => {
        const t = npmSetup();
        for (const name of ["TEAM_TOKEN", "OTHER_TOKEN"]) {
          await t.account.store.createAccountSecret("acct-1", {
            name,
            value: "before",
          });
        }
        if (path === "edit") {
          const res = await t.save({
            secretMode: "existing",
            existingSecret: "TEAM_TOKEN",
            secretName: "",
            credentialValue: "",
          });
          expect(res.status).toBe(302);
        }
        const before = structuredClone(t.payloads());
        const res = await t.save({ scopes: "@third-scope", ...over });
        expect(res.status).toBe(422);
        const html = await res.text();
        expect(html).toContain(message);
        expect(html).not.toContain(VALUE);
        expect(t.payloads()).toEqual(before);
        expect(t.account.secrets.map((s) => s.name)).toEqual([
          "TEAM_TOKEN",
          "OTHER_TOKEN",
        ]);
      });
    }
  }

  it("moves off a shared secret whose name is still preselected", async () => {
    const moves: Array<[Record<string, string>, Record<string, unknown>]> = [
      [
        { secretName: "NEW_TOKEN" },
        { credentialSource: "secret:NEW_TOKEN", secretScope: "shared" },
      ],
      [
        { secretMode: "agent", secretName: "OWN_TOKEN", credentialValue: "" },
        { credentialSource: "secret:OWN_TOKEN", secretScope: "agent" },
      ],
    ];
    for (const [over, saved] of moves) {
      const t = npmSetup();
      await t.save();
      const res = await t.save({ existingSecret: "PACKAGES_TOKEN", ...over });
      expect(res.status).toBe(302);
      expect(t.payloads()[0]).toMatchObject(saved);
    }
  });

  const invalid: Array<[string, Record<string, string>, string]> = [
    ["an upper-case scope", { scopes: "@Example" }, "npm scopes such as"],
    ["no scope", { scopes: "" }, "scopes must be a non-empty array"],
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
    ["a new secret with no value", { credentialValue: "" }, "value"],
    [
      "an unknown account secret",
      {
        secretMode: "existing",
        existingSecret: "NOPE",
        secretName: "",
        credentialValue: "",
      },
      "the account has no secret NOPE",
    ],
  ];
  for (const [what, over, message] of invalid) {
    it(`refuses ${what} with a message and leaves no secret behind`, async () => {
      const t = npmSetup();
      const res = await t.save(over);
      expect(res.status).toBe(422);
      expect(await res.text()).toContain(message);
      expect(t.account.secrets).toEqual([]);
      expect(t.payloads()).toEqual([]);
    });
  }

  it("refuses a second npm route with a message and removes its new secret", async () => {
    const t = npmSetup();
    await t.save();
    const res = await t.save({ key: "more", secretName: "MORE_TOKEN" });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain(
      "a template can have only one npm route",
    );
    expect(t.account.secrets.map((s) => s.name)).toEqual(["PACKAGES_TOKEN"]);
    expect(t.payloads().map((p) => p.key)).toEqual(["packages"]);
  });

  it("answers 403 to an account member, writing nothing", async () => {
    const t = npmSetup({ isAdmin: false, scope: ownerScope, role: "member" });
    expect((await t.save()).status).toBe(403);
    expect(t.account.secrets).toEqual([]);
    expect(t.rows).toEqual([]);
  });
});
