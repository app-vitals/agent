/**
 * admin/src/agent-template-credential-routes.integration.test.ts
 * CFGUX-10.5: custom credential routes as template items, against real
 * Postgres: creation seeding with source template and decrypt-then-encrypt
 * literal copies, rotation fan-out, custom-row and tombstone safety, detached
 * agents, adoption, orphans, platform routes untouched, rejected sources and
 * preview equals sync.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import type { TemplateItemPayload } from "./agent-template-items.ts";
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
import {
  storeLiteralRoute,
  storeLiteralRouteItem,
} from "./credential-routes.fixtures.ts";
import { UnprocessableEntityError } from "./errors.ts";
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

const SECRET = "made-up-route-literal-1";
const ROTATED = "made-up-route-literal-2";
const UPSTREAM = "https://api.example.com/";
const POLICY = { methods: ["GET"], paths: ["/v1/**"] };

const route = (
  key: string,
  over: Record<string, unknown> = {},
): TemplateItemInput => ({
  kind: "credentialRoute",
  key,
  payload: {
    kind: "http",
    upstream: UPSTREAM,
    policy: POLICY,
    credentialValue: SECRET,
    ...over,
  },
});

const ITEMS = (secret = SECRET): TemplateItemInput[] => [
  route("widgets", { credentialValue: secret }),
  route("mirror", {
    kind: "git",
    upstream: "https://git.example.com/",
    policy: { methods: ["*"], paths: ["/**"] },
    credentialValue: "made-up-mirror-literal",
  }),
];

describeOrSkip("template credential routes (integration)", () => {
  let prisma: PrismaClient;
  let engine: AgentTemplateReconcileService;
  let templates: AgentTemplateService;
  let routes: AgentCredentialRouteService;
  let app: ReturnType<typeof createAdminApp>;
  let home: string;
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
    home = (
      await prisma.account.create({
        data: { name: "Home", status: "active", maxAgents: 20 },
      })
    ).id;
    engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    templates = new AgentTemplateService(prisma, crypto, registry, engine);
    routes = new AgentCredentialRouteService(prisma, crypto, SystemClock());
    app = createAdminApp({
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
    } as unknown as AdminDeps);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const create = async () => {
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
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    return (JSON.parse(text) as { id: string }).id;
  };

  const SCOPE = () => ({ accountId: home, specialty: "specialist" });

  /** Saves through the service, with no help for literal values. */
  const replaceItems = (items: TemplateItemInput[]) =>
    templates.replace({ kind: "admin" }, SCOPE(), items);

  /**
   * Writes each literal as a row stored before new ones were refused, then
   * saves the template through the service with the literal sent as the mask.
   */
  const setItems = async (items: TemplateItemInput[]) => {
    const templateId =
      (await templates.list({ kind: "admin" }))[0]?.id ??
      (await replaceItems([])).template.id;
    const masked: TemplateItemInput[] = [];
    for (const item of items) {
      const payload = item.payload as TemplateItemPayload;
      const value = payload.credentialValue;
      if (typeof value !== "string" || value === "***") {
        masked.push(item);
        continue;
      }
      await storeLiteralRouteItem(
        prisma,
        crypto,
        templateId,
        item.key,
        payload,
      );
      masked.push({
        ...item,
        payload: { ...payload, credentialValue: "***" },
      });
    }
    return replaceItems(masked);
  };

  const rowsOf = (agentId: string) =>
    prisma.agentCredentialRoute.findMany({
      where: { agentId },
      orderBy: { name: "asc" },
    });

  const rowOf = (agentId: string, name: string) =>
    prisma.agentCredentialRoute.findUniqueOrThrow({
      where: { agentId_name: { agentId, name } },
    });

  const literalOf = (row: { literalEncrypted: string | null }) =>
    row.literalEncrypted ? crypto.decrypt(row.literalEncrypted) : null;

  const resolvedLiteral = async (agentId: string, name: string) =>
    (await routes.listResolved(agentId)).find((r) => r.name === name)
      ?.credential.value;

  it("creates the routes from the template with source template and encrypted literals", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const rows = await rowsOf(agentId);
    expect(rows.map((r) => [r.name, r.kind, r.sourceKind, r.source])).toEqual([
      ["mirror", "git", "literal", "template"],
      ["widgets", "http", "literal", "template"],
    ]);
    const widgets = await rowOf(agentId, "widgets");
    // Decrypt-then-encrypt: the row holds its own ciphertext of the literal.
    expect(widgets.literalEncrypted).not.toContain(SECRET);
    expect(literalOf(widgets)).toBe(SECRET);
    expect(widgets.upstream).toBe(UPSTREAM);
    expect(widgets.policy).toEqual(POLICY);
    const stored = await prisma.agentTemplateItem.findFirstOrThrow({
      where: { kind: "credentialRoute", key: "widgets" },
    });
    expect(JSON.stringify(stored.payload)).not.toContain(SECRET);
    expect(stored.payload).not.toMatchObject({ credentialValue: SECRET });
    expect(await resolvedLiteral(agentId, "widgets")).toBe(SECRET);
    // Reads stay masked and carry the source.
    const listed = (await routes.list(agentId)).find(
      (r) => r.name === "widgets",
    );
    expect(listed?.source).toBe("template");
    expect(JSON.stringify(await routes.list(agentId))).not.toContain(SECRET);
  });

  it("never creates or changes a platform-generated route", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const names = (await rowsOf(agentId)).map((r) => r.name);
    for (const platform of ["task-store", "admin", "chat", "git", "gh"]) {
      expect(names).not.toContain(platform);
    }
    // A stored item named like a platform route (written before validation
    // existed) is skipped, never written.
    const template = (await templates.list({ kind: "admin" }))[0];
    if (!template) throw new Error("no template");
    await prisma.agentTemplateItem.create({
      data: {
        templateId: template.id,
        kind: "credentialRoute",
        key: "gh",
        payload: {
          kind: "gh",
          upstream: "https://api.github.com/",
          policy: { methods: ["*"], paths: ["/**"] },
          credentialValue: crypto.encrypt(SECRET),
        },
      },
    });
    await engine.sync(agentId);
    expect(
      await prisma.agentCredentialRoute.count({
        where: { agentId, name: "gh" },
      }),
    ).toBe(0);
  });

  it("rotates the literal on every following agent, never a detached or edited one", async () => {
    await setItems(ITEMS());
    const a = await create();
    const b = await create();
    const edited = await create();
    const detached = await create();
    await engine.setDetached(detached, true);
    const editedRow = await rowOf(edited, "widgets");
    await expect(
      routes.update(edited, editedRow.id, {
        credentialValue: "made-up-own-literal",
      }),
    ).rejects.toThrow(UnprocessableEntityError);
    await prisma.agentCredentialRoute.update({
      where: { id: editedRow.id },
      data: {
        source: "custom",
        literalEncrypted: crypto.encrypt("made-up-own-literal"),
      },
    });
    const template = (await templates.list({ kind: "admin" }))[0];
    if (!template) throw new Error("no template");

    const refused = await templates
      .putItem(
        { kind: "admin" },
        template.id,
        route("widgets", { credentialValue: ROTATED }),
      )
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(UnprocessableEntityError);
    expect((refused as Error).message).not.toContain(ROTATED);
    expect(literalOf(await rowOf(a, "widgets"))).toBe(SECRET);

    // A stored value that changed under the template still fans out.
    await storeLiteralRouteItem(
      prisma,
      crypto,
      template.id,
      "widgets",
      route("widgets", { credentialValue: ROTATED })
        .payload as TemplateItemPayload,
    );
    const saved = await templates.putItem(
      { kind: "admin" },
      template.id,
      route("widgets", { credentialValue: "***" }),
    );
    expect(saved.rotated).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(ROTATED);

    for (const id of [a, b]) {
      const row = await rowOf(id, "widgets");
      expect(row.source).toBe("template");
      expect(literalOf(row)).toBe(ROTATED);
      expect(await resolvedLiteral(id, "widgets")).toBe(ROTATED);
    }
    const own = await rowOf(edited, "widgets");
    expect(own.source).toBe("custom");
    expect(literalOf(own)).toBe("made-up-own-literal");
    expect(literalOf(await rowOf(detached, "widgets"))).toBe(SECRET);

    // Sending the mask back is not a rotation.
    const again = await templates.putItem(
      { kind: "admin" },
      template.id,
      route("widgets", { credentialValue: "***" }),
    );
    expect(again.rotated).toBeUndefined();
    expect(literalOf(await rowOf(a, "widgets"))).toBe(ROTATED);
  });

  it("refuses a rotation by a whole-template replace and keeps following agents", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    await expect(replaceItems(ITEMS(ROTATED))).rejects.toThrow(
      UnprocessableEntityError,
    );
    expect(literalOf(await rowOf(agentId, "widgets"))).toBe(SECRET);
  });

  it("keeps the stored literal when the mask is sent back, and masks every read", async () => {
    const { template } = await setItems(ITEMS());
    expect(
      JSON.stringify(await templates.get({ kind: "admin" }, template.id)),
    ).not.toContain(SECRET);
    const widgets = template.items.find((i) => i.key === "widgets");
    expect(widgets?.payload.credentialValue).toBe("***");
    // GET -> edit -> PUT round trip without the literal.
    const out = await setItems(
      template.items.map((i) => ({
        kind: i.kind,
        key: i.key,
        payload: i.payload,
      })),
    );
    expect(out.template.rotated).toBeUndefined();
    const agentId = await create();
    expect(literalOf(await rowOf(agentId, "widgets"))).toBe(SECRET);
  });

  it("tombstones a deleted template row and never brings it back", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const widgets = await rowOf(agentId, "widgets");
    expect(await routes.delete(agentId, widgets.id)).toBe(true);
    const tomb = await rowOf(agentId, "widgets");
    expect(tomb).toMatchObject({
      enabled: false,
      source: "custom",
      literalEncrypted: null,
    });
    await engine.reconcile(agentId);
    await setItems(ITEMS(ROTATED));
    await engine.sync(agentId);
    expect(await rowOf(agentId, "widgets")).toMatchObject({
      enabled: false,
      source: "custom",
      literalEncrypted: null,
    });
    expect(
      (await routes.listResolved(agentId)).map((r) => r.name),
    ).not.toContain("widgets");
    // Deleting the tombstone itself removes it.
    expect(await routes.delete(agentId, tomb.id)).toBe(true);
    expect(
      await prisma.agentCredentialRoute.count({
        where: { agentId, name: "widgets" },
      }),
    ).toBe(0);
  });

  it("detaches a row on an edit and never deletes another agent's route", async () => {
    await setItems(ITEMS());
    const a = await create();
    const b = await create();
    const widgets = await rowOf(a, "widgets");
    expect(await routes.delete(b, widgets.id)).toBe(false);
    expect(await rowOf(a, "widgets")).toMatchObject({
      id: widgets.id,
      enabled: true,
      source: "template",
    });
    await routes.update(a, widgets.id, { enabled: false });
    expect((await rowOf(a, "widgets")).source).toBe("custom");
    await engine.sync(a);
    expect((await rowOf(a, "widgets")).enabled).toBe(false);
  });

  it("leaves custom rows alone, adopts an equal one and removes orphans", async () => {
    const agentId = await create();
    const equal = await storeLiteralRoute(prisma, crypto, agentId, {
      name: "widgets",
      kind: "http",
      upstream: UPSTREAM,
      credentialSource: "literal",
      credentialValue: SECRET,
      policy: POLICY,
    });
    const different = await storeLiteralRoute(prisma, crypto, agentId, {
      name: "mirror",
      kind: "git",
      upstream: "https://git.example.com/",
      credentialSource: "literal",
      credentialValue: "made-up-own-literal",
      policy: { methods: ["*"], paths: ["/**"] },
    });
    const mine = await storeLiteralRoute(prisma, crypto, agentId, {
      name: "mine",
      kind: "http",
      upstream: "https://mine.example.com",
      credentialSource: "literal",
      credentialValue: "made-up-mine-literal",
      policy: POLICY,
    });
    // Rows written before this change (and by the agent API) read as custom.
    expect(equal.source).toBe("custom");

    await setItems(ITEMS());
    expect(await rowOf(agentId, "widgets")).toMatchObject({
      id: equal.id,
      source: "template",
    });
    expect(await rowOf(agentId, "mirror")).toMatchObject({
      id: different.id,
      source: "custom",
    });
    expect(literalOf(await rowOf(agentId, "mirror"))).toBe(
      "made-up-own-literal",
    );
    expect((await rowOf(agentId, "mine")).id).toBe(mine.id);

    await setItems(ITEMS().filter((i) => i.key !== "widgets"));
    expect(
      await prisma.agentCredentialRoute.count({
        where: { agentId, name: "widgets" },
      }),
    ).toBe(0);
    expect((await rowOf(agentId, "mine")).source).toBe("custom");
  });

  it("previews exactly what sync applies, names a rotation and writes nothing", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    await storeLiteralRoute(prisma, crypto, agentId, {
      name: "other",
      kind: "http",
      upstream: UPSTREAM,
      credentialSource: "literal",
      credentialValue: SECRET,
      policy: POLICY,
    });
    await engine.setDetached(agentId, true);
    await setItems([
      ...ITEMS(ROTATED),
      route("other"),
      route("fresh", { credentialValue: "made-up-fresh-literal" }),
    ]);
    const before = await rowsOf(agentId);

    const preview = await engine.preview(agentId);
    expect(await rowsOf(agentId)).toEqual(before);
    expect(preview.counts.credentialRoute).toEqual({
      created: 1,
      updated: 1,
      adopted: 1,
      deleted: 0,
    });
    expect(preview.rotated).toEqual([
      { kind: "credentialRoute", key: "widgets" },
    ]);
    expect(preview.leftAlone.credentialRoute).toBe(0);
    const text = JSON.stringify(preview);
    for (const v of [SECRET, ROTATED, "made-up-fresh-literal"]) {
      expect(text).not.toContain(v);
    }

    const synced = await engine.sync(agentId);
    expect(synced.counts.credentialRoute).toEqual(
      preview.counts.credentialRoute,
    );
    expect(synced.rotated).toEqual(preview.rotated);
    expect((await rowsOf(agentId)).map((r) => [r.name, r.source])).toEqual([
      ["fresh", "template"],
      ["mirror", "template"],
      ["other", "template"],
      ["widgets", "template"],
    ]);
    expect(literalOf(await rowOf(agentId, "widgets"))).toBe(ROTATED);
  });

  it("rejects invalid template items with a 422 and stores nothing", async () => {
    const bad: TemplateItemInput[] = [
      route("widgets", { credentialSource: "agent-env:WIDGET_KEY" }),
      route("mirror", {
        kind: "git",
        credentialSource: "github-app",
        credentialValue: undefined,
      }),
      route("widgets", { credentialSource: "platform:slack-bot" }),
      route("admin"),
      route("task-store"),
      route("widgets", { upstream: "not a url" }),
      route("widgets", { upstream: "ftp://api.example.com" }),
      route("widgets", { policy: { methods: ["GET"], paths: ["v1"] } }),
      route("widgets", { policy: { methods: [], paths: ["/"] } }),
      route("widgets", { credentialValue: "***" }),
    ];
    for (const item of bad) {
      const err = await replaceItems([item]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnprocessableEntityError);
      expect((err as Error).message).not.toContain(SECRET);
    }
    expect(await prisma.agentTemplateItem.count()).toBe(0);
  });

  it("drops a tombstone and restores the template row on reset", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const widgets = await rowOf(agentId, "widgets");
    await routes.delete(agentId, widgets.id);
    await engine.reset(agentId, { kind: "credentialRoute", key: "widgets" });
    const back = await rowOf(agentId, "widgets");
    expect(back).toMatchObject({ enabled: true, source: "template" });
    expect(literalOf(back)).toBe(SECRET);
  });

  it("never removes the rows of a stored item that no longer validates", async () => {
    await setItems(ITEMS());
    const agentId = await create();
    const widgets = await rowOf(agentId, "widgets");
    await prisma.agentTemplateItem.updateMany({
      where: { kind: "credentialRoute", key: "widgets" },
      data: { payload: { kind: "ftp" } },
    });
    await engine.sync(agentId);
    expect(await rowOf(agentId, "widgets")).toMatchObject({
      id: widgets.id,
      source: "template",
    });
    expect(literalOf(await rowOf(agentId, "widgets"))).toBe(SECRET);
  });

  it("copies env variable names to agents and keeps them unless cleared", async () => {
    const names = { urlEnvVar: "WIDGET_URL", tokenEnvVar: "WIDGET_TOKEN" };
    const { template } = await setItems([route("widgets", names)]);
    const agentId = await create();
    expect(await rowOf(agentId, "widgets")).toMatchObject(names);

    // A save that does not name them (the templates form) keeps them.
    const saved = await templates.putItem(
      { kind: "admin" },
      template.id,
      route("widgets", { credentialValue: "***" }),
    );
    expect(saved.items[0]?.payload).toMatchObject(names);
    expect(await rowOf(agentId, "widgets")).toMatchObject(names);
    await setItems([route("widgets", { credentialValue: "***" })]);
    expect(await rowOf(agentId, "widgets")).toMatchObject(names);

    // Names cannot ride along to a kind that has none.
    await expect(
      templates.putItem(
        { kind: "admin" },
        template.id,
        route("widgets", { kind: "git", credentialValue: "***" }),
      ),
    ).rejects.toThrow("urlEnvVar");

    await templates.putItem(
      { kind: "admin" },
      template.id,
      route("widgets", {
        credentialValue: "***",
        urlEnvVar: null,
        tokenEnvVar: null,
      }),
    );
    expect(await rowOf(agentId, "widgets")).toMatchObject({
      urlEnvVar: null,
      tokenEnvVar: null,
    });
  });

  describe("npm routes", () => {
    const npm = (key: string, over: Record<string, unknown> = {}) =>
      route(key, {
        kind: "npm",
        policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
        scopes: ["@example-scope"],
        ...over,
      });

    it("creates the agent's route with its scopes", async () => {
      await setItems([npm("packages")]);
      const agentId = await create();
      const row = await rowOf(agentId, "packages");
      expect(row.kind).toBe("npm");
      expect(row.scopes).toEqual(["@example-scope"]);
      expect(row.publicUpstream).toBe("https://registry.npmjs.org/");
    });

    it("refuses a second npm item, on replace and on a single put", async () => {
      await expect(setItems([npm("one"), npm("two")])).rejects.toThrow(
        "only one npm route",
      );
      const { template } = await setItems([npm("one")]);
      await expect(
        templates.putItem(
          { kind: "admin" },
          template.id,
          npm("two", {
            credentialValue: undefined,
            credentialSource: "secret:EXAMPLE_TOKEN",
            secretScope: "shared",
          }),
        ),
      ).rejects.toThrow("only one npm route");
      await templates.putItem({ kind: "admin" }, template.id, npm("one"));
    });

    it("leaves a hand-added npm route in place and reports the conflict", async () => {
      await setItems([]);
      const agentId = await create();
      await storeLiteralRoute(prisma, crypto, agentId, {
        name: "mine",
        kind: "npm",
        upstream: "https://own.example.com",
        credentialSource: "literal",
        credentialValue: ROTATED,
        scopes: ["@mine"],
        policy: { methods: ["GET"], paths: ["/**"] },
      });
      await setItems([npm("packages")]);
      expect((await rowsOf(agentId)).map((r) => r.name)).toEqual(["mine"]);
      const result = await engine.reconcile(agentId);
      expect(result.conflicts).toContainEqual({
        kind: "credentialRoute",
        key: "packages",
        reason: "npm_route_exists",
      });
    });

    it("lets the agent add its own only after removing the template's", async () => {
      await setItems([npm("packages")]);
      const agentId = await create();
      const own = {
        name: "mine",
        kind: "npm" as const,
        upstream: "https://own.example.com",
        credentialSource: "secret:EXAMPLE_TOKEN",
        scopes: ["@mine"],
        policy: { methods: ["GET"], paths: ["/**"] },
      };
      await expect(routes.create(agentId, own)).rejects.toThrow("only one");
      await routes.delete(agentId, (await rowOf(agentId, "packages")).id);
      await routes.create(agentId, own);
      await engine.reconcile(agentId);
      expect(
        (await rowsOf(agentId)).filter((r) => r.enabled).map((r) => r.name),
      ).toEqual(["mine"]);
    });
  });
});
