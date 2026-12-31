/**
 * admin/src/agent-template-credential-routes.smoke.test.ts
 * CFGUX-10.5 smoke: a `credentialRoute` template item's literal never appears
 * in a /templates API response, the templates settings page or an audit event
 * (reads show "***"), including 422 responses for rejected sources, platform
 * names and invalid routes; a rotation is audited by key name only. Wires the
 * real AgentTemplateService, real crypto and the real audit middleware over
 * an in-memory Prisma double, via app.request(). No DB, no network.
 */

import { describe, expect, it } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { registerAdminTemplatesRoutes } from "./admin-ui-templates.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const SECRET = "smoke-route-literal-7f3a";
const OTHER = "smoke-route-literal-91bc";
const now = new Date("2026-12-18T00:00:00Z");

interface ItemRow {
  id: string;
  templateId: string;
  kind: string;
  key: string;
  payload: unknown;
  managedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The AgentTemplate / AgentTemplateItem calls the service makes, in memory. */
function prismaDouble() {
  const template = {
    id: "t1",
    accountId: "acct-1",
    specialty: "specialist" as string | null,
    createdAt: now,
    updatedAt: now,
  };
  const items: ItemRow[] = [];
  const withItems = () => ({ ...template, items: [...items] });
  const prisma = {
    account: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === template.accountId ? { id: where.id } : null,
    },
    agentTemplate: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === template.id ? withItems() : null,
      findFirst: async () => withItems(),
      findUniqueOrThrow: async () => withItems(),
      findMany: async () => [withItems()],
      update: async () => withItems(),
    },
    agentTemplateItem: {
      findMany: async () => [...items],
      deleteMany: async () => {
        items.length = 0;
      },
      createMany: async ({
        data,
      }: {
        data: Array<Pick<ItemRow, "kind" | "key" | "payload" | "managedBy">>;
      }) => {
        for (const d of data) {
          items.push({
            ...d,
            id: `i${items.length + 1}`,
            templateId: template.id,
            createdAt: now,
            updatedAt: now,
          });
        }
      },
      upsert: async (args: {
        where: { templateId_kind_key: { kind: string; key: string } };
        create: { kind: string; key: string; payload: unknown };
        update: { payload: unknown };
      }) => {
        const { kind, key } = args.where.templateId_kind_key;
        const found = items.find((i) => i.kind === kind && i.key === key);
        if (found) {
          found.payload = args.update.payload;
          return found;
        }
        const row: ItemRow = {
          id: `i${items.length + 1}`,
          templateId: template.id,
          kind,
          key,
          payload: args.create.payload,
          managedBy: null,
          createdAt: now,
          updatedAt: now,
        };
        items.push(row);
        return row;
      },
    },
    // No item here shares an account secret, so nothing is ever attached.
    accountSecretAttachment: { deleteMany: async () => ({ count: 0 }) },
    $transaction: async (
      ops: Promise<unknown>[] | ((tx: unknown) => unknown),
    ) => (typeof ops === "function" ? ops(prisma) : Promise.all(ops)),
  };
  return { prisma: prisma as unknown as PrismaClient, items };
}

