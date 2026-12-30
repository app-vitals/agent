/**
 * admin/src/agent-templates-api.integration.test.ts
 * ATP-1.3: template CRUD authz, validation and env crypto against real
 * Postgres, driven through the /templates app.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import type { AgentPhaseMethodologyServiceLike } from "./api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "ab".repeat(32);
const SECRET = "test-session-secret-32-chars-long!!";

describeOrSkip("/templates (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAgentTemplatesApp>;
  let accountA: string;
  let accountB: string;
  const crypto = makeStrictTokenCrypto(KEY);
  if (!crypto) throw new Error("test crypto");

  const admin = { Authorization: "Bearer tok-admin" };

  async function cookie(email: string, isAdmin = false) {
    const token = await sign(
      {
        userId: email,
        email,
        isAdmin,
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      SECRET,
      "HS256",
    );
    return { Cookie: `admin_session=${token}` };
  }

  function call(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: unknown,
  ) {
    return app.request(path, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    accountA = (
      await prisma.account.create({ data: { name: "A", maxAgents: 5 } })
    ).id;
    accountB = (
      await prisma.account.create({ data: { name: "B", maxAgents: 5 } })
    ).id;
    const accountByEmail: Record<string, string> = {
      "a@example.com": accountA,
      "b@example.com": accountB,
    };
    app = createAgentTemplatesApp({
      templateService: new AgentTemplateService(
        prisma,
        crypto,
        new SpecialtyTypes({ defaultTypeName: "specialist" }),
      ),
      callerScopeResolver: async (email, isAdmin) =>
        isAdmin
          ? { kind: "all" }
          : email === "member-a@example.com"
            ? {
                kind: "scoped",
                accountId: accountA,
                agentIds: [],
                role: "member",
              }
            : {
                kind: "scoped",
                accountId: accountByEmail[email] ?? null,
                agentIds: [],
              },
      sessionSecret: SECRET,
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*,bot:tok-agent:agent-1"),
      agentTokenService: { validate: async () => null },
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  describe("validation", () => {
    it("422 for an unknown specialty", async () => {
      const res = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "nope",
        items: [],
      });
      expect(res.status).toBe(422);
      expect(await prisma.agentTemplate.count()).toBe(0);
    });

    it.each([
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
      "GH_TOKEN",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_AUTH_TOKEN",
      "SHIPWRIGHT_TASK_STORE_URL",
      "SHIPWRIGHT_TASK_STORE_TOKEN",
      "gh_token",
    ])("422 for denylisted env key %s", async (key) => {
      const res = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [{ kind: "env", key, payload: { value: "x" } }],
      });
      expect(res.status).toBe(422);
      expect(await prisma.agentTemplate.count()).toBe(0);
    });

    it("422 for a cron item without a name key", async () => {
      const res = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [
          {
            kind: "cron",
            key: "  ",
            payload: { schedule: "0 9 * * *", prompt: "brief" },
          },
        ],
      });
      expect(res.status).toBe(422);
    });

    it("422 for a cron item missing schedule or prompt", async () => {
      const res = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [{ kind: "cron", key: "brief", payload: { prompt: "x" } }],
      });
      expect(res.status).toBe(422);
    });

    it("422 for duplicate keys within a template, accepted across kinds", async () => {
      const cron = {
        kind: "cron",
        key: "brief",
        payload: { schedule: "0 9 * * *", prompt: "brief" },
      };
      const dup = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [cron, cron],
      });
      expect(dup.status).toBe(422);
      expect(await prisma.agentTemplate.count()).toBe(0);

      const ok = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [cron, { kind: "tool", key: "brief" }],
      });
      expect(ok.status).toBe(201);
    });

    it("400 for an unknown item kind", async () => {
      const res = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [{ kind: "bogus", key: "x" }],
      });
      expect(res.status).toBe(400);
    });
  });

  describe("marketplace items", () => {
    const mkt = (key: string, payload: Record<string, unknown>) => ({
      kind: "marketplace",
      key,
      payload,
    });

    it("round-trips a marketplace item unchanged", async () => {
      const item = mkt("example-plugins", { source: "example-org/plugins" });
      const put = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [item],
      });
      expect([200, 201]).toContain(put.status);
      const list = (await (await call("GET", "/templates", admin)).json()) as {
        templates: {
          items: { kind: string; key: string; payload: unknown }[];
        }[];
      };
      const got = list.templates[0]?.items.find(
        (i) => i.kind === "marketplace",
      );
      expect(got).toMatchObject(item);
      const { id } = (await put.json()) as { id: string };
      const row = await prisma.agentTemplateItem.findFirstOrThrow({
        where: { templateId: id, kind: "marketplace" },
      });
      expect(row.payload).toEqual({ source: "example-org/plugins" });
    });

    it("supports item upsert and delete", async () => {
      const put = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [],
      });
      const { id } = (await put.json()) as { id: string };
      const up = await call(
        "PUT",
        `/templates/${id}/items`,
        admin,
        mkt("m1", { source: "o/r", ref: "v1" }),
      );
      expect(up.status).toBe(200);
      const del = await call(
        "DELETE",
        `/templates/${id}/items?kind=marketplace&key=m1`,
        admin,
      );
      expect(del.status).toBeLessThan(300);
      expect(await prisma.agentTemplateItem.count()).toBe(0);
    });

    it.each([
      ["credentials in source", "m", { source: "https://u:p@example.com/o/r" }],
      ["malformed owner/repo", "m", { source: "not a repo" }],
      ["invalid name", "-bad name", { source: "o/r" }],
      ["invalid ref", "m", { source: "o/r", ref: "a..b" }],
    ])("422 for %s", async (_label, key, payload) => {
      const res = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [mkt(key, payload)],
      });
      expect(res.status).toBe(422);
      expect(await prisma.agentTemplate.count()).toBe(0);
    });

    it("422 for a duplicate marketplace key in one body", async () => {
      const item = mkt("m", { source: "o/r" });
      const res = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [item, item],
      });
      expect(res.status).toBe(422);
    });

    it("403 for an account caller writing another account (or naming none)", async () => {
      const b = await cookie("b@example.com");
      const items = [mkt("m", { source: "o/r" })];
      expect(
        (
          await call("PUT", "/templates", b, {
            accountId: accountA,
            specialty: "specialist",
            items,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call("PUT", "/templates", b, {
            accountId: null,
            specialty: "specialist",
            items,
          })
        ).status,
      ).toBe(403);
    });
  });

  describe("crypto and masking", () => {
    it("encrypts env values at rest and masks secrets on GET", async () => {
      const put = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [
          {
            kind: "env",
            key: "LINEAR_API_KEY",
            payload: { value: "lin_secret", secret: true },
          },
          { kind: "env", key: "REGION", payload: { value: "us-east-1" } },
        ],
      });
      expect(put.status).toBe(201);
      const { id } = (await put.json()) as { id: string };

      const rows = await prisma.agentTemplateItem.findMany({
        where: { templateId: id },
        orderBy: { key: "asc" },
      });
      const stored = Object.fromEntries(
        rows.map((r) => [r.key, r.payload as Record<string, unknown>]),
      );
      expect(stored.LINEAR_API_KEY?.value).not.toBe("lin_secret");
      expect(crypto.decrypt(stored.LINEAR_API_KEY?.value as string)).toBe(
        "lin_secret",
      );
      expect(stored.REGION?.value).not.toBe("us-east-1");
      expect(JSON.stringify(rows)).not.toContain("lin_secret");

      const get = await call("GET", `/templates/${id}`, admin);
      const body = (await get.json()) as {
        items: { key: string; payload: Record<string, unknown> }[];
      };
      const byKey = Object.fromEntries(body.items.map((i) => [i.key, i]));
      expect(byKey.LINEAR_API_KEY?.payload).toEqual({
        value: "***",
        secret: true,
      });
      expect(byKey.REGION?.payload.value).toBe("us-east-1");

      const list = await call("GET", "/templates", admin);
      expect(JSON.stringify(await list.json())).not.toContain("lin_secret");
      const put2 = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [
          {
            kind: "env",
            key: "LINEAR_API_KEY",
            payload: { value: "lin_secret_2", secret: true },
          },
        ],
      });
      expect(JSON.stringify(await put2.json())).not.toContain("lin_secret_2");
    });

    it("masks a stored Slack app secret that is not flagged as a secret", async () => {
      // Written directly: an API write of this key is refused.
      const { id } = await prisma.agentTemplate.create({
        data: {
          accountId: accountA,
          specialty: "specialist",
          items: {
            create: {
              kind: "env",
              key: "SLACK_CLIENT_SECRET",
              payload: {
                value: crypto.encrypt("made-up-client-secret"),
                secret: false,
              },
            },
          },
        },
      });

      const res = await call("GET", `/templates/${id}`, admin);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: { key: string; payload: Record<string, unknown> }[];
      };
      expect(body.items).toHaveLength(1);
      expect(body.items[0]?.key).toBe("SLACK_CLIENT_SECRET");
      expect(body.items[0]?.payload.value).toBe("***");
    });

    it("keeps the stored secret when the mask is sent back", async () => {
      const put = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [
          {
            kind: "env",
            key: "K",
            payload: { value: "keep-me", secret: true },
          },
        ],
      });
      const { id } = (await put.json()) as { id: string };
      const again = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [
          { kind: "env", key: "K", payload: { value: "***", secret: true } },
        ],
      });
      expect(again.status).toBe(200);
      const row = await prisma.agentTemplateItem.findFirstOrThrow({
        where: { templateId: id, key: "K" },
      });
      expect(crypto.decrypt((row.payload as { value: string }).value)).toBe(
        "keep-me",
      );

      const bad = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [
          { kind: "env", key: "NEW", payload: { value: "***", secret: true } },
        ],
      });
      expect(bad.status).toBe(422);
    });
  });

  describe("CRUD", () => {
    it("create then replace one scope, list with filters, item ops, delete", async () => {
      const first = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [{ kind: "tool", key: "Bash" }],
      });
      expect(first.status).toBe(201);
      const { id } = (await first.json()) as { id: string };

      const second = await call("PUT", "/templates", admin, {
        accountId: accountA,
        specialty: "specialist",
        items: [
          { kind: "plugin", key: "shipwright@app-vitals/shipwright" },
          {
            kind: "cron",
            key: "brief",
            payload: { schedule: "0 9 * * *", prompt: "go" },
          },
        ],
      });
      expect(second.status).toBe(200);
      const replaced = (await second.json()) as {
        id: string;
        items: { kind: string; key: string }[];
      };
      expect(replaced.id).toBe(id);
      expect(replaced.items.map((i) => i.kind)).toEqual(["cron", "plugin"]);
      expect(await prisma.agentTemplate.count()).toBe(1);

      // Another account's template.
      await prisma.agentTemplate.create({ data: { accountId: accountB } });
      const all = (await (await call("GET", "/templates", admin)).json()) as {
        templates: unknown[];
      };
      expect(all.templates).toHaveLength(2);
      const filtered = (await (
        await call("GET", `/templates?accountId=${accountA}`, admin)
      ).json()) as { templates: unknown[] };
      expect(filtered.templates).toHaveLength(1);

      const added = await call("PUT", `/templates/${id}/items`, admin, {
        kind: "env",
        key: "REGION",
        payload: { value: "eu" },
      });
      expect(added.status).toBe(200);
      expect(
        await prisma.agentTemplateItem.count({ where: { templateId: id } }),
      ).toBe(3);

      const del = await call(
        "DELETE",
        `/templates/${id}/items?kind=plugin&key=${encodeURIComponent("shipwright@app-vitals/shipwright")}`,
        admin,
      );
      expect(del.status).toBe(204);
      const missing = await call(
        "DELETE",
        `/templates/${id}/items?kind=plugin&key=nope`,
        admin,
      );
      expect(missing.status).toBe(404);

      expect((await call("DELETE", `/templates/${id}`, admin)).status).toBe(
        204,
      );
      expect(
        await prisma.agentTemplateItem.count({ where: { templateId: id } }),
      ).toBe(0);
      expect((await call("GET", `/templates/${id}`, admin)).status).toBe(404);
    });
  });

  describe("all-types templates", () => {
    const items = [{ kind: "tool", key: "Bash" }];

    it.each([
      ["omitted", {}],
      ["null", { specialty: null }],
    ])("422 creating one with the specialty %s", async (_label, scope) => {
      for (const headers of [admin, await cookie("a@example.com")]) {
        const res = await call("PUT", "/templates", headers, {
          accountId: accountA,
          ...scope,
          items,
        });
        expect(res.status).toBe(422);
        expect(((await res.json()) as { error: string }).error).toContain(
          "needs an agent type",
        );
      }
      expect(await prisma.agentTemplate.count()).toBe(0);
    });

    it("still edits and deletes one that was not converted", async () => {
      const { id } = await prisma.agentTemplate.create({
        data: { accountId: accountA },
      });
      const put = await call("PUT", "/templates", admin, {
        accountId: accountA,
        items,
      });
      expect(put.status).toBe(200);
      expect(((await put.json()) as { id: string }).id).toBe(id);
      expect((await call("DELETE", `/templates/${id}`, admin)).status).toBe(
        204,
      );
    });
  });

  it("creates a template for an agent type an extension declares", async () => {
    const service = new AgentTemplateService(prisma, crypto, {
      tryGetType: () => undefined,
      hasExtensionType: (s) => s === "helper",
    });
    const create = (specialty: string) =>
      service.replace(
        { kind: "admin" },
        { accountId: accountA, specialty },
        [],
      );
    expect((await create("helper")).created).toBe(true);
    await expect(create("nope")).rejects.toThrow("unknown specialty nope");
  });

  describe("authz", () => {
    it("account caller defaults to and manages only its own account", async () => {
      const h = await cookie("a@example.com");
      const put = await call("PUT", "/templates", h, {
        specialty: "specialist",
        items: [{ kind: "tool", key: "Bash" }],
      });
      expect(put.status).toBe(201);
      const t = (await put.json()) as { id: string; accountId: string };
      expect(t.accountId).toBe(accountA);

      expect((await call("GET", `/templates/${t.id}`, h)).status).toBe(200);
      const list = (await (await call("GET", "/templates", h)).json()) as {
        templates: unknown[];
      };
      expect(list.templates).toHaveLength(1);
    });

    it("cross-account access is refused", async () => {
      const aTemplate = await prisma.agentTemplate.create({
        data: { accountId: accountA },
      });
      const aSpecialty = await prisma.agentTemplate.create({
        data: { accountId: accountA, specialty: "specialist" },
      });
      const b = await cookie("b@example.com");

      // Reading/changing another account's template: 404 (no leak).
      for (const id of [aTemplate.id, aSpecialty.id]) {
        expect((await call("GET", `/templates/${id}`, b)).status).toBe(404);
        expect((await call("DELETE", `/templates/${id}`, b)).status).toBe(404);
        expect(
          (
            await call("PUT", `/templates/${id}/items`, b, {
              kind: "tool",
              key: "Bash",
            })
          ).status,
        ).toBe(404);
        expect(
          (await call("DELETE", `/templates/${id}/items?kind=tool&key=x`, b))
            .status,
        ).toBe(404);
      }
      expect(await prisma.agentTemplate.count()).toBe(2);

      // Naming another account, or explicitly no account: 403.
      expect(
        (
          await call("PUT", "/templates", b, {
            accountId: accountA,
            specialty: "specialist",
            items: [],
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call("PUT", "/templates", b, {
            accountId: null,
            specialty: "specialist",
            items: [],
          })
        ).status,
      ).toBe(403);
      expect(
        (await call("GET", `/templates?accountId=${accountA}`, b)).status,
      ).toBe(403);

      // The list never includes others' templates.
      const list = (await (await call("GET", "/templates", b)).json()) as {
        templates: unknown[];
      };
      expect(list.templates).toEqual([]);
    });

    it("403 for callers without an account, agent keys and non-scoped sessions", async () => {
      expect(
        (await call("GET", "/templates", await cookie("nobody@example.com")))
          .status,
      ).toBe(403);
      expect(
        (await call("GET", "/templates", { Authorization: "Bearer tok-agent" }))
          .status,
      ).toBe(403);
      expect((await call("GET", "/templates", {})).status).toBe(401);
    });

    it("an admin must name an account: no deployment-wide template, even with one account", async () => {
      await prisma.account.delete({ where: { id: accountB } });
      const h = await cookie("root@example.com", true);
      for (const body of [
        { specialty: "specialist", items: [] },
        { accountId: null, specialty: "specialist", items: [] },
      ]) {
        const res = await call("PUT", "/templates", h, body);
        expect(res.status).toBe(422);
        expect(((await res.json()) as { error: string }).error).toContain(
          "per account",
        );
      }
      expect(await prisma.agentTemplate.count()).toBe(0);
      const own = await call("PUT", "/templates", h, {
        accountId: accountA,
        specialty: "specialist",
        items: [],
      });
      expect(own.status).toBe(201);
    });
  });

  it("an account member (not owner) is refused on read and write", async () => {
    const member = await cookie("member-a@example.com");
    expect((await call("GET", "/templates", member)).status).toBe(403);
    const put = await call("PUT", "/templates", member, {
      accountId: accountA,
      specialty: "specialist",
      items: [{ kind: "env", key: "FOO", payload: { value: "x" } }],
    });
    expect(put.status).toBe(403);
    expect(await prisma.agentTemplate.count()).toBe(0);
  });
});

describeOrSkip("/templates phaseMethodology items (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAgentTemplatesApp>;
  let accountId: string;
  const crypto = makeStrictTokenCrypto(KEY);
  if (!crypto) throw new Error("test crypto");
  const PHASES = [
    "dev-task",
    "review",
    "patch",
    "deploy",
    "plan",
    "merge",
  ] as const;
  const validated: Array<[string, string]> = [];

  function build(port?: AgentPhaseMethodologyServiceLike) {
    return createAgentTemplatesApp({
      templateService: new AgentTemplateService(
        prisma,
        crypto as NonNullable<typeof crypto>,
        new SpecialtyTypes({ defaultTypeName: "specialist" }),
        undefined,
        port,
      ),
      callerScopeResolver: async () => ({ kind: "all" }),
      sessionSecret: SECRET,
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
      agentTokenService: { validate: async () => null },
    });
  }

  const put = (items: unknown[]) =>
    app.request("/templates", {
      method: "PUT",
      headers: {
        Authorization: "Bearer tok-admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ accountId, specialty: "specialist", items }),
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
    accountId = (
      await prisma.account.create({ data: { name: "A", maxAgents: 5 } })
    ).id;
    validated.length = 0;
    app = build({
      list: async () => [],
      validate: (phase, value) => {
        validated.push([phase, value]);
        if (!(PHASES as readonly string[]).includes(phase)) {
          throw new Error(`unknown phase ${phase}`);
        }
        if (value === "bad") throw new Error("invalid subagent type bad");
      },
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("accepts an item for each of the six phases", async () => {
    const res = await put(
      PHASES.map((key) => ({
        kind: "phaseMethodology",
        key,
        payload: { subagentType: "reviewer" },
      })),
    );
    expect(res.status).toBe(201);
    expect(validated.map(([p]) => p)).toEqual([...PHASES]);
    expect(await prisma.agentTemplateItem.count()).toBe(6);
  });

  it("422 with the extension message for an unknown phase", async () => {
    const res = await put([
      {
        kind: "phaseMethodology",
        key: "nope",
        payload: { subagentType: "reviewer" },
      },
    ]);
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain("unknown phase nope");
    expect(await prisma.agentTemplate.count()).toBe(0);
  });

  it("422 with the extension message for an invalid value", async () => {
    const res = await put([
      {
        kind: "phaseMethodology",
        key: "review",
        payload: { subagentType: "bad" },
      },
    ]);
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain(
      "invalid subagent type bad",
    );
  });

  it("accepts the kind when the port supplies no validate", async () => {
    app = build({ list: async () => [] });
    const res = await put([
      {
        kind: "phaseMethodology",
        key: "anything",
        payload: { subagentType: "x" },
      },
    ]);
    expect(res.status).toBe(201);
  });
});
