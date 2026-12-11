import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService, isCredentialLikeKey } from "./agent-envs.ts";
import { ApiError } from "./errors.ts";
import {
  identityCrypto,
  makeSecretTokenCrypto,
  type TokenCrypto,
} from "./token-crypto.ts";

function makeService(existingSecretKeys: string[]) {
  const created: { key: string; secret: boolean }[] = [];
  const upserts: { key: string; createSecret: unknown; update: object }[] = [];
  const lookups: unknown[] = [];
  const prisma = {
    agent: { findUnique: async () => ({ id: "a", selfHosted: false }) },
    agentEnv: {
      updateMany: () => ({}),
      deleteMany: () => ({}),
      findMany: async (args: unknown) => {
        lookups.push(args);
        return existingSecretKeys.map((key) => ({ key, secret: true }));
      },
      create: ({ data }: { data: { key: string; secret: boolean } }) => {
        created.push({ key: data.key, secret: data.secret });
        return {};
      },
      upsert: (a: {
        where: { agentId_key: { key: string } };
        create: { secret: unknown };
        update: object;
      }) => {
        upserts.push({
          key: a.where.agentId_key.key,
          createSecret: a.create.secret,
          update: a.update,
        });
        return {};
      },
    },
    $transaction: async (ops: unknown[]) => ops,
  } as unknown as PrismaClient;
  return {
    service: new AgentEnvService(prisma, identityCrypto),
    created,
    upserts,
    lookups,
  };
}

describe("AgentEnvService secret flags (unit)", () => {
  it("upsert() with an explicit set is authoritative and skips the lookup", async () => {
    const { service, created, lookups } = makeService(["B"]);
    await service.upsert("a", { A: "1", B: "2" }, new Set(["A"]));
    expect(created).toEqual([
      { key: "A", secret: true },
      { key: "B", secret: false },
    ]);
    expect(lookups).toHaveLength(0);
  });

  it("upsert() without a set keeps existing flags", async () => {
    const { service, created } = makeService(["B"]);
    await service.upsert("a", { A: "1", B: "2" });
    expect(created).toEqual([
      { key: "A", secret: false },
      { key: "B", secret: true },
    ]);
  });

  it("patch() with a set writes the flag; without one omits it from update", async () => {
    const withSet = makeService([]);
    await withSet.service.patch("a", { A: "1" }, new Set());
    expect(withSet.upserts[0]?.update).toHaveProperty("secret", false);

    const without = makeService([]);
    await without.service.patch("a", { A: "1" });
    expect(without.upserts[0]?.update).not.toHaveProperty("secret");
    expect(without.upserts[0]?.createSecret).toBe(false);
  });

  it("upsert() without a set defaults new credential-named keys to secret", async () => {
    const { service, created } = makeService([]);
    await service.upsert("a", { SLACK_BOT_TOKEN: "1", PLAIN: "2" });
    expect(created).toEqual([
      { key: "SLACK_BOT_TOKEN", secret: true },
      { key: "PLAIN", secret: false },
    ]);
  });

  it("upsert() without a set never changes an existing key's flag", async () => {
    const { service, created } = makeService([]);
    // existing non-secret credential-named key keeps its (absent) flag
    const prisma = {
      agent: { findUnique: async () => ({ id: "a", selfHosted: false }) },
      agentEnv: {
        updateMany: () => ({}),
        deleteMany: () => ({}),
        findMany: async () => [{ key: "OLD_TOKEN", secret: false }],
        create: ({ data }: { data: { key: string; secret: boolean } }) => {
          created.push({ key: data.key, secret: data.secret });
          return {};
        },
      },
      $transaction: async (ops: unknown[]) => ops,
    } as unknown as PrismaClient;
    await new AgentEnvService(prisma, identityCrypto).upsert("a", {
      OLD_TOKEN: "x",
    });
    expect(created).toEqual([{ key: "OLD_TOKEN", secret: false }]);
    expect(service).toBeDefined();
  });

  it("patch() without a set creates credential-named keys as secret", async () => {
    const { service, upserts } = makeService([]);
    await service.patch("a", { API_TOKEN: "1", PLAIN: "2" });
    expect(upserts.map((u) => u.createSecret)).toEqual([true, false]);
    expect(upserts[0]?.update).not.toHaveProperty("secret");
  });

  it("an explicit set overrides the name default", async () => {
    const { service, upserts } = makeService([]);
    await service.patch("a", { API_TOKEN: "1" }, new Set());
    expect(upserts[0]?.createSecret).toBe(false);
  });
});

describe("AgentEnvService.getValue (unit)", () => {
  const KEY = "a".repeat(64);
  function serviceWith(
    row: { value: string; enabled: boolean } | null,
    crypto: TokenCrypto,
  ) {
    const prisma = {
      agentEnv: { findUnique: async () => row },
    } as unknown as PrismaClient;
    return new AgentEnvService(prisma, crypto);
  }
  const strict = () => makeSecretTokenCrypto({ key: KEY, env: {} });

  it("returns null for an absent or disabled row", async () => {
    expect(await serviceWith(null, strict()).getValue("a", "K")).toBeNull();
    const disabled = { value: "x", enabled: false };
    expect(await serviceWith(disabled, strict()).getValue("a", "K")).toBeNull();
  });

  it("returns the decrypted value of an enabled row", async () => {
    const crypto = strict();
    const row = { value: crypto.encrypt("v1"), enabled: true };
    expect(await serviceWith(row, crypto).getValue("a", "K")).toBe("v1");
  });

  it("throws a 500 for a plaintext row instead of returning null", async () => {
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m: string) => void errors.push(m);
    try {
      const row = { value: "legacy-plaintext", enabled: true };
      const err = await serviceWith(row, strict())
        .getValue("a", "K")
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(500);
    } finally {
      console.error = orig;
    }
    expect(errors.join("\n")).toContain("class=plaintext");
    expect(errors.join("\n")).not.toContain("legacy-plaintext");
  });

  it("rethrows other crypto errors as is", async () => {
    const boom = new Error("boom");
    const crypto: TokenCrypto = {
      encrypt: (v) => v,
      decrypt: () => {
        throw boom;
      },
    };
    const row = { value: "x", enabled: true };
    await expect(serviceWith(row, crypto).getValue("a", "K")).rejects.toBe(
      boom,
    );
  });
});

describe("isCredentialLikeKey", () => {
  it.each([
    "GH_TOKEN",
    "api_key",
    "MY_SECRET",
    "DB_PASSWORD",
    "PASSWORD",
    "APP_PASSWORD_HASH",
    "X_Token_Y",
  ])("matches %s", (k) => expect(isCredentialLikeKey(k)).toBe(true));

  it.each(["PLAIN", "LOG_LEVEL", "TOKENIZER", "MONKEY", "SECRETARY"])(
    "does not match %s",
    (k) => expect(isCredentialLikeKey(k)).toBe(false),
  );
});
