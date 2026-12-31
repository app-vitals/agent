/**
 * admin/src/agent-templates-literal.unit.test.ts
 * A template write refuses a new credential route literal and keeps a stored
 * one. No DB: the service runs over an in-memory Prisma double.
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const crypto = makeTokenCrypto(
  "0000000000000000000000000000000000000000000000000000000000000001",
);
const STORED = "stored-made-up-value";
const NEW = "new-made-up-value";
const actor = { kind: "admin" } as const;
const scope = { accountId: "acc", specialty: "coding" };

const route = (credentialValue: string, key = "widgets") => ({
  kind: "credentialRoute" as const,
  key,
  payload: {
    kind: "http",
    upstream: "https://api.example.com",
    policy: { methods: ["GET"], paths: ["/**"] },
    credentialValue,
  },
});

function setup() {
  const base = { templateId: "t1", managedBy: null, updatedAt: new Date() };
  const sealed = {
    ...route(STORED).payload,
    enabled: true,
    credentialValue: crypto.encrypt(STORED),
  };
  let items: Record<string, unknown>[] = [
    { ...base, kind: "credentialRoute", key: "widgets", payload: sealed },
  ];
  const template = async () => ({
    id: "t1",
    ...scope,
    createdAt: new Date(),
    updatedAt: new Date(),
    items: [...items],
  });
  const none = async () => [];
  const prisma = {
    account: { findUnique: async () => ({ id: "acc" }) },
    agent: { findMany: none },
    accountSecret: { findMany: none },
    accountSecretAttachment: {
      findMany: none,
      deleteMany: async () => ({ count: 0 }),
    },
    agentTemplate: {
      findUnique: template,
      findFirst: template,
      findUniqueOrThrow: template,
      update: template,
    },
    agentTemplateItem: {
      findMany: async () => items,
      deleteMany: async () => {
        items = [];
      },
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        items = data.map((d) => ({ ...base, ...d }));
      },
      upsert: async ({ update }: { update: Record<string, unknown> }) => {
        items = [{ ...items[0], ...update }];
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  const service = new AgentTemplateService(
    prisma as unknown as PrismaClient,
    crypto,
    { tryGetType: () => ({}) as never },
  );
  const storedValue = () =>
    crypto.decrypt(
      (items[0] as { payload: { credentialValue: string } }).payload
        .credentialValue,
    );
  return { service, storedValue };
}

type Setup = ReturnType<typeof setup>;
type Item = ReturnType<typeof route>;
const writes: [string, (s: Setup, item: Item) => Promise<unknown>][] = [
  ["replace", (s, item) => s.service.replace(actor, scope, [item])],
  ["putItem", (s, item) => s.service.putItem(actor, "t1", item)],
];

describe.each(writes)("template %s with a route literal", (_name, write) => {
  it("refuses a new or changed literal without echoing it", async () => {
    for (const item of [route(NEW), route(NEW, "other")]) {
      const s = setup();
      const err = (await write(s, item).catch((e) => e)) as Error;
      expect(err).toBeInstanceOf(UnprocessableEntityError);
      expect(err.message).toContain("secret:NAME");
      expect(err.message).toContain("/templates/{id}/secret-moves");
      expect(err.message).not.toContain(NEW);
      expect(s.storedValue()).toBe(STORED);
    }
  });

  it("refuses the mask when nothing is stored", async () => {
    await expect(write(setup(), route("***", "other"))).rejects.toThrow(
      UnprocessableEntityError,
    );
  });

  it("keeps the stored literal sent unchanged or as the mask", async () => {
    for (const value of [STORED, "***"]) {
      const s = setup();
      await write(s, route(value));
      expect(s.storedValue()).toBe(STORED);
    }
  });
});