function setup(viewer: "admin" | "owner" | "member" = "admin") {
  const crypto = makeStrictTokenCrypto("cd".repeat(32));
  if (!crypto) throw new Error("test crypto");
  const { prisma, items } = prismaDouble();
  const registry = {
    tryGetType: (name: string) =>
      name === "specialist" ? ({ name } as never) : undefined,
  };
  const service = new AgentTemplateService(prisma, crypto, registry);
  const rows: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const recorder = new AuditRecorder({
    prisma: {
      adminAuditEvent: {
        create: (async ({ data }: { data: Record<string, unknown> }) => {
          rows.push(data);
          return data;
        }) as never,
      },
    },
    log: (line) => logs.push(line),
    logError: (line) => logs.push(line),
  });
  const api = new Hono();
  api.use("*", auditContextMiddleware({ env: {} }));
  api.use(
    "*",
    auditMiddleware({
      recorder,
      actions: AUDIT_ACTIONS,
      logError: (l) => logs.push(l),
    }),
  );
  const inner = createAgentTemplatesApp({
    templateService: service,
    callerScopeResolver: async () => ({ kind: "all" }),
    sessionSecret: "smoke-session-secret-32-chars-long",
    adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    agentTokenService: { validate: async () => null },
  });
  api.route("/", inner);
  const ui = new Hono<AdminUIEnv>();
  const requireAuth = (async (c, next) => {
    c.set("userEmail", "u@x.com");
    c.set("isAdmin", viewer === "admin");
    await next();
  }) as MiddlewareHandler<AdminUIEnv>;
  registerAdminTemplatesRoutes(ui, {
    requireAuth,
    templateService: service,
    callerScopeResolver: async () => ({
      kind: "scoped",
      accountId: viewer === "admin" ? null : "acct-1",
      agentIds: [],
    }),
    members: {
      getByEmail: async () =>
        (viewer === "admin"
          ? null
          : { role: viewer, accountId: "acct-1" }) as never,
    },
    accounts: {
      listWithCounts: async () => [{ id: "acct-1", name: "Acme" }] as never,
      getWithCounts: async (id: string) => ({ id, name: "Acme" }) as never,
    },
    accountCookieName: "admin_account",
    specialtyRegistry: {
      listTypes: () => [{ name: "specialist", displayName: "Specialist" }],
      tryGetType: (name: string) =>
        name === "specialist"
          ? ({ name, displayName: "Specialist", tools: [] } as never)
          : undefined,
    },
    html: (content, o) =>
      new Response(content, {
        status: o?.status ?? 200,
        headers: { "Content-Type": "text/html" },
      }),
  });
  return { api, ui, items, crypto, rows, logs };
}

const admin = {
  Authorization: "Bearer tok-admin",
  "Content-Type": "application/json",
};
const putItem = (body: unknown) => ({
  method: "PUT",
  headers: admin,
  body: JSON.stringify(body),
});
const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});
const ROUTE_FIELDS = {
  routeKind: "http",
  upstream: "https://api.example.com",
  methods: "GET",
  paths: "/v1/**",
  enabled: "1",
};
const ROUTE_ITEM = {
  kind: "credentialRoute",
  key: "widgets",
  payload: {
    kind: "http",
    upstream: "https://api.example.com",
    policy: { methods: ["GET"], paths: ["/v1/**"] },
    credentialValue: SECRET,
  },
};

