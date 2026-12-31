/**
 * admin/src/admin-ui-secrets.smoke.test.ts
 * Smoke tests for /admin/settings/secrets via app.request(): the page, the
 * permission rules, the delete confirmation and the audit events. The real
 * SecretStoreService runs over an in-memory Prisma. No DB, no network.
 */

import { describe, expect, it } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { registerAdminSecretsRoutes } from "./admin-ui-secrets.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import type { CallerScope } from "./caller-scope.ts";
import { SecretStoreService } from "./secret-store.ts";

const BASE = "/admin/settings/secrets";
const SENTINEL = "sentinel-value-do-not-show";
// Noon UTC on Nov 14 is already Nov 15 in Pacific/Kiritimati (UTC+14).
const CHANGED = new Date("2026-11-14T12:00:00Z");

interface FakeSecret {
  id: string;
  accountId: string;
  name: string;
  valueEncrypted: string;
  createdAt: Date;
  updatedAt: Date;
}

interface FakeAttachment {
  id: string;
  secretId: string;
  agentId?: string;
  templateId?: string;
}

interface FakeAgent {
  id: string;
  accountId: string;
  name: string;
  specialty: string;
  templateDetached: boolean;
}

interface FakeTemplate {
  id: string;
  accountId: string;
  specialty: string | null;
}

interface WhereAccount {
  where: { accountId: string };
}
interface WhereSecret {
  where: { id: string; accountId: string };
}

function fakeDb() {
  const secrets: FakeSecret[] = [];
  const attachments: FakeAttachment[] = [];
  const agents: FakeAgent[] = [];
  const templates: FakeTemplate[] = [];
  let seq = 0;

  const prisma = {
    account: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      }),
    },
    agent: {
      findMany: async ({ where }: WhereAccount) =>
        agents.filter((a) => a.accountId === where.accountId),
    },
    accountSecret: {
      findMany: async ({ where }: WhereAccount) =>
        secrets
          .filter((s) => s.accountId === where.accountId)
          .map((s) => ({
            ...s,
            attachments: attachments
              .filter((a) => a.secretId === s.id)
              .map((a) => ({
                id: a.id,
                delivery: "broker",
                agent: agents.find((g) => g.id === a.agentId) ?? null,
                template: templates.find((t) => t.id === a.templateId) ?? null,
              })),
          })),
      create: async ({
        data,
      }: {
        data: Pick<FakeSecret, "accountId" | "name" | "valueEncrypted">;
      }) => {
        const duplicate = secrets.some(
          (s) => s.accountId === data.accountId && s.name === data.name,
        );
        if (duplicate) throw Object.assign(new Error("dup"), { code: "P2002" });
        const row = {
          ...data,
          id: `s${++seq}`,
          createdAt: CHANGED,
          updatedAt: CHANGED,
        };
        secrets.push(row);
        return { id: row.id };
      },
      updateMany: async ({
        where,
        data,
      }: WhereSecret & { data: Partial<FakeSecret> }) => {
        const rows = secrets.filter(
          (s) => s.id === where.id && s.accountId === where.accountId,
        );
        for (const r of rows) Object.assign(r, data);
        return { count: rows.length };
      },
      deleteMany: async ({ where }: WhereSecret) => {
        const i = secrets.findIndex(
          (s) => s.id === where.id && s.accountId === where.accountId,
        );
        if (i >= 0) secrets.splice(i, 1);
        return { count: i >= 0 ? 1 : 0 };
      },
    },
  };

  const addSecret = (id: string, name: string, accountId = "acct-1") => {
    secrets.push({
      id,
      accountId,
      name,
      valueEncrypted: `enc(${SENTINEL})`,
      createdAt: CHANGED,
      updatedAt: CHANGED,
    });
  };
  const addAgent = (
    id: string,
    name: string,
    opts: Partial<FakeAgent> = {},
  ) => {
    agents.push({
      id,
      name,
      accountId: "acct-1",
      specialty: "specialist",
      templateDetached: false,
      ...opts,
    });
  };
  return {
    prisma: prisma as unknown as PrismaClient,
    secrets,
    attachments,
    templates,
    addSecret,
    addAgent,
  };
}

