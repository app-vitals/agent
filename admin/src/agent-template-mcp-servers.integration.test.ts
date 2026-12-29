/**
 * admin/src/agent-template-mcp-servers.integration.test.ts
 * CFGUX-10.3: MCP servers as template items, against real Postgres: creation
 * seeding with source template, decrypt-then-encrypt credential copies,
 * rotation fan-out, custom-row and tombstone safety, detached agents,
 * unconnected OAuth rows, adoption, orphans and preview equals sync.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import {
  AgentTemplateService,
  type TemplateItemInput,
} from "./agent-templates.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService } from "./agents.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { SystemClock } from "./clock.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { McpOAuthStore } from "./mcp-oauth-store.ts";
import { McpOAuthTokenResolver } from "./mcp-oauth-token-resolver.ts";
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

const SECRET = "made-up-header-secret-1";
const ROTATED = "made-up-header-secret-2";
const URL_DOCS = "https://mcp.example.com/docs";
const URL_OAUTH = "https://mcp.example.com/oauth";

const ITEMS = (secret = SECRET): TemplateItemInput[] => [
  {
    kind: "mcpServer",
    key: "files",
    payload: { transport: "stdio", command: "npx", args: ["-y", "files"] },
  },
  {
    kind: "mcpServer",
    key: "open",
    payload: { transport: "http", url: "https://mcp.example.com/open" },
  },
  {
    kind: "mcpServer",
    key: "docs",
    payload: {
      transport: "http",
      url: URL_DOCS,
      authType: "header",
      credentials: { Authorization: secret },
    },
  },
  {
    kind: "mcpServer",
    key: "calendar",
    payload: { transport: "http", url: URL_OAUTH, authType: "oauth" },
  },
  {
    kind: "mcpServer",
    key: "slack",
    payload: {
      transport: "builtin",
      toolAllowlist: ["post_message", "read_thread"],
      settings: { allowChannels: ["C0123"] },
    },
  },
];

describeOrSkip("template MCP servers (integration)", () => {
  let prisma: PrismaClient;
  let engine: AgentTemplateReconcileService;
  let templates: AgentTemplateService;
  let servers: AgentMcpServerService;
  let app: ReturnType<typeof createAdminApp>;
  let home: string;
  const crypto = makeStrictTokenCrypto("ab".repeat(32));
  if (!crypto) throw new Error("test crypto");

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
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
    home = (
      await prisma.account.create({
        data: { name: "Home", status: "active", maxAgents: 20 },
      })
    ).id;
    engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    templates = new AgentTemplateService(prisma, crypto, registry, engine);
    servers = new AgentMcpServerService(
      prisma,
      crypto,
      SystemClock(),
      new McpOAuthTokenResolver({
        prisma,
        store: new McpOAuthStore(prisma, crypto),
        flow: {
          fetch: (async () => {
            throw new Error("no network in this test");
          }) as unknown as typeof fetch,
          resolve: async () => ["93.184.216.34"],
        },
        clock: SystemClock(),
      }),
    );
    app = createAdminApp({
      agentService: new AgentService(prisma, registry as never),
      agentEnvService: new AgentEnvService(prisma, crypto),
      agentCronJobService: new AgentCronJobService(prisma),
      agentToolService: new AgentToolService(prisma),
      agentTokenService: new AgentTokenService(prisma),
      agentPluginService: new AgentPluginService(prisma),
      agentMemberService: new AgentMemberService(prisma),
      agentMcpServerService: servers,
      specialtyRegistry: registry as never,
      agentTemplateReconcileService: engine,
      prisma,
      provisioner: new NoopAgentProvisioner(),
      sessionSecret: "test-admin-session-secret-32-bytes!",
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    } as unknown as AdminDeps);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const create = async (body: Record<string, unknown> = {}) => {
    const res = await app.request("/agents", {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        specialty: "specialist",
        accountId: home,
        name: `agent-${Math.random().toString(36).slice(2, 8)}`,
        ...body,
      }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  };

  const setItems = (items: TemplateItemInput[]) =>
    templates.replace(
      { kind: "admin" },
      { accountId: home, specialty: "specialist" },
      items,
    );

  const rowsOf = (agentId: string) =>
    prisma.agentMcpServer.findMany({
      where: { agentId },
      orderBy: { name: "asc" },
    });

  const rowOf = async (agentId: string, name: string) =>
    prisma.agentMcpServer.findUniqueOrThrow({
      where: { agentId_name: { agentId, name } },
    });

  const credsOf = (row: { credentialsEncrypted: string | null }) =>
    row.credentialsEncrypted
      ? (JSON.parse(crypto.decrypt(row.credentialsEncrypted)) as Record<
          string,
          string
        >)
      : {};

  it("creates every kind of server from the template with source template", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const rows = await rowsOf(agentId);
    expect(
      rows.map((r) => [r.name, r.transport, r.authType, r.source]),
    ).toEqual([
      ["calendar", "http", "oauth", "template"],
      ["docs", "http", "header", "template"],
      ["files", "stdio", "none", "template"],
      ["open", "http", "none", "template"],
      ["slack", "builtin", "none", "template"],
    ]);
    const docs = await rowOf(agentId, "docs");
    // Decrypt-then-encrypt: the row holds its own ciphertext of the map.
    expect(docs.credentialsEncrypted).not.toContain(SECRET);
    expect(credsOf(docs)).toEqual({ Authorization: SECRET });
    expect(docs.credentialKeys).toEqual(["Authorization"]);
    const stored = await prisma.agentTemplateItem.findFirstOrThrow({
      where: { kind: "mcpServer", key: "docs" },
    });
    expect(JSON.stringify(stored.payload)).not.toContain(SECRET);
    const files = await rowOf(agentId, "files");
    expect(files.command).toBe("npx");
    expect(files.args).toEqual(["-y", "files"]);
    const slack = await rowOf(agentId, "slack");
    expect(slack.builtin).toBe("slack");
    expect(slack.toolAllowlist).toEqual(["post_message", "read_thread"]);
    expect(slack.settings).toMatchObject({ allowChannels: ["C0123"] });
    expect(slack.credentialsEncrypted).toBeNull();
  });

  it("creates an oauth server with no connection and resolves no authorization header", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const calendar = await rowOf(agentId, "calendar");
    expect(calendar.credentialsEncrypted).toBeNull();
    expect(
      await prisma.mcpOAuthConnection.count({
        where: { serverId: calendar.id },
      }),
    ).toBe(0);
    const resolved = await servers.listResolved(agentId);
    const byName = new Map(resolved.map((s) => [s.name, s]));
    expect(byName.get("calendar")?.credentials).toEqual({});
    expect(byName.get("docs")?.credentials).toEqual({ Authorization: SECRET });
    expect(byName.get("open")?.credentials).toEqual({});
  });

  it("rotates a credential on every following agent, never a detached or edited one", async () => {
    await setItems(ITEMS());
    const a = await create();
    const b = await create();
    const edited = await create();
    const detached = await create();
    await engine.setDetached(detached, true);
    const editedRow = await rowOf(edited, "docs");
    await servers.update(edited, editedRow.id, {
      credentials: { Authorization: "made-up-own-secret" },
    });
    const template = (await templates.list({ kind: "admin" }))[0];
    if (!template) throw new Error("no template");

    await templates.putItem({ kind: "admin" }, template.id, {
      kind: "mcpServer",
      key: "docs",
      payload: {
        transport: "http",
        url: URL_DOCS,
        authType: "header",
        credentials: { Authorization: ROTATED },
      },
    });

    for (const id of [a, b]) {
      const row = await rowOf(id, "docs");
      expect(row.source).toBe("template");
      expect(credsOf(row)).toEqual({ Authorization: ROTATED });
    }
    const own = await rowOf(edited, "docs");
    expect(own.source).toBe("custom");
    expect(credsOf(own)).toEqual({ Authorization: "made-up-own-secret" });
    expect(credsOf(await rowOf(detached, "docs"))).toEqual({
      Authorization: SECRET,
    });
  });

  it("keeps the stored credential when the mask is sent back, and masks every read", async () => {
    const { template } = await setItems(ITEMS());
    const read = JSON.stringify(
      await templates.get({ kind: "admin" }, template.id),
    );
    expect(read).not.toContain(SECRET);
    const docs = template.items.find((i) => i.key === "docs");
    expect(docs?.payload.credentials).toEqual({ Authorization: "***" });

    // GET -> edit -> PUT round trip without the secret.
    await templates.replace(
      { kind: "admin" },
      { accountId: home, specialty: "specialist" },
      template.items.map((i) => ({
        kind: i.kind,
        key: i.key,
        payload: i.payload,
      })),
    );
    const agentId = await create();
    expect(credsOf(await rowOf(agentId, "docs"))).toEqual({
      Authorization: SECRET,
    });
  });

  it("tombstones a deleted template row and never brings it back", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const docs = await rowOf(agentId, "docs");
    expect(await servers.delete(agentId, docs.id)).toBe(true);
    const tomb = await rowOf(agentId, "docs");
    expect(tomb).toMatchObject({
      enabled: false,
      source: "custom",
      credentialsEncrypted: null,
    });
    await engine.reconcile(agentId);
    await setItems(ITEMS(ROTATED));
    await engine.sync(agentId);
    expect(await rowOf(agentId, "docs")).toMatchObject({
      enabled: false,
      source: "custom",
      credentialsEncrypted: null,
    });
    expect(
      (await servers.listResolved(agentId)).map((s) => s.name),
    ).not.toContain("docs");
    // Deleting the tombstone itself removes it.
    expect(await servers.delete(agentId, tomb.id)).toBe(true);
    expect(
      await prisma.agentMcpServer.count({ where: { agentId, name: "docs" } }),
    ).toBe(0);
  });

  it("drops the OAuth connection when a template oauth row is tombstoned", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const calendar = await rowOf(agentId, "calendar");
    await prisma.mcpOAuthConnection.create({
      data: {
        serverId: calendar.id,
        issuer: "https://issuer.example.com",
        clientId: "client-1",
        accessTokenEncrypted: crypto.encrypt("access-token"),
        status: "connected",
      },
    });
    expect(await servers.delete(agentId, calendar.id)).toBe(true);
    expect(await rowOf(agentId, "calendar")).toMatchObject({
      enabled: false,
      source: "custom",
    });
    expect(
      await prisma.mcpOAuthConnection.count({
        where: { serverId: calendar.id },
      }),
    ).toBe(0);
  });

  it("leaves custom rows alone, adopts an equal one and removes orphans", async () => {
    const agentId = await create();
    const equal = await servers.create(agentId, {
      name: "docs",
      transport: "http",
      url: URL_DOCS,
      credentials: { Authorization: SECRET },
    });
    const different = await servers.create(agentId, {
      name: "files",
      transport: "stdio",
      command: "uvx",
    });
    const mine = await servers.create(agentId, {
      name: "mine",
      transport: "stdio",
      command: "node",
    });
    // Rows written before this change (and by the agent API) read as custom.
    expect(equal.source).toBe("custom");

    // The template write fans out to the agent.
    await setItems(ITEMS());
    expect(await rowOf(agentId, "docs")).toMatchObject({
      id: equal.id,
      source: "template",
    });
    expect((await rowsOf(agentId)).length).toBe(6);
    expect(await rowOf(agentId, "files")).toMatchObject({
      id: different.id,
      command: "uvx",
      source: "custom",
    });
    expect((await rowOf(agentId, "mine")).id).toBe(mine.id);

    await setItems(ITEMS().filter((i) => i.key !== "docs"));
    expect(
      await prisma.agentMcpServer.count({ where: { agentId, name: "docs" } }),
    ).toBe(0);
    expect((await rowOf(agentId, "mine")).source).toBe("custom");
  });

  it("never adopts an equal custom row that references secrets", async () => {
    const agentId = await create();
    const mine = await servers.create(agentId, {
      name: "docs",
      transport: "http",
      url: URL_DOCS,
      credentials: { Authorization: SECRET },
    });
    // The reference is stored on the row; the reconcile must read it there.
    await prisma.agentMcpServer.update({
      where: { id: mine.id },
      data: { secretHeaders: { "X-Widget": { secret: "WIDGET_TOKEN" } } },
    });

    await setItems(ITEMS());
    expect(await rowOf(agentId, "docs")).toMatchObject({
      id: mine.id,
      source: "custom",
      url: URL_DOCS,
    });
    // A later template URL change must not move where the secret is sent.
    await setItems(
      ITEMS().map((i) =>
        i.key === "docs"
          ? {
              ...i,
              payload: { ...i.payload, url: "https://mcp.example.com/other" },
            }
          : i,
      ),
    );
    expect(await rowOf(agentId, "docs")).toMatchObject({
      id: mine.id,
      source: "custom",
      url: URL_DOCS,
    });
  });

  it("previews exactly what sync applies, writing nothing", async () => {
    const agentId = await create();
    await servers.create(agentId, {
      name: "docs",
      transport: "http",
      url: URL_DOCS,
      credentials: { Authorization: SECRET },
    });
    await servers.create(agentId, {
      name: "files",
      transport: "stdio",
      command: "uvx",
    });
    await engine.setDetached(agentId, true);
    await setItems(ITEMS());
    const before = await rowsOf(agentId);

    const preview = await engine.preview(agentId);
    expect(await rowsOf(agentId)).toEqual(before);
    expect(preview.counts.mcpServer).toEqual({
      created: 3,
      updated: 0,
      adopted: 1,
      deleted: 0,
    });
    expect(preview.leftAlone.mcpServer).toBe(1);

    const synced = await engine.sync(agentId);
    expect(synced.counts.mcpServer).toEqual(preview.counts.mcpServer);
    expect((await rowsOf(agentId)).map((r) => r.name)).toEqual([
      "calendar",
      "docs",
      "files",
      "open",
      "slack",
    ]);
  });

  it("rejects invalid template items with a 422", async () => {
    const http = { transport: "http", url: URL_DOCS };
    const bad: TemplateItemInput[] = [
      { kind: "mcpServer", key: "docs", payload: { transport: "ftp" } },
      {
        kind: "mcpServer",
        key: "chat",
        payload: { transport: "builtin", toolAllowlist: ["post_message"] },
      },
      {
        kind: "mcpServer",
        key: "slack",
        payload: {
          transport: "builtin",
          toolAllowlist: ["post_message"],
          url: URL_DOCS,
        },
      },
      {
        kind: "mcpServer",
        key: "slack",
        payload: { transport: "builtin", toolAllowlist: ["no_such_tool"] },
      },
      {
        kind: "mcpServer",
        key: "slack",
        payload: {
          transport: "builtin",
          toolAllowlist: ["post_message"],
          settings: { nope: 1 },
        },
      },
      {
        kind: "mcpServer",
        key: "docs",
        payload: { ...http, authType: "oauth", credentials: { A: SECRET } },
      },
    ];
    for (const item of bad) {
      const err = await setItems([item]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnprocessableEntityError);
      expect((err as Error).message).not.toContain(SECRET);
    }
    expect(await prisma.agentTemplateItem.count()).toBe(0);
  });

  it("drops a custom row and restores the template one on reset", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const docs = await rowOf(agentId, "docs");
    await servers.delete(agentId, docs.id);
    await engine.reset(agentId, { kind: "mcpServer", key: "docs" });
    const back = await rowOf(agentId, "docs");
    expect(back).toMatchObject({ enabled: true, source: "template" });
    expect(credsOf(back)).toEqual({ Authorization: SECRET });
  });

  const connect = (serverId: string) =>
    prisma.mcpOAuthConnection.create({
      data: {
        serverId,
        issuer: "https://issuer.example.com",
        clientId: "client-1",
        accessTokenEncrypted: crypto.encrypt("access-token"),
        status: "connected",
      },
    });

  it("never removes the rows of a stored item that no longer validates", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const docs = await rowOf(agentId, "docs");
    await connect(docs.id);
    // A stored item that stops validating (e.g. after a validation change).
    await prisma.agentTemplateItem.updateMany({
      where: { kind: "mcpServer", key: "docs" },
      data: { payload: { transport: "ftp" } },
    });
    await engine.sync(agentId);
    expect(await rowOf(agentId, "docs")).toMatchObject({
      id: docs.id,
      source: "template",
    });
    expect(
      await prisma.mcpOAuthConnection.count({ where: { serverId: docs.id } }),
    ).toBe(1);
  });

  it("keeps the oauth authType of a signed-in template row through the reconcile", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const open = await rowOf(agentId, "open");
    // What a successful OAuth callback leaves behind.
    await connect(open.id);
    await prisma.agentMcpServer.update({
      where: { id: open.id },
      data: { authType: "oauth" },
    });
    await engine.sync(agentId);
    expect(await rowOf(agentId, "open")).toMatchObject({
      authType: "oauth",
      source: "template",
    });
    // Once disconnected, the template's authType applies again.
    await prisma.mcpOAuthConnection.deleteMany({
      where: { serverId: open.id },
    });
    await engine.sync(agentId);
    expect((await rowOf(agentId, "open")).authType).toBe("none");
  });

  it("keeps the source when only the identity label is set, and detaches on an edit", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const calendar = await rowOf(agentId, "calendar");
    await servers.update(agentId, calendar.id, {
      identityLabel: "work account",
    });
    expect(await rowOf(agentId, "calendar")).toMatchObject({
      identityLabel: "work account",
      source: "template",
    });
    await servers.update(agentId, calendar.id, { enabled: false });
    expect((await rowOf(agentId, "calendar")).source).toBe("custom");
  });

  it("never deletes another agent's server or its OAuth state", async () => {
    await setItems(ITEMS());
    const a = await create();
    const b = await create();
    const calendar = await rowOf(a, "calendar");
    await connect(calendar.id);
    await prisma.mcpOAuthRequest.create({
      data: {
        serverId: calendar.id,
        stateHash: `state-${calendar.id}`,
        codeVerifierEncrypted: crypto.encrypt("verifier"),
        expectedIssuer: "https://issuer.example.com",
        redirectUri: "https://admin.example.com/callback",
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    expect(await servers.delete(b, calendar.id)).toBe(false);
    expect(await rowOf(a, "calendar")).toMatchObject({
      id: calendar.id,
      enabled: true,
      source: "template",
    });
    expect(
      await prisma.mcpOAuthConnection.count({
        where: { serverId: calendar.id },
      }),
    ).toBe(1);
    expect(
      await prisma.mcpOAuthRequest.count({ where: { serverId: calendar.id } }),
    ).toBe(1);
  });
});
