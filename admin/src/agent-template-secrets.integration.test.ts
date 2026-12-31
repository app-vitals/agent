/**
 * admin/src/agent-template-secrets.integration.test.ts
 * Template items that reference a shared account secret or declare a
 * per-agent one, against real Postgres: the template write, reconcile,
 * preview, what an agent resolves, the incomplete state and the APIs.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { SystemClock } from "./clock.ts";
import { storeTemplateLiteralRoutes } from "./credential-routes.fixtures.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SecretStoreService } from "./secret-store.ts";
import { createSecretsApp } from "./secrets-api.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION_SECRET = "s".repeat(32);
const SHARED = "made-up-shared-value-91c2";
const OWN = "made-up-own-value-4b7d";
const LITERAL = "made-up-literal-value-e05a";

const routeRef = (name: string, secretScope: "shared" | "agent") => ({
  kind: "http",
  upstream: "https://api.example.com",
  policy: { methods: ["GET"], paths: ["/v1/**"] },
  credentialSource: `secret:${name}`,
  secretScope,
});

const sharedRoute = {
  kind: "credentialRoute" as const,
  key: "widgets",
  payload: {
    ...routeRef("WIDGET_TOKEN", "shared"),
    urlEnvVar: "WIDGET_URL",
  },
};
const ownRoute = {
  kind: "credentialRoute" as const,
  key: "gadgets",
  payload: routeRef("GADGET_TOKEN", "agent"),
};
const sharedServer = {
  kind: "mcpServer" as const,
  key: "docs",
  payload: {
    transport: "http",
    url: "https://mcp.example.com/mcp",
    secretHeaders: { "X-Api-Key": { secret: "DOCS_TOKEN" } },
    secretScope: "shared",
  },
};

describeOrSkip("template secrets (integration)", () => {
  let prisma: PrismaClient;
  const crypto = makeStrictTokenCrypto("ab".repeat(32));
  if (!crypto) throw new Error("test crypto");
  let store: SecretStoreService;
  let engine: AgentTemplateReconcileService;
  let templates: AgentTemplateService;
  let routes: AgentCredentialRouteService;
  let servers: AgentMcpServerService;
  let account: string;
  let owner: { kind: "account"; accountId: string };
  let following: string;
  let detached: string;
  let widgetSecret: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplate.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    const registry = new SpecialtyTypes({ defaultTypeName: "specialist" });
    store = new SecretStoreService(prisma, crypto);
    engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    engine.setSecretStore(store);
    templates = new AgentTemplateService(prisma, crypto, registry, engine);
    routes = new AgentCredentialRouteService(
      prisma,
      crypto,
      SystemClock(),
      undefined,
      undefined,
      undefined,
      store,
    );
    servers = new AgentMcpServerService(
      prisma,
      crypto,
      SystemClock(),
      undefined,
      store,
    );
    account = (
      await prisma.account.create({ data: { name: "Doohickey", maxAgents: 9 } })
    ).id;
    owner = { kind: "account", accountId: account };
    following = (
      await prisma.agent.create({ data: { accountId: account, name: "F" } })
    ).id;
    detached = (
      await prisma.agent.create({
        data: { accountId: account, name: "D", templateDetached: true },
      })
    ).id;
    widgetSecret = (
      await store.createAccountSecret(account, {
        name: "WIDGET_TOKEN",
        value: SHARED,
      })
    ).id;
    await store.createAccountSecret(account, {
      name: "DOCS_TOKEN",
      value: SHARED,
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const put = (items: unknown[], service = templates) =>
    service.replace(owner, { specialty: "specialist" }, items as never);

  /** `put` over literal route rows stored before new ones were refused. */
  const putStored = async (items: Parameters<typeof put>[0]) => {
    await storeTemplateLiteralRoutes(
      prisma,
      crypto,
      { accountId: account, specialty: "specialist" },
      items as Parameters<typeof storeTemplateLiteralRoutes>[3],
    );
    return put(items);
  };

  async function resolved(agentId: string) {
    const route = await routes.listResolved(agentId);
    const server = await servers.listResolved(agentId);
    return {
      route: (name: string) =>
        route.find((r) => r.name === name)?.credential.value,
      header: server.find((s) => s.name === "docs")?.credentials["X-Api-Key"],
      routes: route.map((r) => r.name),
      servers: server.map((s) => s.name),
    };
  }

  const attachments = () =>
    prisma.accountSecretAttachment.findMany({
      select: {
        templateId: true,
        delivery: true,
        managedBy: true,
        secret: { select: { name: true } },
      },
      orderBy: { secret: { name: "asc" } },
    });

  it("gives following agents the shared secrets and leaves detached ones alone", async () => {
    const { template } = await put([sharedRoute, sharedServer]);

    expect(await attachments()).toEqual([
      {
        templateId: template.id,
        delivery: "broker",
        managedBy: "template-item",
        secret: { name: "DOCS_TOKEN" },
      },
      {
        templateId: template.id,
        delivery: "broker",
        managedBy: "template-item",
        secret: { name: "WIDGET_TOKEN" },
      },
    ]);
    const f = await resolved(following);
    expect(f.route("widgets")).toBe(SHARED);
    expect(f.header).toBe(SHARED);
    const row = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { agentId: following, name: "widgets" },
    });
    expect(row).toMatchObject({
      source: "template",
      sourceKind: "secret",
      sourceRef: "WIDGET_TOKEN",
      literalEncrypted: null,
      urlEnvVar: "WIDGET_URL",
    });

    const d = await resolved(detached);
    expect(d.routes).not.toContain("widgets");
    expect(d.servers).toEqual([]);
    expect(await store.listEffectiveSecrets(detached)).toEqual([]);
    expect(await engine.secretStatus(detached)).toEqual({
      secrets: [],
      incomplete: false,
    });
  });

  it("an agent detached after the fact keeps its rows and stops receiving", async () => {
    await put([sharedRoute]);
    await engine.setDetached(following, true);
    await put([ownRoute]);

    const names = (
      await prisma.agentCredentialRoute.findMany({
        where: { agentId: following },
      })
    ).map((r) => r.name);
    expect(names).toEqual(["widgets"]);
  });

  it("reports incomplete until the agent supplies its own secret", async () => {
    await put([sharedRoute, ownRoute]);

    const before = await engine.reconcile(following);
    expect(before.incomplete).toBe(true);
    expect(before.secrets).toEqual([
      {
        kind: "credentialRoute",
        key: "gadgets",
        name: "GADGET_TOKEN",
        scope: "agent",
        status: "missing",
      },
      {
        kind: "credentialRoute",
        key: "widgets",
        name: "WIDGET_TOKEN",
        scope: "shared",
        status: "shared",
      },
    ]);
    expect((await resolved(following)).route("gadgets")).toBeNull();

    await store.setAgentSecret(following, "GADGET_TOKEN", { value: OWN });
    const after = await engine.reconcile(following);
    expect(after.incomplete).toBe(false);
    expect((await resolved(following)).route("gadgets")).toBe(OWN);
  });

  it("does not send an account secret for a per-agent declaration", async () => {
    await put([ownRoute]);
    const secret = await store.createAccountSecret(account, {
      name: "GADGET_TOKEN",
      value: SHARED,
    });
    await store.attachAccountSecret(account, secret.id, {
      agentId: following,
    });

    expect((await resolved(following)).route("gadgets")).toBeNull();
    expect((await engine.secretStatus(following)).incomplete).toBe(true);
  });

  it("does not send an account secret in a per-agent server header", async () => {
    await put([
      {
        ...sharedServer,
        payload: { ...sharedServer.payload, secretScope: "agent" },
      },
    ]);
    const secret = await prisma.accountSecret.findFirstOrThrow({
      where: { accountId: account, name: "DOCS_TOKEN" },
    });
    await store.attachAccountSecret(account, secret.id, {
      agentId: following,
    });

    const f = await resolved(following);
    expect(f.servers).toContain("docs");
    expect(f.header).toBeUndefined();
    expect(await engine.secretStatus(following)).toMatchObject({
      secrets: [{ kind: "mcpServer", name: "DOCS_TOKEN", status: "missing" }],
      incomplete: true,
    });

    await store.setAgentSecret(following, "DOCS_TOKEN", { value: OWN });
    expect((await resolved(following)).header).toBe(OWN);
  });

  it("shows a template server's approval as available until its destination changes", async () => {
    await put([sharedServer]);
    const { id } = await prisma.agentMcpServer.findFirstOrThrow({
      where: { agentId: following, name: "docs" },
    });
    expect(await servers.secretServerAvailability(following)).toEqual(
      new Set([id]),
    );

    // The stored approval is unchanged but no longer covers the row.
    await prisma.agentMcpServer.update({
      where: { id },
      data: { url: "https://elsewhere.example.com/mcp" },
    });
    expect(await servers.secretServerAvailability(following)).toEqual(
      new Set(),
    );
    expect((await resolved(following)).header).toBeUndefined();

    // A per-agent declaration carries no approval of a shared secret.
    await put([
      {
        ...sharedServer,
        payload: { ...sharedServer.payload, secretScope: "agent" },
      },
    ]);
    expect(await servers.secretServerAvailability(following)).toEqual(
      new Set(),
    );
  });

  it("keeps a detached agent's working rows when Sync cannot supply the secret", async () => {
    const literal = {
      kind: "http",
      upstream: "https://api.example.com",
      policy: { methods: ["GET"], paths: ["/v1/**"] },
      credentialValue: LITERAL,
    };
    await putStored([
      { ...sharedRoute, payload: literal },
      { ...ownRoute, payload: literal },
    ]);
    await engine.sync(detached);
    await put([sharedRoute, ownRoute, sharedServer]);

    const preview = await engine.preview(detached);
    expect(preview.incomplete).toBe(true);
    expect(preview.counts.credentialRoute).toMatchObject({
      created: 0,
      updated: 0,
      deleted: 0,
    });
    const synced = await engine.sync(detached);
    expect(synced.incomplete).toBe(true);
    expect(synced.secrets?.map((s) => [s.name, s.status])).toEqual([
      ["GADGET_TOKEN", "missing"],
      ["WIDGET_TOKEN", "missing"],
      ["DOCS_TOKEN", "missing"],
    ]);
    const before = await resolved(detached);
    expect(before.route("widgets")).toBe(LITERAL);
    expect(before.route("gadgets")).toBe(LITERAL);
    expect(before.servers).toEqual([]);

    // Once the agent has the secrets itself, Sync applies the items.
    for (const name of ["WIDGET_TOKEN", "DOCS_TOKEN"]) {
      const secret = await prisma.accountSecret.findFirstOrThrow({
        where: { accountId: account, name },
      });
      await store.attachAccountSecret(account, secret.id, {
        agentId: detached,
      });
    }
    await store.setAgentSecret(detached, "GADGET_TOKEN", { value: OWN });
    expect((await engine.sync(detached)).incomplete).toBe(false);
    const after = await resolved(detached);
    expect(after.route("widgets")).toBe(SHARED);
    expect(after.route("gadgets")).toBe(OWN);
    expect(after.header).toBe(SHARED);
  });

  it("lets an agent's own secret override the shared one, shown as such", async () => {
    await put([sharedRoute]);
    await store.setAgentSecret(following, "WIDGET_TOKEN", { value: OWN });

    expect((await resolved(following)).route("widgets")).toBe(OWN);
    expect(await engine.secretStatus(following)).toEqual({
      secrets: [
        {
          kind: "credentialRoute",
          key: "widgets",
          name: "WIDGET_TOKEN",
          scope: "shared",
          status: "agent",
          overridesShared: true,
        },
      ],
      incomplete: false,
    });
    expect(await store.listEffectiveSecrets(following)).toEqual([
      expect.objectContaining({
        name: "WIDGET_TOKEN",
        source: "agent",
        overrides: [widgetSecret],
      }),
    ]);
  });

  it("asks nothing of an agent whose own route replaces the template's", async () => {
    await put([ownRoute]);
    const row = await prisma.agentCredentialRoute.findFirstOrThrow({
      where: { agentId: following, name: "gadgets" },
    });
    await routes.delete(following, row.id);

    expect(await engine.secretStatus(following)).toEqual({
      secrets: [],
      incomplete: false,
    });
  });

  it("previews the change and its secrets without writing", async () => {
    const quiet = new AgentTemplateService(
      prisma,
      crypto,
      new SpecialtyTypes({ defaultTypeName: "specialist" }),
    );
    await put([sharedRoute, ownRoute, sharedServer], quiet);

    const preview = await engine.preview(following);
    expect(preview.counts.credentialRoute?.created).toBe(2);
    expect(preview.counts.mcpServer?.created).toBe(1);
    expect(preview.incomplete).toBe(true);
    expect(preview.secrets?.map((s) => [s.name, s.status])).toEqual([
      ["GADGET_TOKEN", "missing"],
      ["WIDGET_TOKEN", "shared"],
      ["DOCS_TOKEN", "shared"],
    ]);
    expect(await prisma.agentCredentialRoute.count()).toBe(0);
    expect(await prisma.agentMcpServer.count()).toBe(0);
    expect(JSON.stringify(preview)).not.toContain(SHARED);

    const synced = await engine.sync(following);
    expect(synced.incomplete).toBe(true);
    expect((await resolved(following)).route("widgets")).toBe(SHARED);
  });

  it("stops sending the shared value when an item becomes per-agent", async () => {
    const { template } = await put([sharedRoute]);
    await templates.putItem(owner, template.id, {
      ...sharedRoute,
      payload: routeRef("WIDGET_TOKEN", "agent"),
    });

    expect((await resolved(following)).route("widgets")).toBeNull();
    expect(await attachments()).toEqual([]);
  });

  it("keeps the other items' attachments when one item is written or deleted", async () => {
    const { template } = await put([sharedRoute, sharedServer]);
    const names = async () => (await attachments()).map((a) => a.secret.name);

    await templates.putItem(owner, template.id, ownRoute);
    expect(await names()).toEqual(["DOCS_TOKEN", "WIDGET_TOKEN"]);
    const written = await resolved(following);
    expect(written.route("widgets")).toBe(SHARED);
    expect(written.header).toBe(SHARED);

    await templates.deleteItem(owner, template.id, "mcpServer", "docs");
    expect(await names()).toEqual(["WIDGET_TOKEN"]);
    expect((await resolved(following)).route("widgets")).toBe(SHARED);
  });

  it("leaves another account's template attachments alone", async () => {
    const { template } = await put([sharedRoute]);
    const other = (await prisma.account.create({ data: { name: "Other" } })).id;
    const otherAgent = (
      await prisma.agent.create({ data: { accountId: other, name: "O" } })
    ).id;
    await store.createAccountSecret(other, {
      name: "OTHER_TOKEN",
      value: OWN,
    });
    const { template: otherTemplate } = await templates.replace(
      { kind: "account", accountId: other },
      { specialty: "specialist" },
      [{ ...sharedRoute, payload: routeRef("OTHER_TOKEN", "shared") }] as never,
    );
    const expectOtherIntact = async () => {
      expect(
        (await attachments()).filter((a) => a.templateId === otherTemplate.id),
      ).toEqual([
        {
          templateId: otherTemplate.id,
          delivery: "broker",
          managedBy: "template-item",
          secret: { name: "OTHER_TOKEN" },
        },
      ]);
      expect((await resolved(otherAgent)).route("widgets")).toBe(OWN);
    };
    await expectOtherIntact();

    await templates.putItem(owner, template.id, sharedServer);
    await expectOtherIntact();

    await templates.deleteItem(owner, template.id, "mcpServer", "docs");
    await expectOtherIntact();
  });

  it("removes only the attachments a template item made", async () => {
    const { template } = await put([ownRoute]);
    await store.attachAccountSecret(account, widgetSecret, {
      templateId: template.id,
    });
    await templates.putItem(owner, template.id, sharedRoute);
    await templates.putItem(owner, template.id, sharedServer);
    await templates.deleteItem(
      owner,
      template.id,
      "credentialRoute",
      "widgets",
    );
    await templates.deleteItem(owner, template.id, "mcpServer", "docs");

    expect((await attachments()).map((a) => a.secret.name)).toEqual([
      "WIDGET_TOKEN",
    ]);
  });

  it("keeps an attachment whose delivery the owner then chose", async () => {
    const { template } = await put([sharedRoute]);
    const attachment = await prisma.accountSecretAttachment.findFirstOrThrow();
    await store.updateAttachmentDelivery(
      account,
      widgetSecret,
      attachment.id,
      "exposed",
    );
    await templates.deleteItem(
      owner,
      template.id,
      "credentialRoute",
      "widgets",
    );

    expect((await attachments()).map((a) => a.delivery)).toEqual(["exposed"]);
  });

  it("never exposes a platform-only secret a template references", async () => {
    const secret = await store.createAccountSecret(account, {
      name: "SLACK_BOT_TOKEN",
      value: SHARED,
    });
    await put([
      { ...sharedRoute, payload: routeRef("SLACK_BOT_TOKEN", "shared") },
    ]);

    expect((await attachments()).map((a) => a.delivery)).toEqual(["broker"]);
    expect(await store.resolveExposedSecrets(following)).toEqual([]);
    await expect(
      store.updateAttachmentDelivery(
        account,
        secret.id,
        (await prisma.accountSecretAttachment.findFirstOrThrow()).id,
        "exposed",
      ),
    ).rejects.toThrow(/platform-only/);
  });

  it("refuses a shared secret the account does not have, writing nothing", async () => {
    const other = (await prisma.account.create({ data: { name: "Other" } })).id;
    await store.createAccountSecret(other, {
      name: "FOREIGN_TOKEN",
      value: SHARED,
    });

    await expect(
      put([{ ...sharedRoute, payload: routeRef("FOREIGN_TOKEN", "shared") }]),
    ).rejects.toThrow(/no account secret named FOREIGN_TOKEN/);
    expect(await prisma.agentTemplate.count()).toBe(0);
    expect(await attachments()).toEqual([]);
  });

  it("keeps literal route items working beside references", async () => {
    const literal = {
      kind: "credentialRoute" as const,
      key: "sprockets",
      payload: {
        kind: "http",
        upstream: "https://api.example.com",
        policy: { methods: ["GET"], paths: ["/**"] },
        credentialValue: LITERAL,
      },
    };
    const { template } = await putStored([literal, sharedRoute]);

    expect((await resolved(following)).route("sprockets")).toBe(LITERAL);
    const sprockets = template.items.find((i) => i.key === "sprockets");
    expect(sprockets?.payload.credentialValue).toBe("***");
    expect(JSON.stringify(template)).not.toContain(LITERAL);
  });

  describe("APIs", () => {
    const callerScopeResolver = async (email: string) => ({
      kind: "scoped" as const,
      accountId: account,
      agentIds: [following],
      ...(email === "member@example.com" ? { role: "member" as const } : {}),
    });
    const cookie = async (email: string) => ({
      Cookie: `admin_session=${await sign(
        {
          userId: email,
          email,
          isAdmin: false,
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        SESSION_SECRET,
        "HS256",
      )}`,
    });
    const common = () => ({
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(
        `root:tok-admin:*,bot:tok-agent:${following}`,
      ),
      agentTokenService: { validate: async () => null },
      callerScopeResolver,
    });
    const putTemplate = async (headers: Record<string, string>) =>
      createAgentTemplatesApp({
        ...common(),
        templateService: templates,
      }).request("/templates", {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          specialty: "specialist",
          items: [sharedRoute, ownRoute, sharedServer],
        }),
      });

    it("lets an owner write references and returns no value", async () => {
      const res = await putTemplate(await cookie("owner@example.com"));
      expect(res.status).toBe(201);
      const body = await res.text();
      expect(body).toContain("secret:WIDGET_TOKEN");
      expect(body).not.toContain(SHARED);
    });

    it.each([
      ["an account member", () => cookie("member@example.com")],
      ["an agent key", async () => ({ Authorization: "Bearer tok-agent" })],
    ])("403s %s", async (_label, headers) => {
      const res = await putTemplate(await headers());
      expect(res.status).toBe(403);
      expect(await prisma.agentTemplate.count()).toBe(0);
      expect(await attachments()).toEqual([]);
    });

    it("shows an incomplete agent on its secrets listing", async () => {
      await put([sharedRoute, ownRoute]);
      const res = await createSecretsApp({
        ...common(),
        secrets: store,
        templateSecrets: engine,
        getAgentAccountId: async () => account,
      }).request(`/agents/${following}/secrets`, {
        headers: await cookie("member@example.com"),
      });

      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(SHARED);
      expect(JSON.parse(text)).toMatchObject({
        incomplete: true,
        templateSecrets: [
          { name: "GADGET_TOKEN", status: "missing", scope: "agent" },
          { name: "WIDGET_TOKEN", status: "shared", scope: "shared" },
        ],
      });
    });
  });
});
