/**
 * admin/src/agent-config-identity.integration.test.ts
 * The `agentName` and `accountId` fields of GET /agents/{id}/config, read by
 * the real AgentService from a real PostgreSQL DB.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { createAgentRuntimeApp } from "./api.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("GET /agents/:id/config identity (integration)", () => {
  let prisma: PrismaClient;
  let agentId: string;

  beforeAll(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    agentId = (
      await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          name: "Identity Test Agent",
          ownerEmail: "owner@example.com",
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.agentToken.deleteMany({ where: { agentId } });
    await prisma.agent.delete({ where: { id: agentId } });
    await prisma.$disconnect();
  });

  it("carries the agent's name and account id, and no owner email", async () => {
    const tokens = new AgentTokenService(prisma);
    const token = (await tokens.create(agentId)).rawToken;
    const app = createAgentRuntimeApp({
      agentEnvService: { getConfigBundle: async () => null },
      agentCronJobService: { list: async () => [] },
      agentService: new AgentService(prisma),
      agentPluginService: { listEnabled: async () => [] },
      sessionSecret: "test-admin-session-secret-32-bytes!",
      agentTokenService: tokens,
    } as never);

    const res = await app.request(`/${agentId}/config`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentName).toBe("Identity Test Agent");
    expect(body.accountId).toBe(await defaultAccountId(prisma));
    expect(JSON.stringify(body)).not.toContain("owner@example.com");
  });
});
