/**
 * admin/src/agent-template-members.integration.test.ts
 * CFGUX-10.2: members as template items, against real Postgres: creation
 * through the agent member path, add-only sync, the dropped-member note, the
 * cannot-add conflict and preview-equals-sync.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService, createAgent } from "./agents.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import type { MemberCreator } from "./ensure-account-member.ts";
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
describeOrSkip("template members (integration)", () => {
  let prisma: PrismaClient;
  let engine: AgentTemplateReconcileService;
  let templates: AgentTemplateService;
  let app: ReturnType<typeof createAdminApp>;
  /** Templates are per account; agents and templates default to this one. */
  let home: string;
  const crypto = makeStrictTokenCrypto("ab".repeat(32));
  if (!crypto) throw new Error("test crypto");

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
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
    app = createAdminApp({
      agentService: new AgentService(prisma, registry as never),
      agentEnvService: new AgentEnvService(prisma, crypto),
      agentCronJobService: new AgentCronJobService(prisma),
      agentToolService: new AgentToolService(prisma),
      agentTokenService: new AgentTokenService(prisma),
      agentPluginService: new AgentPluginService(prisma),
      agentMemberService: new AgentMemberService(prisma),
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

  const create = async (body: Record<string, unknown>) => {
    const res = await app.request("/agents", {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        specialty: "specialist",
        accountId: home,
        ...body,
      }),
    });
    expect(res.status).toBe(200);
    const { id } = (await res.json()) as { id: string };
    return prisma.agent.findUniqueOrThrow({ where: { id } });
  };

  const setMembers = (...emails: string[]) =>
    templates.replace(
      { kind: "admin" },
      { accountId: home, specialty: "specialist" },
      emails.map((key) => ({ kind: "member" as const, key, payload: {} })),
    );

  /** An existing account member, so Sync (which cannot create one) may add it. */
  const accountMember = (email: string) =>
    prisma.accountMember.create({
      data: { accountId: home, email, role: "member" },
    });

  const addByHand = async (agentId: string, email: string) => {
    const m =
      (await prisma.accountMember.findUnique({ where: { email } })) ??
      (await accountMember(email));
    await prisma.agentMember.create({
      data: { agentId, memberId: m.id },
    });
  };

  const emails = async (agentId: string) =>
    (await new AgentMemberService(prisma).listByAgentId(agentId))
      .map((m) => m.email)
      .sort();

  const applied = async (id: string) =>
    (await prisma.agent.findUniqueOrThrow({ where: { id } })).templateApplied;

  it("creates an agent with the template members and records them", async () => {
    await setMembers("a@example.com", "b@example.com");
    const agent = await create({ name: "members-seeded" });
    expect(await emails(agent.id)).toEqual(["a@example.com", "b@example.com"]);
    expect(await applied(agent.id)).toEqual({
      members: ["a@example.com", "b@example.com"],
    });
    // Created through the member path: the account membership exists.
    const m = await prisma.accountMember.findUniqueOrThrow({
      where: { email: "a@example.com" },
    });
    expect(m.accountId).toBe(home);
  });

  it("a detached agent gets no template members and no record", async () => {
    await setMembers("a@example.com");
    const agent = await create({
      name: "members-detached",
      templateDetached: true,
    });
    expect(await emails(agent.id)).toEqual([]);
    expect(await applied(agent.id)).toBeNull();
  });

  it("keeps explicit members and does not duplicate one both list", async () => {
    await setMembers("a@example.com");
    const agent = await create({
      name: "members-explicit",
      memberEmailsRaw: "a@example.com\nmine@example.com",
    });
    expect(await emails(agent.id)).toEqual([
      "a@example.com",
      "mine@example.com",
    ]);
    expect(await applied(agent.id)).toEqual({ members: ["a@example.com"] });
  });

  it("rejects an invalid email on template save", async () => {
    await expect(setMembers("not-an-email")).rejects.toBeInstanceOf(
      UnprocessableEntityError,
    );
  });

  it("lowercases the key on save", async () => {
    await setMembers("Mixed@Example.COM");
    const items = await prisma.agentTemplateItem.findMany({
      where: { kind: "member" },
    });
    expect(items.map((i) => i.key)).toEqual(["mixed@example.com"]);
  });

  /** createAgent directly, so the test picks the caller's member rights. */
  const createAs = (
    memberCreator: MemberCreator,
    overrides: { name: string; reposRaw?: string },
  ) =>
    createAgent(
      {
        agentService: new AgentService(prisma, registry as never),
        agentToolService: new AgentToolService(prisma),
        agentPluginService: new AgentPluginService(prisma),
        agentMemberService: new AgentMemberService(prisma),
        agentEnvService: new AgentEnvService(prisma, crypto),
        agentCronJobService: new AgentCronJobService(prisma),
        provisioner: new NoopAgentProvisioner(),
        specialtyRegistry: registry as never,
        templateReconcile: engine,
      },
      {
        specialty: "specialist",
        accountId: home,
        runtime: undefined,
        reposRaw: undefined,
        authorAllowlistRaw: undefined,
        patchAuthorAllowlistRaw: undefined,
        memberEmailsRaw: undefined,
        restrictSlackToMembersRaw: undefined,
        claudeCodeOauthToken: undefined,
        anthropicApiKey: undefined,
        memberCreator,
        ...overrides,
      },
    );

  it("skips a template member a non-owner caller cannot add, leaves it unrecorded, and Sync reports it", async () => {
    await accountMember("known@example.com");
    await setMembers("known@example.com", "stranger@example.com");
    const result = await createAs(
      { platformAdmin: false, ownerOfAccountId: null },
      { name: "member-caller" },
    );
    if (!result.ok) throw new Error(`expected success: ${result.errorCode}`);
    const id = result.agent.id;
    expect(await emails(id)).toEqual(["known@example.com"]);
    expect(await applied(id)).toEqual({ members: ["known@example.com"] });
    expect(
      await prisma.accountMember.findUnique({
        where: { email: "stranger@example.com" },
      }),
    ).toBeNull();
    const preview = await engine.preview(id);
    expect(preview.members?.cannotAdd).toEqual(["stranger@example.com"]);
    expect(preview.conflicts).toContainEqual({
      kind: "member",
      key: "stranger@example.com",
      reason: "member_not_addable",
    });
  });

  it("a rejected create leaves no account members behind for template members", async () => {
    await setMembers("fresh@example.com");
    const result = await createAs(
      { platformAdmin: true, ownerOfAccountId: null },
      { name: "rejected-create", reposRaw: "not-a-repo" },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.errorCode).toBe("invalid_repo_format");
    expect(await prisma.agent.findMany()).toEqual([]);
    expect(await prisma.accountMember.findMany()).toEqual([]);
  });

  describe("add-only sync", () => {
    it("adds a new template member, leaves a removed one alone, never removes, and preview equals sync", async () => {
      await setMembers("a@example.com", "b@example.com");
      const agent = await create({ name: "sync-members" });
      // The user removes b on purpose and adds one by hand.
      await prisma.agentMember.deleteMany({
        where: {
          agentId: agent.id,
          memberId: (
            await prisma.accountMember.findUniqueOrThrow({
              where: { email: "b@example.com" },
            })
          ).id,
        },
      });
      await addByHand(agent.id, "mine@example.com");
      // The template drops a and adds c (an existing account member).
      await accountMember("c@example.com");
      await setMembers("b@example.com", "c@example.com");

      const preview = await engine.preview(agent.id);
      expect(preview.members).toEqual({
        add: ["c@example.com"],
        cannotAdd: [],
        removedOnAgent: ["b@example.com"],
        noLongerInTemplate: ["a@example.com"],
        nextApplied: ["a@example.com", "b@example.com", "c@example.com"],
      });
      // Preview wrote nothing.
      expect(await emails(agent.id)).toEqual([
        "a@example.com",
        "mine@example.com",
      ]);

      const sync = await engine.sync(agent.id);
      expect(sync.members).toEqual(preview.members);
      expect(await emails(agent.id)).toEqual([
        "a@example.com",
        "c@example.com",
        "mine@example.com",
      ]);
      expect(await applied(agent.id)).toEqual({
        members: ["a@example.com", "b@example.com", "c@example.com"],
      });

      // A second sync has nothing left to do.
      const again = await engine.sync(agent.id);
      expect(again.members?.add).toEqual([]);
      expect(await emails(agent.id)).toEqual([
        "a@example.com",
        "c@example.com",
        "mine@example.com",
      ]);
    });

    it("lists a member that left the template as a manual-removal note and keeps it", async () => {
      await setMembers("a@example.com");
      const agent = await create({ name: "dropped-member" });
      await setMembers();
      const preview = await engine.preview(agent.id);
      expect(preview.members?.noLongerInTemplate).toEqual(["a@example.com"]);
      const sync = await engine.sync(agent.id);
      expect(sync.members).toEqual(preview.members);
      expect(await emails(agent.id)).toEqual(["a@example.com"]);
    });

    it("reports an email that cannot be added as a conflict and fails nothing", async () => {
      const agent = await create({ name: "cannot-add" });
      await accountMember("ok@example.com");
      await setMembers("ok@example.com", "stranger@example.com");
      const preview = await engine.preview(agent.id);
      expect(preview.members?.add).toEqual(["ok@example.com"]);
      expect(preview.members?.cannotAdd).toEqual(["stranger@example.com"]);
      expect(preview.conflicts).toContainEqual({
        kind: "member",
        key: "stranger@example.com",
        reason: "member_not_addable",
      });
      const sync = await engine.sync(agent.id);
      expect(sync.members).toEqual(preview.members);
      expect(sync.conflicts).toEqual(preview.conflicts);
      expect(await emails(agent.id)).toEqual(["ok@example.com"]);
      // Not recorded, so it is retried (and reported) on the next sync.
      expect(await applied(agent.id)).toEqual({ members: ["ok@example.com"] });
      expect(
        await prisma.accountMember.findUnique({
          where: { email: "stranger@example.com" },
        }),
      ).toBeNull();
    });

    it("does not touch a member added by hand that the template later lists", async () => {
      const agent = await create({ name: "custom-member" });
      await addByHand(agent.id, "mine@example.com");
      await setMembers("mine@example.com");
      const sync = await engine.sync(agent.id);
      expect(sync.members?.add).toEqual([]);
      expect(await emails(agent.id)).toEqual(["mine@example.com"]);
      expect(await applied(agent.id)).toBeNull();
    });
  });
});
