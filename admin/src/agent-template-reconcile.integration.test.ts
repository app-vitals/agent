/**
 * admin/src/agent-template-reconcile.integration.test.ts
 * ATP-2.1: the per-agent template reconcile against real Postgres.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AGENT_PLATFORM_PLUGIN } from "@app-vitals/agent-lib/default-plugins";
import type { Prisma, PrismaClient } from "../prisma/client/client.ts";
import { AgentSlackAppService } from "./agent-slack-app.ts";
import {
  type AgentTemplateItemKind,
  sealTemplateItemPayload,
  type TemplateItemPayload,
} from "./agent-template-items.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentToolService } from "./agent-tools.ts";
import type {
  AgentPhaseMethodologyServiceLike,
  PhaseMethodologyApplyResult,
  PhaseMethodologyTemplateEntry,
} from "./api.ts";
import { NotFoundError } from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { SpecialtyDefaultsResolver } from "./specialty-defaults.ts";
import { SPECIALIST_TYPE } from "./specialty-types.ts";
import { makeStrictTokenCrypto, type TokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "ab".repeat(32);

/** A fixture extension specialty with one tool, one plugin, one system cron. */
const FIXTURE = "fixture";
/** An extension specialty that declares no tools at all. */
const TOOLLESS = "toolless";

const fixtureDefaults: SpecialtyDefaultsResolver = (specialty) => {
  if (specialty === FIXTURE) {
    return {
      tools: ["Read"],
      plugins: ["fx@m"],
      crons: [{ name: "fx-loop", schedule: "*/5 * * * *", prompt: "/fx" }],
    };
  }
  if (specialty === TOOLLESS) return { tools: [], plugins: [], crons: [] };
  return undefined;
};

const registry = {
  tryGetType: (s: string) =>
    s === SPECIALIST_TYPE.name ? SPECIALIST_TYPE : undefined,
};

type PhaseRow = { subagentType: string; source: "template" | "custom" };

/** An in-memory phase-methodology port with the template/custom row rules. */
function phasePortDouble() {
  const rows = new Map<string, Map<string, PhaseRow>>();
  const calls: Array<{
    method: "applyTemplate" | "resetTemplate";
    agentId: string;
    desired: PhaseMethodologyTemplateEntry[];
    only?: string;
  }> = [];
  const state = { fail: false };
  const of = (agentId: string) => {
    const m = rows.get(agentId) ?? new Map<string, PhaseRow>();
    rows.set(agentId, m);
    return m;
  };
  const apply = (
    agentId: string,
    desired: PhaseMethodologyTemplateEntry[],
  ): PhaseMethodologyApplyResult => {
    const mine = of(agentId);
    const r = { created: 0, updated: 0, adopted: 0, deleted: 0 };
    const conflicts: string[] = [];
    const wanted = new Set(desired.map((d) => d.phase));
    for (const d of desired) {
      const row = mine.get(d.phase);
      if (!row) {
        mine.set(d.phase, { subagentType: d.subagentType, source: "template" });
        r.created++;
      } else if (row.source === "template") {
        if (row.subagentType !== d.subagentType) {
          row.subagentType = d.subagentType;
          r.updated++;
        }
      } else if (row.subagentType === d.subagentType) {
        row.source = "template";
        r.adopted++;
      } else conflicts.push(d.phase);
    }
    for (const [phase, row] of mine) {
      if (row.source === "template" && !wanted.has(phase)) {
        mine.delete(phase);
        r.deleted++;
      }
    }
    return { ...r, conflicts };
  };
  const port: AgentPhaseMethodologyServiceLike = {
    list: async (agentId) =>
      [...of(agentId)].map(([phase, v]) => ({
        phase,
        subagentType: v.subagentType,
      })),
    applyTemplate: async (agentId, desired) => {
      calls.push({ method: "applyTemplate", agentId, desired });
      if (state.fail) throw new Error("port down");
      return apply(agentId, desired);
    },
    resetTemplate: async (agentId, desired, only) => {
      calls.push({ method: "resetTemplate", agentId, desired, only });
      const mine = of(agentId);
      // drop custom overrides (just `only`'s when narrowed)
      for (const d of desired) {
        if (only === undefined || d.phase === only) mine.delete(d.phase);
      }
      return apply(agentId, desired);
    },
  };
  return { port, rows, of, calls, state };
}

type Item = {
  kind: AgentTemplateItemKind;
  key: string;
  payload?: TemplateItemPayload;
};

