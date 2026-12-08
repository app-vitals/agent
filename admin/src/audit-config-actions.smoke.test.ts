/**
 * admin/src/audit-config-actions.smoke.test.ts
 * Plugin, marketplace, tool, MCP server, OAuth, cron and template audit events
 * through the real admin API, console and template apps behind the audit
 * middleware and the real recorder over a fake table. In-process, no DB.
 * Includes the redaction test: no secret, header, URL or token reaches a row.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  AGENT_ID,
  CRON_ID,
  MOCK_CRON,
  MOCK_TOOL,
  makeMockDeps,
  makeSessionCookie,
  TOOL_ID,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { registerAdminTemplatesRoutes } from "./admin-ui-templates.ts";
import { type AdminDeps, createAdminApp } from "./agents-api.ts";
import type { TemplateView } from "./agent-templates.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { parseCronRunNowConfig } from "./cron-run-now-config.ts";

type Row = Record<string, unknown>;
const detailOf = (row: Row | undefined): Row => (row?.detail ?? {}) as Row;

const SECRETS = [
  "sk-live-supersecret",
  "client-secret-xyz",
  "hdr-token-abc123",
  "pasted-token-do-not-record",
  "https://user:pw@evil.example/repo.git",
  "https://mcp.example.test/sse?key=urlkey",
  "do the secret thing prompt",
];

const d = new Date("2024-01-01");
const baseAgent = {
  id: AGENT_ID,
  name: "Test Agent",
  slackId: null,
  selfHosted: false,
  specialty: "coding",
  createdAt: d,
  updatedAt: d,
  repos: [],
  reviewAuthorAllowlist: ["alice"],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  missingRequiredEnv: [],
  autoPostReviews: false,
  minConfidence: 50,
};

const mcpRow = {
  id: "srv-1",
  agentId: AGENT_ID,
  name: "docs-server",
  transport: "http",
  command: null,
  args: [],
  url: "https://mcp.example.test/sse?key=urlkey",
  toolAllowlist: [],
  enabled: true,
  credentialKeys: ["TOKEN"],
  authorizedBy: null,
  identityLabel: null,
  createdAt: d,
  updatedAt: d,
};

const templateView: TemplateView = {
  id: "tpl-1",
  accountId: null,
  specialty: "specialist",
  createdAt: d,
  updatedAt: d,
  items: [],
};

function makeRoot() {
  const rows: Row[] = [];
  const recorder = new AuditRecorder({
    prisma: {
      adminAuditEvent: {
        create: (async ({ data }: { data: Row }) => {
          rows.push(data);
          return data;
        }) as never,
      },
    },
    log: () => {},
    logError: () => {},
  });
  const root = new Hono();
  root.use("*", auditContextMiddleware({ env: {} }));
  root.use(
    "*",
    auditMiddleware({
      recorder,
      actions: AUDIT_ACTIONS,
      resolveAgentAccountId: async () => "acct-1",
    }),
  );

  const plugin = {
    id: "plg-1",
    agentId: AGENT_ID,
    source: "custom",
    name: "my-plugin@org/market",
    version: "1.0.0",
    enabled: true,
    createdAt: d,
    updatedAt: d,
  };
  const marketplace = {
    id: "mkt-1",
    agentId: AGENT_ID,
    name: "org-market",
    source: "https://user:pw@evil.example/repo.git",
    ref: null,
    pinnedSha: null,
    createdAt: d,
    updatedAt: d,
  };
  const noopSvc = new Proxy(
    {},
    { get: (_t, p) => (p === "then" ? undefined : async () => {}) },
  );
  root.route(
    "/",
    createAdminApp({
      agentService: {
        exists: async () => true,
        getDetail: async () => baseAgent,
        updateSelfHosted: async (_id: string, input: Row) => ({
          ...baseAgent,
          ...input,
        }),
        setBakedMarketplaces: async (_id: string, names: string[]) => names,
      },
      agentMemberService: {
        listByEmail: async () => [],
        listByAgentId: async () => [],
      },
      agentEnvService: noopSvc,
      agentToolService: {
        list: async () => [MOCK_TOOL],
        add: async () => MOCK_TOOL,
        toggle: async (_a: string, _t: string, enabled: boolean) => ({
          ...MOCK_TOOL,
          enabled,
        }),
        remove: async () => {},
      },
      agentPluginService: {
        list: async () => [plugin],
        add: async () => plugin,
        removeByName: async () => {},
      },
      agentMarketplaceService: {
        list: async () => [marketplace],
        upsert: async () => marketplace,
        remove: async () => {},
      },
      agentCronJobService: {
        get: async () => MOCK_CRON,
        create: async () => MOCK_CRON,
        update: async () => ({ ...MOCK_CRON, schedule: "*/5 * * * *" }),
        setEnabled: async (_a: string, _c: string, enabled: boolean) => ({
          ...MOCK_CRON,
          enabled,
        }),
        delete: async () => {},
        reconcileSystemCrons: async () => ({
          created: 0,
          updated: 0,
          deleted: 0,
        }),
      },
      agentMcpServerService: {
        list: async () => [mcpRow],
        create: async () => mcpRow,
        update: async (
          _a: string,
          _s: string,
          input: { enabled?: boolean },
        ) => ({
          ...mcpRow,
          enabled: input.enabled ?? mcpRow.enabled,
        }),
        delete: async () => true,
      },
      mcpOAuthConnectService: {
        probe: async () => ({ authType: "none" }),
        start: async () => ({
          authorizationUrl: "https://auth.example.test/authorize?state=st",
          expiresAt: new Date(),
        }),
        disconnect: async () => ({
          disconnected: true,
          revoked: true,
          revokeError: null,
        }),
      },
      cronRunNow: {
        config: parseCronRunNowConfig({
          SHIPWRIGHT_CRON_RUN_NOW_ENABLED: "enabled",
        }),
        store: {
          findCron: async (agentId: string, cronId: string) => ({
            id: cronId,
            agentId,
            lockdownDisabledAt: null,
          }),
          recordRequest: async (input: Row) => ({
            id: "req-1",
            status: "requested",
            honouredRunId: null,
            ...input,
          }),
        },
        clock: { now: () => new Date("2026-10-26T12:00:00.000Z") },
      },
      sessionSecret: "s".repeat(32),
      adminApiKeys: parseAdminApiKeys(
        `root:tok-admin:*,own:tok-own:${AGENT_ID}`,
      ),
    } as unknown as AdminDeps),
  );

  // Templates API.
  root.route(
    "/",
    createAgentTemplatesApp({
      templateService: {
        list: async () => [templateView],
        get: async () => templateView,
        replace: async () => ({ template: templateView, created: true }),
        putItem: async () => templateView,
        deleteItem: async () => {},
        delete: async () => {},
      },
      callerScopeResolver: async () => ({ kind: "all" }),
      sessionSecret: "s".repeat(32),
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
      agentTokenService: { validate: async () => null },
    } as never),
  );

  // Console.
  const ui = makeMockDeps();
  const uiCalls: string[] = [];
  root.route(
    "/",
    createAdminUIApp({
      ...ui,
      agentService: {
        ...ui.agentService,
        getDetail: async () => baseAgent,
        updateFields: async (_id: string, input: Row) => ({
          ...baseAgent,
          ...input,
        }),
      },
      agentToolService: {
        list: async () => [MOCK_TOOL],
        add: async () => MOCK_TOOL,
        toggle: async () => MOCK_TOOL,
        remove: async () => {},
      },
      agentPluginService: {
        list: async () => [plugin],
        add: async () => plugin,
        remove: async () => {},
      },
      agentMarketplaceService: {
        list: async () => [marketplace],
        upsert: async () => marketplace,
        remove: async () => {},
      },
      agentMcpServerService: {
        list: async () => [mcpRow],
        create: async () => mcpRow,
        update: async () => mcpRow,
        delete: async () => true,
      },
      mcpOAuthConnectService: {
        redirectUri: () => "https://admin.example.test/cb",
        probe: async () => {
          uiCalls.push("probe");
          return { authType: "oauth", issuer: null };
        },
        start: async () => ({
          authorizationUrl: "https://auth.example.test/authorize?state=st",
          expiresAt: new Date(),
        }),
        callback: async () => ({}),
        disconnect: async () => ({
          disconnected: true,
          revoked: true,
          revokeError: null,
        }),
      },
    } as never),
  );

  // Template console routes.
  const tplApp = new Hono();
  registerAdminTemplatesRoutes(
    tplApp as never,
    {
      requireAuth: (async (
        c: { set: (k: string, v: unknown) => void },
        next: () => Promise<void>,
      ) => {
        c.set("userEmail", "u@x.com");
        c.set("isAdmin", true);
        await next();
      }) as never,
      templateService: {
        list: async () => [templateView],
        replace: async () => ({ template: templateView, created: true }),
        putItem: async () => templateView,
        deleteItem: async () => {},
        delete: async () => {},
      } as never,
      callerScopeResolver: async () => ({ kind: "all" }),
      members: { getByEmail: async () => null },
      accounts: {
        listWithCounts: async () => [],
        getWithCounts: async () => null,
      },
      specialtyRegistry: {
        listTypes: () => [{ name: "specialist", displayName: "Specialist" }],
      },
      html: (content: string) => new Response(content),
    } as never,
  );
  root.route("/", tplApp);
  return { root, rows };
}

