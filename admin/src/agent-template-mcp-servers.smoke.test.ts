/**
 * admin/src/agent-template-mcp-servers.smoke.test.ts
 * CFGUX-10.3 smoke: an `mcpServer` template item's header credential value
 * never appears in a /templates API response or the templates settings page
 * (reads show "***"), including 422 responses. Wires the real
 * AgentTemplateService and real crypto over an in-memory Prisma double, via
 * app.request(). No DB, no network.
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
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const SECRET = "smoke-header-value-7f3a";
const OTHER = "smoke-other-value-91bc";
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
    agentTemplate: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === template.id ? withItems() : null,
      findMany: async () => [withItems()],
      update: async () => withItems(),
    },
    agentTemplateItem: {
      findMany: async () => [...items],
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

type Viewer = "admin" | "owner" | "member";

function setup(viewer: Viewer = "admin") {
  const crypto = makeStrictTokenCrypto("cd".repeat(32));
  if (!crypto) throw new Error("test crypto");
  const { prisma, items } = prismaDouble();
  const registry = {
    tryGetType: (name: string) =>
      name === "specialist" ? ({ name } as never) : undefined,
  };
  const service = new AgentTemplateService(prisma, crypto, registry);
  const api = createAgentTemplatesApp({
    templateService: service,
    callerScopeResolver: async () => ({ kind: "all" }),
    sessionSecret: "smoke-session-secret-32-chars-long",
    adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    agentTokenService: { validate: async () => null },
  });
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
  return { api, ui, items, crypto };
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
const HEADER_ITEM = {
  kind: "mcpServer",
  key: "docs",
  payload: {
    transport: "http",
    url: "https://mcp.example.com/mcp",
    authType: "header",
    credentials: { Authorization: SECRET },
  },
};

describe("mcpServer template credentials smoke", () => {
  it("never returns a header credential value from the /templates API", async () => {
    const { api, items, crypto } = setup();
    const put = await api.request("/templates/t1/items", putItem(HEADER_ITEM));
    expect(put.status).toBe(200);
    const putText = await put.text();
    expect(putText).not.toContain(SECRET);
    expect(putText).toContain('"Authorization":"***"');

    // Stored sealed, with the same crypto as secret env values.
    const stored = items[0]?.payload as { credentials: Record<string, string> };
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    expect(crypto.decrypt(stored.credentials.Authorization as string)).toBe(
      SECRET,
    );

    for (const path of ["/templates", "/templates/t1"]) {
      const res = await api.request(path, { headers: admin });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      expect(text).toContain('"Authorization":"***"');
    }

    // The mask sent back keeps the stored value; a new name is sealed too.
    const again = await api.request(
      "/templates/t1/items",
      putItem({
        ...HEADER_ITEM,
        payload: {
          ...HEADER_ITEM.payload,
          credentials: { Authorization: "***", "X-Other": OTHER },
        },
      }),
    );
    expect(again.status).toBe(200);
    const againText = await again.text();
    expect(againText).not.toContain(SECRET);
    expect(againText).not.toContain(OTHER);
    const kept = items[0]?.payload as { credentials: Record<string, string> };
    expect(crypto.decrypt(kept.credentials.Authorization as string)).toBe(
      SECRET,
    );
  });

  it("422s invalid items without echoing a credential value", async () => {
    const { api } = setup();
    const bad = [
      // builtin not named slack
      {
        kind: "mcpServer",
        key: "chat",
        payload: { transport: "builtin" },
      },
      // builtin with credentials
      {
        kind: "mcpServer",
        key: "slack",
        payload: { transport: "builtin", credentials: { Token: SECRET } },
      },
      // credentials on a non-header server
      {
        kind: "mcpServer",
        key: "docs",
        payload: {
          transport: "http",
          url: "https://mcp.example.com/mcp",
          authType: "oauth",
          credentials: { Authorization: SECRET },
        },
      },
    ];
    for (const item of bad) {
      const res = await api.request("/templates/t1/items", putItem(item));
      expect(res.status).toBe(422);
      expect(await res.text()).not.toContain(SECRET);
    }
    // An unknown transport fails the request schema before the service.
    const res = await api.request(
      "/templates/t1/items",
      putItem({
        kind: "mcpServer",
        key: "docs",
        payload: { transport: "sse", credentials: { Authorization: SECRET } },
      }),
    );
    expect([400, 422]).toContain(res.status);
    expect(await res.text()).not.toContain(SECRET);
  });

  it("never renders a header credential value on the templates page", async () => {
    const { ui } = setup();
    const base = "/admin/settings/templates";
    const res = await ui.request(
      `${base}/items`,
      form({
        accountId: "acct-1",
        specialty: "specialist",
        section: "connections",
        kind: "mcpServer",
        key: "docs",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        authType: "header",
        credentials: `Authorization=${SECRET}`,
        enabled: "1",
      }),
    );
    expect(res.status).toBe(302);
    const page = await ui.request(res.headers.get("location") as string);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("docs");
    expect(html).toContain("<code>Authorization</code>");
    expect(html).not.toContain(SECRET);

    // A rejected post does not echo the submitted value either.
    const rejected = await ui.request(
      `${base}/items`,
      form({
        accountId: "acct-1",
        specialty: "specialist",
        section: "connections",
        kind: "mcpServer",
        key: "chat",
        transport: "builtin",
        credentials: `Token=${SECRET}`,
      }),
    );
    expect(rejected.status).toBe(422);
    expect(await rejected.text()).not.toContain(SECRET);
  });
});

describe("MCP editor routes per viewer (CFGUX-10.4)", () => {
  const base = "/admin/settings/templates";
  const httpFields = {
    accountId: "acct-1",
    specialty: "specialist",
    section: "connections",
    kind: "mcpServer",
    key: "docs",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    authType: "header",
    enabled: "1",
  };
  const slackFields = (extra: Record<string, string> = {}) => ({
    accountId: "acct-1",
    specialty: "specialist",
    section: "connections",
    kind: "mcpServer",
    key: "slack",
    transport: "builtin",
    toolAllowlist: "post_message",
    allowChannels: "C012ABC",
    denyChannels: "",
    rateLimitPerMin: "",
    enabled: "1",
    ...extra,
  });

  for (const viewer of ["admin", "owner"] as const) {
    it(`${viewer}: saves a header server and the Slack entry, no credential in any HTML`, async () => {
      const { ui, items, crypto } = setup(viewer);
      const save = await ui.request(
        `${base}/items`,
        form({ ...httpFields, credentials: `Authorization=${SECRET}` }),
      );
      expect(save.status).toBe(302);
      const slack = await ui.request(`${base}/items`, form(slackFields()));
      expect(slack.status).toBe(302);

      const pageUrl = save.headers.get("location") as string;
      let html = await (await ui.request(pageUrl)).text();
      expect(html).toContain('id="template-mcp-credential-notice"');
      expect(html).toContain("<code>Authorization</code>");
      expect(html).toContain('data-kind="mcpServer" data-key="slack"');
      expect(html).not.toContain("Add Slack entry");
      expect(html).toContain("C012ABC");
      expect(html).not.toContain(SECRET);
      expect(html).not.toContain("Authorization=");

      // Saving with the credential field blank keeps the stored value.
      const keep = await ui.request(
        `${base}/items`,
        new Request("http://x", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams([
            ...Object.entries({ ...httpFields, credentials: "" }),
            ["keepCredential", "Authorization"],
          ]).toString(),
        }),
      );
      expect(keep.status).toBe(302);
      const docs = items.find((i) => i.key === "docs")?.payload as {
        credentials: Record<string, string>;
      };
      expect(crypto.decrypt(docs.credentials.Authorization as string)).toBe(
        SECRET,
      );
      html = await (await ui.request(pageUrl)).text();
      expect(html).not.toContain(SECRET);

      // Replacing stores the new value; neither value is ever rendered.
      const replace = await ui.request(
        `${base}/items`,
        form({ ...httpFields, credentials: `Authorization=${OTHER}` }),
      );
      expect(replace.status).toBe(302);
      const replaced = items.find((i) => i.key === "docs")?.payload as {
        credentials: Record<string, string>;
      };
      expect(crypto.decrypt(replaced.credentials.Authorization as string)).toBe(
        OTHER,
      );
      html = await (await ui.request(pageUrl)).text();
      expect(html).not.toContain(OTHER);
      expect(html).not.toContain(SECRET);
    });
  }

  it("a plain member is refused the page and the saves", async () => {
    const { ui } = setup("member");
    const page = await ui.request(`${base}?accountId=acct-1`);
    expect(page.status).toBe(403);
    expect(await page.text()).not.toContain(SECRET);
    const save = await ui.request(
      `${base}/items`,
      form({ ...httpFields, credentials: `Authorization=${SECRET}` }),
    );
    expect(save.status).toBe(403);
    expect(await save.text()).not.toContain(SECRET);
  });

  it("an invalid Slack entry is a 422 and echoes no credential", async () => {
    const { ui } = setup("admin");
    const res = await ui.request(
      `${base}/items`,
      form(
        slackFields({ allowChannels: "not-a-channel", credentials: SECRET }),
      ),
    );
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain(SECRET);
  });
});
