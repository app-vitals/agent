/**
 * admin/src/agent-image-access.integration.test.ts
 * PATCH /agents/{id} imageId and GET /agents/{id}/images against a real
 * PostgreSQL DB: members and owners of the agent's account may set or clear
 * the image (own-account image only, else 422); platform-admin-only fields
 * stay 403 for them; the list never returns credentials.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  AccountImageService,
  AccountRegistryService,
} from "./account-images.ts";
import { AccountService } from "./accounts.ts";
import { AgentChatTokenService } from "./agent-chat-tokens.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentCronRunStatsService } from "./agent-cron-run-stats.ts";
import { AgentCronRunService } from "./agent-cron-runs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentGitHubInstallationsService } from "./agent-github-installations.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService } from "./agents.ts";
import type { AdminDeps } from "./agents-api.ts";
import { createAdminApp } from "./agents-api.ts";
import {
  callerScopeDepsFromServices,
  createCallerScopeResolver,
} from "./caller-scope.ts";
import { NoopChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type {
  SpecialtyType,
  SpecialtyTypeResolver,
} from "./specialty-types.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const REAL_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

/** A minimal valid "coding" manifest used to drive seeding assertions below. */
const CODING_TYPE: SpecialtyType = {
  name: "coding",
  displayName: "Coding Agent",
  templatesDir: "workspace/",
  tools: [
    "Read",
    "Write",
    "Edit",
    "Glob",
    "Grep",
    "Bash",
    "WebSearch",
    "WebFetch",
    "Skill",
    "Agent",
  ],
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
      return Object.entries(byType).map(([name, manifest]) => ({
        name,
        displayName: manifest.displayName,
      }));
    },
  };
}

function makeDeps(
  prisma: PrismaClient,
  provisioner: AgentProvisioner = new NoopAgentProvisioner(),
  specialtyRegistry: SpecialtyTypeResolver = fakeSpecialtyTypes(),
): AdminDeps {
  const savedKey = process.env.SHIPWRIGHT_ENCRYPTION_KEY;
  process.env.SHIPWRIGHT_ENCRYPTION_KEY = REAL_KEY;
  const crypto = makeTokenCrypto();
  if (savedKey === undefined) {
    delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
  } else {
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = savedKey;
  }

  return {
    agentService: new AgentService(prisma),
    agentEnvService: new AgentEnvService(prisma, crypto),
    agentCronJobService: new AgentCronJobService(prisma),
    agentCronRunService: new AgentCronRunService(prisma),
    agentCronRunStatsService: new AgentCronRunStatsService(prisma),
    agentToolService: new AgentToolService(prisma),
    agentTokenService: new AgentTokenService(prisma),
    agentPluginService: new AgentPluginService(prisma),
    agentMemberService: new AgentMemberService(prisma),
    specialtyRegistry,
    agentChatTokenService: new AgentChatTokenService(prisma),
    agentGitHubInstallationsService: new AgentGitHubInstallationsService(
      prisma,
    ),
    prisma,
    provisioner,
    serviceIntegrations: [
      {
        name: "task-store",
        listTokensForAgent: async () => [],
        revokeToken: async () => {},
      },
    ],
    chatService: new NoopChatServiceProvisioningClient(),
    slack: {
      deleteApp: async () => {},
    },
    decrypt: (value: string) => crypto.decrypt(value),
    sessionSecret: SESSION_SECRET,
  };
}

