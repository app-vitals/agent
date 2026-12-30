/**
 * admin/src/admin-ui-connection-tokens.integration.test.ts
 * Removing a stored token on the Connections tab against a real PostgreSQL DB:
 * the runtime credential record row and any variable copy are both gone, and
 * other tokens and variables stay.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { makeMockDeps, makeSessionCookie } from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";

describeOrSkip("Connections tab token removal (real DB)", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let record: AgentRuntimeCredentialService;
  let agentId: string;
  let app: ReturnType<typeof createAdminUIApp>;
  let cookie: string;

  const post = (path: string, fields: Record<string, string> = {}) =>
    app.request(`/admin/agents/${agentId}/connection-tokens/${path}`, {
      method: "POST",
      headers: {
        Cookie: `admin_session=${cookie}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
  const variables = async () =>
    (await envs.listAll()).find((e) => e.agentId === agentId)?.env ?? {};

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeTokenCrypto(KEY);
    envs = new AgentEnvService(prisma, crypto);
    record = new AgentRuntimeCredentialService(prisma, crypto);
    const accountId = await defaultAccountId(prisma);
    agentId = (
      await prisma.agent.create({ data: { name: "Token Agent", accountId } })
    ).id;
    const base = makeMockDeps();
    app = createAdminUIApp(
      makeMockDeps({
        agentService: {
          ...base.agentService,
          getDetail: async (id: string) => {
            const detail = await base.agentService.getDetail(id);
            return detail && { ...detail, id: agentId, accountId };
          },
        },
        agentEnvService: envs,
        agentRuntimeCredentialService: record,
      }),
    );
    cookie = await makeSessionCookie();
  });

  afterEach(async () => {
    await prisma.agent.delete({ where: { id: agentId } });
    await prisma.$disconnect();
  });

  for (const name of [
    "GH_TOKEN",
    "SLACK_BOT_TOKEN",
    "SLACK_APP_TOKEN",
    "GROQ_API_KEY",
    "ELEVENLABS_API_KEY",
  ]) {
    it(`removes the stored ${name} and its variable copy`, async () => {
      await record.set(agentId, { [name]: "stored-value" });
      const other = name === "GH_TOKEN" ? "GROQ_API_KEY" : "GH_TOKEN";
      await record.set(agentId, { [other]: "other-value" });
      await envs.upsert(agentId, { [name]: "copy-value", KEPT: "kept" });

      const res = await post(`${name}/delete`);

      expect(res.status).toBe(302);
      expect(await record.names(agentId)).toEqual([other]);
      expect(await variables()).toEqual({ KEPT: "kept" });
    });
  }

  it("set then replace keeps one stored value and the variable copy in step", async () => {
    await post("GH_TOKEN", { value: "first-value" });
    await post("GH_TOKEN", { value: "second-value" });

    expect(await record.resolve(agentId)).toEqual({ GH_TOKEN: "second-value" });
    expect(await variables()).toEqual({ GH_TOKEN: "second-value" });
  });
});