type Persona = "admin" | "owner" | "member" | "otherOwner" | "nobody";

const SCOPES: Record<Persona, CallerScope> = {
  admin: { kind: "all" },
  owner: { kind: "scoped", accountId: "acct-1", agentIds: [], role: "owner" },
  member: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: ["g1"],
    role: "member",
  },
  otherOwner: {
    kind: "scoped",
    accountId: "acct-2",
    agentIds: [],
    role: "owner",
  },
  nobody: { kind: "scoped", accountId: null, agentIds: [] },
};

interface SetupOptions {
  as?: Persona;
  /** Null closes the store (no encryption key). */
  encrypted?: boolean;
  timezone?: string;
}

function setup(opts: SetupOptions = {}) {
  const as = opts.as ?? "owner";
  const db = fakeDb();
  const store = new SecretStoreService(
    db.prisma,
    (opts.encrypted ?? true)
      ? { encrypt: (v) => `enc(${v})`, decrypt: (v) => v }
      : null,
  );
  const events: Record<string, unknown>[] = [];
  const app = new Hono<AdminUIEnv>();
  app.use(
    "*",
    auditMiddleware({
      recorder: {
        record: async (e) => {
          events.push(e as unknown as Record<string, unknown>);
        },
      },
      actions: AUDIT_ACTIONS,
    }),
  );
  const requireAuth = (async (c, next) => {
    c.set("userEmail", `${as}@example.com`);
    c.set("isAdmin", as === "admin");
    if (opts.timezone) c.set("timezone", opts.timezone);
    await next();
  }) as MiddlewareHandler<AdminUIEnv>;
  const accounts = [
    { id: "acct-1", name: "Example Co" },
    { id: "acct-2", name: "Other Co" },
  ];
  registerAdminSecretsRoutes(app, {
    requireAuth,
    secretStore: store,
    callerScopeResolver: async () => SCOPES[as],
    accounts: { listWithCounts: async () => accounts as never },
    specialtyRegistry: {
      tryGetType: (name: string) =>
        name === "specialist"
          ? ({ name, displayName: "Specialist" } as never)
          : undefined,
    },
    timezone: "UTC",
    html: (content, o) =>
      new Response(content, {
        status: o?.status ?? 200,
        headers: { "Content-Type": "text/html" },
      }),
  });
  return { app, events, ...db };
}

const post = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

/** The hidden confirm value of the delete confirmation page. */
const confirmOf = (html: string): string =>
  /name="confirm" value="([^"]*)"/.exec(html)?.[1] ?? "";

/** A secret used by one agent directly and by its type's template. */
function inUse(ctx: ReturnType<typeof setup>) {
  ctx.addSecret("s9", "WIDGET_TOKEN");
  ctx.addAgent("g1", "Direct Agent", { templateDetached: true });
  ctx.addAgent("g2", "Follower Agent");
  ctx.templates.push({
    id: "t1",
    accountId: "acct-1",
    specialty: "specialist",
  });
  ctx.attachments.push(
    { id: "a1", secretId: "s9", agentId: "g1" },
    { id: "a2", secretId: "s9", templateId: "t1" },
  );
}