const cookieFor = (email: string, isAdmin: boolean) =>
  sign(
    {
      isAdmin,
      userId: `user-${email}`,
      email,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );

describeOrSkip("agent image assignment access", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAdminApp>;
  let agentId: string;
  let ownImageId: string;
  let foreignImageId: string;

  const call = async (
    email: string,
    isAdmin: boolean,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    app.request(`/agents/${agentId}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${await cookieFor(email, isAdmin)}`,
      },
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentWorkQueueSnapshot.deleteMany();
    await prisma.agentPlugin.deleteMany();
    await prisma.agentPhaseMethodology.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountImage.deleteMany();
    await prisma.accountRegistry.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();

    const one = await prisma.account.create({ data: { name: "Account One" } });
    const two = await prisma.account.create({ data: { name: "Account Two" } });
    const mk = (accountId: string, email: string, role: string) =>
      prisma.accountMember.create({ data: { accountId, email, role } });
    await mk(one.id, "owner-one@example.com", "owner");
    const member = await mk(one.id, "member-one@example.com", "member");
    await mk(one.id, "bystander-one@example.com", "member");
    await mk(two.id, "owner-two@example.com", "owner");
    agentId = (
      await prisma.agent.create({
        data: { name: "Test Agent", accountId: one.id },
      })
    ).id;
    await prisma.agentMember.create({
      data: { agentId, memberId: member.id },
    });

    const mkImage = async (accountId: string, host: string, tag: string) => {
      const registry = await prisma.accountRegistry.create({
        data: {
          accountId,
          name: `reg-${host}`,
          host,
          credentialEncrypted: "ciphertext-made-up",
        },
      });
      return (
        await prisma.accountImage.create({
          data: {
            accountId,
            registryId: registry.id,
            repository: "team/agent",
            tag,
            digest: tag === "1.0.0" ? `sha256:${"a".repeat(64)}` : null,
          },
        })
      ).id;
    };
    ownImageId = await mkImage(one.id, "registry.one.example", "1.0.0");
    foreignImageId = await mkImage(two.id, "registry.two.example", "2.0.0");

    const deps = makeDeps(prisma);
    app = createAdminApp({
      ...deps,
      accountImageService: new AccountImageService(prisma),
      accountImageListService: new AccountImageService(prisma),
      accountRegistryService: new AccountRegistryService(
        prisma,
        makeTokenCrypto(
          "0000000000000000000000000000000000000000000000000000000000000002",
        ),
      ),
      callerScopeResolver: createCallerScopeResolver(
        callerScopeDepsFromServices({
          accountService: new AccountService(prisma),
          agentMemberService: new AgentMemberService(prisma),
        }),
      ),
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const stored = async () =>
    (await prisma.agent.findUniqueOrThrow({ where: { id: agentId } })).imageId;

  for (const email of ["member-one@example.com", "owner-one@example.com"]) {
    it(`${email} sets, clears and is refused a foreign image`, async () => {
      let res = await call(email, false, "PATCH", "", { imageId: ownImageId });
      expect(res.status).toBe(200);
      expect(await stored()).toBe(ownImageId);

      res = await call(email, false, "PATCH", "", { imageId: foreignImageId });
      expect(res.status).toBe(422);
      res = await call(email, false, "PATCH", "", { imageId: "unknown-id" });
      expect(res.status).toBe(422);
      expect(await stored()).toBe(ownImageId);

      res = await call(email, false, "PATCH", "", { imageId: null });
      expect(res.status).toBe(200);
      expect(await stored()).toBeNull();
    });

    it(`${email} still gets 403 on platform-admin-only fields`, async () => {
      const res = await call(email, false, "PATCH", "", {
        githubUsername: "someone",
      });
      expect(res.status).toBe(403);
    });

    it(`${email} lists the account's images without credentials`, async () => {
      const res = await call(email, false, "GET", "/images");
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("ciphertext-made-up");
      expect(text).not.toMatch(/credential|secret|password/i);
      const { images } = JSON.parse(text) as {
        images: Array<{ id: string; registryHost: string }>;
      };
      expect(images.map((i) => i.id)).toEqual([ownImageId]);
      expect(images[0]?.registryHost).toBe("registry.one.example");
    });
  }

  it("a platform admin sets the image", async () => {
    const res = await call("admin@example.com", true, "PATCH", "", {
      imageId: ownImageId,
    });
    expect(res.status).toBe(200);
    expect(await stored()).toBe(ownImageId);
  });

  it("a caller without access to the agent gets 403 on set and list", async () => {
    for (const email of [
      "owner-two@example.com",
      "bystander-one@example.com",
    ]) {
      expect(
        (await call(email, false, "PATCH", "", { imageId: ownImageId })).status,
      ).toBe(403);
      expect((await call(email, false, "GET", "/images")).status).toBe(403);
    }
    expect(await stored()).toBeNull();
  });
});