let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

const api = (
  root: Hono,
  method: string,
  path: string,
  body?: unknown,
  token = "tok-admin",
) =>
  root.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const form = (root: Hono, path: string, fields: Record<string, string> = {}) =>
  root.request(path, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Sec-Fetch-Mode": "navigate",
      Cookie: `admin_session=${cookie}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields).toString(),
  });

const A = `/agents/${AGENT_ID}`;
const U = `/admin/agents/${AGENT_ID}`;

describe("config audit: plugins and marketplaces (API)", () => {
  it("plugin add, update and remove record the plugin name", async () => {
    const { root, rows } = makeRoot();
    expect(
      (
        await api(root, "POST", `${A}/plugins`, {
          name: "my-plugin@org/market",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(
          root,
          "PATCH",
          `${A}/plugins?name=${encodeURIComponent("my-plugin@org/market")}`,
          { version: "2.0.0" },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          root,
          "DELETE",
          `${A}/plugins?name=${encodeURIComponent("my-plugin@org/market")}`,
        )
      ).status,
    ).toBe(204);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.plugin.add",
      "agent.plugin.update",
      "agent.plugin.remove",
    ]);
    expect(rows[0]).toMatchObject({
      actorName: "root",
      agentId: AGENT_ID,
      accountId: "acct-1",
      targetId: "plg-1",
      outcome: "success",
    });
    for (const r of rows) {
      expect(detailOf(r).ids).toEqual(["my-plugin@org/market"]);
    }
  });

  it("marketplace upsert and remove record the name, never the source", async () => {
    const { root, rows } = makeRoot();
    await api(root, "POST", `${A}/marketplaces`, {
      name: "org-market",
      source: "https://user:pw@evil.example/repo.git",
    });
    await api(root, "DELETE", `${A}/marketplaces/mkt-1`);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.marketplace.upsert",
      "agent.marketplace.remove",
    ]);
    expect(rows[0]).toMatchObject({ targetId: "mkt-1" });
    expect(detailOf(rows[0]).ids).toEqual(["org-market"]);
    expect(rows[1]).toMatchObject({ targetId: "mkt-1" });
    expect(detailOf(rows[1]).ids).toEqual(["org-market"]);
    expect(JSON.stringify(rows)).not.toContain("evil.example");
  });

  it("baked marketplace report records the names", async () => {
    const { root, rows } = makeRoot();
    const res = await api(
      root,
      "PUT",
      `${A}/baked-marketplaces`,
      { names: ["shipwright", "extras"] },
      "tok-own",
    );
    expect(res.status).toBe(200);
    expect(rows[0]).toMatchObject({
      action: "agent.marketplace.baked-report",
      agentId: AGENT_ID,
    });
    expect(detailOf(rows[0]).ids).toEqual(["shipwright", "extras"]);
  });
});

describe("config audit: tools (API)", () => {
  it("add, toggle and remove record the pattern and enabled before/after", async () => {
    const { root, rows } = makeRoot();
    await api(root, "POST", `${A}/tools`, { pattern: "Bash(git:*)" });
    await api(root, "PATCH", `${A}/tools/${TOOL_ID}`, { enabled: false });
    await api(root, "DELETE", `${A}/tools/${TOOL_ID}`);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.tool.add",
      "agent.tool.toggle",
      "agent.tool.remove",
    ]);
    expect(rows[0]).toMatchObject({ targetId: TOOL_ID });
    expect(detailOf(rows[0]).label).toBe("Bash(git:*)");
    expect(rows[1]).toMatchObject({ targetId: TOOL_ID });
    expect(detailOf(rows[1]).changes).toEqual({
      enabled: { before: true, after: false },
    });
    expect(detailOf(rows[2]).label).toBe("Bash(git:*)");
  });
});

describe("config audit: crons (API)", () => {
  it("create, update, delete, reconcile and run-now are audited", async () => {
    const { root, rows } = makeRoot();
    await api(root, "POST", `${A}/crons`, {
      schedule: "0 * * * *",
      prompt: "do the secret thing prompt",
    });
    await api(root, "PATCH", `${A}/crons/${CRON_ID}`, {
      schedule: "*/5 * * * *",
      prompt: "do the secret thing prompt",
    });
    await api(root, "PATCH", `${A}/crons/${CRON_ID}`, { enabled: false });
    await api(root, "DELETE", `${A}/crons/${CRON_ID}`);
    await api(root, "POST", `${A}/crons/reconcile`);
    expect(
      (await api(root, "POST", `${A}/crons/${CRON_ID}/run-now`)).status,
    ).toBe(202);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.cron.create",
      "agent.cron.update",
      "agent.cron.update",
      "agent.cron.delete",
      "agent.cron.reconcile",
      "agent.cron.run-now",
    ]);
    expect(rows[0]).toMatchObject({ targetId: CRON_ID, agentId: AGENT_ID });
    expect(detailOf(rows[0]).keys).toEqual(["schedule", "prompt"]);
    expect(detailOf(rows[1]).changes).toEqual({
      schedule: { before: "0 * * * *", after: "*/5 * * * *" },
    });
    expect(detailOf(rows[2]).changes).toEqual({
      enabled: { before: true, after: false },
    });
    expect(rows[5]).toMatchObject({ targetId: CRON_ID });
    expect(JSON.stringify(rows)).not.toContain("secret thing");
  });
});

describe("config audit: MCP servers and OAuth (API)", () => {
  it("create, update, delete and OAuth actions record names and field names only", async () => {
    const { root, rows } = makeRoot();
    await api(root, "POST", `${A}/mcp-servers`, {
      name: "docs-server",
      transport: "http",
      url: "https://mcp.example.test/sse?key=urlkey",
      credentials: { TOKEN: "hdr-token-abc123" },
    });
    await api(root, "PATCH", `${A}/mcp-servers/srv-1`, { enabled: false });
    await api(root, "POST", `${A}/mcp-oauth/probe`, {
      url: "https://mcp.example.test/sse?key=urlkey",
    });
    await api(root, "POST", `${A}/mcp-servers/srv-1/oauth/start`, {
      clientId: "client-1",
      clientSecret: "client-secret-xyz",
    });
    await api(root, "DELETE", `${A}/mcp-servers/srv-1/oauth`);
    await api(root, "DELETE", `${A}/mcp-servers/srv-1`);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.mcp-server.add",
      "agent.mcp-server.update",
      "agent.mcp-oauth.probe",
      "agent.mcp-oauth.start",
      "agent.mcp-oauth.disconnect",
      "agent.mcp-server.delete",
    ]);
    expect(rows[0]).toMatchObject({ targetId: "srv-1", agentId: AGENT_ID });
    expect(detailOf(rows[0]).label).toBe("docs-server");
    expect(detailOf(rows[0]).keys).toContain("credentials");
    expect(detailOf(rows[1]).changes).toBeUndefined();
    expect(detailOf(rows[1]).changed).toEqual({ enabled: false });
    expect(detailOf(rows[3]).keys).toEqual(["clientId", "clientSecret"]);
    expect(rows[4]).toMatchObject({ targetId: "srv-1" });
    expect(detailOf(rows[5]).label).toBe("docs-server");
  });

  it("no secret value, header, URL or token appears in any row or log", async () => {
    const lines: string[] = [];
    const orig = [console.log, console.error, console.warn, console.info];
    for (const m of ["log", "error", "warn", "info"] as const) {
      console[m] = (...a: unknown[]) => {
        lines.push(a.map(String).join(" "));
      };
    }
    try {
      const { root, rows } = makeRoot();
      await api(root, "POST", `${A}/mcp-servers`, {
        name: "docs-server",
        transport: "http",
        url: "https://mcp.example.test/sse?key=urlkey",
        credentials: {
          TOKEN: "hdr-token-abc123",
          Authorization: "Bearer sk-live-supersecret",
        },
      });
      await api(root, "POST", `${A}/mcp-oauth/probe`, {
        url: "https://mcp.example.test/sse?key=urlkey",
      });
      await api(root, "POST", `${A}/mcp-servers/srv-1/oauth/start`, {
        clientId: "client-1",
        clientSecret: "client-secret-xyz",
      });
      await form(root, `${U}/mcp-servers`, {
        transport: "http",
        name: "docs-server",
        url: "https://mcp.example.test/sse?key=urlkey",
        headerName: "Authorization",
        headerToken: "pasted-token-do-not-record",
      });
      await form(root, `${U}/mcp-servers/probe`, {
        name: "docs-server",
        url: "https://mcp.example.test/sse?key=urlkey",
      });
      await form(root, `${U}/mcp-servers/srv-1/oauth/start`, {
        clientId: "client-1",
        clientSecret: "client-secret-xyz",
      });
      await form(root, `${U}/mcp-servers/srv-1/oauth/disconnect`);
      expect(rows.length).toBeGreaterThanOrEqual(7);
      const blob = JSON.stringify(rows) + lines.join("\n");
      for (const secret of SECRETS) expect(blob).not.toContain(secret);
      expect(blob).not.toContain("urlkey");
      expect(blob).not.toContain("auth.example.test");
    } finally {
      [console.log, console.error, console.warn, console.info] = orig;
    }
  });
});

describe("config audit: console", () => {
  it("tool add, toggle and delete are audited", async () => {
    const { root, rows } = makeRoot();
    await form(root, `${U}/tools`, { pattern: "Bash(git:*)" });
    await form(root, `${U}/tools/${TOOL_ID}/toggle`, { enabled: "false" });
    await form(root, `${U}/tools/${TOOL_ID}/delete`);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.tool.add",
      "agent.tool.toggle",
      "agent.tool.remove",
    ]);
    expect(rows[0]).toMatchObject({ actorKind: "session", agentId: AGENT_ID });
    expect(detailOf(rows[1]).changes).toEqual({
      enabled: { before: true, after: false },
    });
    expect(detailOf(rows[2]).label).toBe("Bash(git:*)");
  });

  it("plugin and marketplace add and remove are audited", async () => {
    const { root, rows } = makeRoot();
    await form(root, `${U}/plugins`, { spec: "my-plugin@org/market" });
    await form(root, `${U}/plugins/delete`, { pluginId: "plg-1" });
    await form(root, `${U}/marketplaces`, {
      name: "org-market",
      source: "https://user:pw@evil.example/repo.git",
    });
    await form(root, `${U}/marketplaces/delete`, { marketplaceId: "mkt-1" });
    expect(rows.map((r) => r.action)).toEqual([
      "agent.plugin.add",
      "agent.plugin.remove",
      "agent.marketplace.upsert",
      "agent.marketplace.remove",
    ]);
    expect(detailOf(rows[0]).ids).toEqual(["my-plugin@org/market"]);
    expect(rows[1]).toMatchObject({ targetId: "plg-1" });
    expect(detailOf(rows[1]).ids).toEqual(["my-plugin@org/market"]);
    expect(detailOf(rows[2]).ids).toEqual(["org-market"]);
    expect(rows[3]).toMatchObject({ targetId: "mkt-1" });
    expect(detailOf(rows[3]).ids).toEqual(["org-market"]);
    expect(JSON.stringify(rows)).not.toContain("evil.example");
  });

  it("cron create, toggle, update and delete are audited", async () => {
    const { root, rows } = makeRoot();
    await form(root, `${U}/crons`, {
      schedule: "0 * * * *",
      prompt: "do the secret thing prompt",
      enabled: "on",
    });
    await form(root, `${U}/crons/${CRON_ID}/toggle`, { enabled: "false" });
    await form(root, `${U}/crons/${CRON_ID}/update`, {
      schedule: "*/5 * * * *",
      prompt: "do the secret thing prompt",
    });
    await form(root, `${U}/crons/${CRON_ID}/delete`);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.cron.create",
      "agent.cron.toggle",
      "agent.cron.update",
      "agent.cron.delete",
    ]);
    expect(rows[0]).toMatchObject({ targetId: CRON_ID });
    expect(detailOf(rows[1]).changes).toEqual({
      enabled: { before: true, after: false },
    });
    expect(detailOf(rows[2]).changes).toEqual({
      schedule: { before: "0 * * * *", after: "*/5 * * * *" },
    });
    expect(JSON.stringify(rows)).not.toContain("secret thing");
  });

  it("MCP server add, update, toggle and delete are audited", async () => {
    const { root, rows } = makeRoot();
    await form(root, `${U}/mcp-servers`, {
      transport: "http",
      name: "docs-server",
      url: "https://mcp.example.test/sse?key=urlkey",
    });
    await form(root, `${U}/mcp-servers/srv-1/update`, {
      url: "https://mcp.example.test/sse?key=urlkey",
      credentials: "TOKEN=hdr-token-abc123",
    });
    await form(root, `${U}/mcp-servers/srv-1/toggle`, { enabled: "false" });
    await form(root, `${U}/mcp-servers/srv-1/delete`);
    expect(rows.map((r) => r.action)).toEqual([
      "agent.mcp-server.add",
      "agent.mcp-server.update",
      "agent.mcp-server.toggle",
      "agent.mcp-server.delete",
    ]);
    expect(rows[0]).toMatchObject({ targetId: "srv-1" });
    expect(detailOf(rows[1]).keys).toContain("credentials");
    expect(detailOf(rows[2]).changes).toEqual({
      enabled: { before: true, after: false },
    });
  });
});

describe("config audit: review policy and reviewer lists", () => {
  it("records changed field names, before/after for scalars, counts for lists", async () => {
    const { root, rows } = makeRoot();
    await api(root, "PATCH", `${A}`, {
      selfHosted: false,
      reviewAuthorAllowlist: ["bob"],
    });
    expect(detailOf(rows[0]).keys).toEqual([
      "selfHosted",
      "reviewAuthorAllowlist",
    ]);
    await form(root, `${U}/settings`, {
      autoPostReviews: "true",
      minConfidence: "70",
    });
    expect(detailOf(rows[1]).keys).toEqual([
      "autoPostReviews",
      "minConfidence",
    ]);
    expect(detailOf(rows[1]).changes).toEqual({
      autoPostReviews: { before: false, after: true },
      minConfidence: { before: 50, after: 70 },
    });
    // A reviewer list change names the field and never the login.
    await form(root, `${U}/review-author-allowlist/add`, { login: "bob" });
    expect(detailOf(rows[2]).keys).toEqual(["reviewAuthorAllowlist"]);
    expect(JSON.stringify(rows[2]?.detail)).not.toContain("bob");
  });
});

describe("config audit: templates", () => {
  it("API upsert, delete and item put/delete record ids and kinds", async () => {
    const { root, rows } = makeRoot();
    await api(root, "PUT", "/templates", {
      specialty: "specialist",
      items: [{ kind: "tool", key: "Read", payload: { enabled: true } }],
    });
    await api(root, "PUT", "/templates/tpl-1/items", {
      kind: "tool",
      key: "Write",
      payload: { enabled: true },
    });
    await api(root, "DELETE", "/templates/tpl-1/items?kind=tool&key=Write");
    await api(root, "DELETE", "/templates/tpl-1");
    expect(rows.map((r) => r.action)).toEqual([
      "template.upsert",
      "template.item.put",
      "template.item.delete",
      "template.delete",
    ]);
    expect(rows[0]).toMatchObject({ targetId: "tpl-1" });
    expect(detailOf(rows[0])).toMatchObject({
      keys: ["tool"],
      ids: ["Read"],
      changed: { specialty: "specialist" },
    });
    expect(rows[1]).toMatchObject({ targetId: "tpl-1" });
    expect(detailOf(rows[1])).toMatchObject({ keys: ["tool"], ids: ["Write"] });
    expect(rows[3]).toMatchObject({ targetId: "tpl-1" });
  });

  it("console item save, item delete and template delete are audited", async () => {
    const { root, rows } = makeRoot();
    await form(root, "/admin/settings/templates/items", {
      accountId: "",
      specialty: "specialist",
      kind: "env",
      key: "API_KEY",
      value: "sk-live-supersecret",
      secret: "1",
    });
    await form(root, "/admin/settings/templates/items/delete", {
      accountId: "",
      specialty: "specialist",
      kind: "env",
      key: "API_KEY",
    });
    await form(root, "/admin/settings/templates/delete", {
      accountId: "",
      specialty: "specialist",
    });
    expect(rows.map((r) => r.action)).toEqual([
      "template.item.put",
      "template.item.delete",
      "template.delete",
    ]);
    expect(detailOf(rows[0])).toMatchObject({
      keys: ["env"],
      ids: ["API_KEY"],
    });
    expect(JSON.stringify(rows)).not.toContain("sk-live-supersecret");
  });
});
