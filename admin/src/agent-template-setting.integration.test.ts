/**
 * admin/src/agent-template-setting.integration.test.ts
 * The `setting` template item kind: applied at agent creation only, against
 * real Postgres.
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
import { AgentService } from "./agents.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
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
const SETTING = "restrictSlackToMembers";

describeOrSkip("template setting items (integration)", () => {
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

  const setSetting = (value: boolean, scope: { accountId?: string } = {}) =>
    templates.replace(
      scope.accountId
        ? { kind: "account", accountId: scope.accountId }
        : { kind: "admin" },
      {
        ...(scope.accountId ? {} : { accountId: home }),
        specialty: "specialist",
      },
      [{ kind: "setting", key: SETTING, payload: { value } }],
    );

  it("rejects an unknown key and a wrong payload type with 422", async () => {
    await expect(
      templates.replace(
        { kind: "admin" },
        { accountId: home, specialty: "specialist" },
        [{ kind: "setting", key: "selfHosted", payload: { value: true } }],
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
    await expect(
      templates.replace(
        { kind: "admin" },
        { accountId: home, specialty: "specialist" },
        [{ kind: "setting", key: SETTING, payload: { value: "yes" } }],
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
  });

  it("a new agent takes the template value", async () => {
    await setSetting(true);
    expect(
      (await create({ name: "from-template" })).restrictSlackToMembers,
    ).toBe(true);
  });

  it("a new agent records the template value it took as applied", async () => {
    await setSetting(true);
    const agent = await create({ name: "applied-record" });
    expect(agent.templateApplied).toEqual({ [SETTING]: true });
    // getDetail (what the agent page's drift check reads) returns it too.
    const detail = await new AgentService(prisma, registry as never).getDetail(
      agent.id,
    );
    expect(detail?.templateApplied).toEqual({ [SETTING]: true });
  });

  it("another account's template never applies; the agent's own account's does", async () => {
    const acct = await prisma.account.create({
      data: { name: "A", status: "active", maxAgents: 5 },
    });
    await setSetting(true); // home only
    const before = await create({ name: "acct-agent", accountId: acct.id });
    expect(before.restrictSlackToMembers).toBe(false);

    await setSetting(true, { accountId: acct.id });
    const after = await create({ name: "acct-agent-2", accountId: acct.id });
    expect(after.restrictSlackToMembers).toBe(true);
  });

  it("an explicit value on the create request wins over the template", async () => {
    await setSetting(true);
    const agent = await create({
      name: "explicit",
      restrictSlackToMembersRaw: "false",
    });
    expect(agent.restrictSlackToMembers).toBe(false);
  });

  it("a detached agent ignores the template value", async () => {
    await setSetting(true);
    const agent = await create({ name: "detached", templateDetached: true });
    expect(agent.restrictSlackToMembers).toBe(false);
  });

  it("without a template the default (false) applies", async () => {
    expect((await create({ name: "plain" })).restrictSlackToMembers).toBe(
      false,
    );
  });

  it("template writes and reconcile leave existing agents alone", async () => {
    const before = await create({ name: "existing" });
    expect(before.restrictSlackToMembers).toBe(false);

    await setSetting(true); // fans out reconcileScope
    await engine.reconcile(before.id);
    await engine.reset(before.id);
    const after = await prisma.agent.findUniqueOrThrow({
      where: { id: before.id },
    });
    expect(after.restrictSlackToMembers).toBe(false);

    // And the opposite direction: an agent set by hand is not reverted.
    await prisma.agent.update({
      where: { id: before.id },
      data: { restrictSlackToMembers: true },
    });
    await setSetting(false);
    await engine.reconcile(before.id);
    expect(
      (await prisma.agent.findUniqueOrThrow({ where: { id: before.id } }))
        .restrictSlackToMembers,
    ).toBe(true);
  });
});