describe("GET /admin/settings/secrets", () => {
  it("lists the account's secrets with their usage and change date, never a value", async () => {
    const ctx = setup({ timezone: "Pacific/Kiritimati" });
    inUse(ctx);
    ctx.addSecret("s8", "SPARE_TOKEN");
    ctx.addSecret("s7", "OTHER_ACCOUNT_TOKEN", "acct-2");
    const res = await ctx.app.request(BASE);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("WIDGET_TOKEN");
    expect(html).toContain("SPARE_TOKEN");
    expect(html).not.toContain("OTHER_ACCOUNT_TOKEN");
    expect(html).toContain("Direct Agent");
    expect(html).toContain("Follower Agent");
    expect(html).toContain("Template <strong>");
    expect(html).toContain("Not used");
    expect(html).toContain("11/15/2026");
    expect(html).not.toContain(SENTINEL);
    expect(html).toContain(`href="${BASE}" aria-current="page">Secrets`);
    const valueInputs = html.match(/<input[^>]*name="value"[^>]*>/g) ?? [];
    expect(valueInputs.length).toBe(3); // two replace forms and the add form
    for (const input of valueInputs) {
      expect(input).toContain('type="password"');
      expect(input).toContain('autocomplete="off"');
      expect(input).not.toContain("value=");
    }
  });

  it("escapes agent names", async () => {
    const ctx = setup();
    ctx.addSecret("s1", "WIDGET_TOKEN");
    ctx.addAgent("g1", "<script>alert(1)</script>");
    ctx.attachments.push({ id: "a1", secretId: "s1", agentId: "g1" });
    for (const path of [BASE, `${BASE}/s1/delete`]) {
      const html = await (await ctx.app.request(path)).text();
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    }
  });

  it("ignores an unknown notice", async () => {
    const res = await setup().app.request(`${BASE}?notice=constructor`);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('alert-success" role');
  });

  it("lets an admin pick the account", async () => {
    const ctx = setup({ as: "admin" });
    ctx.addSecret("s7", "OTHER_ACCOUNT_TOKEN", "acct-2");
    const html = await (
      await ctx.app.request(`${BASE}?accountId=acct-2`)
    ).text();
    expect(html).toContain("Other Co");
    expect(html).toContain("OTHER_ACCOUNT_TOKEN");
  });
});

