/**
 * admin/src/secret-store.integration.test.ts
 * SecretStoreService against a real PostgreSQL DB with real AES-256-GCM
 * (strict) crypto: encryption at rest, scoping (a new account secret reaches
 * no agent; direct and template attachments; detached agents; other types;
 * other accounts and account moves), the override and precedence rules, the
 * platform-only exposure rule, in-use deletion, cascades, concurrent creates
 * (409, never 500), and the closed store without a key.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { ApiError } from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { isCiphertextShaped } from "./secret-store-classifier.ts";
import { SecretStoreService } from "./secret-store.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000011";
const VALUE = "made-up-gizmo-shared-value";
const OWN_VALUE = "made-up-gizmo-own-value";

async function statusOf(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (err) {
    if (err instanceof ApiError) return err.statusCode;
    throw err;
  }
}

describeOrSkip("secret store service", () => {
  let prisma: PrismaClient;
  let store: SecretStoreService;
  let acct: string;
  let otherAcct: string;
  let agentA: string; // specialist, follows templates
  let agentB: string; // specialist, detached
  let agentC: string; // other type
  let otherAgent: string; // other account
  let typeTemplate: string;
  let otherTypeTemplate: string;
  let otherTemplate: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    store = new SecretStoreService(prisma, makeStrictTokenCrypto(KEY));
    acct = (await prisma.account.create({ data: { name: "Gizmo Co" } })).id;
    otherAcct = (await prisma.account.create({ data: { name: "Sprocket Co" } }))
      .id;
    const agent = async (
      accountId: string,
      name: string,
      specialty = "specialist",
      templateDetached = false,
    ) =>
      (
        await prisma.agent.create({
          data: { accountId, name, specialty, templateDetached },
        })
      ).id;
    agentA = await agent(acct, "Gizmo A");
    agentB = await agent(acct, "Gizmo B", "specialist", true);
    agentC = await agent(acct, "Gizmo C", "other-type");
    otherAgent = await agent(otherAcct, "Sprocket A");
    typeTemplate = (
      await prisma.agentTemplate.create({
        data: { accountId: acct, specialty: "specialist" },
      })
    ).id;
    otherTypeTemplate = (
      await prisma.agentTemplate.create({
        data: { accountId: acct, specialty: "other-type" },
      })
    ).id;
    otherTemplate = (
      await prisma.agentTemplate.create({
        data: { accountId: otherAcct, specialty: "specialist" },
      })
    ).id;
  });

  afterEach(async () => {
    const ids = [acct, otherAcct];
    await prisma.agent.deleteMany({ where: { accountId: { in: ids } } });
    await prisma.account.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  it("encrypts at rest, never returns a value and attaches a new secret to nothing", async () => {
    const created = await store.createAccountSecret(acct, {
      name: "GIZMO_TOKEN",
      value: VALUE,
    });
    expect(JSON.stringify(created)).not.toContain(VALUE);
    expect(created.usage).toEqual({ agents: [], templates: [] });
    const row = await prisma.accountSecret.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(row.valueEncrypted).not.toContain(VALUE);
    expect(isCiphertextShaped(row.valueEncrypted)).toBe(true);
    for (const id of [agentA, agentB, agentC, otherAgent]) {
      expect(await store.listEffectiveSecrets(id)).toEqual([]);
      expect(await store.resolveAgentSecrets(id)).toEqual([]);
    }
    expect(JSON.stringify(await store.listAccountSecrets(acct))).not.toContain(
      VALUE,
    );
  });

  it("refuses a duplicate name with 409, also under concurrent creates", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        statusOf(
          store.createAccountSecret(acct, { name: "RACE_TOKEN", value: VALUE }),
        ),
      ),
    );
    expect(results.filter((s) => s === 200)).toHaveLength(1);
    expect(results.filter((s) => s === 409)).toHaveLength(5);
    // The same name in another account is independent.
    await store.createAccountSecret(otherAcct, {
      name: "RACE_TOKEN",
      value: VALUE,
    });
  });

  it("concurrent writes of the same agent secret never fail with a 500", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        statusOf(
          store.setAgentSecret(agentA, "RACE_OWN", {
            value: `${OWN_VALUE}${i}`,
          }),
        ),
      ),
    );
    expect(results.every((s) => s === 200 || s === 409)).toBe(true);
    expect(
      await prisma.agentSecret.count({
        where: { agentId: agentA, name: "RACE_OWN" },
      }),
    ).toBe(1);
  });

  it("an agent secret overrides an account secret of the same name", async () => {
    const shared = await store.createAccountSecret(acct, {
      name: "GIZMO_TOKEN",
      value: VALUE,
    });
    await store.attachAccountSecret(acct, shared.id, { agentId: agentA });
    let resolved = await store.resolveAgentSecrets(agentA);
    expect(resolved.map((r) => [r.name, r.source, r.value])).toEqual([
      ["GIZMO_TOKEN", "account", VALUE],
    ]);

    await store.setAgentSecret(agentA, "GIZMO_TOKEN", { value: OWN_VALUE });
    resolved = await store.resolveAgentSecrets(agentA);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.source).toBe("agent");
    expect(resolved[0]?.value).toBe(OWN_VALUE);
    expect(resolved[0]?.overrides).toEqual([shared.id]);
    const effective = await store.listEffectiveSecrets(agentA);
    expect(JSON.stringify(effective)).not.toContain(OWN_VALUE);

    await store.deleteAgentSecret(agentA, "GIZMO_TOKEN");
    resolved = await store.resolveAgentSecrets(agentA);
    expect(resolved[0]?.value).toBe(VALUE);
  });

  it("templates reach following agents only: not detached ones, other types or other accounts", async () => {
    const typed = await store.createAccountSecret(acct, {
      name: "TYPED_TOKEN",
      value: "made-up-typed",
    });
    const any = await store.createAccountSecret(acct, {
      name: "ANY_TOKEN",
      value: "made-up-any",
    });
    await store.attachAccountSecret(acct, typed.id, {
      templateId: typeTemplate,
    });
    await store.attachAccountSecret(acct, any.id, {
      templateId: otherTypeTemplate,
    });
    const names = async (id: string) =>
      (await store.listEffectiveSecrets(id)).map((e) => e.name);
    expect(await names(agentA)).toEqual(["TYPED_TOKEN"]);
    expect(await names(agentB)).toEqual([]);
    expect(await names(agentC)).toEqual(["ANY_TOKEN"]);
    expect(await names(otherAgent)).toEqual([]);

    // Reattaching the detached agent starts delivery; detaching stops it.
    await prisma.agent.update({
      where: { id: agentB },
      data: { templateDetached: false },
    });
    expect(await names(agentB)).toEqual(["TYPED_TOKEN"]);
    await prisma.agent.update({
      where: { id: agentA },
      data: { templateDetached: true },
    });
    expect(await names(agentA)).toEqual([]);
  });

  it("a template stored for every type gives its secrets to no agent", async () => {
    const untyped = await prisma.agentTemplate.create({
      data: { accountId: acct, specialty: null },
    });
    const s = await store.createAccountSecret(acct, {
      name: "UNTYPED_TOKEN",
      value: "made-up-untyped",
    });
    await store.attachAccountSecret(acct, s.id, { templateId: untyped.id });
    for (const id of [agentA, agentC]) {
      expect(await store.listEffectiveSecrets(id)).toEqual([]);
      expect(await store.resolveAgentSecrets(id)).toEqual([]);
    }
  });

  it("precedence: direct attachment, then the type template; another type's template gives nothing", async () => {
    const one = await store.createAccountSecret(acct, {
      name: "PREC_TOKEN",
      value: "made-up-one",
    });
    const two = await store.createAccountSecret(acct, {
      name: "PREC_TOKEN_TWO",
      value: "made-up-two",
    });
    await store.attachAccountSecret(acct, one.id, {
      templateId: otherTypeTemplate,
      delivery: "broker",
    });
    expect(await store.listEffectiveSecrets(agentA)).toEqual([]);
    expect(await store.resolveAgentSecrets(agentA)).toEqual([]);
    await store.attachAccountSecret(acct, one.id, {
      templateId: typeTemplate,
      delivery: "exposed",
    });
    let [e] = await store.listEffectiveSecrets(agentA);
    expect(e).toMatchObject({ via: "template", delivery: "exposed" });

    await store.attachAccountSecret(acct, one.id, {
      agentId: agentA,
      delivery: "broker",
    });
    [e] = await store.listEffectiveSecrets(agentA);
    expect(e).toMatchObject({ via: "agent", delivery: "broker" });
    // Another secret is unaffected.
    expect(two.usage.agents).toEqual([]);
  });

  it("lists usage: direct agents and templates with their following agents", async () => {
    const s = await store.createAccountSecret(acct, {
      name: "USED_TOKEN",
      value: VALUE,
    });
    await store.attachAccountSecret(acct, s.id, { agentId: agentC });
    await store.attachAccountSecret(acct, s.id, {
      templateId: typeTemplate,
      delivery: "exposed",
    });
    const view = await store.getAccountSecret(acct, s.id);
    expect(view.usage.agents.map((a) => [a.agentName, a.delivery])).toEqual([
      ["Gizmo C", "broker"],
    ]);
    expect(view.usage.templates).toHaveLength(1);
    expect(view.usage.templates[0]).toMatchObject({
      templateId: typeTemplate,
      specialty: "specialist",
      delivery: "exposed",
    });
    expect(view.usage.templates[0]?.agents.map((a) => a.agentName)).toEqual([
      "Gizmo A",
    ]);
  });

  it("refuses targets in another account and stops delivery after an account move", async () => {
    const s = await store.createAccountSecret(acct, {
      name: "MOVE_TOKEN",
      value: VALUE,
    });
    expect(
      await statusOf(
        store.attachAccountSecret(acct, s.id, { agentId: otherAgent }),
      ),
    ).toBe(404);
    expect(
      await statusOf(
        store.attachAccountSecret(acct, s.id, { templateId: otherTemplate }),
      ),
    ).toBe(404);
    expect(
      await statusOf(
        store.attachAccountSecret(otherAcct, s.id, { agentId: otherAgent }),
      ),
    ).toBe(404);
    expect(await statusOf(store.attachAccountSecret(acct, s.id, {}))).toBe(422);
    expect(
      await statusOf(
        store.attachAccountSecret(acct, s.id, {
          agentId: agentA,
          templateId: typeTemplate,
        }),
      ),
    ).toBe(422);

    await store.attachAccountSecret(acct, s.id, { agentId: agentA });
    expect(
      await statusOf(
        store.attachAccountSecret(acct, s.id, { agentId: agentA }),
      ),
    ).toBe(409);
    await prisma.agent.update({
      where: { id: agentA },
      data: { accountId: otherAcct },
    });
    expect(await store.resolveAgentSecrets(agentA)).toEqual([]);
    expect((await store.getAccountSecret(acct, s.id)).usage.agents).toEqual([]);
  });

  it("never exposes a platform-only name, on attach, on delivery change and on agent secrets", async () => {
    const s = await store.createAccountSecret(acct, {
      name: "SLACK_BOT_TOKEN",
      value: VALUE,
    });
    expect(
      await statusOf(
        store.attachAccountSecret(acct, s.id, {
          agentId: agentA,
          delivery: "exposed",
        }),
      ),
    ).toBe(422);
    const att = await store.attachAccountSecret(acct, s.id, {
      agentId: agentA,
    });
    expect(att.delivery).toBe("broker");
    expect(
      await statusOf(
        store.updateAttachmentDelivery(acct, s.id, att.id, "exposed"),
      ),
    ).toBe(422);
    expect(
      await statusOf(
        store.setAgentSecret(agentA, "GROQ_API_KEY", {
          value: OWN_VALUE,
          delivery: "exposed",
        }),
      ),
    ).toBe(422);
    await store.setAgentSecret(agentA, "GROQ_API_KEY", { value: OWN_VALUE });
    expect(
      await statusOf(
        store.setAgentSecret(agentA, "GROQ_API_KEY", { delivery: "exposed" }),
      ),
    ).toBe(422);
    // Case variants are not valid names at all.
    expect(
      await statusOf(
        store.setAgentSecret(agentA, "slack_bot_token", {
          value: OWN_VALUE,
          delivery: "exposed",
        }),
      ),
    ).toBe(422);
    expect(
      await statusOf(
        store.createAccountSecret(acct, {
          name: "Slack_Bot_Token",
          value: VALUE,
        }),
      ),
    ).toBe(422);
    // A row written around the service still resolves to broker.
    await prisma.accountSecretAttachment.update({
      where: { id: att.id },
      data: { delivery: "exposed" },
    });
    const effective = await store.listEffectiveSecrets(agentA);
    expect(effective.every((e) => e.delivery === "broker")).toBe(true);
  });

  it("the database refuses rows the service would refuse", async () => {
    const s = await store.createAccountSecret(acct, {
      name: "DB_TOKEN",
      value: VALUE,
    });
    const rejects = async (p: Promise<unknown>) => {
      let failed = false;
      try {
        await p;
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
    };
    await rejects(
      prisma.accountSecretAttachment.create({ data: { secretId: s.id } }),
    );
    await rejects(
      prisma.accountSecretAttachment.create({
        data: { secretId: s.id, agentId: agentA, templateId: typeTemplate },
      }),
    );
    await rejects(
      prisma.accountSecretAttachment.create({
        data: { secretId: s.id, agentId: agentA, delivery: "env" },
      }),
    );
    await rejects(
      prisma.accountSecret.create({
        data: { accountId: acct, name: "lower_case", valueEncrypted: "x" },
      }),
    );
    await rejects(
      prisma.agentSecret.create({
        data: {
          agentId: agentA,
          name: "A",
          valueEncrypted: "x",
          delivery: "x",
        },
      }),
    );
  });

  it("deleting a secret in use names what uses it and needs confirmation", async () => {
    const s = await store.createAccountSecret(acct, {
      name: "BUSY_TOKEN",
      value: VALUE,
    });
    await store.attachAccountSecret(acct, s.id, { agentId: agentC });
    await store.attachAccountSecret(acct, s.id, { templateId: typeTemplate });
    let message = "";
    try {
      await store.deleteAccountSecret(acct, s.id);
    } catch (err) {
      expect((err as ApiError).statusCode).toBe(409);
      message = (err as Error).message;
    }
    expect(message).toContain("Gizmo C");
    expect(message).toContain("specialist");
    expect(message).not.toContain(VALUE);
    await store.deleteAccountSecret(acct, s.id, { confirm: true });
    expect(
      await prisma.accountSecretAttachment.count({ where: { secretId: s.id } }),
    ).toBe(0);
    expect(await store.listEffectiveSecrets(agentA)).toEqual([]);

    const unused = await store.createAccountSecret(acct, {
      name: "IDLE_TOKEN",
      value: VALUE,
    });
    await store.deleteAccountSecret(acct, unused.id);
    expect(await statusOf(store.getAccountSecret(acct, unused.id))).toBe(404);
  });

  it("deleting an agent or a template removes its secrets and attachments", async () => {
    const s = await store.createAccountSecret(acct, {
      name: "CASCADE_TOKEN",
      value: VALUE,
    });
    await store.attachAccountSecret(acct, s.id, { agentId: agentC });
    await store.attachAccountSecret(acct, s.id, {
      templateId: otherTypeTemplate,
    });
    await store.setAgentSecret(agentC, "OWN_TOKEN", { value: OWN_VALUE });
    await prisma.agent.delete({ where: { id: agentC } });
    expect(await prisma.agentSecret.count({ where: { agentId: agentC } })).toBe(
      0,
    );
    await prisma.agentTemplate.delete({ where: { id: otherTypeTemplate } });
    expect(
      await prisma.accountSecretAttachment.count({ where: { secretId: s.id } }),
    ).toBe(0);
    // The secret itself stays.
    expect((await store.getAccountSecret(acct, s.id)).usage).toEqual({
      agents: [],
      templates: [],
    });
  });

  it("replacing a value changes what resolves and when it changed", async () => {
    const s = await store.createAccountSecret(acct, {
      name: "ROTATE_TOKEN",
      value: VALUE,
    });
    await store.attachAccountSecret(acct, s.id, { agentId: agentA });
    const replaced = await store.replaceAccountSecretValue(
      acct,
      s.id,
      "made-up-rotated",
    );
    expect(replaced.updatedAt.getTime()).toBeGreaterThanOrEqual(
      s.updatedAt.getTime(),
    );
    expect((await store.resolveAgentSecrets(agentA))[0]?.value).toBe(
      "made-up-rotated",
    );
    expect(
      await statusOf(store.replaceAccountSecretValue(otherAcct, s.id, VALUE)),
    ).toBe(404);
  });

  it("a value that does not decrypt fails the resolve without leaking it", async () => {
    await store.setAgentSecret(agentA, "BROKEN_TOKEN", { value: OWN_VALUE });
    await prisma.agentSecret.updateMany({
      where: { agentId: agentA },
      data: { valueEncrypted: `${"a".repeat(24)}:abcd:${"b".repeat(32)}` },
    });
    let caught: unknown;
    try {
      await store.resolveAgentSecrets(agentA);
    } catch (err) {
      caught = err;
    }
    expect((caught as ApiError).statusCode).toBe(500);
    expect((caught as Error).message).not.toContain(OWN_VALUE);
  });

  it("without an encryption key the store is closed: writes and resolve answer 503", async () => {
    const closed = new SecretStoreService(prisma, null);
    expect(
      await statusOf(
        closed.createAccountSecret(acct, { name: "NOKEY_TOKEN", value: VALUE }),
      ),
    ).toBe(503);
    expect(
      await statusOf(
        closed.setAgentSecret(agentA, "NOKEY_TOKEN", { value: VALUE }),
      ),
    ).toBe(503);
    expect(await statusOf(closed.resolveAgentSecrets(agentA))).toBe(503);
    expect(
      await prisma.accountSecret.count({ where: { accountId: acct } }),
    ).toBe(0);
    expect(await closed.listAccountSecrets(acct)).toEqual([]);
  });
});
