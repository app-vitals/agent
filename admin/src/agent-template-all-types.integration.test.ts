/**
 * admin/src/agent-template-all-types.integration.test.ts
 * Converting an account's all-types template into its per-type templates,
 * against real Postgres. The comparison test puts every item kind on both
 * layers and checks that each agent's Sync preview, stored rows, delivered
 * secrets and creation-time settings are the same before and after.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { convertAllTypesTemplates } from "./agent-template-all-types.ts";
import {
  AGENT_TEMPLATE_ITEM_KINDS,
  type AgentTemplateItemKind,
} from "./agent-template-items.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import {
  AgentTemplateService,
  type TemplateItemInput,
} from "./agent-templates.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { SystemClock } from "./clock.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SecretStoreService } from "./secret-store.ts";
import type { SpecialtyDefaultsResolver } from "./specialty-defaults.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ADMIN = { kind: "admin" } as const;
/** Built in, declared by an extension, and one only its agent still names. */
const TYPES = ["specialist", "helper"] as const;
const RETIRED = "retired-type";

const base = new SpecialtyTypes({ defaultTypeName: "specialist" });
const registry = {
  getType: (s: string) => base.getType(s),
  tryGetType: (s: string) => base.tryGetType(s),
  listTypes: () => [
    ...base.listTypes(),
    { name: "helper", displayName: "Helper" },
  ],
  hasExtensionType: (s: string) => s === "helper",
};
const defaults: SpecialtyDefaultsResolver = (specialty) =>
  specialty === "helper" || specialty === "specialist"
    ? {
        tools: ["Read", "Bash", "Monitor"],
        crons: [{ name: "tick", schedule: "0 * * * *", prompt: "default" }],
      }
    : undefined;

const route = (extra: Record<string, unknown>) => ({
  kind: "http",
  upstream: "https://api.example.com",
  policy: { methods: ["GET"], paths: ["/v1/**"] },
  ...extra,
});
const secretRoute = (name: string, secretScope: "shared" | "agent") =>
  route({ credentialSource: `secret:${name}`, secretScope });

/** At least one item of every kind, with disabled and secret variants. */
const ALL_TYPES_ITEMS: TemplateItemInput[] = [
  { kind: "env", key: "PLAIN", payload: { value: "all" } },
  {
    kind: "env",
    key: "HIDDEN",
    payload: { value: "all-hidden", secret: true },
  },
  { kind: "env", key: "BOTH", payload: { value: "all" } },
  { kind: "tool", key: "Grep" },
  { kind: "tool", key: "Bash", payload: { enabled: false } },
  { kind: "plugin", key: "one@example", payload: { version: "1.0.0" } },
  { kind: "plugin", key: "off@example", payload: { enabled: false } },
  { kind: "marketplace", key: "example", payload: { source: "example-org/p" } },
  {
    kind: "cron",
    key: "daily",
    payload: { schedule: "0 9 * * *", prompt: "all", channel: "C1" },
  },
  // Overrides a default (system) cron.
  {
    kind: "cron",
    key: "tick",
    payload: { schedule: "5 * * * *", prompt: "all" },
  },
  { kind: "setting", key: "minConfidence", payload: { value: 60 } },
  { kind: "setting", key: "maxFindings", payload: { value: 9 } },
  {
    kind: "setting",
    key: "reviewAuthorAllowlist",
    payload: { value: ["octocat"] },
  },
  { kind: "setting", key: "githubAppWorkflows", payload: { value: true } },
  {
    kind: "phaseMethodology",
    key: "review",
    payload: { subagentType: "base:one" },
  },
  { kind: "repo", key: "example-org/alpha", payload: {} },
  { kind: "repo", key: "example-org/beta", payload: {} },
  { kind: "member", key: "person@example.com", payload: {} },
  {
    kind: "mcpServer",
    key: "docs",
    payload: {
      transport: "http",
      url: "https://mcp.example.com/mcp",
      authType: "header",
      credentials: { "X-Api-Key": "made-up-header" },
    },
  },
  {
    kind: "mcpServer",
    key: "wiki",
    payload: {
      transport: "http",
      url: "https://wiki.example.com/mcp",
      secretHeaders: { "X-Api-Key": { secret: "WIKI_TOKEN" } },
      secretScope: "shared",
    },
  },
  {
    kind: "credentialRoute",
    key: "literal",
    payload: route({
      credentialValue: "made-up-literal",
      urlEnvVar: "LITERAL_URL",
      tokenEnvVar: "LITERAL_TOKEN",
    }),
  },
  {
    kind: "credentialRoute",
    key: "widgets",
    payload: secretRoute("WIDGET_TOKEN", "shared"),
  },
  {
    kind: "credentialRoute",
    key: "gadgets",
    payload: secretRoute("GADGET_TOKEN", "agent"),
  },
];

