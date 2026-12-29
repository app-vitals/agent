/**
 * admin/src/admin-ui-templates.integration.test.ts
 * Override of a Built-in specialist default on the Templates page against
 * real Postgres: the posted form creates an ordinary account item and the
 * merged template then resolves that key to the account layer.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import type { AdminUIEnv } from "./admin-ui.ts";
import { registerAdminTemplatesRoutes } from "./admin-ui-templates.ts";
import {
  TEMPLATE_FIELDS,
  templateFieldDefault,
} from "./agent-template-fields.ts";
import {
  mergeTemplateLayers,
  resolveSpecialtyDefaultSet,
  specialtyDefaultLayer,
  templateLayerForScope,
} from "./agent-template-merge.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { SpecialtyDefaultsResolver } from "./specialty-defaults.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "ab".repeat(32);
const BASE = "/admin/settings/templates";

const defaults: SpecialtyDefaultsResolver = (specialty) =>
  specialty === "specialist"
    ? {
        tools: ["Read"],
        plugins: [],
        crons: [{ name: "digest", schedule: "0 9 * * *", prompt: "default" }],
      }
    : undefined;

describeOrSkip("Templates page Override (integration)", () => {
  let prisma: PrismaClient;
  let accountId: string;
  let app: Hono<AdminUIEnv>;
  const registry = new SpecialtyTypes({ defaultTypeName: "specialist" });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    accountId = (await prisma.account.create({ data: { name: "A" } })).id;
    app = new Hono<AdminUIEnv>();
    registerAdminTemplatesRoutes(app, {
      requireAuth: async (c, next) => {
        c.set("userEmail", "admin@example.com");
        c.set("isAdmin", true);
        await next();
      },
      templateService: new AgentTemplateService(
        prisma,
        makeStrictTokenCrypto(KEY) as NonNullable<
          ReturnType<typeof makeStrictTokenCrypto>
        >,
        registry,
      ),
      callerScopeResolver: async () => ({ kind: "all" }),
      specialtyRegistry: registry,
      specialtyDefaults: defaults,
      html: (content, o) => new Response(content, { status: o?.status ?? 200 }),
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("creates the account item and the merged winner moves to the account layer", async () => {
    const set = resolveSpecialtyDefaultSet("specialist", registry, defaults);
    if (!set) throw new Error("expected a default set");
    const before = mergeTemplateLayers([specialtyDefaultLayer(set)]);
    expect(before.cron.get("digest")?.layer).toBe("specialty-default");

    const page = await app.request(
      `${BASE}?accountId=${accountId}&specialty=specialist&section=automation&override=cron:digest`,
    );
    expect(await page.text()).toContain('value="digest"');

    const res = await app.request(`${BASE}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        accountId,
        specialty: "specialist",
        kind: "cron",
        key: "digest",
        schedule: "0 9 * * *",
        prompt: "mine",
        enabled: "1",
      }).toString(),
    });
    expect(res.status).toBe(302);

    const templates = await prisma.agentTemplate.findMany({
      where: { accountId },
      include: { items: true },
    });
    expect(templates).toHaveLength(1);
    const [tpl] = templates;
    const layers = [
      specialtyDefaultLayer(set),
      {
        layer: templateLayerForScope(tpl),
        items: tpl.items.map((i) => ({
          kind: i.kind as "cron",
          key: i.key,
          payload: (i.payload ?? {}) as Record<string, unknown>,
        })),
      },
    ];
    const after = mergeTemplateLayers(layers);
    expect(after.cron.get("digest")?.layer).toBe("account-specialty");
    expect(after.cron.get("digest")?.payload.prompt).toBe("mine");
    expect(after.tool.get("Read")?.layer).toBe("specialty-default");
  });

  it("the defaults the editor shows are what a new agent gets", async () => {
    const agent = await prisma.agent.create({
      data: { name: "fresh", accountId, specialty: "specialist" },
    });
    for (const field of TEMPLATE_FIELDS) {
      expect({ [field.key]: templateFieldDefault(field.key) }).toEqual({
        [field.key]: field.read(agent as unknown as Record<string, unknown>),
      });
    }
  });
});
