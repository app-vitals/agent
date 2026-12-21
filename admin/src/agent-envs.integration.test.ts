/**
 * agent/src/agent-envs.integration.test.ts
 * Integration tests for AgentEnvService against a real PostgreSQL DB.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AnthropicCredentialsBlockedError } from "./anthropic-credential-guard.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { identityCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createAdminPrismaClient(TEST_DB as string);
}

async function createAgent(
  prisma: PrismaClient,
  name = "Test Agent",
): Promise<string> {
  const agent = await prisma.agent.create({
    data: { accountId: await defaultAccountId(prisma), name },
  });
  return agent.id;
}

describeOrSkip("AgentEnvService (integration)", () => {
  let prisma: PrismaClient;
  let service: AgentEnvService;

  beforeEach(async () => {
    prisma = makePrisma();
    // Clean all tables in FK dependency order
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    service = new AgentEnvService(prisma, identityCrypto);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("upsert() writes values and getByAgentId() returns them", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { FOO: "bar", BAZ: "qux" });
    const result = await service.getByAgentId(agentId);
    expect(result).not.toBeNull();
    expect(result?.env).toEqual({ FOO: "bar", BAZ: "qux" });
    expect(result?.secretKeys).toEqual([]);
  });

  it("upsert() replaces all existing vars (delete + insert)", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { FOO: "bar", OLD: "value" });
    await service.upsert(agentId, { FOO: "new", FRESH: "yes" });
    const result = await service.getByAgentId(agentId);
    expect(result).not.toBeNull();
    expect(result?.env).toEqual({ FOO: "new", FRESH: "yes" });
    expect(result?.env).not.toHaveProperty("OLD");
  });

  it("upsert() encrypts values (round-trip with real crypto)", async () => {
    // Use a real crypto instead of identity to verify encrypt→decrypt round-trip
    const { makeTokenCrypto } = await import("./token-crypto.ts");
    const realKey =
      "0000000000000000000000000000000000000000000000000000000000000001";
    const origKey = process.env.SHIPWRIGHT_ENCRYPTION_KEY;
    process.env.SHIPWRIGHT_ENCRYPTION_KEY = realKey;
    const realCrypto = makeTokenCrypto();

    try {
      const encService = new AgentEnvService(prisma, realCrypto);
      const agentId = await createAgent(prisma);
      await encService.upsert(agentId, { SECRET: "my-api-key" });

      // Raw DB value should be encrypted (not plain text)
      const raw = await prisma.agentEnv.findFirst({
        where: { agentId, key: "SECRET" },
      });
      expect(raw?.value).not.toBe("my-api-key");
      expect(raw?.value).toContain(":"); // iv:ciphertext:authTag format

      // But getByAgentId should return decrypted (not secret-flagged, so not masked)
      const result = await encService.getByAgentId(agentId);
      expect(result?.env.SECRET).toBe("my-api-key");
    } finally {
      if (origKey === undefined) {
        delete process.env.SHIPWRIGHT_ENCRYPTION_KEY;
      } else {
        process.env.SHIPWRIGHT_ENCRYPTION_KEY = origKey;
      }
    }
  });

  it("upsert() throws UnprocessableEntityError for unknown agent", async () => {
    await expect(
      service.upsert("nonexistent-id", { FOO: "bar" }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
  });

  it("patch() upserts specific keys without touching others", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { A: "1", B: "2" });
    await service.patch(agentId, { B: "updated", C: "new" });
    const result = await service.getByAgentId(agentId);
    expect(result).not.toBeNull();
    expect(result?.env).toEqual({ A: "1", B: "updated", C: "new" });
  });

  it("patch() throws UnprocessableEntityError for unknown agent", async () => {
    await expect(
      service.patch("nonexistent-id", { FOO: "bar" }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
  });

  it("getByAgentId() returns null when no env vars set", async () => {
    const agentId = await createAgent(prisma);
    const result = await service.getByAgentId(agentId);
    expect(result).toBeNull();
  });

  it("getConfigBundle() returns env and agentId and allowedTools", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { SLACK_BOT_TOKEN: "xoxb-test" });

    const bundle = await service.getConfigBundle(agentId);
    expect(bundle).not.toBeNull();
    expect(bundle?.env.SLACK_BOT_TOKEN).toBe("xoxb-test");
    expect(bundle?.agentId).toBe(agentId);
    expect(Array.isArray(bundle?.allowedTools)).toBe(true);
  });

  it("getConfigBundle() returns null when no env vars", async () => {
    const agentId = await createAgent(prisma);
    const bundle = await service.getConfigBundle(agentId);
    expect(bundle).toBeNull();
  });

  it("getConfigBundle() includes enabled tools in allowedTools", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { FOO: "bar" });
    await prisma.agentTool.create({
      data: { agentId, pattern: "Read", enabled: true },
    });
    await prisma.agentTool.create({
      data: { agentId, pattern: "Bash", enabled: false },
    });

    const bundle = await service.getConfigBundle(agentId);
    expect(bundle?.allowedTools).toContain("Read");
    expect(bundle?.allowedTools).not.toContain("Bash");
  });

  it("deleteKey() removes a specific env var", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { A: "1", B: "2" });
    await service.deleteKey(agentId, "A");
    const result = await service.getByAgentId(agentId);
    expect(result).not.toBeNull();
    expect(result?.env).toEqual({ B: "2" });
  });

  it("deleteKey() no-ops for a key that doesn't exist", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { B: "2" });
    await expect(
      service.deleteKey(agentId, "MISSING"),
    ).resolves.toBeUndefined();
  });

  it("listAll() returns entries for all agents", async () => {
    const id1 = await createAgent(prisma, "Agent 1");
    const id2 = await createAgent(prisma, "Agent 2");
    await service.upsert(id1, { KEY: "val1" });
    await service.upsert(id2, { KEY: "val2" });

    const all = await service.listAll();
    expect(all).toHaveLength(2);
    const entry1 = all.find((e) => e.agentId === id1);
    const entry2 = all.find((e) => e.agentId === id2);
    expect(entry1?.env.KEY).toBe("val1");
    expect(entry2?.env.KEY).toBe("val2");
  });

  // ─── Secret flag tests ────────────────────────────────────────────────────

  it("upsert() with secret=true masks value in getByAgentId() response", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(
      agentId,
      { MY_SECRET: "supersecret", PLAIN: "visible" },
      new Set(["MY_SECRET"]),
    );
    const result = await service.getByAgentId(agentId);
    expect(result).not.toBeNull();
    expect(result?.env.MY_SECRET).toBe("***");
    expect(result?.env.PLAIN).toBe("visible");
    expect(result?.secretKeys).toContain("MY_SECRET");
    expect(result?.secretKeys).not.toContain("PLAIN");
  });

  it("upsert() with secret=false returns real value in getByAgentId() response", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { MY_KEY: "realvalue" }, new Set());
    const result = await service.getByAgentId(agentId);
    expect(result).not.toBeNull();
    expect(result?.env.MY_KEY).toBe("realvalue");
    expect(result?.secretKeys).toEqual([]);
  });

  it("getConfigBundle() always decrypts regardless of secret flag", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(
      agentId,
      { MY_SECRET: "supersecret", PLAIN: "visible" },
      new Set(["MY_SECRET"]),
    );
    const bundle = await service.getConfigBundle(agentId);
    expect(bundle).not.toBeNull();
    // Config bundle always returns real values — no masking
    expect(bundle?.env.MY_SECRET).toBe("supersecret");
    expect(bundle?.env.PLAIN).toBe("visible");
  });

  it("patch() with secretKeys updates secret flag", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { A: "1", B: "2" });
    // Patch B as secret
    await service.patch(agentId, { B: "newsecret" }, new Set(["B"]));
    const result = await service.getByAgentId(agentId);
    expect(result).not.toBeNull();
    expect(result?.env.A).toBe("1");
    expect(result?.env.B).toBe("***");
    expect(result?.secretKeys).toContain("B");
    expect(result?.secretKeys).not.toContain("A");
  });

  it("upsert() without secretKeys keeps the flag of existing keys", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { S: "v1", P: "p" }, new Set(["S"]));
    await service.upsert(agentId, { S: "v2", P: "p2", NEW: "n" });
    const result = await service.getByAgentId(agentId);
    expect(result?.env.S).toBe("***");
    expect(result?.secretKeys).toEqual(["S"]);
    expect(result?.env.NEW).toBe("n");
    expect((await service.getConfigBundle(agentId))?.env.S).toBe("v2");
  });

  it("patch() without secretKeys keeps the flag of updated keys", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { S: "v1" }, new Set(["S"]));
    await service.patch(agentId, { S: "v2", FRESH: "f" });
    const result = await service.getByAgentId(agentId);
    expect(result?.env.S).toBe("***");
    expect(result?.secretKeys).toEqual(["S"]);
    expect(result?.env.FRESH).toBe("f");
  });

  it("new credential-named keys default to secret on upsert and patch", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { A_TOKEN: "t", PLAIN: "p" });
    await service.patch(agentId, { B_TOKEN: "t2", OTHER: "o" });
    const result = await service.getByAgentId(agentId);
    expect([...(result?.secretKeys ?? [])].sort()).toEqual([
      "A_TOKEN",
      "B_TOKEN",
    ]);
    expect(result?.env.PLAIN).toBe("p");
  });

  it("an explicit set omitting a credential-named key leaves it non-secret", async () => {
    const agentId = await createAgent(prisma);
    await service.patch(agentId, { C_TOKEN: "t" }, new Set());
    expect((await service.getByAgentId(agentId))?.secretKeys).toEqual([]);
    // existing flag is never changed by the default
    await service.patch(agentId, { C_TOKEN: "t2" });
    expect((await service.getByAgentId(agentId))?.secretKeys).toEqual([]);
  });

  it("an explicit set stays authoritative and can clear a flag", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { S: "v1" }, new Set(["S"]));
    await service.upsert(agentId, { S: "v1" }, new Set());
    expect((await service.getByAgentId(agentId))?.secretKeys).toEqual([]);
    await service.patch(agentId, { S: "v2" }, new Set(["S"]));
    expect((await service.getByAgentId(agentId))?.secretKeys).toEqual(["S"]);
    await service.patch(agentId, { S: "v3" }, new Set());
    expect((await service.getByAgentId(agentId))?.secretKeys).toEqual([]);
  });
});

describeOrSkip(
  "AgentEnvService Anthropic federation guard (integration, WIF-2.1)",
  () => {
    let prisma: PrismaClient;
    let federated: AgentEnvService;

    const BLOCKED = [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
    ];

    async function createAgentWith(selfHosted: boolean): Promise<string> {
      const agent = await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          name: "Guard Agent",
          selfHosted,
        },
      });
      return agent.id;
    }

    beforeEach(async () => {
      prisma = makePrisma();
      await prisma.agentToken.deleteMany();
      await prisma.agentCronJob.deleteMany();
      await prisma.agentTool.deleteMany();
      await prisma.agentEnv.deleteMany();
      await prisma.agent.deleteMany();
      federated = new AgentEnvService(prisma, identityCrypto, undefined, true);
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    for (const key of BLOCKED) {
      it(`upsert() rejects ${key} (even empty) for a non-self-hosted agent and writes nothing`, async () => {
        const agentId = await createAgentWith(false);
        await federated.upsert(agentId, { KEEP: "me" });
        await expect(
          federated.upsert(agentId, { FOO: "bar", [key]: "" }),
        ).rejects.toBeInstanceOf(AnthropicCredentialsBlockedError);
        // Rejected before the delete+insert transaction: old bundle intact.
        expect((await federated.getConfigBundle(agentId))?.env).toEqual({
          KEEP: "me",
        });
      });

      it(`patch() rejects ${key} for a non-self-hosted agent`, async () => {
        const agentId = await createAgentWith(false);
        await expect(
          federated.patch(agentId, { [key]: "secret" }),
        ).rejects.toMatchObject({
          code: "anthropic_credentials_blocked_federation",
          statusCode: 400,
        });
        expect(await federated.getByAgentId(agentId)).toBeNull();
      });
    }

    it("allows the keys for a self-hosted agent under federation", async () => {
      const agentId = await createAgentWith(true);
      await federated.patch(agentId, { ANTHROPIC_API_KEY: "sk-ant" });
      expect((await federated.getConfigBundle(agentId))?.env).toEqual({
        ANTHROPIC_API_KEY: "sk-ant",
      });
    });

    it("allows the keys when federation is disabled (default)", async () => {
      const plain = new AgentEnvService(prisma, identityCrypto);
      const agentId = await createAgentWith(false);
      await plain.upsert(agentId, { CLAUDE_CODE_OAUTH_TOKEN: "tok" });
      expect((await plain.getConfigBundle(agentId))?.env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: "tok",
      });
    });
  },
);

describeOrSkip("AgentEnvService source and tombstones (integration)", () => {
  let prisma: PrismaClient;
  let service: AgentEnvService;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    service = new AgentEnvService(prisma, identityCrypto);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const rowsOf = (agentId: string) =>
    prisma.agentEnv.findMany({ where: { agentId }, orderBy: { key: "asc" } });

  it("patch() and upsert() stamp source=custom", async () => {
    const agentId = await createAgent(prisma);
    await service.patch(agentId, { A: "1" });
    expect((await rowsOf(agentId)).map((r) => r.source)).toEqual(["custom"]);
    await service.upsert(agentId, { B: "2" });
    expect((await rowsOf(agentId)).map((r) => r.source)).toEqual(["custom"]);
  });

  it("patchFromTemplate() writes source=template", async () => {
    const agentId = await createAgent(prisma);
    await service.patchFromTemplate(agentId, { A: "1" });
    const rows = await rowsOf(agentId);
    expect(rows[0]?.source).toBe("template");
    expect(rows[0]?.enabled).toBe(true);
  });

  it("patch() of a template-sourced key turns it custom", async () => {
    const agentId = await createAgent(prisma);
    await service.patchFromTemplate(agentId, { A: "1" });
    await service.patch(agentId, { A: "2" });
    const rows = await rowsOf(agentId);
    expect(rows[0]?.source).toBe("custom");
    expect((await service.getByAgentId(agentId))?.env).toEqual({ A: "2" });
  });

  it("patchFromTemplate() does not overwrite a custom or tombstoned key", async () => {
    const agentId = await createAgent(prisma);
    await service.patch(agentId, { C: "mine" });
    await service.patchFromTemplate(agentId, { C: "tpl" });
    expect((await service.getByAgentId(agentId))?.env).toEqual({ C: "mine" });
    await service.patchFromTemplate(agentId, { T: "tpl" });
    await service.deleteKey(agentId, "T");
    await service.patchFromTemplate(agentId, { T: "tpl" });
    const t = (await rowsOf(agentId)).find((r) => r.key === "T");
    expect(t?.enabled).toBe(false);
    expect(t?.source).toBe("custom");
  });

  it("deleteKey() of a template key leaves a tombstone that no read injects", async () => {
    const agentId = await createAgent(prisma);
    await service.patchFromTemplate(agentId, { T: "tpl" });
    await service.patch(agentId, { K: "keep" });
    await service.deleteKey(agentId, "T");
    const t = (await rowsOf(agentId)).find((r) => r.key === "T");
    expect(t?.enabled).toBe(false);
    expect(t?.source).toBe("custom");
    expect((await service.getByAgentId(agentId))?.env).toEqual({ K: "keep" });
    expect((await service.getConfigBundle(agentId))?.env).toEqual({
      K: "keep",
    });
    expect((await service.listAll())[0]?.env).toEqual({ K: "keep" });
  });

  it("a tombstone-only agent reads as having no env", async () => {
    const agentId = await createAgent(prisma);
    await service.patchFromTemplate(agentId, { T: "tpl" });
    await service.deleteKey(agentId, "T");
    expect(await service.getByAgentId(agentId)).toBeNull();
    expect(await service.getConfigBundle(agentId)).toBeNull();
  });

  it("deleteKey() of a custom key removes the row", async () => {
    const agentId = await createAgent(prisma);
    await service.patch(agentId, { K: "v" });
    await service.deleteKey(agentId, "K");
    expect(await rowsOf(agentId)).toEqual([]);
  });

  it("patch() re-enables a tombstoned key", async () => {
    const agentId = await createAgent(prisma);
    await service.patchFromTemplate(agentId, { T: "tpl" });
    await service.deleteKey(agentId, "T");
    await service.patch(agentId, { T: "again" });
    expect((await service.getByAgentId(agentId))?.env).toEqual({ T: "again" });
  });

  it("upsert() tombstones template keys it omits", async () => {
    const agentId = await createAgent(prisma);
    await service.patchFromTemplate(agentId, { T: "tpl" });
    await service.upsert(agentId, { K: "v" });
    const t = (await rowsOf(agentId)).find((r) => r.key === "T");
    expect(t?.enabled).toBe(false);
    expect(t?.source).toBe("custom");
    expect((await service.getByAgentId(agentId))?.env).toEqual({ K: "v" });
  });

  it("round-trips runtime and Codex fields, masks the key, rejects a bad runtime", async () => {
    const agentId = await createAgent(prisma);
    await service.patch(agentId, {
      SHIPWRIGHT_AGENT_RUNTIME: "codex",
      CODEX_MODEL: "codex-model-x",
      CODEX_API_KEY: "sk-codex-secret",
    });
    const view = await service.getByAgentId(agentId);
    expect(view?.env.SHIPWRIGHT_AGENT_RUNTIME).toBe("codex");
    expect(view?.env.CODEX_MODEL).toBe("codex-model-x");
    expect(view?.env.CODEX_API_KEY).toBe("***");
    expect(view?.secretKeys).toContain("CODEX_API_KEY");
    expect(JSON.stringify(view)).not.toContain("sk-codex-secret");
    const stored = await prisma.agentEnv.findUnique({
      where: { agentId_key: { agentId, key: "CODEX_API_KEY" } },
    });
    expect(stored?.secret).toBe(true);

    const bundle = await service.getConfigBundle(agentId);
    expect(bundle?.env.SHIPWRIGHT_AGENT_RUNTIME).toBe("codex");
    expect(bundle?.env.CODEX_MODEL).toBe("codex-model-x");

    await expect(
      service.patch(agentId, { SHIPWRIGHT_AGENT_RUNTIME: "gpt" }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
  });

  it("upsert() rejects a bad runtime and leaves existing vars untouched", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, { SHIPWRIGHT_AGENT_RUNTIME: "codex" });
    await expect(
      service.upsert(agentId, { SHIPWRIGHT_AGENT_RUNTIME: "gpt" }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
    expect((await service.getByAgentId(agentId))?.env).toEqual({
      SHIPWRIGHT_AGENT_RUNTIME: "codex",
    });
  });
});
