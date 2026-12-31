/**
 * admin/src/agent-template-secret-sentinel.integration.test.ts
 * CFGUX-12.3: the secret sentinel sweep across both template kinds that hold
 * secrets. A unique shared MCP header credential and a unique credential
 * route literal are planted in one template; the sweep drives creation, sync
 * preview, sync, rotation and validation-failure paths through the real admin
 * API, templates API, template editor page and agent pages (in-process, with
 * the real audit middleware) against real Postgres, keeps every response,
 * rendered page, audit event, log line and captured error, and asserts none
 * carries a sentinel in raw, base64, URL-encoded or other encoded form (see
 * test-support/secret-sentinel.ts, reusable for any later kind with secrets).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { AGENT_SECTIONS } from "./admin-ui-pages.ts";
import { registerAdminTemplatesRoutes } from "./admin-ui-templates.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService } from "./agents.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { SystemClock } from "./clock.ts";
import { storeTemplateLiteralRoutes } from "./credential-routes.fixtures.ts";
import { McpOAuthStore } from "./mcp-oauth-store.ts";
import { McpOAuthTokenResolver } from "./mcp-oauth-token-resolver.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { SpecialtyType } from "./specialty-types.ts";
import {
  makeSentinel,
  SentinelCollector,
} from "./test-support/secret-sentinel.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const TYPE: SpecialtyType = {
  name: "specialist",
  displayName: "Specialist",
  templatesDir: "workspace/",
  tools: ["Read"],
  requiredEnv: [],
};
const registry = {
  getType: () => TYPE,
  tryGetType: (s: string) => (s === TYPE.name ? TYPE : undefined),
  listTypes: () => [{ name: TYPE.name, displayName: TYPE.displayName }],
};

// One sentinel per kind and per rotation, each with characters that change
// under URL and form encoding.
const MCP = makeSentinel("mcp-header");
const MCP_ROTATED = makeSentinel("mcp-header-rotated");
const ROUTE = makeSentinel("route-literal");
const ROUTE_ROTATED = makeSentinel("route-literal-rotated");
const ALL = [MCP, MCP_ROTATED, ROUTE, ROUTE_ROTATED];

const mcpItem = (secret: string, over: Record<string, unknown> = {}) => ({
  kind: "mcpServer",
  key: "docs",
  payload: {
    transport: "http",
    url: "https://mcp.example.com/docs",
    authType: "header",
    credentials: { Authorization: secret },
    ...over,
  },
});
const routeItem = (secret: string, over: Record<string, unknown> = {}) => ({
  kind: "credentialRoute",
  key: "widgets",
  payload: {
    kind: "http",
    upstream: "https://api.example.com",
    policy: { methods: ["GET"], paths: ["/v1/**"] },
    credentialValue: secret,
    ...over,
  },
});

describeOrSkip("template secret sentinel sweep (integration)", () => {
  let prisma: PrismaClient;
  const crypto = makeStrictTokenCrypto("ab".repeat(32));
  if (!crypto) throw new Error("test crypto");

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agentCredentialRoute.deleteMany();
    await prisma.mcpOAuthConnection.deleteMany();
    await prisma.agentMcpServer.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentMarketplace.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("never exposes an MCP header credential or a credential route literal on any path", async () => {
    const home = (
      await prisma.account.create({
        data: { name: "Home", status: "active", maxAgents: 20 },
      })
    ).id;
    const engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    const templates = new AgentTemplateService(
      prisma,
      crypto,
      registry,
      engine,
    );
    const routes = new AgentCredentialRouteService(
      prisma,
      crypto,
      SystemClock(),
    );
    const oauthStore = new McpOAuthStore(prisma, crypto);
    const servers = new AgentMcpServerService(
      prisma,
      crypto,
      SystemClock(),
      new McpOAuthTokenResolver({
        prisma,
        store: oauthStore,
        flow: {
          fetch: (async () => {
            throw new Error("no network in this test");
          }) as unknown as typeof fetch,
          resolve: async () => ["93.184.216.34"],
        },
        clock: SystemClock(),
      }),
    );
    const envs = new AgentEnvService(prisma, crypto);
    const agentService = new AgentService(prisma, registry as never);

    const out = new SentinelCollector();
    const auditRows: Array<Record<string, unknown>> = [];
    const restoreConsole = out.captureConsole();

    try {
      const recorder = new AuditRecorder({
        prisma: {
          adminAuditEvent: {
            create: (async ({ data }: { data: Record<string, unknown> }) => {
              auditRows.push(data);
              return data;
            }) as never,
          },
        },
        log: (line) => out.keep("audit log", line),
        logError: (line) => out.keep("audit error", line),
      });
      const audited = () => {
        const app = new Hono<AdminUIEnv>();
        app.use("*", auditContextMiddleware({ env: {} }));
        app.use(
          "*",
          auditMiddleware({
            recorder,
            actions: AUDIT_ACTIONS,
            resolveAgentAccountId: async () => home,
            logError: (line) => out.keep("audit middleware", line),
          }),
        );
        return app;
      };

      // The API: templates API + admin API behind the audit middleware.
      const api = audited();
      api.route(
        "/",
        createAgentTemplatesApp({
          templateService: templates,
          callerScopeResolver: async () => ({ kind: "all" }),
          sessionSecret: "test-admin-session-secret-32-bytes!",
          adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
          agentTokenService: { validate: async () => null },
        }),
      );
      api.route(
        "/",
        createAdminApp({
          agentService,
          agentEnvService: envs,
          agentCronJobService: new AgentCronJobService(prisma),
          agentToolService: new AgentToolService(prisma),
          agentTokenService: new AgentTokenService(prisma),
          agentPluginService: new AgentPluginService(prisma),
          agentMemberService: new AgentMemberService(prisma),
          agentCredentialRouteService: routes,
          agentMcpServerService: servers,
          specialtyRegistry: registry as never,
          agentTemplateReconcileService: engine,
          prisma,
          provisioner: new NoopAgentProvisioner(),
          sessionSecret: "test-admin-session-secret-32-bytes!",
          adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
        } as unknown as AdminDeps),
      );

      // The template editor page (and its form posts), audited.
      const editor = audited();
      registerAdminTemplatesRoutes(editor, {
        requireAuth: async (c, next) => {
          c.set("userEmail", "admin@example.com");
          c.set("isAdmin", true);
          await next();
        },
        templateService: templates,
        callerScopeResolver: async () => ({ kind: "all" }),
        specialtyRegistry: registry as never,
        html: (content, o) =>
          new Response(content, { status: o?.status ?? 200 }),
      });

      // The agent pages: cards and the sync page, over the real services.
      const cookie = await makeSessionCookie();
      const base = makeMockDeps();
      const pages = createAdminUIApp(
        makeMockDeps({
          agentService: {
            ...base.agentService,
            getDetail: async (id: string) => {
              const row = await prisma.agent.findUnique({ where: { id } });
              const detail = await base.agentService.getDetail(id);
              return (
                detail &&
                row && {
                  ...detail,
                  id,
                  accountId: row.accountId,
                  name: row.name,
                  templateDetached: row.templateDetached,
                }
              );
            },
          },
          agentEnvService: envs,
          agentCredentialRouteService: routes,
          agentMcpServerService: servers,
          mcpOAuthStore: oauthStore,
          templateReconcile: engine,
        } as never),
      );

      const call = async (
        label: string,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        const res = await api.request(path, {
          method,
          headers: {
            Authorization: "Bearer tok-admin",
            "Content-Type": "application/json",
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        out.keep(`${label} ${res.status}`, text);
        return { status: res.status, text };
      };
      const editorGet = async (label: string, qs = "") => {
        // Every tab, so a credential cannot hide on one this test skips.
        let text = "";
        for (const section of AGENT_SECTIONS) {
          const res = await editor.request(
            `/admin/settings/templates?accountId=${home}${qs}&section=${section}`,
          );
          const html = await res.text();
          out.keep(
            `template editor page ${label} ${section} ${res.status}`,
            html,
          );
          expect(res.status).toBe(200);
          text += html;
        }
        expect(text).toContain("docs");
        expect(text).toContain("widgets");
        return text;
      };
      const editorPost = async (
        label: string,
        path: string,
        fields: Record<string, string>,
      ) => {
        const res = await editor.request(`/admin/settings/templates${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            accountId: home,
            specialty: "specialist",
            ...fields,
          }).toString(),
        });
        out.keep(
          `template editor post ${label} ${res.status}`,
          `${res.headers.get("location") ?? ""}\n${await res.text()}`,
        );
        return res;
      };
      const page = async (label: string, path: string, expectStatus = 200) => {
        const res = await pages.request(path, {
          headers: { Cookie: `admin_session=${cookie}` },
        });
        const text = await res.text();
        out.keep(
          `${label} ${res.status}`,
          `${res.headers.get("location") ?? ""}\n${text}`,
        );
        expect(res.status).toBe(expectStatus);
        return text;
      };
      const createAgent = async (label: string) => {
        const res = await call(label, "POST", "/agents", {
          specialty: "specialist",
          accountId: home,
          name: `agent-${Math.random().toString(36).slice(2, 8)}`,
        });
        expect(res.status).toBe(200);
        return (JSON.parse(res.text) as { id: string }).id;
      };
      const agentPages = async (label: string, id: string) => {
        const env = await page(
          `${label} agent env page`,
          `/admin/agents/${id}/environment`,
        );
        expect(env).toContain('id="env-vars"');
        const connections = await page(
          `${label} agent connections`,
          `/admin/agents/${id}/connections`,
        );
        expect(connections).toContain('id="credential-routes-card"');
        expect(connections).toContain('id="mcp-servers-card"');
        await page(`${label} agent detail`, `/admin/agents/${id}`);
        await call(
          `${label} GET credential-routes`,
          "GET",
          `/agents/${id}/credential-routes`,
        );
        await call(
          `${label} GET mcp-servers`,
          "GET",
          `/agents/${id}/mcp-servers`,
        );
      };
      const resolvedRoute = async (id: string) =>
        (await routes.listResolved(id)).find((r) => r.name === "widgets")
          ?.credential.value;
      const resolvedMcp = async (id: string) =>
        (await servers.listResolved(id)).find((s) => s.name === "docs")
          ?.credentials?.Authorization;

      // 1. Validation failures for both kinds, through the API, the service
      //    (captured errors) and the template editor form.
      const rejected = [
        mcpItem(MCP, { url: "ftp://mcp.example.com" }),
        mcpItem(MCP, { transport: "carrier-pigeon" }),
        mcpItem(MCP, { credentials: { Authorization: MCP, Other: 5 } }),
        routeItem(ROUTE, { credentialSource: "agent-env:WIDGET_KEY" }),
        routeItem(ROUTE, { upstream: "ftp://api.example.com" }),
        { ...routeItem(ROUTE), key: "admin" },
      ];
      for (const item of rejected) {
        const res = await call(
          "PUT /templates (invalid)",
          "PUT",
          "/templates",
          { accountId: home, specialty: "specialist", items: [item] },
        );
        expect(res.status).toBe(422);
        const err = await templates
          .replace(
            { kind: "admin" },
            { accountId: home, specialty: "specialist" },
            [item as never],
          )
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        out.keepError("captured error", err);
      }
      for (const [label, fields] of [
        [
          "mcp invalid",
          {
            kind: "mcpServer",
            key: "docs",
            transport: "http",
            url: "ftp://mcp.example.com",
            authType: "header",
            credentials: `Authorization=${MCP}`,
          },
        ],
        [
          "route invalid",
          {
            kind: "credentialRoute",
            key: "widgets",
            routeKind: "http",
            upstream: "ftp://api.example.com",
            methods: "GET",
            paths: "/**",
            credentialValue: ROUTE,
          },
        ],
      ] as const) {
        const res = await editorPost(label, "/items", { ...fields });
        expect(res.status).toBeGreaterThanOrEqual(400);
      }

      // 2. Creation: the template, the editor page, agents seeded from it and
      //    their pages and API views.
      // A new route literal is refused, so the template is created without it,
      // the literal is stored as an earlier version did and then sent unchanged.
      const put = (label: string, items: unknown[]) =>
        call(label, "PUT", "/templates", {
          accountId: home,
          specialty: "specialist",
          items,
        });
      const created = await put("PUT /templates (create)", [mcpItem(MCP)]);
      expect(created.status).toBe(201);
      const both = [mcpItem(MCP), routeItem(ROUTE)];
      const refused = await put("PUT /templates (refused)", both);
      expect(refused.status).toBe(422);
      await storeTemplateLiteralRoutes(
        prisma,
        crypto,
        { accountId: home, specialty: "specialist" },
        both,
      );
      const saved = await put("PUT /templates", both);
      expect(saved.status).toBe(200);
      const templateId = (JSON.parse(saved.text) as { id: string }).id;
      await call("GET /templates/:id", "GET", `/templates/${templateId}`);
      await call("GET /templates", "GET", "/templates");
      await editorGet("after create");
      const following = await createAgent("POST /agents (following)");
      const detached = await createAgent("POST /agents (detached)");
      const drifted = await createAgent("POST /agents (drifted)");
      await call("POST detach", "POST", `/agents/${detached}/template/detach`);
      expect(await resolvedRoute(following)).toBe(ROUTE);
      expect(await resolvedMcp(following)).toBe(MCP);
      for (const [label, id] of [
        ["following", following],
        ["detached", detached],
      ] as const) {
        await agentPages(`created ${label}`, id);
      }

      // 3. Rotation: through the templates API (both kinds, a mask and an
      //    invalid rotation) and through the template editor form.
      for (const [item, label] of [
        [mcpItem(MCP_ROTATED), "mcp"],
        [routeItem(ROUTE_ROTATED), "route"],
      ] as const) {
        if (label === "route") {
          // A new literal is refused, so the rotated one is stored as an
          // earlier version did and then sent unchanged.
          const refused = await call(
            "PUT /templates/:id/items (rotate route, refused)",
            "PUT",
            `/templates/${templateId}/items`,
            item,
          );
          expect(refused.status).toBe(422);
          await storeTemplateLiteralRoutes(
            prisma,
            crypto,
            { accountId: home, specialty: "specialist" },
            [item],
          );
        }
        const res = await call(
          `PUT /templates/:id/items (rotate ${label})`,
          "PUT",
          `/templates/${templateId}/items`,
          item,
        );
        expect(res.status).toBe(200);
      }
      expect(await resolvedRoute(following)).toBe(ROUTE_ROTATED);
      expect(await resolvedMcp(following)).toBe(MCP_ROTATED);
      await call(
        "PUT /templates/:id/items (mcp mask)",
        "PUT",
        `/templates/${templateId}/items`,
        mcpItem("***"),
      );
      await call(
        "PUT /templates/:id/items (route mask)",
        "PUT",
        `/templates/${templateId}/items`,
        routeItem("***"),
      );
      for (const item of [
        mcpItem(MCP, { url: "not a url" }),
        routeItem(ROUTE, { upstream: "not a url" }),
      ]) {
        const res = await call(
          "PUT /templates/:id/items (invalid)",
          "PUT",
          `/templates/${templateId}/items`,
          item,
        );
        expect(res.status).toBe(422);
      }
      const formRotate = await editorPost("mcp rotate", "/items", {
        kind: "mcpServer",
        key: "docs",
        transport: "http",
        url: "https://mcp.example.com/docs",
        authType: "header",
        credentials: `Authorization=${MCP_ROTATED}`,
        enabled: "1",
      });
      expect(formRotate.status).toBe(302);
      await editorGet("after rotation");
      await editorGet("after rotation (override)", "&override=mcpServer:docs");

      // 4. Sync preview of the detached agent (still on the old values): JSON
      //    and the rendered sync page.
      const preview = await engine.preview(detached);
      out.keep("preview", JSON.stringify(preview));
      expect(preview.rotated).toEqual(
        expect.arrayContaining([{ kind: "credentialRoute", key: "widgets" }]),
      );
      const syncPage = await page(
        "sync preview page",
        `/admin/agents/${detached}/template/sync`,
      );
      expect(syncPage).toContain("widgets");
      expect(syncPage).toContain("credential rotated");

      // 5. Sync: the detached agent through the engine and the sync page POST,
      //    and a drifted agent through the audited reconcile route.
      out.keep("sync", JSON.stringify(await engine.sync(detached)));
      const driftRoute = await prisma.agentCredentialRoute.findUniqueOrThrow({
        where: { agentId_name: { agentId: drifted, name: "widgets" } },
      });
      await prisma.agentCredentialRoute.update({
        where: { id: driftRoute.id },
        data: { literalEncrypted: crypto.encrypt(ROUTE) },
      });
      const driftMcp = await prisma.agentMcpServer.findFirstOrThrow({
        where: { agentId: drifted, name: "docs" },
      });
      await prisma.agentMcpServer.update({
        where: { id: driftMcp.id },
        data: {
          credentialsEncrypted: crypto.encrypt(
            JSON.stringify({ Authorization: MCP }),
          ),
        },
      });
      const reconciled = await call(
        "POST reconcile",
        "POST",
        `/agents/${drifted}/template/reconcile`,
      );
      expect(reconciled.status).toBe(200);
      expect(JSON.parse(reconciled.text).rotated).toEqual(
        expect.arrayContaining([{ kind: "credentialRoute", key: "widgets" }]),
      );
      expect(await resolvedRoute(drifted)).toBe(ROUTE_ROTATED);
      expect(await resolvedMcp(drifted)).toBe(MCP_ROTATED);
      for (const [label, id] of [
        ["synced detached", detached],
        ["reconciled drifted", drifted],
        ["following", following],
      ] as const) {
        await agentPages(label, id);
      }
      const syncPost = await pages.request(
        `/admin/agents/${following}/template/sync`,
        { method: "POST", headers: { Cookie: `admin_session=${cookie}` } },
      );
      out.keep(
        `sync POST ${syncPost.status}`,
        `${syncPost.headers.get("location") ?? ""}\n${await syncPost.text()}`,
      );
      await editorGet("final");
    } finally {
      restoreConsole();
    }

    // Audit events name rotated keys, never a value.
    const rotated = auditRows
      .map((r) => (r.detail as Record<string, unknown> | undefined)?.rotated)
      .filter((r): r is string[] => Array.isArray(r))
      .flat();
    expect(rotated).toEqual(expect.arrayContaining(["widgets"]));
    out.keep("audit rows", JSON.stringify(auditRows));

    const labels = out.captured.map((c) => c.label).join("\n");
    expect(labels).toContain("POST /agents (following) 200");
    expect(labels).toContain("sync preview page 200");
    expect(labels).toContain("template editor page final connections 200");
    out.assertClean(ALL);
  });
});
