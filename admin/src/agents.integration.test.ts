/**
 * agent/src/agents.integration.test.ts
 * Integration tests for createAgent() (admin/src/agents.ts) — the atomic
 * agent-creation orchestrator extracted from admin-ui.ts's POST /admin/agents
 * form handler (APA-1.1).
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise (mirrors
 * agents-api.integration.test.ts's gating pattern).
 *
 * Runs against a REAL Postgres DB — not mocks — specifically to verify the
 * acceptance-criteria claim that can't be proven with injected test doubles:
 * that the DB-writing steps (create, tool/plugin seeding, repos/allowlists/
 * members) run inside a single real Prisma transaction, so a mid-sequence
 * failure leaves *zero* Agent row behind (not "delete() was called" — the
 * row is actually gone from the database), and that a Kubernetes
 * provisioning failure still deletes the row even though provisioning runs
 * after that transaction has already committed.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { deleteAgentFully } from "./agent-deletion.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import type { AgentProvisioner, ProvisionResult } from "./agent-provisioner.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentToolService } from "./agent-tools.ts";
import type { CreateAgentDeps } from "./agents.ts";
import { AgentService, createAgent } from "./agents.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type {
  SpecialtyType,
  SpecialtyTypeResolver,
} from "./specialty-types.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const FIXTURE_DEFAULTS = () => ({ plugins: ["shipwright"] });

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createAdminPrismaClient(TEST_DB as string);
}

/** A minimal valid "coding" manifest, matching agents-api.integration.test.ts's fixture. */
const CODING_TYPE: SpecialtyType = {
  name: "coding",
  displayName: "Coding Agent",
  templatesDir: "workspace/",
  tools: ["Read", "Write", "Edit", "Bash"],
  requiredEnv: [],
};

function fakeSpecialtyTypes(
  byType: Record<string, SpecialtyType> = { coding: CODING_TYPE },
): SpecialtyTypeResolver {
  return {
    getType(specialty: string): SpecialtyType {
      return byType[specialty] ?? (byType.coding as SpecialtyType);
    },
    tryGetType(specialty: string): SpecialtyType | undefined {
      return byType[specialty];
    },
    listTypes() {
      return Object.keys(byType).map((name) => ({ name, displayName: name }));
    },
  };
}

function makeProvisioner(
  overrides: Partial<AgentProvisioner> = {},
): AgentProvisioner {
  return {
    canProvision: false,
    provision: async (): Promise<ProvisionResult> => ({
      resourceName: "r",
      secretName: "s",
      deploymentName: "d",
    }),
    deprovision: async () => {},
    reconcile: async () => ({
      recreated: [],
      migrated: [],
      noOwner: [],
      dryRun: false,
      updated: [],
      orphans: [],
      failed: [],
    }),
    ...overrides,
  };
}

const FIXTURE_ACCOUNT_ID = "acct-fixture";

function baseInput(overrides: Partial<Parameters<typeof createAgent>[1]> = {}) {
  return {
    name: "Test Agent",
    specialty: "coding",
    accountId: FIXTURE_ACCOUNT_ID,
    runtime: undefined,
    reposRaw: undefined,
    authorAllowlistRaw: undefined,
    patchAuthorAllowlistRaw: undefined,
    memberEmailsRaw: undefined,
    restrictSlackToMembersRaw: undefined,
    claudeCodeOauthToken: undefined,
    anthropicApiKey: undefined,
    ...overrides,
  };
}