describe("secrets page permissions", () => {
  const routes: Array<[string, string, Record<string, string>?]> = [
    ["GET", BASE],
    ["GET", `${BASE}/s1/delete`],
    ["POST", BASE, { name: "NEW_TOKEN", value: "v" }],
    ["POST", `${BASE}/s1/replace`, { value: "v" }],
    ["POST", `${BASE}/s1/delete`, {}],
  ];

  for (const who of ["member", "nobody"] as const) {
    it(`refuses a ${who} on every route and changes nothing`, async () => {
      const ctx = setup({ as: who });
      ctx.addSecret("s1", "HIDDEN_TOKEN");
      const before = JSON.stringify(ctx.secrets);
      for (const [method, path, fields] of routes) {
        const res = await ctx.app.request(
          path,
          method === "POST"
            ? post({ accountId: "acct-1", ...fields })
            : { method },
        );
        expect([method, path, res.status]).toEqual([method, path, 403]);
        expect(await res.text()).not.toContain("HIDDEN_TOKEN");
      }
      expect(JSON.stringify(ctx.secrets)).toBe(before);
    });
  }

  it("refuses another account's owner who names the account", async () => {
    const ctx = setup({ as: "otherOwner" });
    ctx.addSecret("s1", "HIDDEN_TOKEN");
    const before = JSON.stringify(ctx.secrets);
    for (const [method, path, fields] of routes) {
      const res = await ctx.app.request(
        method === "POST" ? path : `${path}?accountId=acct-1`,
        method === "POST"
          ? post({ accountId: "acct-1", ...fields })
          : { method },
      );
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
    expect(JSON.stringify(ctx.secrets)).toBe(before);
  });

  it("does not reach another account's secret by id", async () => {
    const ctx = setup({ as: "otherOwner" });
    ctx.addSecret("s1", "HIDDEN_TOKEN");
    const before = JSON.stringify(ctx.secrets);
    for (const [method, path, fields] of routes.filter(([, p]) =>
      p.includes("/s1/"),
    )) {
      const res = await ctx.app.request(
        path,
        method === "POST" ? post(fields ?? {}) : { method },
      );
      expect([method, path, res.status]).toEqual([method, path, 404]);
      expect(await res.text()).not.toContain("HIDDEN_TOKEN");
    }
    expect(JSON.stringify(ctx.secrets)).toBe(before);
  });

  it("answers 404 to an admin write naming an unknown account", async () => {
    const ctx = setup({ as: "admin" });
    const res = await ctx.app.request(
      BASE,
      post({ accountId: "gone", name: "NEW_TOKEN", value: "v" }),
    );
    expect(res.status).toBe(404);
    expect(ctx.secrets).toEqual([]);
  });
});

describe("adding and replacing secrets", () => {
  it("adds a secret and redirects without the value", async () => {
    const ctx = setup();
    const res = await ctx.app.request(
      BASE,
      post({ accountId: "acct-1", name: "NEW_TOKEN", value: SENTINEL }),
    );
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).toBe(`${BASE}?accountId=acct-1&notice=added`);
    expect(ctx.secrets[0]).toMatchObject({
      accountId: "acct-1",
      name: "NEW_TOKEN",
      valueEncrypted: `enc(${SENTINEL})`,
    });
    const html = await (await ctx.app.request(location)).text();
    expect(html).toContain("Secret added.");
    expect(html).toContain("NEW_TOKEN");
    expect(html).not.toContain(SENTINEL);
  });

  it("shows validation, duplicate and no-key errors without the value", async () => {
    const cases = [
      { ctx: setup(), name: "bad name", status: 422, message: "upper-case" },
      {
        ctx: setup(),
        name: "TAKEN_TOKEN",
        status: 409,
        message: "already exists",
      },
      {
        ctx: setup({ encrypted: false }),
        name: "NEW_TOKEN",
        status: 503,
        message: "SHIPWRIGHT_ENCRYPTION_KEY",
      },
    ];
    for (const { ctx, name, status, message } of cases) {
      ctx.addSecret("s1", "TAKEN_TOKEN");
      const res = await ctx.app.request(
        BASE,
        post({ accountId: "acct-1", name, value: "typed-secret-value" }),
      );
      expect(res.status).toBe(status);
      const html = await res.text();
      expect(html).toContain(message);
      expect(html).not.toContain("typed-secret-value");
      expect(ctx.secrets.length).toBe(1);
    }
  });

  it("replaces a value and moves the change date", async () => {
    const ctx = setup();
    ctx.addSecret("s1", "WIDGET_TOKEN");
    const res = await ctx.app.request(
      `${BASE}/s1/replace`,
      post({ accountId: "acct-1", value: "  next value  " }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `${BASE}?accountId=acct-1&notice=replaced`,
    );
    expect(ctx.secrets[0]?.valueEncrypted).toBe("enc(  next value  )");
    expect(ctx.secrets[0]?.updatedAt.getTime()).toBeGreaterThan(
      CHANGED.getTime(),
    );
  });

  it("refuses an empty replacement value", async () => {
    const ctx = setup();
    ctx.addSecret("s1", "WIDGET_TOKEN");
    const res = await ctx.app.request(
      `${BASE}/s1/replace`,
      post({ accountId: "acct-1", value: "" }),
    );
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("value must be a non-empty string");
    expect(ctx.secrets[0]?.valueEncrypted).toBe(`enc(${SENTINEL})`);
  });
});

describe("deleting secrets", () => {
  const confirmPage = async (ctx: ReturnType<typeof setup>, id: string) =>
    (await ctx.app.request(`${BASE}/${id}/delete`)).text();

  it("deletes an unused secret from its confirmation page", async () => {
    const ctx = setup();
    ctx.addSecret("s1", "WIDGET_TOKEN");
    const html = await confirmPage(ctx, "s1");
    expect(html).toContain("WIDGET_TOKEN");
    expect(html).toContain("Nothing uses it");
    expect(ctx.secrets.length).toBe(1); // GET changes nothing
    const res = await ctx.app.request(
      `${BASE}/s1/delete`,
      post({ accountId: "acct-1", confirm: confirmOf(html) }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `${BASE}?accountId=acct-1&notice=deleted`,
    );
    expect(ctx.secrets).toEqual([]);
  });

  it("names the agents, templates and followers that will break", async () => {
    const ctx = setup();
    inUse(ctx);
    const html = await confirmPage(ctx, "s9");
    expect(html).toContain("will break");
    expect(html).toContain("Direct Agent");
    expect(html).toContain("Template <strong>");
    expect(html).toContain("Follower Agent");
    expect(confirmOf(html)).not.toBe("");
  });

  it("refuses an in-use secret without the confirmation, then deletes with it", async () => {
    const ctx = setup();
    inUse(ctx);
    for (const confirm of [undefined, "", "true"]) {
      const res = await ctx.app.request(
        `${BASE}/s9/delete`,
        post({
          accountId: "acct-1",
          ...(confirm === undefined ? {} : { confirm }),
        }),
      );
      expect(res.status).toBe(409);
      const html = await res.text();
      expect(html).toContain("Direct Agent");
      expect(html).toContain("Follower Agent");
      expect(ctx.secrets.length).toBe(1);
    }
    const res = await ctx.app.request(
      `${BASE}/s9/delete`,
      post({
        accountId: "acct-1",
        confirm: confirmOf(await confirmPage(ctx, "s9")),
      }),
    );
    expect(res.status).toBe(302);
    expect(ctx.secrets).toEqual([]);
  });

  it("does not delete a secret that became in use after the page rendered", async () => {
    const ctx = setup();
    ctx.addSecret("s1", "WIDGET_TOKEN");
    const confirm = confirmOf(await confirmPage(ctx, "s1"));
    ctx.addAgent("g1", "Late Agent");
    ctx.attachments.push({ id: "a1", secretId: "s1", agentId: "g1" });
    const res = await ctx.app.request(
      `${BASE}/s1/delete`,
      post({ accountId: "acct-1", confirm }),
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Late Agent");
    expect(ctx.secrets.length).toBe(1);
  });

  it("asks again when the usage grew after the confirmation was shown", async () => {
    const ctx = setup();
    inUse(ctx);
    const confirm = confirmOf(await confirmPage(ctx, "s9"));
    ctx.addAgent("g3", "Late Agent"); // follows the template
    const res = await ctx.app.request(
      `${BASE}/s9/delete`,
      post({ accountId: "acct-1", confirm }),
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Late Agent");
    expect(ctx.secrets.length).toBe(1);
  });
});

describe("secrets page audit events", () => {
  it("records each write under the account, without any value", async () => {
    const ctx = setup();
    await ctx.app.request(
      BASE,
      post({ accountId: "acct-1", name: "NEW_TOKEN", value: SENTINEL }),
    );
    await ctx.app.request(
      `${BASE}/s1/replace`,
      post({ accountId: "acct-1", value: SENTINEL }),
    );
    await ctx.app.request(`${BASE}/s1/delete`, post({ accountId: "acct-1" }));
    expect(
      ctx.events.map((e) => [e.action, e.targetId, e.accountId, e.outcome]),
    ).toEqual([
      ["account.secret.create", "s1", "acct-1", "success"],
      ["account.secret.replace", "s1", "acct-1", "success"],
      ["account.secret.delete", "s1", "acct-1", "success"],
    ]);
    expect(ctx.events.map((e) => e.detail)).toEqual([
      { label: "NEW_TOKEN" },
      { label: "NEW_TOKEN", keys: ["value"] },
      { label: "NEW_TOKEN" },
    ]);
    expect(JSON.stringify(ctx.events)).not.toContain(SENTINEL);
  });

  it("records nothing for a delete waiting on confirmation, and a denial for a member", async () => {
    const ctx = setup();
    inUse(ctx);
    await ctx.app.request(`${BASE}/s9/delete`, post({ accountId: "acct-1" }));
    expect(ctx.events).toEqual([]);

    const member = setup({ as: "member" });
    await member.app.request(BASE, post({ name: "NEW_TOKEN", value: "v" }));
    expect(member.events.map((e) => [e.action, e.outcome])).toEqual([
      ["account.secret.create", "denied"],
    ]);
  });
});