/** What the specialist template already sets: these win and stay. */
const SPECIALIST_ITEMS: TemplateItemInput[] = [
  { kind: "env", key: "BOTH", payload: { value: "type" } },
  { kind: "env", key: "ONLY_TYPE", payload: { value: "type" } },
  { kind: "tool", key: "Grep", payload: { enabled: false } },
  { kind: "setting", key: "minConfidence", payload: { value: 80 } },
  {
    kind: "cron",
    key: "daily",
    payload: { schedule: "0 7 * * *", prompt: "type" },
  },
  // Replaces the all-types route, which was the only user of WIDGET_TOKEN.
  {
    kind: "credentialRoute",
    key: "widgets",
    payload: route({ credentialValue: "made-up-type-literal" }),
  },
];

describeOrSkip("all-types template conversion (integration)", () => {
  let prisma: PrismaClient;
  const crypto = makeStrictTokenCrypto("ab".repeat(32));
  if (!crypto) throw new Error("test crypto");
  let store: SecretStoreService;
  let engine: AgentTemplateReconcileService;
  let templates: AgentTemplateService;
  let account: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.adminAuditEvent.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    store = new SecretStoreService(prisma, crypto);
    engine = new AgentTemplateReconcileService(
      prisma,
      crypto,
      registry,
      defaults,
    );
    engine.setSecretStore(store);
    templates = new AgentTemplateService(prisma, crypto, registry, engine);
    account = await mkAccount("Doohickey");
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const mkAccount = async (name: string) =>
    (await prisma.account.create({ data: { name, maxAgents: 50 } })).id;
  const mkAgent = async (name: string, data: Record<string, unknown> = {}) =>
    (await prisma.agent.create({ data: { accountId: account, name, ...data } }))
      .id;
  /** An all-types template as an earlier release left it, with `items`. */
  async function allTypes(items: TemplateItemInput[], accountId = account) {
    const { id } = await prisma.agentTemplate.create({ data: { accountId } });
    await templates.replace(ADMIN, { accountId }, items);
    return id;
  }

  function convert(client: PrismaClient = prisma) {
    const lines: string[] = [];
    const push = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    return convertAllTypesTemplates({
      prisma: client,
      registry,
      recorder: new AuditRecorder({ prisma: client, log: () => {} }),
      logger: { log: push, error: push },
    }).then((result) => ({ result, lines }));
  }

  const templateRows = (where: Record<string, unknown> = {}) =>
    prisma.agentTemplate.findMany({
      where,
      include: {
        items: { orderBy: [{ kind: "asc" }, { key: "asc" }] },
        secretAttachments: { include: { secret: { select: { name: true } } } },
      },
      orderBy: [{ accountId: "asc" }, { specialty: "asc" }],
    });

  /** Drops ids and times: rows a preview or conversion may legitimately renumber. */
  const plain = (rows: object[]) =>
    rows
      .map((r) => {
        const {
          id: _i,
          createdAt: _c,
          updatedAt: _u,
          ...rest
        } = r as Record<string, unknown>;
        return JSON.stringify(rest);
      })
      .sort();

  /** Everything that decides what one agent runs with. */
  async function effective(agentId: string) {
    const where = { where: { agentId } };
    const agent = await prisma.agent.findUniqueOrThrow({
      where: { id: agentId },
    });
    const merged = await engine.resolveMerged(agent);
    const routes = await new AgentCredentialRouteService(
      prisma,
      crypto as never,
      SystemClock(),
      undefined,
      undefined,
      undefined,
      store,
    ).listResolved(agentId);
    const servers = await new AgentMcpServerService(
      prisma,
      crypto as never,
      SystemClock(),
      undefined,
      store,
    ).listResolved(agentId);
    return {
      preview: await engine.preview(agentId),
      // Items by kind and key; the layer name is the only thing that moves.
      merged: Object.entries(merged ?? {}).map(([kind, items]) => [
        kind,
        [...items.values()]
          .map((i) => [
            i.key,
            JSON.stringify(i.payload),
            i.layer === "specialty-default" ? "default" : "template",
          ])
          .sort(),
      ]),
      secrets: (await store.listEffectiveSecrets(agentId)).map(
        ({ attachmentId: _a, ...rest }) => rest,
      ),
      status: await engine.secretStatus(agentId),
      delivered: [
        ...routes.map((r) => [r.name, r.credential.value]),
        ...servers.map((s) => [s.name, JSON.stringify(s.credentials)]),
      ],
      agent: { ...agent, updatedAt: null },
      rows: [
        plain(await prisma.agentEnv.findMany(where)),
        plain(await prisma.agentTool.findMany(where)),
        plain(await prisma.agentPlugin.findMany(where)),
        plain(await prisma.agentMarketplace.findMany(where)),
        plain(await prisma.agentCronJob.findMany(where)),
        plain(await prisma.agentMcpServer.findMany(where)),
        plain(await prisma.agentCredentialRoute.findMany(where)),
      ],
    };
  }

  /** What a new agent of `specialty` is created with. */
  async function creation(specialty: string) {
    const scope = { accountId: account, specialty };
    return {
      settings: await engine.resolveSettings(scope),
      provisioning: await engine.resolveProvisioningSettings(scope),
      repos: (await engine.resolveRepos(scope)).sort(),
      members: (await engine.resolveMembers(scope)).sort(),
    };
  }

  it("leaves every agent's preview, rows, secrets and creation settings unchanged", async () => {
    const present = new Set(ALL_TYPES_ITEMS.map((i) => i.kind));
    expect([...present].sort()).toEqual(
      ([...AGENT_TEMPLATE_ITEM_KINDS] as AgentTemplateItemKind[]).sort(),
    );
    await prisma.accountMember.create({
      data: { accountId: account, email: "person@example.com", role: "member" },
    });
    for (const name of ["WIDGET_TOKEN", "WIKI_TOKEN", "HAND_TOKEN"]) {
      await store.createAccountSecret(account, {
        name,
        value: `made-up-${name}`,
      });
    }
    const hand = await prisma.accountSecret.findFirstOrThrow({
      where: { name: "HAND_TOKEN" },
    });

    const follower = await mkAgent("follower");
    const customized = await mkAgent("customized", { minConfidence: 42 });
    const helper = await mkAgent("helper", { specialty: "helper" });
    const retired = await mkAgent("retired", { specialty: RETIRED });
    const detached = await mkAgent("detached", { templateDetached: true });
    await prisma.agentEnv.create({
      data: {
        agentId: customized,
        key: "PLAIN",
        value: crypto.encrypt("own"),
        source: "custom",
      },
    });
    await prisma.agentTool.create({
      data: {
        agentId: customized,
        pattern: "Grep",
        enabled: false,
        source: "custom",
      },
    });
    await store.setAgentSecret(customized, "GADGET_TOKEN", {
      value: "made-up-own",
    });

    const allId = await allTypes(ALL_TYPES_ITEMS);
    await templates.replace(
      ADMIN,
      { accountId: account, specialty: "specialist" },
      SPECIALIST_ITEMS,
    );
    // Attached by hand, exposed: no item keeps it.
    await store.attachAccountSecret(account, hand.id, {
      templateId: allId,
      delivery: "exposed",
    });
    await engine.sync(follower);
    // Never reconciled: its preview still has everything to do.
    const fresh = await mkAgent("fresh");

    const agents = { follower, customized, helper, retired, detached, fresh };
    const snapshot = async () => {
      const out: Record<string, unknown> = {};
      for (const [name, id] of Object.entries(agents))
        out[name] = await effective(id);
      for (const type of TYPES) out[`new ${type}`] = await creation(type);
      return out;
    };
    const before = await snapshot();
    // The comparison is not vacuous.
    const first = before.fresh as Awaited<ReturnType<typeof effective>>;
    expect(first.preview.counts.credentialRoute?.created).toBe(3);
    expect(first.preview.counts.mcpServer?.created).toBe(2);
    expect(first.preview.counts.env.created).toBe(4);
    expect(first.secrets.map((s) => [s.name, s.delivery])).toEqual([
      ["HAND_TOKEN", "exposed"],
      ["WIDGET_TOKEN", "broker"],
      ["WIKI_TOKEN", "broker"],
    ]);

    const { result, lines } = await convert();
    expect(result.skipped).toEqual([]);
    expect(result.converted).toEqual([
      {
        accountId: account,
        templateId: allId,
        types: ["helper", RETIRED, "specialist"],
        created: ["helper", RETIRED],
        copied: ALL_TYPES_ITEMS.length * 3 - 5,
        kept: 5,
        attachments: 9,
      },
    ]);
    expect(lines.join("\n")).not.toContain("made-up");

    expect(await snapshot()).toEqual(before);
    // A later fan-out has nothing to change either.
    await engine.reconcileScope({ accountId: account, specialty: null });
    const again = await snapshot();
    expect((again.follower as { rows: unknown }).rows).toEqual(
      (before.follower as { rows: unknown }).rows,
    );
    expect(
      await prisma.agentTemplate.count({ where: { specialty: null } }),
    ).toBe(0);
  });

  it("keeps an item's owner and its stored value as it is", async () => {
    const id = await allTypes([
      {
        kind: "env",
        key: "HIDDEN",
        payload: { value: "made-up", secret: true },
      },
      { kind: "tool", key: "Grep" },
    ]);
    await prisma.agentTemplateItem.updateMany({
      where: { templateId: id, kind: "tool" },
      data: { managedBy: "helm" },
    });
    const [before] = await templateRows();
    await convert();
    const after = await templateRows();
    expect(after.map((t) => t.specialty)).toEqual(["helper", "specialist"]);
    for (const t of after) {
      expect(
        t.items.map((i) => [i.kind, i.key, i.payload, i.managedBy]),
      ).toEqual(
        (before?.items ?? []).map((i) => [
          i.kind,
          i.key,
          i.payload,
          i.managedBy,
        ]),
      );
    }
  });

  it("keeps a secret only the all-types template attached when the type replaced its item", async () => {
    await store.createAccountSecret(account, {
      name: "WIDGET_TOKEN",
      value: "made-up",
    });
    await allTypes([
      {
        kind: "credentialRoute",
        key: "widgets",
        payload: secretRoute("WIDGET_TOKEN", "shared"),
      },
    ]);
    await templates.replace(
      ADMIN,
      { accountId: account, specialty: "specialist" },
      [
        {
          kind: "credentialRoute",
          key: "widgets",
          payload: route({ credentialValue: "made-up" }),
        },
      ],
    );
    await convert();
    const managed = Object.fromEntries(
      (await templateRows()).map((t) => [
        t.specialty,
        t.secretAttachments.map((a) => a.managedBy),
      ]),
    );
    // Helper's item keeps it; nothing in the specialist template does, so it
    // is held as attached by hand and survives the next item write.
    expect(managed).toEqual({ helper: ["template-item"], specialist: [null] });
    const agent = await mkAgent("a");
    const [t] = await templates.list(ADMIN, { specialty: "specialist" });
    await templates.putItem(ADMIN, t?.id as string, {
      kind: "tool",
      key: "Glob",
    });
    expect(
      (await store.listEffectiveSecrets(agent)).map((s) => s.name),
    ).toEqual(["WIDGET_TOKEN"]);
  });

  it("keeps the type template's own delivery of a secret both attach", async () => {
    const secret = await store.createAccountSecret(account, {
      name: "HAND_TOKEN",
      value: "made-up",
    });
    const agent = await mkAgent("a");
    const id = await allTypes([]);
    const { template } = await templates.replace(
      ADMIN,
      { accountId: account, specialty: "specialist" },
      [],
    );
    await store.attachAccountSecret(account, secret.id, {
      templateId: id,
      delivery: "exposed",
    });
    await store.attachAccountSecret(account, secret.id, {
      templateId: template.id,
      delivery: "broker",
    });
    await convert();
    expect((await store.listEffectiveSecrets(agent))[0]?.delivery).toBe(
      "broker",
    );
  });

  it("converts each account from its own template only", async () => {
    const other = await mkAccount("Other");
    const untouched = await mkAccount("Untouched");
    await allTypes([{ kind: "env", key: "A", payload: { value: "1" } }]);
    await allTypes([{ kind: "env", key: "B", payload: { value: "2" } }], other);
    await prisma.agent.create({
      data: { accountId: other, name: "o", specialty: RETIRED },
    });
    await convert();
    const keys = async (accountId: string) =>
      (await templateRows({ accountId })).map((t) => [
        t.specialty,
        t.items.map((i) => i.key),
      ]);
    expect(await keys(account)).toEqual([
      ["helper", ["A"]],
      ["specialist", ["A"]],
    ]);
    expect(await keys(other)).toEqual([
      ["helper", ["B"]],
      [RETIRED, ["B"]],
      ["specialist", ["B"]],
    ]);
    expect(await keys(untouched)).toEqual([]);
  });

  it("does nothing on a second run, also after an owner removes a converted item", async () => {
    await allTypes([{ kind: "env", key: "A", payload: { value: "1" } }]);
    await convert();
    const [t] = await templates.list(ADMIN, { specialty: "specialist" });
    await templates.deleteItem(ADMIN, t?.id as string, "env", "A");
    const before = await templateRows();
    const { result, lines } = await convert();
    expect(result).toEqual({ converted: [], skipped: [] });
    expect(lines).toEqual([]);
    expect(await templateRows()).toEqual(before);
  });

  it("removes an empty all-types template without creating others", async () => {
    await allTypes([]);
    await convert();
    expect(await templateRows()).toEqual([]);
  });

  it("converts once when two replicas boot together", async () => {
    await allTypes(ALL_TYPES_ITEMS.filter((i) => i.kind === "env"));
    const second = createAdminPrismaClient(TEST_DB as string);
    try {
      const [a, b] = await Promise.all([convert(), convert(second)]);
      expect(a.result.converted.length + b.result.converted.length).toBe(1);
      expect([...a.result.skipped, ...b.result.skipped]).toEqual([]);
    } finally {
      await second.$disconnect();
    }
    expect((await templateRows()).map((t) => t.items.length)).toEqual([3, 3]);
  });

  it("leaves the template in place and reports it when repo order would change the result", async () => {
    const id = await allTypes([
      { kind: "repo", key: "example-org/app", payload: {} },
      { kind: "env", key: "A", payload: { value: "1" } },
    ]);
    // Same clone folder: only the first of the two reaches an agent.
    await templates.replace(
      ADMIN,
      { accountId: account, specialty: "specialist" },
      [{ kind: "repo", key: "other-org/app", payload: {} }],
    );
    const other = await mkAccount("Other");
    await allTypes([{ kind: "env", key: "B", payload: { value: "2" } }], other);
    const before = await templateRows({ accountId: account });

    const { result, lines } = await convert();
    expect(result.converted.map((c) => c.accountId)).toEqual([other]);
    expect(result.skipped).toEqual([
      {
        accountId: account,
        templateId: id,
        reason: expect.stringContaining("example-org/app"),
      },
    ]);
    expect(lines.join("\n")).toContain(id);
    expect(await templateRows({ accountId: account })).toEqual(before);
    // Still read.
    const merged = await engine.resolveMerged({
      accountId: account,
      specialty: "helper",
    });
    expect(merged?.env.get("A")?.layer).toBe("account");
  });

  it("reports a database error by name and code only, and converts the other accounts", async () => {
    const id = await allTypes([
      { kind: "env", key: "A", payload: { value: "1" } },
    ]);
    const other = await mkAccount("Other");
    await allTypes([{ kind: "env", key: "B", payload: { value: "2" } }], other);
    const before = await templateRows({ accountId: account });

    // The oldest template is converted first: only its transaction fails.
    let calls = 0;
    const failing = new Proxy(prisma, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== "$transaction") return value;
        return (...args: unknown[]) =>
          calls++ === 0
            ? Promise.reject(
                Object.assign(new Error("payload: made-up-stored-value"), {
                  name: "PrismaClientKnownRequestError",
                  code: "P2002",
                }),
              )
            : value.apply(target, args);
      },
    });

    const { result, lines } = await convert(failing);
    expect(result.skipped).toEqual([
      {
        accountId: account,
        templateId: id,
        reason: "PrismaClientKnownRequestError (P2002)",
      },
    ]);
    expect(result.converted.map((c) => c.accountId)).toEqual([other]);
    const log = lines.join("\n");
    expect(log).toContain("PrismaClientKnownRequestError (P2002)");
    expect(log).not.toContain("made-up-stored-value");
    expect(await templateRows({ accountId: account })).toEqual(before);
  });

  it("records one audit event per account, names only", async () => {
    const id = await allTypes([
      {
        kind: "env",
        key: "HIDDEN",
        payload: { value: "made-up", secret: true },
      },
    ]);
    await convert();
    const events = await prisma.adminAuditEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorKind: "system",
      action: "template.convert",
      targetType: "template",
      targetId: id,
      accountId: account,
      outcome: "success",
      detail: { keys: ["env"], ids: ["HIDDEN"] },
    });
    expect(JSON.stringify(events)).not.toContain("made-up");
  });
});
