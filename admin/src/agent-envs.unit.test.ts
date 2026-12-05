import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { identityCrypto } from "./token-crypto.ts";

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
        return existingSecretKeys.map((key) => ({ key }));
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
});
