/**
 * admin/src/admin-ui-secret-sentinel.smoke.test.ts
 * CFGUX-12.3: the template editor page and the agent page carry no planted
 * credential value (an MCP header credential and a credential route literal,
 * raw or encoded), through createAdminUIApp / registerAdminTemplatesRoutes via
 * app.request() over in-memory doubles. The template double hands the page
 * unmasked payloads so a page-render leak fails the sweep. No DB.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { type AdminUIEnv, createAdminUIApp } from "./admin-ui.ts";
import { AGENT_SECTIONS } from "./admin-ui-pages.ts";
import { registerAdminTemplatesRoutes } from "./admin-ui-templates.ts";
import type { AgentCredentialRouteView } from "./agent-credential-routes.ts";
import type { AgentMcpServerView } from "./agent-mcp-server-contract.ts";
import type { AgentTemplateService, TemplateView } from "./agent-templates.ts";
import {
  makeSentinel,
  SentinelCollector,
} from "./test-support/secret-sentinel.ts";

const MCP = makeSentinel("mcp-header");
const ROUTE = makeSentinel("route-literal");
const now = new Date("2026-11-14T00:00:00Z");

// Unmasked on purpose: the page must render credential names only, never a
// value, even when handed one.
const template: TemplateView = {
  id: "t1",
  accountId: "acct-1",
  specialty: "specialist",
  createdAt: now,
  updatedAt: now,
  items: [
    {
      kind: "mcpServer",
      key: "docs",
      payload: {
        transport: "http",
        url: "https://mcp.example.com/docs",
        authType: "header",
        credentials: { Authorization: MCP },
        enabled: true,
      },
      updatedAt: now,
    },
    {
      kind: "credentialRoute",
      key: "widgets",
      payload: {
        kind: "http",
        upstream: "https://api.example.com",
        policy: { methods: ["GET"], paths: ["/v1/**"] },
        enabled: true,
        credentialValue: ROUTE,
      },
      updatedAt: now,
    },
  ],
};

const routeView = (over: Partial<AgentCredentialRouteView>) =>
  ({
    id: "r-1",
    agentId: AGENT_ID,
    name: "widgets",
    kind: "http",
    upstream: "https://api.example.com",
    credentialSource: "literal",
    hasLiteral: true,
    policy: { methods: ["GET"], paths: ["/v1/**"] },
    enabled: true,
    source: "template",
    createdAt: now,
    updatedAt: now,
    ...over,
  }) as AgentCredentialRouteView;

const mcpView = {
  id: "srv-1",
  agentId: AGENT_ID,
  name: "docs",
  transport: "http",
  command: null,
  args: [],
  url: "https://mcp.example.com/docs",
  toolAllowlist: [],
  enabled: true,
  credentialKeys: ["Authorization"],
  authorizedBy: null,
  identityLabel: null,
  source: "template",
  createdAt: now,
  updatedAt: now,
} as unknown as AgentMcpServerView;

let cookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
});

describe("secret sentinel on template and agent pages (smoke)", () => {
  it("renders no planted credential on the template editor or the agent page", async () => {
    const out = new SentinelCollector();

    const editor = new Hono<AdminUIEnv>();
    registerAdminTemplatesRoutes(editor, {
      requireAuth: async (c, next) => {
        c.set("userEmail", "admin@example.com");
        c.set("isAdmin", true);
        await next();
      },
      templateService: {
        list: async () => [template],
      } as unknown as AgentTemplateService,
      callerScopeResolver: async () => ({ kind: "all" }),
      specialtyRegistry: {
        listTypes: () => [{ name: "specialist", displayName: "Specialist" }],
        tryGetType: () => undefined,
      },
      html: (content, o) => new Response(content, { status: o?.status ?? 200 }),
    });
    // Every tab, so a credential cannot hide on one this test skips.
    let tplHtml = "";
    for (const section of AGENT_SECTIONS) {
      const tpl = await editor.request(
        `/admin/settings/templates?accountId=acct-1&section=${section}`,
      );
      const text = await tpl.text();
      out.keep(`template editor ${section} ${tpl.status}`, text);
      expect(tpl.status).toBe(200);
      tplHtml += text;
    }
    expect(tplHtml).toContain("docs");
    expect(tplHtml).toContain("widgets");

    const base = makeMockDeps();
    const pages = createAdminUIApp(
      makeMockDeps({
        agentCredentialRouteService: {
          list: async () => [routeView({})],
        } as never,
        agentMcpServerService: { list: async () => [mcpView] } as never,
        agentEnvService: base.agentEnvService,
      }),
    );
    for (const path of [
      `/admin/agents/${AGENT_ID}/environment`,
      `/admin/agents/${AGENT_ID}/connections`,
      `/admin/agents/${AGENT_ID}`,
    ]) {
      const res = await pages.request(path, {
        headers: { Cookie: `admin_session=${cookie}` },
      });
      const html = await res.text();
      out.keep(`agent page ${path} ${res.status}`, html);
      expect(res.status).toBe(200);
    }
    const card = out.captured.find((c) => c.label.includes("/connections"));
    expect(card?.text).toContain('id="credential-routes-card"');
    const mcpCard = out.captured.find((c) => c.label.includes("/connections"));
    expect(mcpCard?.text).toContain('id="mcp-servers-card"');

    out.assertClean([MCP, ROUTE]);
  });
});
