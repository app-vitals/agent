/**
 * admin/src/agent-template-credential-routes-sentinel.integration.test.ts
 * CFGUX-10.5: the sentinel sweep. A unique credential value seeded in a
 * template's credential route must appear in no API response, rendered page,
 * audit event, log line or captured error across the validation-failure,
 * creation, rotation, sync preview and sync paths. One test drives every path
 * through the real admin API and templates API (with the real audit
 * middleware) against real Postgres, then searches everything it captured.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { renderTemplateSyncPage } from "./admin-ui-pages.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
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
import { storeLiteralRouteItem } from "./credential-routes.fixtures.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { SpecialtyType } from "./specialty-types.ts";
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

/** Unique values that must never leave the database or the agent's resolved view. */
const SENTINEL = "sentinel-route-literal-5d1c9e";
const ROTATED_SENTINEL = "sentinel-route-literal-a37f02";

const routeItem = (credentialValue: string, over = {}) => ({
  kind: "credentialRoute",
  key: "widgets",
  payload: {
    kind: "http",
    upstream: "https://api.example.com",
    policy: { methods: ["GET"], paths: ["/v1/**"] },
    credentialValue,
    ...over,
  },
});

describeOrSkip("template credential route sentinel sweep (integration)", () => {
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

  it("never exposes a template credential value on any path", async () => {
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

    // Everything captured along the way.
    const captured: string[] = [];
    const auditRows: Array<Record<string, unknown>> = [];
    const keep = (label: string, text: string) =>
      captured.push(`--- ${label}\n${text}`);
    const consoleSpies = (
      ["log", "info", "warn", "error", "debug"] as const
    ).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        keep(
          `console.${level}`,
          args
            .map((a) =>
              a instanceof Error
                ? `${a.message}\n${a.stack ?? ""}`
                : typeof a === "string"
                  ? a
                  : JSON.stringify(a),
            )
            .join(" "),
        );
      }),
    );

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
        log: (line) => keep("audit log", line),
        logError: (line) => keep("audit error", line),
      });
      const root = new Hono();
      root.use("*", auditContextMiddleware({ env: {} }));
      root.use(
        "*",
        auditMiddleware({
          recorder,
          actions: AUDIT_ACTIONS,
          resolveAgentAccountId: async () => home,
          logError: (line) => keep("audit middleware", line),
        }),
      );
      root.route(
        "/",
        createAgentTemplatesApp({
          templateService: templates,
          callerScopeResolver: async () => ({ kind: "all" }),
          sessionSecret: "test-admin-session-secret-32-bytes!",
          adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
          agentTokenService: { validate: async () => null },
        }),
      );
      root.route(
        "/",
        createAdminApp({
          agentService: new AgentService(prisma, registry as never),
          agentEnvService: new AgentEnvService(prisma, crypto),
          agentCronJobService: new AgentCronJobService(prisma),
          agentToolService: new AgentToolService(prisma),
          agentTokenService: new AgentTokenService(prisma),
          agentPluginService: new AgentPluginService(prisma),
          agentMemberService: new AgentMemberService(prisma),
          agentCredentialRouteService: routes,
          specialtyRegistry: registry as never,
          agentTemplateReconcileService: engine,
          prisma,
          provisioner: new NoopAgentProvisioner(),
          sessionSecret: "test-admin-session-secret-32-bytes!",
          adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
        } as unknown as AdminDeps),
      );

      const call = async (
        label: string,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        const res = await root.request(path, {
          method,
          headers: {
            Authorization: "Bearer tok-admin",
            "Content-Type": "application/json",
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        keep(`${label} ${res.status}`, text);
        return { status: res.status, text };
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

      // 1. Validation failures: rejected sources, a platform name, a bad
      //    upstream and a bad policy, each carrying the sentinel.
      const rejected = [
        routeItem(SENTINEL, { credentialSource: "agent-env:WIDGET_KEY" }),
        routeItem(SENTINEL, { kind: "git", credentialSource: "github-app" }),
        { ...routeItem(SENTINEL), key: "admin" },
        routeItem(SENTINEL, { upstream: "ftp://api.example.com" }),
        routeItem(SENTINEL, { policy: { methods: ["BREW"], paths: ["/"] } }),
      ];
      for (const item of rejected) {
        const res = await call(
          "PUT /templates (invalid)",
          "PUT",
          "/templates",
          {
            accountId: home,
            specialty: "specialist",
            items: [item],
          },
        );
        expect(res.status).toBe(422);
      }
      for (const item of rejected) {
        const err = await templates
          .replace(
            { kind: "admin" },
            { accountId: home, specialty: "specialist" },
            [item as never],
          )
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        keep(
          "captured error",
          `${(err as Error).message}\n${(err as Error).stack ?? ""}\n${JSON.stringify(err)}`,
        );
      }

      // 2. The template, then agent creation seeded from it. A new literal is
      //    refused; the value is one stored before that.
      const scope = { accountId: home, specialty: "specialist" };
      const refused = await call("PUT /templates (new)", "PUT", "/templates", {
        ...scope,
        items: [routeItem(SENTINEL)],
      });
      expect(refused.status).toBe(422);
      const empty = await call("PUT /templates (empty)", "PUT", "/templates", {
        ...scope,
        items: [],
      });
      expect(empty.status).toBe(201);
      const templateId = (JSON.parse(empty.text) as { id: string }).id;
      await storeLiteralRouteItem(
        prisma,
        crypto,
        templateId,
        "widgets",
        routeItem(SENTINEL).payload,
      );
      const following = await createAgent("POST /agents (following)");
      const detached = await createAgent("POST /agents (detached)");
      const drifted = await createAgent("POST /agents (drifted)");
      await call("POST detach", "POST", `/agents/${detached}/template/detach`);
      expect(
        (await routes.listResolved(following)).find((r) => r.name === "widgets")
          ?.credential.value,
      ).toBe(SENTINEL);
      for (const id of [following, detached]) {
        await call(
          "GET credential-routes",
          "GET",
          `/agents/${id}/credential-routes`,
        );
      }
      await call("GET /templates/:id", "GET", `/templates/${templateId}`);
      await call("GET /templates", "GET", "/templates");

      // 3. Rotation: refused through the templates API, then a stored value
      //    that changed fans out on the next save.
      const newValue = await call(
        "PUT /templates/:id/items (rotate)",
        "PUT",
        `/templates/${templateId}/items`,
        routeItem(ROTATED_SENTINEL),
      );
      expect(newValue.status).toBe(422);
      await storeLiteralRouteItem(
        prisma,
        crypto,
        templateId,
        "widgets",
        routeItem(ROTATED_SENTINEL).payload,
      );
      const rotated = await call(
        "PUT /templates/:id/items (stored)",
        "PUT",
        `/templates/${templateId}/items`,
        routeItem("***"),
      );
      expect(rotated.status).toBe(200);
      expect(
        (await routes.listResolved(following)).find((r) => r.name === "widgets")
          ?.credential.value,
      ).toBe(ROTATED_SENTINEL);
      // A rotation with the mask and an invalid rotation.
      await call(
        "PUT /templates/:id/items (mask)",
        "PUT",
        `/templates/${templateId}/items`,
        routeItem("***"),
      );
      const badRotation = await call(
        "PUT /templates/:id/items (invalid)",
        "PUT",
        `/templates/${templateId}/items`,
        routeItem(SENTINEL, { upstream: "not a url" }),
      );
      expect(badRotation.status).toBe(422);

      // 4. Sync preview of the detached agent (still on the old value), JSON
      //    and the rendered page.
      const preview = await engine.preview(detached);
      keep("preview", JSON.stringify(preview));
      expect(preview.rotated).toEqual([
        { kind: "credentialRoute", key: "widgets" },
      ]);
      const page = renderTemplateSyncPage("owner@example.com", {
        agent: { id: detached, name: "detached" },
        preview,
        detached: true,
      });
      keep("sync page", page);
      expect(page).toContain("widgets");
      expect(page).toContain("credential rotated");

      // 5. Sync: the detached agent through the engine, and a drifted agent
      //    through the audited reconcile route.
      keep("sync", JSON.stringify(await engine.sync(detached)));
      const driftRow = await prisma.agentCredentialRoute.findUniqueOrThrow({
        where: { agentId_name: { agentId: drifted, name: "widgets" } },
      });
      await prisma.agentCredentialRoute.update({
        where: { id: driftRow.id },
        data: { literalEncrypted: crypto.encrypt(SENTINEL) },
      });
      const reconciled = await call(
        "POST reconcile",
        "POST",
        `/agents/${drifted}/template/reconcile`,
      );
      expect(reconciled.status).toBe(200);
      expect(JSON.parse(reconciled.text).rotated).toEqual([
        { kind: "credentialRoute", key: "widgets" },
      ]);
      await call(
        "GET credential-routes",
        "GET",
        `/agents/${drifted}/credential-routes`,
      );
    } finally {
      for (const spy of consoleSpies) spy.mockRestore();
    }

    // Audit events name the rotated key, never a value.
    const details = auditRows.map((r) => r.detail as Record<string, unknown>);
    expect(details.filter((d) => d?.rotated !== undefined)).toEqual([
      expect.objectContaining({ rotated: ["widgets"] }),
    ]);
    keep("audit rows", JSON.stringify(auditRows));

    const everything = captured.join("\n");
    expect(everything).toContain("--- POST /agents (following) 200");
    expect(everything).toContain("--- sync page");
    expect(everything).not.toContain(SENTINEL);
    expect(everything).not.toContain(ROTATED_SENTINEL);
  });
});