describe("credentialRoute template literal smoke", () => {
  it("never returns the literal from the /templates API or an audit event", async () => {
    const { api, items, crypto, rows, logs } = setup();
    const put = await api.request("/templates/t1/items", putItem(ROUTE_ITEM));
    expect(put.status).toBe(200);
    const putText = await put.text();
    expect(putText).not.toContain(SECRET);
    expect(putText).toContain('"credentialValue":"***"');

    // Stored sealed, with the same crypto as secret env values.
    const stored = items[0]?.payload as { credentialValue: string };
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    expect(crypto.decrypt(stored.credentialValue)).toBe(SECRET);

    for (const path of ["/templates", "/templates/t1"]) {
      const res = await api.request(path, { headers: admin });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      expect(text).toContain('"credentialValue":"***"');
    }

    // The mask sent back keeps the stored value and is not a rotation.
    const kept = await api.request(
      "/templates/t1/items",
      putItem({
        ...ROUTE_ITEM,
        payload: { ...ROUTE_ITEM.payload, credentialValue: "***" },
      }),
    );
    expect(kept.status).toBe(200);
    expect(
      crypto.decrypt(
        (items[0]?.payload as { credentialValue: string } | undefined)
          ?.credentialValue as string,
      ),
    ).toBe(SECRET);

    // A new literal is a rotation: audited by key name, never a value.
    const rotated = await api.request(
      "/templates/t1/items",
      putItem({
        ...ROUTE_ITEM,
        payload: { ...ROUTE_ITEM.payload, credentialValue: OTHER },
      }),
    );
    expect(rotated.status).toBe(200);
    const rotatedText = await rotated.text();
    expect(rotatedText).not.toContain(SECRET);
    expect(rotatedText).not.toContain(OTHER);

    expect(rows).toHaveLength(3);
    const details = rows.map((r) => r.detail as Record<string, unknown>);
    expect(details[0]?.rotated).toBeUndefined();
    expect(details[1]?.rotated).toBeUndefined();
    expect(details[2]).toMatchObject({
      keys: ["credentialRoute"],
      ids: ["widgets"],
      rotated: ["widgets"],
    });
    const everything = JSON.stringify(rows) + logs.join("\n");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(OTHER);
  });

  it("audits a rotation through PUT /templates by key name only", async () => {
    const { api, crypto, items, rows, logs } = setup();
    const replace = (credentialValue: string) => ({
      method: "PUT",
      headers: admin,
      body: JSON.stringify({
        accountId: "acct-1",
        specialty: "specialist",
        items: [
          {
            ...ROUTE_ITEM,
            payload: { ...ROUTE_ITEM.payload, credentialValue },
          },
        ],
      }),
    });
    const first = await api.request("/templates", replace(SECRET));
    expect(first.status).toBe(200);
    const masked = await api.request("/templates", replace("***"));
    expect(masked.status).toBe(200);
    const res = await api.request("/templates", replace(OTHER));
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(OTHER);
    const stored = items[0]?.payload as { credentialValue: string } | undefined;
    expect(crypto.decrypt(stored?.credentialValue ?? "")).toBe(OTHER);

    expect(rows).toHaveLength(3);
    const details = rows.map((r) => r.detail as Record<string, unknown>);
    expect(details[0]?.rotated).toBeUndefined();
    expect(details[1]?.rotated).toBeUndefined();
    expect(details[2]).toMatchObject({
      keys: ["credentialRoute"],
      ids: ["widgets"],
      rotated: ["widgets"],
    });
    const everything = JSON.stringify(rows) + logs.join("\n");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(OTHER);
  });

  it("422s rejected sources, platform names and invalid routes without echoing the literal", async () => {
    const { api, items, rows, logs } = setup();
    const p = ROUTE_ITEM.payload;
    const bad = [
      { ...ROUTE_ITEM, payload: { ...p, credentialSource: "agent-env:KEY" } },
      {
        ...ROUTE_ITEM,
        payload: { ...p, kind: "git", credentialSource: "github-app" },
      },
      {
        ...ROUTE_ITEM,
        payload: { ...p, credentialSource: "platform:slack-bot" },
      },
      { ...ROUTE_ITEM, key: "task-store" },
      { ...ROUTE_ITEM, key: "gh" },
      { ...ROUTE_ITEM, payload: { ...p, upstream: SECRET } },
      {
        ...ROUTE_ITEM,
        payload: { ...p, policy: { methods: [SECRET], paths: ["/"] } },
      },
      {
        ...ROUTE_ITEM,
        payload: { ...p, policy: { methods: ["GET"], paths: [SECRET] } },
      },
    ];
    for (const item of bad) {
      const res = await api.request("/templates/t1/items", putItem(item));
      expect(res.status).toBe(422);
      expect(await res.text()).not.toContain(SECRET);
    }
    expect(items).toHaveLength(0);
    const everything = JSON.stringify(rows) + logs.join("\n");
    expect(everything).not.toContain(SECRET);
  });

  it("never renders the literal on the templates page", async () => {
    const { api, ui } = setup();
    const put = await api.request("/templates/t1/items", putItem(ROUTE_ITEM));
    expect(put.status).toBe(200);
    const base = "/admin/settings/templates";
    const page = await ui.request(
      `${base}?account=acct-1&specialty=specialist&section=connections`,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('data-kind="credentialRoute"');
    expect(html).not.toContain(SECRET);

    // A rejected post (a platform-generated name) is a 422 that does not
    // echo the submitted value.
    const rejected = await ui.request(
      `${base}/items`,
      form({
        accountId: "acct-1",
        specialty: "specialist",
        section: "connections",
        kind: "credentialRoute",
        key: "task-store",
        ...ROUTE_FIELDS,
        credentialValue: SECRET,
      }),
    );
    expect(rejected.status).toBe(422);
    expect(await rejected.text()).not.toContain(SECRET);
  });
});

describe("credential route editor routes per viewer (CFGUX-10.6)", () => {
  const base = "/admin/settings/templates";
  const fields = (extra: Record<string, string> = {}) => ({
    accountId: "acct-1",
    specialty: "specialist",
    section: "connections",
    kind: "credentialRoute",
    key: "widgets",
    ...ROUTE_FIELDS,
    ...extra,
  });
  const keepForm = (extra: Record<string, string>) => ({
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams([
      ...Object.entries(fields(extra)),
      ["keepCredential", "1"],
    ]).toString(),
  });

  for (const viewer of ["admin", "owner"] as const) {
    it(`${viewer}: saves, keeps and rotates a route, no credential in any HTML or JSON`, async () => {
      const { ui, api, items, crypto } = setup(viewer);
      const save = await ui.request(
        `${base}/items`,
        form(fields({ credentialValue: SECRET })),
      );
      expect(save.status).toBe(302);
      const pageUrl = save.headers.get("location") as string;
      let html = await (await ui.request(pageUrl)).text();
      expect(html).toContain('id="template-route-credential-notice"');
      expect(html).toContain("every agent in this account");
      expect(html).toContain('data-kind="credentialRoute" data-key="widgets"');
      expect(html).toContain("data-saved-credential");
      expect(html).not.toContain(SECRET);

      // Blank with the keep flag keeps the stored value.
      const keep = await ui.request(
        `${base}/items`,
        keepForm({ credentialValue: "", upstream: "https://api2.example.com" }),
      );
      expect(keep.status).toBe(302);
      const kept = items.find((i) => i.key === "widgets")?.payload as {
        credentialValue: string;
        upstream: string;
      };
      expect(kept.upstream).toStartWith("https://api2.example.com");
      expect(crypto.decrypt(kept.credentialValue)).toBe(SECRET);
      html = await (await ui.request(pageUrl)).text();
      expect(html).not.toContain(SECRET);

      // Typed text replaces it; neither value is ever rendered.
      const replace = await ui.request(
        `${base}/items`,
        keepForm({ credentialValue: OTHER }),
      );
      expect(replace.status).toBe(302);
      const replaced = items.find((i) => i.key === "widgets")?.payload as {
        credentialValue: string;
      };
      expect(crypto.decrypt(replaced.credentialValue)).toBe(OTHER);
      html = await (await ui.request(pageUrl)).text();
      expect(html).not.toContain(OTHER);
      expect(html).not.toContain(SECRET);

      // The API view of the item is masked too.
      const json = await api.request("/templates/t1", { headers: admin });
      const text = await json.text();
      expect(text).toContain('"credentialValue":"***"');
      expect(text).not.toContain(OTHER);
      expect(text).not.toContain(SECRET);
    });
  }

  it("a new route without a credential is a 422", async () => {
    const { ui } = setup("admin");
    const res = await ui.request(`${base}/items`, form(fields()));
    expect(res.status).toBe(422);
  });

  it("a plain member is refused the page and the save", async () => {
    const { ui } = setup("member");
    const page = await ui.request(`${base}?accountId=acct-1`);
    expect(page.status).toBe(403);
    expect(await page.text()).not.toContain(SECRET);
    const save = await ui.request(
      `${base}/items`,
      form(fields({ credentialValue: SECRET })),
    );
    expect(save.status).toBe(403);
    expect(await save.text()).not.toContain(SECRET);
  });
});
