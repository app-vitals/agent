/**
 * admin/src/strict-secret-decrypt.integration.test.ts
 * Strict secret decrypt (makeSecretTokenCrypto) against a real PostgreSQL DB:
 * agent env reads, a JSON-valued store (MCP server credentials) and the agent
 * config bundle failure path.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { createAgentRuntimeApp } from "./api.ts";
import { ApiError } from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import {
  makeSecretTokenCrypto,
  resetLegacyPlaintextStateForTest,
  SecretDecryptError,
} from "./token-crypto.ts";
import { encrypt } from "./crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const OTHER_KEY =
  "0000000000000000000000000000000000000000000000000000000000000002";
const PLAIN = "legacy-plaintext-secret-value";

describeOrSkip("strict secret decrypt (integration)", () => {
  let prisma: PrismaClient;
  let agentId: string;
  let runtimeToken: string;
  let errors: string[];
  let errorSpy: ReturnType<typeof spyOn>;
  const strict = () => makeSecretTokenCrypto({ key: KEY, env: {} });
  const legacy = () =>
    makeSecretTokenCrypto({
      key: KEY,
      env: { SHIPWRIGHT_ALLOW_LEGACY_PLAINTEXT_SECRETS: "true" },
      warn: () => {},
    });

  const runtimeApp = (envService: AgentEnvService) =>
    createAgentRuntimeApp({
      agentEnvService: envService,
      agentCronJobService: new AgentCronJobService(prisma),
      agentService: new AgentService(prisma),
      agentPluginService: new AgentPluginService(prisma),
      agentTokenService: new AgentTokenService(prisma),
      sessionSecret: "test-admin-session-secret-32-bytes!",
    } as unknown as Parameters<typeof createAgentRuntimeApp>[0]);

  beforeEach(async () => {
    resetLegacyPlaintextStateForTest();
    prisma = createAdminPrismaClient(TEST_DB as string);
    for (const model of [
      "agentMcpServer",
      "agentToken",
      "agentCronJob",
      "agentTool",
      "agentPlugin",
      "agentEnv",
      "agent",
    ] as const) {
      await (prisma[model] as { deleteMany(): Promise<unknown> }).deleteMany();
    }
    agentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "Strict A" },
      })
    ).id;
    runtimeToken = (
      await new AgentTokenService(prisma).create(agentId, "rt", "runtime")
    ).rawToken;
    errors = [];
    errorSpy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
  });

  afterEach(async () => {
    errorSpy.mockRestore();
    await prisma.$disconnect();
  });

  const seedEnv = (value: string) =>
    prisma.agentEnv.create({
      data: { agentId, key: "SOME_VAR", value, secret: false },
    });

  describe("agent env", () => {
    it("decrypts valid ciphertext", async () => {
      const c = strict();
      await new AgentEnvService(prisma, c).upsert(agentId, { A: "one" });
      const bundle = await new AgentEnvService(prisma, c).getConfigBundle(
        agentId,
      );
      expect(bundle?.env).toEqual({ A: "one" });
    });

    it("fails a plaintext-shaped stored value without leaking it", async () => {
      await seedEnv(PLAIN);
      const svc = new AgentEnvService(prisma, strict());
      const err = await svc.getConfigBundle(agentId).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(500);
      expect(errors.join("\n")).toContain(`store=AgentEnv agent=${agentId}`);
      expect(errors.join("\n")).not.toContain(PLAIN);
      expect(String((err as Error).message)).not.toContain(PLAIN);
    });

    it("fails ciphertext written under a different key", async () => {
      const stored = encrypt(PLAIN, OTHER_KEY);
      await seedEnv(stored);
      const svc = new AgentEnvService(prisma, legacy());
      const err = await svc.getConfigBundle(agentId).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(errors.join("\n")).not.toContain(stored);
    });

    it("passes plaintext through under the opt-out", async () => {
      await seedEnv(PLAIN);
      const bundle = await new AgentEnvService(
        prisma,
        legacy(),
      ).getConfigBundle(agentId);
      expect(bundle?.env).toEqual({ SOME_VAR: PLAIN });
    });
  });

  describe("MCP server credentials (JSON-valued store)", () => {
    const seedServer = (credentialsEncrypted: string) =>
      prisma.agentMcpServer.create({
        data: {
          agentId,
          name: "files",
          transport: "stdio",
          command: "mcp-files",
          args: [],
          toolAllowlist: [],
          credentialsEncrypted,
        },
      });

    it("decrypts valid ciphertext", async () => {
      const c = strict();
      await seedServer(c.encrypt(JSON.stringify({ API_KEY: "v" })));
      const out = await new AgentMcpServerService(prisma, c).listResolved(
        agentId,
      );
      expect(out[0]?.credentials).toEqual({ API_KEY: "v" });
    });

    it("fails a plaintext-shaped value as a 500 naming store and agent", async () => {
      await seedServer(JSON.stringify({ API_KEY: PLAIN }));
      const err = await new AgentMcpServerService(prisma, strict())
        .listResolved(agentId)
        .catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(500);
      expect(errors.join("\n")).toContain(
        `store=AgentMcpServer agent=${agentId}`,
      );
      expect(errors.join("\n")).not.toContain(PLAIN);
    });

    it("typed error reaches the crypto, not the caller, for undecryptable data", () => {
      expect(() => strict().decrypt(encrypt("x", OTHER_KEY))).toThrow(
        SecretDecryptError,
      );
    });
  });

  describe("agent config bundle", () => {
    const get = (svc: AgentEnvService) =>
      runtimeApp(svc).request(`/${agentId}/config`, {
        headers: { Authorization: `Bearer ${runtimeToken}` },
      });

    it("returns 200 with decrypted env for valid ciphertext", async () => {
      const c = strict();
      await new AgentEnvService(prisma, c).upsert(agentId, { A: "one" });
      const res = await get(new AgentEnvService(prisma, c));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { env: unknown }).env).toEqual({
        A: "one",
      });
    });

    it("returns 500 for a plaintext-shaped row and logs store and agent id only", async () => {
      await seedEnv(PLAIN);
      const res = await get(new AgentEnvService(prisma, strict()));
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(body).not.toContain(PLAIN);
      const log = errors.join("\n");
      expect(log).toContain(`store=AgentEnv agent=${agentId}`);
      expect(log).not.toContain(PLAIN);
    });

    it("returns 200 for a plaintext-shaped row under the opt-out", async () => {
      await seedEnv(PLAIN);
      const res = await get(new AgentEnvService(prisma, legacy()));
      expect(res.status).toBe(200);
    });
  });
});