describeOrSkip("createAgent() — integration (real Postgres)", () => {
  let prisma: PrismaClient;
  let agentService: AgentService;
  let agentToolService: AgentToolService;
  let agentPluginService: AgentPluginService;
  let agentMemberService: AgentMemberService;
  let agentEnvService: AgentEnvService;
  let agentCronJobService: AgentCronJobService;
  let templateReconcile: AgentTemplateReconcileService;

  beforeEach(async () => {
    prisma = makePrisma();
    agentService = new AgentService(prisma, fakeSpecialtyTypes());
    agentToolService = new AgentToolService(prisma);
    agentPluginService = new AgentPluginService(prisma);
    agentMemberService = new AgentMemberService(prisma);
    agentEnvService = new AgentEnvService(prisma, makeTokenCrypto());
    // No crons in the fixture manifest, so reconcileSystemCrons() is a
    // deliberate no-op here — its own atomicity is covered by
    // agent-cron-jobs.unit.test.ts; this suite only needs it not to throw.
    agentCronJobService = new AgentCronJobService(
      prisma,
      undefined,
      fakeSpecialtyTypes(),
    );

    templateReconcile = new AgentTemplateReconcileService(
      prisma,
      makeTokenCrypto(),
      fakeSpecialtyTypes(),
      FIXTURE_DEFAULTS,
    );

    // Truncate between tests — this suite shares a DB with every other
    // admin/src/*.integration.test.ts file (see docs/test-readiness/
    // test-system.md's "real per-run DB with truncate-between-tests"
    // convention, needed because several services already open their own
    // interactive $transaction internally).
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.account.deleteMany();
    await prisma.account.create({
      data: { id: FIXTURE_ACCOUNT_ID, name: "Fixture", maxAgents: 100 },
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  function deps(overrides: Partial<CreateAgentDeps> = {}): CreateAgentDeps {
    return {
      agentService,
      agentToolService,
      agentPluginService,
      agentMemberService,
      agentEnvService,
      agentCronJobService,
      provisioner: makeProvisioner(),
      specialtyRegistry: fakeSpecialtyTypes(),
      specialtyDefaults: FIXTURE_DEFAULTS,
      templateReconcile,
      ...overrides,
    };
  }

  it("happy path: creates the Agent row, seeds manifest tools/plugins, and attaches repos/allowlists/members — matching today's form-handler end state", async () => {
    await prisma.account.create({ data: { name: "Only" } });
    const result = await createAgent(
      deps(),
      baseInput({
        reposRaw: "org/repo1\norg/repo2",
        authorAllowlistRaw: "octocat\nhubot",
        patchAuthorAllowlistRaw: "patcher1",
        memberEmailsRaw: "dev@example.com",
        restrictSlackToMembersRaw: "true",
        memberCreator: { platformAdmin: true, ownerOfAccountId: null },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.restrictSlackToMembers).toBe(true);

    const dbAgent = await prisma.agent.findUnique({
      where: { id: result.agent.id },
    });
    expect(dbAgent).not.toBeNull();
    expect(dbAgent?.repos).toEqual(["org/repo1", "org/repo2"]);
    expect(dbAgent?.reviewAuthorAllowlist).toEqual(["octocat", "hubot"]);
    expect(dbAgent?.patchAuthorAllowlist).toEqual(["patcher1"]);
    expect(dbAgent?.restrictSlackToMembers).toBe(true);

    const tools = await prisma.agentTool.findMany({
      where: { agentId: result.agent.id },
    });
    expect(tools.map((t) => t.pattern).sort()).toEqual(
      [...CODING_TYPE.tools].sort(),
    );

    const plugins = await prisma.agentPlugin.findMany({
      where: { agentId: result.agent.id },
    });
    expect(plugins.map((p) => p.name).sort()).toEqual([
      "agent-platform@app-vitals-agent",
      "shipwright",
    ]);

    const members = await prisma.agentMember.findMany({
      where: { agentId: result.agent.id },
    });
    // The email got an AccountMember (the only Account), so the row is listed.
    const record = await prisma.accountMember.findUniqueOrThrow({
      where: { email: "dev@example.com" },
    });
    expect(record.role).toBe("member");
    expect(members.map((m) => m.memberId)).toEqual([record.id]);
  });

  it("a member email that cannot get an account member fails with a message and writes nothing", async () => {
    await prisma.account.create({ data: { name: "Other" } });
    const result = await createAgent(
      deps(),
      baseInput({
        memberEmailsRaw: "first@example.com\nsecond@example.com",
        // A member-role caller: may reuse records but not create them.
        memberCreator: { platformAdmin: false, ownerOfAccountId: null },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.errorCode).toBe("member_not_permitted");
    expect(result.errorMessage).toContain("first@example.com");
    expect(await prisma.agent.findMany()).toEqual([]);
    expect(await prisma.agentMember.findMany()).toEqual([]);
    expect(await prisma.accountMember.findMany()).toEqual([]);
  });

  it("a failure at the tool-seeding step leaves ZERO Agent row behind in the real database (single-transaction rollback)", async () => {
    const failingAgentToolService = {
      add: async (): Promise<never> => {
        throw new Error("boom: tool seeding failed");
      },
    };

    // A detached agent takes the direct built-in-defaults copy.
    const result = await createAgent(
      deps({ agentToolService: failingAgentToolService }),
      baseInput({ templateDetached: true }),
    );

    expect(result).toEqual({ ok: false, errorCode: "seed_failed" });
    expect(await prisma.agent.findMany()).toEqual([]);
    expect(await prisma.agentTool.findMany()).toEqual([]);
    expect(await prisma.agentPlugin.findMany()).toEqual([]);
  });

  it("a failure at the plugin-seeding step leaves ZERO Agent row behind, including any tools already seeded in the same transaction", async () => {
    const failingAgentPluginService = {
      add: async (): Promise<never> => {
        throw new Error("boom: plugin seeding failed");
      },
    };

    const result = await createAgent(
      deps({ agentPluginService: failingAgentPluginService }),
      baseInput({ templateDetached: true }),
    );

    expect(result).toEqual({ ok: false, errorCode: "seed_failed" });
    // Tools were seeded before the plugin step failed — proving the whole
    // sequence (not just the agent row) rolls back atomically.
    expect(await prisma.agent.findMany()).toEqual([]);
    expect(await prisma.agentTool.findMany()).toEqual([]);
  });

  it("a failure of the template seeding step rolls back the agent and every row the template wrote", async () => {
    const reconcileThenFail = {
      reconcile: async (
        agentId: string,
        tx?: Parameters<AgentTemplateReconcileService["reconcile"]>[1],
      ): Promise<never> => {
        await templateReconcile.reconcile(agentId, tx);
        throw new Error("boom: template seeding failed");
      },
    };

    const result = await createAgent(
      deps({ templateReconcile: reconcileThenFail }),
      baseInput(),
    );

    expect(result).toEqual({ ok: false, errorCode: "seed_failed" });
    expect(await prisma.agent.findMany()).toEqual([]);
    expect(await prisma.agentTool.findMany()).toEqual([]);
    expect(await prisma.agentPlugin.findMany()).toEqual([]);
  });

  it("invalid repo format leaves ZERO Agent row behind, including manifest-seeded tools/plugins", async () => {
    const result = await createAgent(
      deps(),
      baseInput({ reposRaw: "not a valid repo!!" }),
    );

    expect(result).toEqual({ ok: false, errorCode: "invalid_repo_format" });
    expect(await prisma.agent.findMany()).toEqual([]);
    expect(await prisma.agentTool.findMany()).toEqual([]);
    expect(await prisma.agentPlugin.findMany()).toEqual([]);
  });

  it("invalid author allowlist format leaves ZERO Agent row behind", async () => {
    const result = await createAgent(
      deps(),
      baseInput({ authorAllowlistRaw: "octocat\nnot a valid login!" }),
    );

    expect(result).toEqual({
      ok: false,
      errorCode: "invalid_author_allowlist_format",
    });
    expect(await prisma.agent.findMany()).toEqual([]);
  });

  it("a Kubernetes provisioning failure still deletes the Agent row, even though provisioning runs after the DB transaction already committed", async () => {
    const result = await createAgent(
      deps({
        provisioner: makeProvisioner({
          canProvision: true,
          provision: async () => {
            throw new Error("boom: no cluster reachable");
          },
        }),
      }),
      baseInput({ runtime: "in-cluster" }),
    );

    expect(result).toEqual({ ok: false, errorCode: "provision_failed" });
    expect(await prisma.agent.findMany()).toEqual([]);
    // Tools/plugins were seeded (and committed) before provisioning ran —
    // deleting the Agent row cascades and removes them too.
    expect(await prisma.agentTool.findMany()).toEqual([]);
    expect(await prisma.agentPlugin.findMany()).toEqual([]);
  });

  it("provisioning_disabled: requesting runtime=in-cluster with a provisioner that can't provision creates zero rows", async () => {
    const result = await createAgent(
      deps({ provisioner: makeProvisioner({ canProvision: false }) }),
      baseInput({ runtime: "in-cluster" }),
    );

    expect(result).toEqual({ ok: false, errorCode: "provisioning_disabled" });
    expect(await prisma.agent.findMany()).toEqual([]);
  });

  it("a reconcileSystemCrons() failure is non-fatal — the agent row survives and creation still succeeds", async () => {
    const failingAgentCronJobService = {
      reconcileSystemCrons: async (): Promise<never> => {
        throw new Error("boom: cron reconcile failed");
      },
    };

    const result = await createAgent(
      deps({ agentCronJobService: failingAgentCronJobService }),
      baseInput(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(
      await prisma.agent.findUnique({ where: { id: result.agent.id } }),
    ).not.toBeNull();
  });
  describe("agent template at provisioning (ATP-2.2)", () => {
    /** Templates are per account; the agents under test belong to this one. */
    let tplAccount: string;
    beforeEach(async () => {
      tplAccount = (
        await prisma.account.create({
          data: { name: "Templates", status: "active", maxAgents: 5 },
        })
      ).id;
    });

    async function seedTemplate(
      accountId: string,
      specialty: string | null,
      items: {
        kind: "env" | "tool" | "plugin" | "cron";
        key: string;
        payload: Record<string, unknown>;
      }[],
    ) {
      const t = await prisma.agentTemplate.create({
        data: { accountId, specialty },
      });
      await prisma.agentTemplateItem.createMany({
        data: items.map((i) => ({
          templateId: t.id,
          kind: i.kind,
          key: i.key,
          payload: (i.kind === "env"
            ? {
                ...i.payload,
                value: makeTokenCrypto().encrypt(String(i.payload.value)),
              }
            : i.payload) as never,
        })),
      });
    }

    const TEMPLATE_ITEMS = [
      { kind: "env", key: "TEAM_FLAG", payload: { value: "on" } },
      { kind: "env", key: "ANTHROPIC_MODEL", payload: { value: "tpl-model" } },
      { kind: "tool", key: "Grep", payload: {} },
      { kind: "plugin", key: "extra-plugin", payload: { version: null } },
      {
        kind: "cron",
        key: "nightly",
        payload: { schedule: "0 3 * * *", prompt: "/nightly" },
      },
    ] as const;

    it("a new agent receives the merged template (env, tools, plugins, crons) as template-sourced rows, plus the built-in specialty defaults", async () => {
      await seedTemplate(tplAccount, "coding", [...TEMPLATE_ITEMS]);

      const result = await createAgent(
        deps(),
        baseInput({ accountId: tplAccount }),
      );
      if (!result.ok) throw new Error("expected success");
      const agentId = result.agent.id;

      const tools = await prisma.agentTool.findMany({ where: { agentId } });
      expect(tools.map((t) => t.pattern).sort()).toEqual(
        [...CODING_TYPE.tools, "Grep"].sort(),
      );
      expect(tools.every((t) => t.source === "template")).toBe(true);

      const plugins = await prisma.agentPlugin.findMany({ where: { agentId } });
      expect(plugins.map((p) => p.name).sort()).toEqual([
        "agent-platform@app-vitals-agent",
        "extra-plugin",
        "shipwright",
      ]);
      expect(plugins.every((p) => p.source === "template")).toBe(true);

      const crons = await prisma.agentCronJob.findMany({ where: { agentId } });
      expect(crons.map((c) => [c.name, c.source])).toEqual([
        ["nightly", "template"],
      ]);

      const envs = await prisma.agentEnv.findMany({ where: { agentId } });
      const sourceOf = (key: string) => envs.find((e) => e.key === key)?.source;
      expect(sourceOf("TEAM_FLAG")).toBe("template");
      // The template value replaces the built-in ANTHROPIC_MODEL default.
      expect(sourceOf("ANTHROPIC_MODEL")).toBe("template");
      expect(
        makeTokenCrypto().decrypt(
          envs.find((e) => e.key === "ANTHROPIC_MODEL")?.value ?? "",
        ),
      ).toBe("tpl-model");
    });

    it("an explicit env value in the request wins per key, is written custom, and survives later reconciles", async () => {
      await seedTemplate(tplAccount, "coding", [...TEMPLATE_ITEMS]);

      const result = await createAgent(
        deps(),
        baseInput({
          accountId: tplAccount,
          env: { TEAM_FLAG: "mine", EXTRA: "x" },
        }),
      );
      if (!result.ok) throw new Error("expected success");
      const agentId = result.agent.id;

      const read = async (key: string) => {
        const row = await prisma.agentEnv.findUnique({
          where: { agentId_key: { agentId, key } },
        });
        return (
          row && {
            value: makeTokenCrypto().decrypt(row.value),
            source: row.source,
          }
        );
      };
      expect(await read("TEAM_FLAG")).toEqual({
        value: "mine",
        source: "custom",
      });
      expect(await read("EXTRA")).toEqual({ value: "x", source: "custom" });
      // Keys the request did not set still come from the template.
      expect(await read("ANTHROPIC_MODEL")).toEqual({
        value: "tpl-model",
        source: "template",
      });

      await templateReconcile.reconcile(agentId);
      expect(await read("TEAM_FLAG")).toEqual({
        value: "mine",
        source: "custom",
      });
    });

    it("an account-scoped template applies only to agents of that account (no inheritance)", async () => {
      const a = await prisma.account.create({
        data: { name: "A", status: "active", maxAgents: 5 },
      });
      const b = await prisma.account.create({
        data: { name: "B", status: "active", maxAgents: 5 },
      });
      await seedTemplate(a.id, "coding", [
        { kind: "env", key: "ACCOUNT_FLAG", payload: { value: "a" } },
      ]);

      const inA = await createAgent(
        deps(),
        baseInput({ name: "in-a", accountId: a.id }),
      );
      const inB = await createAgent(
        deps(),
        baseInput({ name: "in-b", accountId: b.id }),
      );
      if (!inA.ok || !inB.ok) throw new Error("expected success");
      const has = async (agentId: string) =>
        (await prisma.agentEnv.count({
          where: { agentId, key: "ACCOUNT_FLAG" },
        })) === 1;
      expect(await has(inA.agent.id)).toBe(true);
      expect(await has(inB.agent.id)).toBe(false);
    });

    it("templateDetached:true yields only the built-in specialty defaults and ignores later template writes", async () => {
      await seedTemplate(tplAccount, "coding", [...TEMPLATE_ITEMS]);

      const result = await createAgent(
        deps(),
        baseInput({ accountId: tplAccount, templateDetached: true }),
      );
      if (!result.ok) throw new Error("expected success");
      const agentId = result.agent.id;

      expect(
        (await prisma.agent.findUnique({ where: { id: agentId } }))
          ?.templateDetached,
      ).toBe(true);
      const tools = await prisma.agentTool.findMany({ where: { agentId } });
      expect(tools.map((t) => t.pattern).sort()).toEqual(
        [...CODING_TYPE.tools].sort(),
      );
      const plugins = await prisma.agentPlugin.findMany({ where: { agentId } });
      expect(plugins.map((p) => p.name).sort()).toEqual([
        "agent-platform@app-vitals-agent",
        "shipwright",
      ]);
      expect(await prisma.agentCronJob.count({ where: { agentId } })).toBe(0);
      const envRows = await prisma.agentEnv.findMany({ where: { agentId } });
      expect(envRows.map((e) => e.key).sort()).toEqual([
        "ANTHROPIC_MODEL",
        "SHIPWRIGHT_AGENT_RUNTIME",
      ]);
      expect(envRows.every((e) => e.source === "custom")).toBe(true);

      // A later reconcile does not touch it.
      const again = await templateReconcile.reconcile(agentId);
      expect(again.status).toBe("detached");
      expect(await prisma.agentTool.count({ where: { agentId } })).toBe(
        CODING_TYPE.tools.length,
      );
    });
  });

  describe("account assignment for new agents", () => {
    const admin = { platformAdmin: true, ownerOfAccountId: null };
    // These tests exercise account inference, so they name no account and
    // start with no accounts at all (the fixture account is removed).
    const inferred = (o: Parameters<typeof baseInput>[0] = {}) =>
      baseInput({ accountId: undefined, ...o });

    beforeEach(async () => {
      await prisma.account.deleteMany();
    });

    it("with no accounts, an admin create is rejected and writes nothing", async () => {
      const result = await createAgent(
        deps(),
        inferred({ memberCreator: admin }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.errorCode).toBe("account_required");
      expect(await prisma.agent.count()).toBe(0);
    });

    it("with one account, an admin create is assigned to it without asking", async () => {
      const acct = await prisma.account.create({ data: { name: "Solo" } });
      const result = await createAgent(
        deps(),
        inferred({ memberCreator: admin }),
      );
      if (!result.ok) throw new Error("expected success");
      expect(result.agent.accountId).toBe(acct.id);
    });

    it("with one account, a new member email gets a membership in the agent's account", async () => {
      const acct = await prisma.account.create({ data: { name: "Solo" } });
      const result = await createAgent(
        deps(),
        inferred({ memberCreator: admin, memberEmailsRaw: "new@example.com" }),
      );
      if (!result.ok) throw new Error("expected success");
      const member = await prisma.accountMember.findUniqueOrThrow({
        where: { email: "new@example.com" },
      });
      expect(member.accountId).toBe(acct.id);
    });

    it("with several accounts, an admin create without an account is rejected and writes nothing", async () => {
      await prisma.account.create({ data: { name: "One" } });
      await prisma.account.create({ data: { name: "Two" } });
      const result = await createAgent(
        deps(),
        inferred({ memberCreator: admin }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.errorCode).toBe("account_required");
      expect(result.errorMessage).toContain("Choose the account");
      expect(await prisma.agent.count()).toBe(0);
    });

    it("with several accounts, an admin create naming an account uses it and adds members there", async () => {
      await prisma.account.create({ data: { name: "One" } });
      const two = await prisma.account.create({ data: { name: "Two" } });
      const result = await createAgent(
        deps(),
        inferred({
          memberCreator: admin,
          accountId: two.id,
          memberEmailsRaw: "new@example.com",
        }),
      );
      if (!result.ok) throw new Error("expected success");
      expect(result.agent.accountId).toBe(two.id);
      expect(
        (
          await prisma.accountMember.findUniqueOrThrow({
            where: { email: "new@example.com" },
          })
        ).accountId,
      ).toBe(two.id);
    });

    it("an owner stays limited by maxAgents while an admin is not", async () => {
      const acct = await prisma.account.create({
        data: { name: "Capped", maxAgents: 1 },
      });
      const owner = { platformAdmin: false, ownerOfAccountId: acct.id };
      const first = await createAgent(
        deps(),
        inferred({ name: "first", accountId: acct.id, memberCreator: owner }),
      );
      expect(first.ok).toBe(true);
      const blocked = await createAgent(
        deps(),
        inferred({ name: "second", accountId: acct.id, memberCreator: owner }),
      );
      expect(blocked).toEqual({ ok: false, errorCode: "quota_exceeded" });
      const byAdmin = await createAgent(
        deps(),
        inferred({ name: "third", accountId: acct.id, memberCreator: admin }),
      );
      expect(byAdmin.ok).toBe(true);
      expect(await prisma.agent.count({ where: { accountId: acct.id } })).toBe(
        2,
      );
    });

    it("an admin cannot create in an inactive account", async () => {
      const acct = await prisma.account.create({
        data: { name: "Off", status: "suspended" },
      });
      const result = await createAgent(
        deps(),
        inferred({ accountId: acct.id, memberCreator: admin }),
      );
      expect(result).toEqual({ ok: false, errorCode: "account_inactive" });
    });
  });

  describe("account quota (SSP-4.1)", () => {
    async function makeAccount(
      overrides: { status?: string; maxAgents?: number } = {},
    ) {
      return prisma.account.create({
        data: { name: "Acme", status: "active", maxAgents: 2, ...overrides },
      });
    }

    it("allows creates up to maxAgents then fails with quota_exceeded, writing nothing", async () => {
      const account = await makeAccount({ maxAgents: 2 });
      await prisma.agent.create({
        data: { name: "existing", accountId: account.id },
      });
      const provisioned: string[] = [];
      const d = deps({
        provisioner: makeProvisioner({
          canProvision: true,
          provision: async (id) => {
            provisioned.push(id);
            return { resourceName: "r", secretName: "s", deploymentName: "d" };
          },
        }),
      });

      const second = await createAgent(
        d,
        baseInput({
          name: "second",
          runtime: "in-cluster",
          accountId: account.id,
        }),
      );
      expect(second.ok).toBe(true);
      expect(provisioned).toHaveLength(1);

      const third = await createAgent(
        d,
        baseInput({
          name: "third",
          runtime: "in-cluster",
          accountId: account.id,
          claudeCodeOauthToken: "tok",
        }),
      );
      expect(third).toEqual({ ok: false, errorCode: "quota_exceeded" });
      expect(provisioned).toHaveLength(1);
      expect(
        await prisma.agent.count({ where: { accountId: account.id } }),
      ).toBe(2);
      expect(
        await prisma.agent.findFirst({ where: { name: "third" } }),
      ).toBeNull();
      expect(
        await prisma.agentEnv.findMany({ where: { agent: { name: "third" } } }),
      ).toEqual([]);
    });

    it("concurrent creates with one slot left produce exactly one agent", async () => {
      const account = await makeAccount({ maxAgents: 1 });

      const results = await Promise.all(
        ["a", "b", "c", "d"].map((n) =>
          createAgent(deps(), baseInput({ name: n, accountId: account.id })),
        ),
      );

      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(
        results.filter((r) => !r.ok && r.errorCode === "quota_exceeded"),
      ).toHaveLength(3);
      expect(
        await prisma.agent.count({ where: { accountId: account.id } }),
      ).toBe(1);
    });

    it.each(["suspended", "trial_expired"])(
      "fails with account_inactive for a %s account",
      async (status) => {
        const account = await makeAccount({ status, maxAgents: 5 });
        const result = await createAgent(
          deps(),
          baseInput({ accountId: account.id }),
        );
        expect(result).toEqual({ ok: false, errorCode: "account_inactive" });
        expect(await prisma.agent.count()).toBe(0);
      },
    );

    it("fails with account_inactive for an unknown account id", async () => {
      const result = await createAgent(
        deps(),
        baseInput({ accountId: "nope" }),
      );
      expect(result).toEqual({ ok: false, errorCode: "account_inactive" });
    });

    it("a provision_failed rollback leaves the account's agent count unchanged and frees the slot", async () => {
      const account = await makeAccount({ maxAgents: 1 });
      const failing = deps({
        provisioner: makeProvisioner({
          canProvision: true,
          provision: async () => {
            throw new Error("k8s down");
          },
        }),
      });

      const failed = await createAgent(
        failing,
        baseInput({ runtime: "in-cluster", accountId: account.id }),
      );
      expect(failed).toEqual({ ok: false, errorCode: "provision_failed" });
      expect(
        await prisma.agent.count({ where: { accountId: account.id } }),
      ).toBe(0);

      const retry = await createAgent(
        deps(),
        baseInput({ accountId: account.id }),
      );
      expect(retry.ok).toBe(true);
    });

    it("create-delete-create cycle: deleting via deleteAgentFully frees the quota slot (SSP-4.2)", async () => {
      const account = await makeAccount({ maxAgents: 1 });
      const first = await createAgent(
        deps(),
        baseInput({ name: "first", accountId: account.id }),
      );
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error("expected success");

      const blocked = await createAgent(
        deps(),
        baseInput({ name: "second", accountId: account.id }),
      );
      expect(blocked).toEqual({ ok: false, errorCode: "quota_exceeded" });

      const deleted = await deleteAgentFully(first.agent.id, {
        prisma,
        provisioner: { deprovision: async () => {} },
        serviceIntegrations: [
          {
            name: "task-store",
            listTokensForAgent: async () => [],
            revokeToken: async () => {},
          },
        ],
        chatService: {
          listTokensForAgent: async () => [],
          revokeToken: async () => {},
          deleteThreadsForAgent: async () => ({ deleted: 0 }),
        },
        slack: { deleteApp: async () => {} },
        decrypt: (v) => v,
      });
      expect(deleted.agentDeleted).toBe(true);
      expect(
        await prisma.agent.count({ where: { accountId: account.id } }),
      ).toBe(0);

      const again = await createAgent(
        deps(),
        baseInput({ name: "second", accountId: account.id }),
      );
      expect(again.ok).toBe(true);
    });
  });
});

describeOrSkip("Agent.specialty — final shape (AGR-6.3)", () => {
  let prisma: PrismaClient;
  let agentService: AgentService;
  const createdIds: string[] = [];

  beforeEach(() => {
    prisma = makePrisma();
    agentService = new AgentService(prisma, fakeSpecialtyTypes());
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: { in: createdIds } } });
    createdIds.length = 0;
    await prisma.$disconnect();
  });

  it("create() persists specialty and exposes no typeName anywhere", async () => {
    const created = await agentService.create({
      accountId: await defaultAccountId(prisma),
      name: "Final Shape",
      specialty: "research",
    });
    createdIds.push(created.id);

    const row = await prisma.agent.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(row.specialty).toBe("research");
    expect("typeName" in row).toBe(false);
    expect(created.specialty).toBe("research");
    expect("typeName" in created).toBe(false);

    const columns = await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'Agent' AND table_schema = current_schema()`;
    const names = columns.map((c) => c.column_name);
    expect(names).toContain("specialty");
    expect(names).not.toContain("typeName");
  });

  it("every read path returns the stored specialty", async () => {
    const created = await agentService.create({
      accountId: await defaultAccountId(prisma),
      name: "Reads Specialty",
      specialty: "research",
    });
    createdIds.push(created.id);

    expect((await agentService.getDetail(created.id))?.specialty).toBe(
      "research",
    );
    expect((await agentService.getSummary(created.id))?.specialty).toBe(
      "research",
    );
    expect((await agentService.getById(created.id))?.specialty).toBe(
      "research",
    );
    expect((await agentService.listByIds([created.id]))[0]?.specialty).toBe(
      "research",
    );
    expect(
      (await agentService.list()).find((a) => a.id === created.id)?.specialty,
    ).toBe("research");
  });

  it("specialty is required: NULL is rejected and omitting it applies the 'specialist' default", async () => {
    await expect(
      (async () =>
        prisma.agent.create({
          data: {
            accountId: await defaultAccountId(prisma),
            name: "Null Specialty",
            specialty: null as never,
          },
        }))(),
    ).rejects.toThrow();

    const created = await agentService.create({
      accountId: await defaultAccountId(prisma),
      name: "No Specialty",
    });
    createdIds.push(created.id);
    expect(created.specialty).toBe("specialist");
  });
});

// ─── Moving an agent to another account ─────────────────────────────────────

describeOrSkip("AgentService account move — member access", () => {
  const FROM = "acct-move-from";
  const TO = "acct-move-to";
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany({
      where: { accountId: { in: [FROM, TO] } },
    });
    await prisma.account.deleteMany({ where: { id: { in: [FROM, TO] } } });
    for (const id of [FROM, TO]) {
      await prisma.account.create({ data: { id, name: id, maxAgents: 10 } });
    }
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({
      where: { accountId: { in: [FROM, TO] } },
    });
    await prisma.account.deleteMany({ where: { id: { in: [FROM, TO] } } });
    await prisma.$disconnect();
  });

  async function seed() {
    const agent = await prisma.agent.create({
      data: { accountId: FROM, name: "Mover" },
    });
    const bystander = await prisma.agent.create({
      data: { accountId: FROM, name: "Bystander" },
    });
    const members = new AgentMemberService(prisma);
    for (const [accountId, email] of [
      [FROM, "old-member@example.com"],
      [TO, "new-member@example.com"],
    ] as const) {
      await prisma.accountMember.create({
        data: { accountId, email, role: "member" },
      });
      await members.add(agent.id, email);
      await members.add(bystander.id, email);
    }
    const emailsOn = async (agentId: string) =>
      (await members.listByAgentId(agentId)).map((m) => m.email).sort();
    return { agent, bystander, emailsOn };
  }

  for (const method of ["updateSelfHosted", "updateFields"] as const) {
    it(`${method} removes members outside the new account`, async () => {
      const { agent, bystander, emailsOn } = await seed();

      await new AgentService(prisma)[method](agent.id, { accountId: TO });

      expect(await emailsOn(agent.id)).toEqual(["new-member@example.com"]);
      expect(await emailsOn(bystander.id)).toEqual([
        "new-member@example.com",
        "old-member@example.com",
      ]);
    });

    it(`${method} keeps members when the account is unchanged`, async () => {
      const { agent, emailsOn } = await seed();

      await new AgentService(prisma)[method](agent.id, { accountId: FROM });

      expect(await emailsOn(agent.id)).toEqual([
        "new-member@example.com",
        "old-member@example.com",
      ]);
    });
  }

  it("rolls the removal back with the caller's transaction", async () => {
    const { agent, emailsOn } = await seed();
    const service = new AgentService(prisma);

    await expect(
      service.runTransaction(async (tx) => {
        await service.updateFields(agent.id, { accountId: TO }, tx);
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");

    expect(await emailsOn(agent.id)).toHaveLength(2);
  });
});