describeOrSkip("AgentTemplateReconcileService (integration)", () => {
  let prisma: PrismaClient;
  let service: AgentTemplateReconcileService;
  /** The account agents and templates belong to unless a test says otherwise. */
  let home: string;
  const realCrypto = makeStrictTokenCrypto(KEY);
  if (!realCrypto) throw new Error("test crypto");
  const crypto: TokenCrypto = realCrypto;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentMarketplace.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentRuntimeCredential.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    home = (await prisma.account.create({ data: { name: "Home" } })).id;
    service = new AgentTemplateReconcileService(
      prisma,
      crypto,
      registry,
      fixtureDefaults,
    );
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // ─── helpers ──────────────────────────────────────────────────────────────

  async function template(
    accountId: string,
    specialty: string | null,
    items: Item[],
  ): Promise<string> {
    const t = await prisma.agentTemplate.create({
      data: { accountId, specialty },
    });
    await setItems(t.id, items);
    return t.id;
  }

  async function setItems(templateId: string, items: Item[]): Promise<void> {
    await prisma.agentTemplateItem.deleteMany({ where: { templateId } });
    for (const it of items) {
      await prisma.agentTemplateItem.create({
        data: {
          templateId,
          kind: it.kind,
          key: it.key,
          payload: sealTemplateItemPayload(it.kind, it.payload ?? {}, crypto),
        },
      });
    }
  }

  async function agent(
    opts: {
      specialty?: string;
      accountId?: string;
      templateDetached?: boolean;
      templateApplied?: Record<string, unknown>;
      restrictSlackToMembers?: boolean;
      reviewOnRequest?: boolean;
    } = {},
  ): Promise<string> {
    const a = await prisma.agent.create({
      data: {
        name: `agent-${Math.random().toString(36).slice(2)}`,
        specialty: opts.specialty ?? FIXTURE,
        accountId: opts.accountId ?? home,
        templateDetached: opts.templateDetached ?? false,
        ...(opts.templateApplied
          ? { templateApplied: opts.templateApplied as Prisma.InputJsonObject }
          : {}),
        ...(opts.restrictSlackToMembers !== undefined
          ? { restrictSlackToMembers: opts.restrictSlackToMembers }
          : {}),
        ...(opts.reviewOnRequest !== undefined
          ? { reviewOnRequest: opts.reviewOnRequest }
          : {}),
      },
    });
    return a.id;
  }

  async function account(name = "Acme"): Promise<string> {
    return (await prisma.account.create({ data: { name } })).id;
  }

  async function env(agentId: string): Promise<Record<string, string>> {
    const rows = await prisma.agentEnv.findMany({ where: { agentId } });
    return Object.fromEntries(
      rows.map((r) => [r.key, `${crypto.decrypt(r.value)}|${r.source}`]),
    );
  }

  async function plugin(agentId: string, name: string) {
    return prisma.agentPlugin.findUnique({
      where: { agentId_name: { agentId, name } },
    });
  }

  async function toolPatterns(agentId: string): Promise<string[]> {
    const rows = await prisma.agentTool.findMany({ where: { agentId } });
    return rows.map((r) => r.pattern).sort();
  }

  async function snapshot(agentId: string) {
    const [envs, tools, plugins, crons] = await Promise.all([
      prisma.agentEnv.findMany({ where: { agentId }, orderBy: { key: "asc" } }),
      prisma.agentTool.findMany({
        where: { agentId },
        orderBy: { pattern: "asc" },
      }),
      prisma.agentPlugin.findMany({
        where: { agentId },
        orderBy: { name: "asc" },
      }),
      prisma.agentCronJob.findMany({
        where: { agentId },
        orderBy: { id: "asc" },
      }),
    ]);
    return { envs, tools, plugins, crons };
  }

  // ─── precedence ───────────────────────────────────────────────────────────

  it("the account's most specific layer wins; nothing is inherited from another scope", async () => {
    const acct = await account();
    const other = await account("Other");
    const agentId = await agent({ accountId: acct });
    // "fx@m" is a built-in default of FIXTURE (layer 0, version null).
    const layerIds = {
      account: await template(acct, null, [
        { kind: "plugin", key: "fx@m", payload: { version: "3" } },
        { kind: "env", key: "LEVEL", payload: { value: "account" } },
      ]),
      accountType: await template(acct, FIXTURE, [
        { kind: "plugin", key: "fx@m", payload: { version: "4" } },
        { kind: "env", key: "LEVEL", payload: { value: "account-type" } },
      ]),
    };
    // Templates outside the agent's scope never apply: another account's
    // (any specialty or the agent's) and the agent's account for another type.
    await template(other, null, [
      { kind: "plugin", key: "fx@m", payload: { version: "other-account" } },
      { kind: "env", key: "OTHER", payload: { value: "x" } },
    ]);
    await template(other, FIXTURE, [
      { kind: "plugin", key: "fx@m", payload: { version: "other-account" } },
    ]);
    await template(acct, "specialist", [
      { kind: "plugin", key: "fx@m", payload: { version: "other-type" } },
    ]);

    await service.reconcile(agentId);
    expect((await plugin(agentId, "fx@m"))?.version).toBe("4");
    expect((await env(agentId)).LEVEL).toBe("account-type|template");
    expect((await env(agentId)).OTHER).toBeUndefined();

    await prisma.agentTemplate.delete({ where: { id: layerIds.accountType } });
    await service.reconcile(agentId);
    expect((await plugin(agentId, "fx@m"))?.version).toBe("3");
    expect((await env(agentId)).LEVEL).toBe("account|template");

    // Only the specialty default is left: another account's templates are not
    // a fallback, so the plugin stays (version null) and the env key, defined
    // by no layer of this account any more, is removed.
    await prisma.agentTemplate.delete({ where: { id: layerIds.account } });
    await service.reconcile(agentId);
    expect((await plugin(agentId, "fx@m"))?.version).toBeNull();
    expect((await env(agentId)).LEVEL).toBeUndefined();
    expect((await env(agentId)).OTHER).toBeUndefined();
  });

  // ─── resolveMerged (row source labels) ────────────────────────────────────

  it("resolveMerged reports each item's winning layer, scoped to the account and specialty", async () => {
    const acct = await account();
    const other = await account("Other");
    await template(acct, null, [
      {
        kind: "cron",
        key: "digest",
        payload: { schedule: "0 9 * * *", prompt: "/digest" },
      },
    ]);
    await template(acct, FIXTURE, [{ kind: "tool", key: "Write" }]);
    // Out of scope: another account's template and this account's template
    // for another specialty.
    await template(other, null, [{ kind: "tool", key: "Bash" }]);
    await template(acct, "specialist", [{ kind: "tool", key: "Grep" }]);

    const merged = await service.resolveMerged({
      accountId: acct,
      specialty: FIXTURE,
    });
    if (!merged) throw new Error("expected a merged template");
    expect(merged.tool.get("Read")?.layer).toBe("specialty-default");
    expect(merged.plugin.get("fx@m")?.layer).toBe("specialty-default");
    expect(merged.cron.get("fx-loop")?.layer).toBe("specialty-default");
    expect(merged.cron.get("digest")?.layer).toBe("account");
    expect(merged.tool.get("Write")?.layer).toBe("account-specialty");
    expect(merged.tool.has("Bash")).toBe(false);
    expect(merged.tool.has("Grep")).toBe(false);

    // No account: only the specialty defaults.
    const noAccount = await service.resolveMerged({
      accountId: null,
      specialty: FIXTURE,
    });
    expect(noAccount?.tool.get("Read")?.layer).toBe("specialty-default");
    expect(noAccount?.cron.has("digest")).toBe(false);

    expect(
      await service.resolveMerged({
        accountId: acct,
        specialty: "renamed-type",
      }),
    ).toBeUndefined();
  });

  // ─── add / track / remove ─────────────────────────────────────────────────

  it("adds every missing item, including the specialty defaults, as template rows", async () => {
    const agentId = await agent();
    await template(home, null, [
      { kind: "env", key: "SENTRY_DSN", payload: { value: "dsn" } },
      { kind: "env", key: "API_SECRET", payload: { value: "s", secret: true } },
      { kind: "tool", key: "Write" },
      { kind: "plugin", key: "x@y", payload: { version: "1.2.3" } },
      {
        kind: "cron",
        key: "digest",
        payload: {
          schedule: "0 9 * * *",
          prompt: "/digest",
          channel: "C1",
        },
      },
    ]);

    const result = await service.reconcile(agentId);
    expect(result.status).toBe("reconciled");
    expect(result.counts.env.created).toBe(2);
    expect(result.counts.tool.created).toBe(2); // Read (default) + Write
    expect(result.counts.plugin.created).toBe(3); // platform + fx@m + x@y
    expect(result.counts.cron.created).toBe(1);
    expect(result.systemCrons.created).toBe(1);

    expect(await env(agentId)).toEqual({
      SENTRY_DSN: "dsn|template",
      API_SECRET: "s|template",
    });
    const secretRow = await prisma.agentEnv.findUniqueOrThrow({
      where: { agentId_key: { agentId, key: "API_SECRET" } },
    });
    expect(secretRow.secret).toBe(true);
    expect(secretRow.value).not.toBe("s"); // encrypted at rest

    const { tools, plugins, crons } = await snapshot(agentId);
    expect(tools.map((t) => [t.pattern, t.enabled, t.source])).toEqual([
      ["Read", true, "template"],
      ["Write", true, "template"],
    ]);
    expect(plugins.map((p) => [p.name, p.version, p.source])).toEqual([
      [AGENT_PLATFORM_PLUGIN, null, "template"],
      ["fx@m", null, "template"],
      ["x@y", "1.2.3", "template"],
    ]);
    const digest = crons.find((c) => c.name === "digest");
    expect(digest).toMatchObject({
      schedule: "0 9 * * *",
      prompt: "/digest",
      channel: "C1",
      user: null,
      silent: false,
      enabled: true,
      system: false,
      source: "template",
    });
    const loop = crons.find((c) => c.name === "fx-loop");
    expect(loop?.system).toBe(true);
  });

  it("template rows track edits in place and are removed when the template drops them", async () => {
    const agentId = await agent();
    const t = await template(home, null, [
      { kind: "env", key: "A", payload: { value: "1" } },
      { kind: "tool", key: "Write" },
      { kind: "plugin", key: "x@y", payload: { version: "1" } },
      {
        kind: "cron",
        key: "digest",
        payload: { schedule: "0 9 * * *", prompt: "/d", silent: true },
      },
    ]);
    await service.reconcile(agentId);
    const before = await snapshot(agentId);

    await setItems(t, [
      { kind: "env", key: "A", payload: { value: "2", secret: true } },
      { kind: "tool", key: "Write", payload: { enabled: false } },
      { kind: "plugin", key: "x@y", payload: { version: "2" } },
      {
        kind: "cron",
        key: "digest",
        payload: { schedule: "0 10 * * *", prompt: "/d2", silent: true },
      },
    ]);
    const edited = await service.reconcile(agentId);
    expect(edited.counts.env.updated).toBe(1);
    expect(edited.counts.tool.updated).toBe(1);
    expect(edited.counts.plugin.updated).toBe(1);
    expect(edited.counts.cron.updated).toBe(1);

    const after = await snapshot(agentId);
    const envRow = after.envs.find((e) => e.key === "A");
    expect(envRow?.id).toBe(before.envs.find((e) => e.key === "A")?.id);
    expect(crypto.decrypt(envRow?.value ?? "")).toBe("2");
    expect(envRow?.secret).toBe(true);
    expect(after.tools.find((x) => x.pattern === "Write")?.enabled).toBe(false);
    expect(after.plugins.find((p) => p.name === "x@y")?.version).toBe("2");
    const digest = after.crons.find((c) => c.name === "digest");
    expect(digest?.id).toBe(before.crons.find((c) => c.name === "digest")?.id);
    expect(digest).toMatchObject({ schedule: "0 10 * * *", prompt: "/d2" });

    await setItems(t, []);
    const removed = await service.reconcile(agentId);
    expect(removed.counts.env.deleted).toBe(1);
    expect(removed.counts.tool.deleted).toBe(1);
    expect(removed.counts.plugin.deleted).toBe(1);
    expect(removed.counts.cron.deleted).toBe(1);
    const final = await snapshot(agentId);
    expect(final.envs).toEqual([]);
    expect(final.tools.map((x) => x.pattern)).toEqual(["Read"]);
    expect(final.plugins.map((p) => p.name).sort()).toEqual(
      [AGENT_PLATFORM_PLUGIN, "fx@m"].sort(),
    );
    expect(final.crons.map((c) => c.name)).toEqual(["fx-loop"]);
  });

  // ─── custom rows, tombstones, detached ────────────────────────────────────

  it("never modifies or removes custom rows", async () => {
    const agentId = await agent();
    await prisma.agentEnv.create({
      data: { agentId, key: "A", value: crypto.encrypt("mine") },
    });
    await prisma.agentEnv.create({
      data: { agentId, key: "ONLY_MINE", value: crypto.encrypt("x") },
    });
    await prisma.agentTool.create({ data: { agentId, pattern: "Custom" } });
    await prisma.agentPlugin.create({
      data: { agentId, name: "x@y", version: "mine" },
    });
    await prisma.agentCronJob.create({
      data: { agentId, schedule: "0 1 * * *", prompt: "mine", silent: true },
    });
    await template(home, null, [
      { kind: "env", key: "A", payload: { value: "template" } },
      { kind: "plugin", key: "x@y", payload: { version: "template" } },
    ]);
    const before = await snapshot(agentId);

    await service.reconcile(agentId);
    const after = await snapshot(agentId);
    for (const row of before.envs) {
      expect(after.envs.find((e) => e.id === row.id)).toEqual(row);
    }
    expect(after.tools.find((t) => t.pattern === "Custom")).toEqual(
      before.tools[0],
    );
    expect(after.plugins.find((p) => p.name === "x@y")).toEqual(
      before.plugins[0],
    );
    expect(after.crons.find((c) => c.prompt === "mine")).toEqual(
      before.crons[0],
    );
  });

  it("honors tombstones: a disabled custom row is neither re-added, re-enabled nor adopted", async () => {
    const agentId = await agent();
    // Tombstones as ATP-1.2 writes them (enabled=false, source=custom); the
    // env tombstone even holds the template's exact value.
    await prisma.agentEnv.create({
      data: {
        agentId,
        key: "A",
        value: crypto.encrypt("v"),
        enabled: false,
      },
    });
    await prisma.agentTool.create({
      data: { agentId, pattern: "Write", enabled: false },
    });
    await prisma.agentPlugin.create({
      data: { agentId, name: "x@y", enabled: false },
    });
    await prisma.agentCronJob.create({
      data: {
        agentId,
        name: "digest",
        schedule: "0 9 * * *",
        prompt: "/d",
        enabled: false,
      },
    });
    await template(home, null, [
      { kind: "env", key: "A", payload: { value: "v" } },
      { kind: "tool", key: "Write" },
      { kind: "plugin", key: "x@y" },
      {
        kind: "cron",
        key: "digest",
        payload: { schedule: "0 9 * * *", prompt: "/d" },
      },
    ]);
    const before = await snapshot(agentId);

    const result = await service.reconcile(agentId);
    const after = await snapshot(agentId);
    expect(after.envs).toEqual(before.envs);
    expect(after.tools.find((t) => t.pattern === "Write")).toEqual(
      before.tools[0],
    );
    expect(after.plugins.find((p) => p.name === "x@y")).toEqual(
      before.plugins[0],
    );
    expect(after.crons.filter((c) => c.name === "digest")).toEqual(
      before.crons,
    );
    for (const kind of ["env", "tool", "plugin", "cron"] as const) {
      expect(result.counts[kind].adopted).toBe(0);
    }
  });

  it("never touches a detached agent", async () => {
    const agentId = await agent({ templateDetached: true });
    await prisma.agentEnv.create({
      data: {
        agentId,
        key: "OLD",
        value: crypto.encrypt("x"),
        source: "template",
      },
    });
    await template(home, null, [
      { kind: "env", key: "A", payload: { value: "v" } },
      { kind: "tool", key: "Write" },
    ]);
    const before = await snapshot(agentId);

    const result = await service.reconcile(agentId);
    expect(result.status).toBe("detached");
    expect(await snapshot(agentId)).toEqual(before);
  });

  // ─── adoption ─────────────────────────────────────────────────────────────

  it("adopts custom rows whose value already equals the template value", async () => {
    const agentId = await agent();
    const envRow = await prisma.agentEnv.create({
      data: { agentId, key: "A", value: crypto.encrypt("v") },
    });
    await prisma.agentEnv.create({
      data: { agentId, key: "B", value: crypto.encrypt("different") },
    });
    // Seeded at create time as custom (pre-ATP rows): the specialty default.
    const toolRow = await prisma.agentTool.create({
      data: { agentId, pattern: "Read" },
    });
    const pluginRow = await prisma.agentPlugin.create({
      data: { agentId, name: "x@y", version: "1" },
    });
    await template(home, null, [
      { kind: "env", key: "A", payload: { value: "v" } },
      { kind: "env", key: "B", payload: { value: "template" } },
      { kind: "plugin", key: "x@y", payload: { version: "1" } },
    ]);

    const result = await service.reconcile(agentId);
    expect(result.counts.env.adopted).toBe(1);
    expect(result.counts.tool.adopted).toBe(1);
    expect(result.counts.plugin.adopted).toBe(1);
    const after = await snapshot(agentId);
    expect(after.envs.find((e) => e.key === "A")).toMatchObject({
      id: envRow.id,
      source: "template",
    });
    expect(after.envs.find((e) => e.key === "B")?.source).toBe("custom");
    expect(after.tools.find((t) => t.pattern === "Read")).toMatchObject({
      id: toolRow.id,
      source: "template",
    });
    expect(after.plugins.find((p) => p.name === "x@y")).toMatchObject({
      id: pluginRow.id,
      source: "template",
    });
  });

  it("adopts a same-named user cron only when schedule and prompt match; otherwise leaves it and reports it", async () => {
    const agentId = await agent();
    const match = await prisma.agentCronJob.create({
      data: {
        agentId,
        name: "same",
        schedule: "0 9 * * *",
        prompt: "/same",
        channel: "C-mine",
      },
    });
    const differs = await prisma.agentCronJob.create({
      data: {
        agentId,
        name: "differs",
        schedule: "0 9 * * *",
        prompt: "/mine",
        channel: "C-mine",
      },
    });
    await template(home, null, [
      {
        kind: "cron",
        key: "same",
        payload: { schedule: "0 9 * * *", prompt: "/same", silent: true },
      },
      {
        kind: "cron",
        key: "differs",
        payload: { schedule: "0 9 * * *", prompt: "/template", silent: true },
      },
    ]);

    const result = await service.reconcile(agentId);
    expect(result.counts.cron.adopted).toBe(1);
    expect(result.counts.cron.created).toBe(0);
    expect(result.conflicts).toEqual([
      { kind: "cron", key: "differs", reason: "cron_name_conflict" },
    ]);

    const crons = await prisma.agentCronJob.findMany({
      where: { agentId, system: false },
    });
    expect(crons).toHaveLength(2);
    // Adopted: same row, now template-owned, template fields applied, fields
    // the template does not set (the delivery target) kept.
    expect(crons.find((c) => c.id === match.id)).toMatchObject({
      source: "template",
      silent: true,
      channel: "C-mine",
    });
    expect(crons.find((c) => c.id === differs.id)).toEqual(differs);
  });

  // ─── tools floor ──────────────────────────────────────────────────────────

  it("never reduces allowedTools to empty", async () => {
    const agentId = await agent({ specialty: TOOLLESS });
    const t = await template(home, null, [{ kind: "tool", key: "Write" }]);
    await service.reconcile(agentId);
    expect(
      (await prisma.agentTool.findMany({ where: { agentId } })).map(
        (x) => x.pattern,
      ),
    ).toEqual(["Write"]);

    // Removing the only tool would leave the agent with none: kept.
    await setItems(t, []);
    const removed = await service.reconcile(agentId);
    expect(removed.toolsEmptyGuarded).toBe(true);
    expect(removed.counts.tool.deleted).toBe(0);
    const kept = await prisma.agentTool.findMany({ where: { agentId } });
    expect(kept.map((x) => [x.pattern, x.enabled])).toEqual([["Write", true]]);

    // Disabling the only tool is refused the same way.
    await setItems(t, [
      { kind: "tool", key: "Write", payload: { enabled: false } },
    ]);
    const disabled = await service.reconcile(agentId);
    expect(disabled.toolsEmptyGuarded).toBe(true);
    expect(
      (await prisma.agentTool.findFirstOrThrow({ where: { agentId } })).enabled,
    ).toBe(true);

    // With another enabled tool present the removal goes through.
    await prisma.agentTool.create({ data: { agentId, pattern: "Custom" } });
    await setItems(t, []);
    const ok = await service.reconcile(agentId);
    expect(ok.toolsEmptyGuarded).toBe(false);
    expect(ok.counts.tool.deleted).toBe(1);
  });

  // ─── Monitor follows Bash ─────────────────────────────────────────────────

  describe("the built-in Monitor default", () => {
    const WITHOUT_MONITOR = SPECIALIST_TYPE.tools.filter(
      (t) => t !== "Monitor",
    );

    /** A specialist agent from before Monitor was a default, with these rows. */
    async function existing(
      rows: { pattern: string; enabled?: boolean; source?: string }[],
    ): Promise<string> {
      const agentId = await agent({ specialty: "specialist" });
      await prisma.agentTool.createMany({
        data: rows.map((r) => ({ agentId, ...r })),
      });
      return agentId;
    }

    async function monitor(agentId: string) {
      return prisma.agentTool.findUnique({
        where: { agentId_pattern: { agentId, pattern: "Monitor" } },
      });
    }

    const seeded = (bash: { enabled?: boolean; source?: string }) =>
      WITHOUT_MONITOR.map((pattern) => ({
        pattern,
        source: "template",
        ...(pattern === "Bash" ? bash : {}),
      }));

    it("is added to a new agent", async () => {
      const agentId = await agent({ specialty: "specialist" });
      await service.reconcile(agentId);
      expect((await monitor(agentId))?.enabled).toBe(true);
    });

    it("is added to an existing agent with Bash enabled", async () => {
      const agentId = await existing(seeded({}));
      await service.reconcile(agentId);
      expect((await monitor(agentId))?.enabled).toBe(true);
    });

    it.each(["custom", "template"])(
      "is not added when the %s Bash row is disabled",
      async (source) => {
        const agentId = await existing([
          { pattern: "Bash", enabled: source === "template", source },
          { pattern: "Bash(git:*)" },
        ]);
        if (source === "template") {
          await template(home, null, [
            { kind: "tool", key: "Bash", payload: { enabled: false } },
          ]);
        }
        await service.reconcile(agentId);
        await service.reconcile(agentId);
        expect(await monitor(agentId)).toBeNull();
      },
    );

    it("is not added after Bash is deleted, which leaves a tombstone", async () => {
      const agentId = await existing([
        ...seeded({}),
        { pattern: "Bash(git:*)" },
      ]);
      const bash = await prisma.agentTool.findUniqueOrThrow({
        where: { agentId_pattern: { agentId, pattern: "Bash" } },
      });
      await new AgentToolService(prisma).remove(agentId, bash.id);
      await service.reconcile(agentId);
      expect(await monitor(agentId)).toBeNull();
    });

    // Pre-existing reconcile behaviour restores a Bash row that was removed
    // without a tombstone, so Monitor adds no capability on top of it.
    it("comes with a Bash row that the same pass restores", async () => {
      const agentId = await existing([
        ...seeded({}).filter((r) => r.pattern !== "Bash"),
        { pattern: "Bash(git:*)" },
      ]);
      await service.reconcile(agentId);
      expect(await toolPatterns(agentId)).toContain("Bash");
      expect((await monitor(agentId))?.enabled).toBe(true);
    });

    it("is added once Bash is enabled again", async () => {
      const agentId = await existing(
        seeded({ enabled: false, source: "custom" }),
      );
      await service.reconcile(agentId);
      expect(await monitor(agentId)).toBeNull();

      await prisma.agentTool.update({
        where: { agentId_pattern: { agentId, pattern: "Bash" } },
        data: { enabled: true },
      });
      await service.reconcile(agentId);
      expect((await monitor(agentId))?.enabled).toBe(true);
    });

    it("is added when an extension lists it without Bash", async () => {
      const extension = new AgentTemplateReconcileService(
        prisma,
        crypto,
        registry,
        () => ({ tools: ["Read", "Monitor"], plugins: [], crons: [] }),
      );
      const agentId = await agent();
      await extension.reconcile(agentId);
      expect((await monitor(agentId))?.enabled).toBe(true);
    });

    it("is not added to a new agent whose template disables Bash", async () => {
      await template(home, null, [
        { kind: "tool", key: "Bash", payload: { enabled: false } },
      ]);
      const agentId = await agent({ specialty: "specialist" });
      await service.reconcile(agentId);
      expect(await monitor(agentId)).toBeNull();
    });

    it("is added when an account template lists it", async () => {
      await template(home, null, [{ kind: "tool", key: "Monitor" }]);
      const agentId = await existing(
        seeded({ enabled: false, source: "custom" }),
      );
      await service.reconcile(agentId);
      expect((await monitor(agentId))?.enabled).toBe(true);
    });

    it("preview and sync leave it off an agent without Bash", async () => {
      const agentId = await existing(
        seeded({ enabled: false, source: "custom" }),
      );
      const preview = await service.preview(agentId);
      expect(preview.counts.tool.created).toBe(0);
      const synced = await service.sync(agentId);
      expect(synced.counts.tool.created).toBe(0);
      expect(await monitor(agentId)).toBeNull();
    });

    it("comes back with Bash on a reset of everything", async () => {
      const agentId = await existing(
        seeded({ enabled: false, source: "custom" }),
      );
      await service.reset(agentId);
      expect((await monitor(agentId))?.enabled).toBe(true);
    });
  });

  // ─── specialty change ─────────────────────────────────────────────────────

  it("re-resolves when the agent's specialty changed", async () => {
    const agentId = await agent({ specialty: FIXTURE });
    await template(home, FIXTURE, [
      { kind: "env", key: "FIXTURE_ONLY", payload: { value: "f" } },
    ]);
    await template(home, "specialist", [
      { kind: "env", key: "SPECIALIST_ONLY", payload: { value: "s" } },
    ]);
    await service.reconcile(agentId);
    expect(await env(agentId)).toEqual({ FIXTURE_ONLY: "f|template" });

    await prisma.agent.update({
      where: { id: agentId },
      data: { specialty: "specialist" },
    });
    await service.reconcile(agentId);
    expect(await env(agentId)).toEqual({ SPECIALIST_ONLY: "s|template" });
    const { tools, plugins, crons } = await snapshot(agentId);
    expect(tools.map((t) => t.pattern).sort()).toEqual(
      [...SPECIALIST_TYPE.tools].sort(),
    );
    expect(plugins.map((p) => p.name)).toEqual([AGENT_PLATFORM_PLUGIN]);
    expect(crons).toEqual([]); // fx-loop was FIXTURE's system cron
  });

  it("deletes an orphan system-cron parent with its children and detaches survivors", async () => {
    const agentId = await agent();
    const parent = await prisma.agentCronJob.create({
      data: {
        agentId,
        name: "shipwright-loop",
        system: true,
        schedule: "*/30 * * * *",
        prompt: "/shipwright:loop",
      },
    });
    for (const name of ["shipwright-dev-task", "shipwright-review"]) {
      await prisma.agentCronJob.create({
        data: {
          agentId,
          name,
          system: true,
          schedule: "0 * * * *",
          prompt: `/${name}`,
          parentCronId: parent.id,
        },
      });
    }
    const userCron = await prisma.agentCronJob.create({
      data: {
        agentId,
        name: "my-cron",
        system: false,
        schedule: "0 3 * * *",
        prompt: "/mine",
        parentCronId: parent.id,
      },
    });

    await service.reconcile(agentId);

    const rows = await prisma.agentCronJob.findMany({ where: { agentId } });
    expect(rows.map((r) => r.name).sort()).toEqual(["fx-loop", "my-cron"]);
    expect(rows.find((r) => r.id === userCron.id)?.parentCronId).toBeNull();
  });

  it("a template cron named like a specialty system cron overrides it in place", async () => {
    const agentId = await agent();
    await service.reconcile(agentId);
    const loop = await prisma.agentCronJob.findFirstOrThrow({
      where: { agentId, name: "fx-loop" },
    });

    await template(home, null, [
      {
        kind: "cron",
        key: "fx-loop",
        payload: { schedule: "0 * * * *", prompt: "/fx-template" },
      },
    ]);
    await service.reconcile(agentId);
    const rows = await prisma.agentCronJob.findMany({ where: { agentId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: loop.id,
      system: true,
      schedule: "0 * * * *",
      prompt: "/fx-template",
    });
  });

  it("a system cron override with an invalid schedule keeps the default and reports a conflict", async () => {
    const agentId = await agent();
    await service.reconcile(agentId);
    const loop = await prisma.agentCronJob.findFirstOrThrow({
      where: { agentId, name: "fx-loop" },
    });

    await template(home, null, [
      {
        kind: "cron",
        key: "fx-loop",
        payload: { schedule: "every 5 min", prompt: "/fx-template" },
      },
    ]);
    const result = await service.reconcile(agentId);
    expect(result.conflicts).toEqual([
      { kind: "cron", key: "fx-loop", reason: "invalid_cron_schedule" },
    ]);
    const rows = await prisma.agentCronJob.findMany({ where: { agentId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: loop.id,
      system: true,
      schedule: "*/5 * * * *",
      prompt: "/fx",
    });
  });

  // ─── idempotency and atomicity ────────────────────────────────────────────

  it("is idempotent: a second reconcile writes nothing", async () => {
    const acct = await account();
    const agentId = await agent({ accountId: acct });
    await template(acct, null, [
      { kind: "env", key: "A", payload: { value: "1", secret: true } },
      { kind: "tool", key: "Write" },
      { kind: "plugin", key: "x@y", payload: { version: "1" } },
      {
        kind: "cron",
        key: "digest",
        payload: { schedule: "0 9 * * *", prompt: "/d", channel: "C1" },
      },
    ]);
    await template(acct, FIXTURE, [
      { kind: "env", key: "B", payload: { value: "2" } },
    ]);
    await service.reconcile(agentId);
    const before = await snapshot(agentId);

    const second = await service.reconcile(agentId);
    for (const kind of ["env", "tool", "plugin", "cron"] as const) {
      expect(second.counts[kind]).toEqual({
        created: 0,
        updated: 0,
        adopted: 0,
        deleted: 0,
      });
    }
    const after = await snapshot(agentId);
    expect(after.envs).toEqual(before.envs);
    expect(after.tools).toEqual(before.tools);
    expect(after.plugins).toEqual(before.plugins);
    expect(after.crons.filter((c) => !c.system)).toEqual(
      before.crons.filter((c) => !c.system),
    );
  });

  it("writes nothing when the reconcile fails part-way (one transaction)", async () => {
    const agentId = await agent();
    await prisma.agentTool.create({
      data: { agentId, pattern: "Stale", source: "template" },
    });
    await prisma.agentTool.create({ data: { agentId, pattern: "Custom" } });
    await template(home, null, [
      { kind: "tool", key: "Write" },
      { kind: "plugin", key: "x@y" },
      {
        kind: "cron",
        key: "digest",
        payload: { schedule: "0 9 * * *", prompt: "/d" },
      },
      { kind: "env", key: "A", payload: { value: "v" } },
    ]);
    const before = await snapshot(agentId);

    // Env rows are written last; an encrypt failure there must roll back the
    // tool, plugin and cron writes made before it.
    const failing = new AgentTemplateReconcileService(
      prisma,
      {
        encrypt: () => {
          throw new Error("boom");
        },
        decrypt: (s) => crypto.decrypt(s),
      },
      registry,
      fixtureDefaults,
    );
    await expect(failing.reconcile(agentId)).rejects.toThrow("boom");
    expect(await snapshot(agentId)).toEqual(before);
  });

  // ─── guards ───────────────────────────────────────────────────────────────

  it("an unknown specialty changes nothing", async () => {
    const agentId = await agent({ specialty: "renamed-type" });
    await prisma.agentTool.create({
      data: { agentId, pattern: "Read", source: "template" },
    });
    await template(home, null, [{ kind: "tool", key: "Write" }]);
    const before = await snapshot(agentId);

    const result = await service.reconcile(agentId);
    expect(result.status).toBe("unknown_specialty");
    expect(await snapshot(agentId)).toEqual(before);
  });

  it("skips and reports a per-agent credential key that reached a template", async () => {
    const agentId = await agent();
    // Bypasses the service-layer denylist (ATP-1.3) on purpose.
    await template(home, null, [
      { kind: "env", key: "GH_TOKEN", payload: { value: "leak" } },
    ]);
    const result = await service.reconcile(agentId);
    expect(await env(agentId)).toEqual({});
    expect(result.conflicts).toEqual([
      { kind: "env", key: "GH_TOKEN", reason: "denylisted_env_key" },
    ]);
  });

  it("keeps a template-sourced voice key until --clear-bundle", async () => {
    const agentId = await agent();
    // A template-written GROQ_API_KEY from before the name was denylisted.
    await prisma.agentEnv.create({
      data: {
        agentId,
        key: "GROQ_API_KEY",
        value: crypto.encrypt("gsk-old"),
        secret: true,
        source: "template",
      },
    });
    await template(home, null, [
      { kind: "env", key: "GROQ_API_KEY", payload: { value: "gsk-old" } },
    ]);

    const result = await service.reconcile(agentId);
    expect(result.conflicts).toEqual([
      { kind: "env", key: "GROQ_API_KEY", reason: "denylisted_env_key" },
    ]);
    expect(result.counts.env.deleted).toBe(0);
    expect(await env(agentId)).toEqual({
      GROQ_API_KEY: "gsk-old|template",
    });

    // Still kept once the record holds it (after --apply): only the explicit
    // --clear-bundle step removes the bundle copy that older runtimes read.
    await prisma.agentRuntimeCredential.create({
      data: {
        agentId,
        name: "GROQ_API_KEY",
        valueEncrypted: crypto.encrypt("gsk-old"),
      },
    });
    const after = await service.reconcile(agentId);
    expect(after.counts.env.deleted).toBe(0);
    expect(await env(agentId)).toEqual({
      GROQ_API_KEY: "gsk-old|template",
    });
  });

  it("keeps a template-sourced Slack app secret until it is moved", async () => {
    const agentId = await agent();
    await prisma.agentEnv.create({
      data: {
        agentId,
        key: "SLACK_CLIENT_SECRET",
        value: crypto.encrypt("made-up-client-secret"),
        secret: true,
        source: "template",
      },
    });
    await template(home, null, []);

    const result = await service.reconcile(agentId);
    expect(result.counts.env.deleted).toBe(0);
    expect(await env(agentId)).toEqual({
      SLACK_CLIENT_SECRET: "made-up-client-secret|template",
    });

    const slackApps = new AgentSlackAppService(prisma, crypto);
    expect(await slackApps.moveFromEnv()).toEqual({ moved: 1, failed: 0 });
    expect(await env(agentId)).toEqual({});
    expect((await slackApps.read(agentId)).clientSecret).toBe(
      "made-up-client-secret",
    );
  });

  // ─── marketplaces (TMK-2.3) ───────────────────────────────────────────────

  describe("marketplaces", () => {
    const mkt = (agentId: string, name: string) =>
      prisma.agentMarketplace.findUnique({
        where: { agentId_name: { agentId, name } },
      });

    it("creates a missing template marketplace", async () => {
      const agentId = await agent();
      await template(home, null, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins", ref: "v1" },
        },
      ]);
      const result = await service.reconcile(agentId);
      expect(result.counts.marketplace).toEqual({
        created: 1,
        updated: 0,
        adopted: 0,
        deleted: 0,
      });
      expect(await mkt(agentId, "mk")).toMatchObject({
        source: "example-org/plugins",
        ref: "v1",
        rowSource: "template",
        enabled: true,
      });
    });

    it("updates a changed ref in place, keeping the row id", async () => {
      const agentId = await agent();
      const tid = await template(home, null, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins", ref: "v1" },
        },
      ]);
      await service.reconcile(agentId);
      const before = await mkt(agentId, "mk");
      await setItems(tid, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins", ref: "v2" },
        },
      ]);
      const result = await service.reconcile(agentId);
      expect(result.counts.marketplace?.updated).toBe(1);
      const after = await mkt(agentId, "mk");
      expect(after?.id).toBe(before?.id);
      expect(after?.ref).toBe("v2");
    });

    it("adopts an enabled custom row with the same name, source and ref", async () => {
      const agentId = await agent();
      const row = await prisma.agentMarketplace.create({
        data: { agentId, name: "mk", source: "example-org/plugins" },
      });
      await template(home, null, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins" },
        },
      ]);
      const result = await service.reconcile(agentId);
      expect(result.counts.marketplace?.adopted).toBe(1);
      expect(await mkt(agentId, "mk")).toMatchObject({
        id: row.id,
        rowSource: "template",
      });
    });

    it("leaves a same-named custom row with a different source and reports a conflict", async () => {
      const agentId = await agent();
      await prisma.agentMarketplace.create({
        data: { agentId, name: "mk", source: "someone/else" },
      });
      await template(home, null, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins" },
        },
      ]);
      const before = await mkt(agentId, "mk");
      const result = await service.reconcile(agentId);
      expect(result.conflicts).toEqual([
        { kind: "marketplace", key: "mk", reason: "marketplace_conflict" },
      ]);
      expect(await mkt(agentId, "mk")).toEqual(before);
    });

    it("deletes an orphaned template row but never a custom row", async () => {
      const agentId = await agent();
      const tid = await template(home, null, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins" },
        },
      ]);
      await service.reconcile(agentId);
      await prisma.agentMarketplace.create({
        data: { agentId, name: "mine", source: "me/mine" },
      });
      await setItems(tid, []);
      const result = await service.reconcile(agentId);
      expect(result.counts.marketplace?.deleted).toBe(1);
      expect(await mkt(agentId, "mk")).toBeNull();
      expect((await mkt(agentId, "mine"))?.rowSource).toBe("custom");
    });

    it("does not re-add or re-enable a tombstoned row", async () => {
      const agentId = await agent();
      await prisma.agentMarketplace.create({
        data: {
          agentId,
          name: "mk",
          source: "example-org/plugins",
          rowSource: "custom",
          enabled: false,
        },
      });
      await template(home, null, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins" },
        },
      ]);
      const before = await mkt(agentId, "mk");
      const result = await service.reconcile(agentId);
      expect(result.counts.marketplace).toEqual({
        created: 0,
        updated: 0,
        adopted: 0,
        deleted: 0,
      });
      expect(result.conflicts).toEqual([]);
      expect(await mkt(agentId, "mk")).toEqual(before);
    });

    it("reset drops custom rows and tombstones for template keys and re-creates them", async () => {
      const agentId = await agent();
      await template(home, null, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins" },
        },
        {
          kind: "marketplace",
          key: "tomb",
          payload: { source: "example-org/other" },
        },
      ]);
      await prisma.agentMarketplace.create({
        data: { agentId, name: "mk", source: "someone/else" },
      });
      await prisma.agentMarketplace.create({
        data: {
          agentId,
          name: "tomb",
          source: "example-org/other",
          rowSource: "custom",
          enabled: false,
        },
      });
      await prisma.agentMarketplace.create({
        data: { agentId, name: "mine", source: "me/mine" },
      });

      await service.reset(agentId, { kind: "marketplace", key: "mk" });
      expect(await mkt(agentId, "mk")).toMatchObject({
        source: "example-org/plugins",
        rowSource: "template",
      });
      expect((await mkt(agentId, "tomb"))?.enabled).toBe(false);

      await service.reset(agentId);
      expect(await mkt(agentId, "tomb")).toMatchObject({
        rowSource: "template",
        enabled: true,
      });
      expect((await mkt(agentId, "mine"))?.rowSource).toBe("custom");
    });

    it("leaves a detached agent's marketplaces untouched", async () => {
      const agentId = await agent({ templateDetached: true });
      await prisma.agentMarketplace.create({
        data: {
          agentId,
          name: "old",
          source: "example-org/old",
          rowSource: "template",
        },
      });
      await template(home, null, [
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins" },
        },
      ]);
      const result = await service.reconcile(agentId);
      expect(result.status).toBe("detached");
      expect(await mkt(agentId, "mk")).toBeNull();
      expect(await mkt(agentId, "old")).not.toBeNull();
    });
  });

  describe("phaseMethodology (port)", () => {
    let fx: ReturnType<typeof phasePortDouble>;
    beforeEach(() => {
      fx = phasePortDouble();
      service.setPhaseMethodologyPort(fx.port);
    });
    const phase = (key: string, subagentType: string): Item => ({
      kind: "phaseMethodology",
      key,
      payload: { subagentType },
    });

    it("creates, updates in place, adopts, conflicts and deletes via applyTemplate", async () => {
      const agentId = await agent();
      fx.of(agentId).set("review", { subagentType: "x", source: "custom" });
      fx.of(agentId).set("plan", { subagentType: "keep", source: "custom" });
      fx.of(agentId).set("old", { subagentType: "o", source: "template" });
      const t = await template(home, null, [
        phase("dev-task", "dev"),
        phase("review", "x"),
        phase("plan", "other"),
      ]);

      const first = await service.reconcile(agentId);
      expect(fx.calls.at(-1)?.desired).toEqual([
        { phase: "dev-task", subagentType: "dev" },
        { phase: "review", subagentType: "x" },
        { phase: "plan", subagentType: "other" },
      ]);
      expect(first.counts.phaseMethodology).toEqual({
        created: 1,
        updated: 0,
        adopted: 1,
        deleted: 1,
      });
      expect(first.conflicts).toContainEqual({
        kind: "phaseMethodology",
        key: "plan",
        reason: "phase_methodology_conflict",
      });
      expect(fx.of(agentId).get("plan")?.subagentType).toBe("keep");
      expect(fx.of(agentId).get("review")?.source).toBe("template");

      await setItems(t, [phase("dev-task", "dev2")]);
      const second = await service.reconcile(agentId);
      expect(second.counts.phaseMethodology).toMatchObject({
        updated: 1,
        deleted: 1,
      });
      expect(fx.of(agentId).get("dev-task")?.subagentType).toBe("dev2");
      // custom rows are never deleted by the template side
      expect(fx.of(agentId).get("plan")?.source).toBe("custom");
    });

    it("is idempotent on a second reconcile", async () => {
      const agentId = await agent();
      await template(home, null, [phase("dev-task", "dev")]);
      await service.reconcile(agentId);
      const again = await service.reconcile(agentId);
      expect(again.counts.phaseMethodology).toEqual({
        created: 0,
        updated: 0,
        adopted: 0,
        deleted: 0,
      });
    });

    it("leaves detached agents and unknown specialties untouched", async () => {
      const detached = await agent({ templateDetached: true });
      const unknown = await agent({ specialty: "nope" });
      await template(home, null, [phase("dev-task", "dev")]);
      await service.reconcile(detached);
      await service.reconcile(unknown);
      expect(fx.calls).toHaveLength(0);
    });

    it("reports a port failure without failing the other kinds, then retries", async () => {
      const agentId = await agent();
      await template(home, null, [
        phase("dev-task", "dev"),
        { kind: "plugin", key: "tpl@m" },
      ]);
      fx.state.fail = true;
      const failed = await service.reconcile(agentId);
      expect(failed.counts.phaseMethodology?.failed).toBe("port down");
      expect((await plugin(agentId, "tpl@m"))?.source).toBe("template");
      fx.state.fail = false;
      const retried = await service.reconcile(agentId);
      expect(retried.counts.phaseMethodology?.created).toBe(1);
    });

    it("reports a no-op when the port lacks the methods", async () => {
      service.setPhaseMethodologyPort({ list: async () => [] });
      const agentId = await agent();
      await template(home, null, [phase("dev-task", "dev")]);
      const r = await service.reconcile(agentId);
      expect(r.counts.phaseMethodology?.noop).toBe(true);
    });

    it("reset calls resetTemplate with the template-defined phases", async () => {
      const agentId = await agent();
      await template(home, null, [
        phase("dev-task", "dev"),
        phase("review", "rev"),
      ]);
      fx.of(agentId).set("review", { subagentType: "mine", source: "custom" });
      await service.reset(agentId);
      const call = fx.calls.at(-1);
      expect(call?.method).toBe("resetTemplate");
      expect(call?.desired.map((d) => d.phase).sort()).toEqual([
        "dev-task",
        "review",
      ]);
      expect(fx.of(agentId).get("review")).toEqual({
        subagentType: "rev",
        source: "template",
      });
      // A narrowed reset still hands the port the full list, plus `only`,
      // so the other template phases and their custom rows survive.
      fx.of(agentId).set("review", { subagentType: "mine", source: "custom" });
      fx.of(agentId).set("dev-task", { subagentType: "own", source: "custom" });
      await service.reset(agentId, { kind: "phaseMethodology", key: "review" });
      const narrowed = fx.calls.at(-1);
      expect(narrowed?.only).toBe("review");
      expect(narrowed?.desired.map((d) => d.phase).sort()).toEqual([
        "dev-task",
        "review",
      ]);
      expect(fx.of(agentId).get("review")).toEqual({
        subagentType: "rev",
        source: "template",
      });
      expect(fx.of(agentId).get("dev-task")).toEqual({
        subagentType: "own",
        source: "custom",
      });
      fx.of(agentId).set("dev-task", {
        subagentType: "dev",
        source: "template",
      });
      // An unknown key deletes no template rows.
      await service.reset(agentId, { kind: "phaseMethodology", key: "nope" });
      expect(fx.calls.at(-1)?.desired).toHaveLength(2);
      expect(fx.of(agentId).get("dev-task")?.source).toBe("template");
      expect(fx.of(agentId).get("review")?.source).toBe("template");
      const n = fx.calls.length;
      await service.reset(agentId, { kind: "env", key: "X" });
      expect(fx.calls).toHaveLength(n);
    });
  });

  // ─── preview / sync ───────────────────────────────────────────────────────

  describe("preview and sync", () => {
    /** One agent with every kind in play: creates, adoptions, orphans, custom. */
    async function mixedAgent(detached = false): Promise<string> {
      // The agent still holds the values last applied from the template, so the
      // template's differing setting values are applied by sync.
      const agentId = await agent({
        templateDetached: detached,
        templateApplied: {
          restrictSlackToMembers: false,
          reviewOnRequest: true,
        },
        restrictSlackToMembers: false,
        reviewOnRequest: true,
      });
      await template(home, null, [
        { kind: "env", key: "NEW", payload: { value: "n" } },
        { kind: "env", key: "ADOPT", payload: { value: "same" } },
        { kind: "env", key: "CUST", payload: { value: "template" } },
        { kind: "tool", key: "Write" },
        { kind: "tool", key: "Bash", payload: { enabled: true } },
        { kind: "plugin", key: "x@y", payload: { version: "1" } },
        { kind: "plugin", key: "gone@m", payload: { version: "1" } },
        {
          kind: "cron",
          key: "digest",
          payload: { schedule: "0 9 * * *", prompt: "/digest" },
        },
        {
          kind: "cron",
          key: "clash",
          payload: { schedule: "0 9 * * *", prompt: "/a" },
        },
        {
          kind: "marketplace",
          key: "mk",
          payload: { source: "example-org/plugins" },
        },
        {
          kind: "marketplace",
          key: "mk2",
          payload: { source: "example-org/plugins" },
        },
        {
          kind: "setting",
          key: "restrictSlackToMembers",
          payload: { value: true },
        },
        { kind: "setting", key: "reviewOnRequest", payload: { value: false } },
      ]);
      await prisma.agentEnv.createMany({
        data: [
          {
            agentId,
            key: "ADOPT",
            value: crypto.encrypt("same"),
            source: "custom",
          },
          {
            agentId,
            key: "CUST",
            value: crypto.encrypt("mine"),
            source: "custom",
          },
          {
            agentId,
            key: "ORPHAN",
            value: crypto.encrypt("o"),
            source: "template",
          },
        ],
      });
      // A tombstone for a template tool, a custom row for an unrelated one.
      await prisma.agentTool.createMany({
        data: [
          { agentId, pattern: "Bash", enabled: false, source: "custom" },
          { agentId, pattern: "Unrelated", enabled: true, source: "custom" },
        ],
      });
      await prisma.agentPlugin.createMany({
        data: [
          { agentId, name: "gone@m", enabled: false, source: "custom" },
          { agentId, name: "stale@m", enabled: true, source: "template" },
        ],
      });
      await prisma.agentCronJob.create({
        data: {
          agentId,
          name: "clash",
          system: false,
          source: "custom",
          schedule: "0 1 * * *",
          prompt: "/mine",
        },
      });
      await prisma.agentMarketplace.create({
        data: { agentId, name: "mk2", source: "someone/else" },
      });
      return agentId;
    }

    async function fullSnapshot(agentId: string) {
      return {
        ...(await snapshot(agentId)),
        marketplaces: await prisma.agentMarketplace.findMany({
          where: { agentId },
          orderBy: { name: "asc" },
        }),
        agent: await prisma.agent.findUnique({ where: { id: agentId } }),
      };
    }

    const withoutPhases = (r: {
      counts: Record<string, unknown>;
    }): Record<string, unknown> => {
      const { phaseMethodology: _p, ...counts } = r.counts;
      return counts;
    };

    it("preview writes nothing", async () => {
      const agentId = await mixedAgent();
      const before = await fullSnapshot(agentId);
      const preview = await service.preview(agentId);
      expect(await fullSnapshot(agentId)).toEqual(before);
      expect(preview.status).toBe("reconciled");
      expect(preview.counts.env.created).toBe(1);
      expect(preview.counts.phaseMethodology).toBeUndefined();
    });

    it("preview counts equal what sync then produces", async () => {
      const agentId = await mixedAgent();
      const preview = await service.preview(agentId);
      const sync = await service.sync(agentId);

      expect(withoutPhases(sync)).toEqual(withoutPhases(preview));
      expect(sync.systemCrons).toEqual(preview.systemCrons);
      expect(sync.conflicts).toEqual(preview.conflicts);
      expect(sync.toolsEmptyGuarded).toBe(preview.toolsEmptyGuarded);
      expect(sync.settings).toEqual(preview.settings);

      expect(preview.counts.env).toMatchObject({
        created: 1,
        adopted: 1,
        deleted: 1,
      });
      expect(preview.counts.tool.created).toBe(2); // Read + Write
      expect(preview.counts.plugin.created).toBe(3); // platform, fx@m, x@y
      expect(preview.counts.plugin.deleted).toBe(1); // stale@m
      expect(preview.counts.cron.created).toBe(1);
      expect(preview.counts.marketplace?.created).toBe(1);
      expect(preview.conflicts).toEqual(
        expect.arrayContaining([
          { kind: "cron", key: "clash", reason: "cron_name_conflict" },
          { kind: "marketplace", key: "mk2", reason: "marketplace_conflict" },
        ]),
      );
      expect(preview.settings).toEqual([
        {
          key: "restrictSlackToMembers",
          action: "apply",
          agentValue: false,
          templateValue: true,
        },
        {
          key: "reviewOnRequest",
          action: "apply",
          agentValue: true,
          templateValue: false,
        },
      ]);
      // CUST override, Bash tombstone, gone@m tombstone, clash, mk2.
      expect(preview.leftAlone).toEqual({
        env: 1,
        tool: 1,
        plugin: 1,
        cron: 1,
        marketplace: 1,
        mcpServer: 0,
        credentialRoute: 0,
      });
      // Preview again after the sync: custom rows are untouched, so the
      // left-alone counts match and nothing is left to do.
      const again = await service.preview(agentId);
      expect(again.leftAlone).toEqual(preview.leftAlone);
      expect(again.settings.map((c) => c.action)).toEqual([
        "unchanged",
        "unchanged",
      ]);
      expect(again.counts.env).toEqual({
        created: 0,
        updated: 0,
        adopted: 0,
        deleted: 0,
      });
    });

    it("sync never modifies custom rows or tombstones", async () => {
      const agentId = await mixedAgent();
      await service.sync(agentId);
      expect((await env(agentId)).CUST).toBe("mine|custom");
      const tools = await prisma.agentTool.findMany({ where: { agentId } });
      const bash = tools.find((t) => t.pattern === "Bash");
      expect(bash).toMatchObject({ enabled: false, source: "custom" });
      expect(tools.find((t) => t.pattern === "Unrelated")?.source).toBe(
        "custom",
      );
      expect(await plugin(agentId, "gone@m")).toMatchObject({
        enabled: false,
        source: "custom",
      });
      const clash = await prisma.agentCronJob.findFirst({
        where: { agentId, name: "clash" },
      });
      expect(clash).toMatchObject({ schedule: "0 1 * * *", source: "custom" });
      expect(
        await prisma.agentMarketplace.findUnique({
          where: { agentId_name: { agentId, name: "mk2" } },
        }),
      ).toMatchObject({ source: "someone/else", rowSource: "custom" });
    });

    it("sync applies the setting drift to the agent", async () => {
      const agentId = await mixedAgent();
      await service.sync(agentId);
      expect(
        await prisma.agent.findUnique({
          where: { id: agentId },
          select: {
            restrictSlackToMembers: true,
            reviewOnRequest: true,
            templateDetached: true,
          },
        }),
      ).toEqual({
        restrictSlackToMembers: true,
        reviewOnRequest: false,
        templateDetached: false,
      });
    });

    describe("three-way setting sync", () => {
      const settingItems = (restrict: boolean, review: boolean) => [
        {
          kind: "setting" as const,
          key: "restrictSlackToMembers",
          payload: { value: restrict },
        },
        {
          kind: "setting" as const,
          key: "reviewOnRequest",
          payload: { value: review },
        },
      ];
      const read = (id: string) =>
        prisma.agent.findUnique({
          where: { id },
          select: {
            restrictSlackToMembers: true,
            reviewOnRequest: true,
            templateApplied: true,
          },
        });

      it("leaves a setting changed on the agent, applies one still at the record, and the preview matches", async () => {
        // restrict: agent changed (true) from the recorded false -> leave.
        // review: agent still at recorded true, template false -> apply.
        const id = await agent({
          restrictSlackToMembers: true,
          reviewOnRequest: true,
          templateApplied: {
            restrictSlackToMembers: false,
            reviewOnRequest: true,
          },
        });
        await template(home, null, settingItems(false, false));
        const preview = await service.preview(id);
        expect(preview.settings.map((c) => [c.key, c.action])).toEqual([
          ["restrictSlackToMembers", "leave"],
          ["reviewOnRequest", "apply"],
        ]);
        const before = await read(id);
        expect(await read(id)).toEqual(before); // preview wrote nothing
        const sync = await service.sync(id);
        expect(sync.settings).toEqual(preview.settings);
        expect(await read(id)).toEqual({
          restrictSlackToMembers: true, // customized: untouched
          reviewOnRequest: false, // applied
          templateApplied: {
            restrictSlackToMembers: false,
            reviewOnRequest: false,
          },
        });
      });

      it("with no record adopts a matching value and leaves a different one", async () => {
        const id = await agent({
          restrictSlackToMembers: false,
          reviewOnRequest: true,
        });
        await template(home, null, settingItems(true, true));
        const preview = await service.preview(id);
        expect(preview.settings.map((c) => [c.key, c.action])).toEqual([
          ["restrictSlackToMembers", "leave"],
          ["reviewOnRequest", "adopt"],
        ]);
        await service.sync(id);
        expect(await read(id)).toEqual({
          restrictSlackToMembers: false,
          reviewOnRequest: true,
          templateApplied: { reviewOnRequest: true },
        });
        // A second sync changes nothing more.
        const again = await service.sync(id);
        expect(again.settings.map((c) => c.action)).toEqual([
          "leave",
          "unchanged",
        ]);
      });
    });

    it("sync applies once on a detached agent and leaves it detached", async () => {
      const agentId = await mixedAgent(true);
      const before = await fullSnapshot(agentId);

      const preview = await service.preview(agentId);
      expect(await fullSnapshot(agentId)).toEqual(before);
      expect(preview.status).toBe("reconciled");
      expect(preview.counts.env.created).toBe(1);

      // reconcile still skips a detached agent.
      const skipped = await service.reconcile(agentId);
      expect(skipped.status).toBe("detached");
      expect(await fullSnapshot(agentId)).toEqual(before);

      const sync = await service.sync(agentId);
      expect(withoutPhases(sync)).toEqual(withoutPhases(preview));
      expect(sync.settings).toEqual(preview.settings);
      const after = await fullSnapshot(agentId);
      expect(after.agent?.templateDetached).toBe(true);
      expect(after.agent?.restrictSlackToMembers).toBe(true);
      expect((await env(agentId)).NEW).toBe("n|template");

      // Reset on a detached agent is still refused.
      await expect(service.reset(agentId)).rejects.toThrow(/detached/);
    });

    it("sync hands the desired phases to the port after commit; preview does not", async () => {
      const fx = phasePortDouble();
      service.setPhaseMethodologyPort(fx.port);
      const agentId = await agent();
      await template(home, null, [
        {
          kind: "phaseMethodology",
          key: "review",
          payload: { subagentType: "rev" },
        },
      ]);
      const preview = await service.preview(agentId);
      expect(fx.calls).toHaveLength(0);
      expect(preview.counts.phaseMethodology).toBeUndefined();
      const sync = await service.sync(agentId);
      expect(fx.calls.map((c) => c.method)).toEqual(["applyTemplate"]);
      expect(sync.counts.phaseMethodology?.created).toBe(1);
    });

    it("an unknown specialty gives an empty result and writes nothing", async () => {
      const agentId = await agent({ specialty: "nope" });
      const preview = await service.preview(agentId);
      expect(preview.status).toBe("unknown_specialty");
      expect(preview.settings).toEqual([]);
      expect(preview.leftAlone).toEqual({
        env: 0,
        tool: 0,
        plugin: 0,
        cron: 0,
        marketplace: 0,
      });
      const sync = await service.sync(agentId);
      expect(sync.status).toBe("unknown_specialty");
      expect(sync.settings).toEqual([]);
    });

    it("throws NotFoundError for an unknown agent", async () => {
      await expect(service.preview("missing")).rejects.toBeInstanceOf(
        NotFoundError,
      );
      await expect(service.sync("missing")).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });
  });

  it("throws NotFoundError for an unknown agent", async () => {
    await expect(service.reconcile("missing")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});
