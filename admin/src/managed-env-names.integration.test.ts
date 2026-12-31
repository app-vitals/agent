/**
 * admin/src/managed-env-names.integration.test.ts
 * Names managed elsewhere are refused as variables, against real Postgres:
 * the env routes, agent creation and templates; leftover variables stay
 * deletable and never change the stored token; and stored templates that
 * already hold such a name keep saving and applying.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentCredentialRouteService } from "./agent-credential-routes.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import { AgentSlackAppService } from "./agent-slack-app.ts";
import {
  sealTemplateItemPayload,
  type TemplateItemPayload,
} from "./agent-template-items.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import { AgentService } from "./agents.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import type { SpecialtyType } from "./specialty-types.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const TYPE: SpecialtyType = {
  name: "specialist",
  displayName: "Specialist",
  templatesDir: "workspace/",
  tools: ["Read"],
  requiredEnv: [],
};
const registry = {
  getType: () => TYPE,
  tryGetType: (s: string) => (s === TYPE.name ? TYPE : undefined),
  listTypes: () => [{ name: TYPE.name, displayName: TYPE.displayName }],
};

/** Every refused name with a fragment of where its message points. */
const REFUSED: ReadonlyArray<[string, string]> = [
  ["SLACK_BOT_TOKEN", "Connections tab (Slack card)"],
  ["SLACK_APP_TOKEN", "Connections tab (Slack card)"],
  ["GROQ_API_KEY", "Connections tab (Voice card)"],
  ["ELEVENLABS_API_KEY", "Connections tab (Voice card)"],
  ["GH_TOKEN", "Connections tab (GitHub card)"],
  ["SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN", "/runtime-credentials"],
  ["SHIPWRIGHT_AGENT_TOOLS_API_KEY", "nothing to set"],
  ["SHIPWRIGHT_AGENT_API_KEY", "nothing to set"],
  ["SLACK_APP_ID", "Slack app details"],
  ["SLACK_CLIENT_ID", "Slack app details"],
  ["SLACK_CLIENT_SECRET", "Slack app details"],
  ["SLACK_SIGNING_SECRET", "Slack app details"],
  ["CLAUDE_CODE_OAUTH_TOKEN", "/model-sign-in"],
  ["ANTHROPIC_API_KEY", "/model-sign-in"],
  ["ANTHROPIC_AUTH_TOKEN", "/model-sign-in"],
  ["CODEX_API_KEY", "/model-sign-in"],
];

const LEFTOVER = "leftover-widget-value";
const STORED = "stored-widget-value";

describeOrSkip("managed names are not variables (integration)", () => {
  let prisma: PrismaClient;
  let envs: AgentEnvService;
  let record: AgentRuntimeCredentialService;
  let slackApps: AgentSlackAppService;
  let templates: AgentTemplateService;
  let engine: AgentTemplateReconcileService;
  let app: ReturnType<typeof createAdminApp>;
  let accountId: string;
  let agentId: string;
  const crypto = makeStrictTokenCrypto("ab".repeat(32));
  if (!crypto) throw new Error("test crypto");

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    accountId = (
      await prisma.account.create({
        data: {
          name: `Managed ${Math.random()}`,
          status: "active",
          maxAgents: 20,
        },
      })
    ).id;
    agentId = (
      await prisma.agent.create({ data: { accountId, name: "Widget A" } })
    ).id;
    envs = new AgentEnvService(prisma, crypto);
    record = new AgentRuntimeCredentialService(prisma, crypto);
    slackApps = new AgentSlackAppService(prisma, crypto);
    engine = new AgentTemplateReconcileService(prisma, crypto, registry);
    templates = new AgentTemplateService(prisma, crypto, registry, engine);
    app = createAdminApp({
      agentService: new AgentService(prisma, registry as never),
      agentEnvService: envs,
      agentRuntimeCredentialService: record,
      agentCredentialRouteService: new AgentCredentialRouteService(
        prisma,
        crypto,
      ),
      agentCronJobService: new AgentCronJobService(prisma),
      agentToolService: new AgentToolService(prisma),
      agentTokenService: new AgentTokenService(prisma),
      agentPluginService: new AgentPluginService(prisma),
      agentMemberService: new AgentMemberService(prisma),
      specialtyRegistry: registry as never,
      agentTemplateReconcileService: engine,
      prisma,
      provisioner: new NoopAgentProvisioner(),
      sessionSecret: "test-admin-session-secret-32-bytes!",
      adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    } as unknown as AdminDeps);
  });

  afterEach(async () => {
    await prisma.agentTemplate.deleteMany({ where: { accountId } });
    await prisma.agent.deleteMany({ where: { accountId } });
    await prisma.account.delete({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        Authorization: "Bearer tok-admin",
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const envPath = () => `/agents/${agentId}/envs`;
  const variables = async (id = agentId) =>
    (await envs.getConfigBundle(id))?.env ?? {};
  const errorOf = async (res: Response) =>
    ((await res.json()) as { error: string }).error;

  describe("env routes", () => {
    it.each(REFUSED)("PATCH refuses %s and says where", async (name, where) => {
      const res = await call("PATCH", envPath(), {
        env: { [name]: "new-value", WIDGET_MODE: "on" },
      });
      expect(res.status).toBe(422);
      const message = await errorOf(res);
      expect(message).toContain(name);
      expect(message).toContain(where);
      expect(message).not.toContain("new-value");
      // Refused, not silently ignored: nothing of the request is written.
      expect(await variables()).toEqual({});
      expect(await record.names(agentId)).toEqual([]);
    });

    it.each(REFUSED)("bulk replace refuses %s", async (name, where) => {
      await envs.patch(agentId, { WIDGET_MODE: "on" });
      const res = await call("POST", envPath(), { [name]: "new-value" });
      expect(res.status).toBe(422);
      expect(await errorOf(res)).toContain(where);
      expect(await variables()).toEqual({ WIDGET_MODE: "on" });
    });

    it("refuses a new or changed name an enabled route sets, keeps an unchanged one", async () => {
      await envs.patch(agentId, { WIDGET_URL: LEFTOVER });
      const route = await prisma.agentCredentialRoute.create({
        data: {
          agentId,
          name: "widgets",
          kind: "http",
          upstream: "https://widgets.example.com",
          policy: { methods: ["GET"], paths: ["/*"] },
          sourceKind: "secret",
          sourceRef: "WIDGET_SECRET",
          urlEnvVar: "WIDGET_URL",
          tokenEnvVar: "WIDGET_TOKEN",
        },
      });
      for (const env of [{ WIDGET_URL: "new-value" }, { WIDGET_TOKEN: "x" }]) {
        for (const res of [
          await call("PATCH", envPath(), { env }),
          await call("POST", envPath(), env),
        ]) {
          expect(res.status).toBe(422);
          expect(await errorOf(res)).toContain("credential route widgets");
        }
      }
      expect(await variables()).toEqual({ WIDGET_URL: LEFTOVER });

      const same = { WIDGET_URL: LEFTOVER, WIDGET_MODE: "on" };
      expect((await call("POST", envPath(), same)).status).toBe(201);
      expect(await variables()).toEqual(same);
      expect(
        (await call("DELETE", `${envPath()}/WIDGET_URL`)).status,
      ).toBeLessThan(300);

      await prisma.agentCredentialRoute.update({
        where: { id: route.id },
        data: { enabled: false },
      });
      const free = { env: { WIDGET_URL: "new-value" } };
      expect((await call("PATCH", envPath(), free)).status).toBe(200);
    });

    it("SENTRY_DSN and the gateway address stay variables", async () => {
      const env = {
        SENTRY_DSN: "https://key@errors.example.com/1",
        ANTHROPIC_BASE_URL: "https://gateway.example.com",
        ELEVENLABS_VOICE_ID: "voice-1",
        SHIPWRIGHT_TASK_STORE_TOKEN: "task-store-value",
      };
      expect((await call("PATCH", envPath(), { env })).status).toBe(200);
      expect(await variables()).toEqual(env);
    });

    it("keeps a leftover resubmitted unchanged, by value or by mask", async () => {
      await envs.patch(
        agentId,
        { GH_TOKEN: LEFTOVER, CODEX_API_KEY: "codex-leftover" },
        new Set(["GH_TOKEN"]),
      );
      await record.set(agentId, { GH_TOKEN: STORED });

      const patch = await call("PATCH", envPath(), {
        env: { CODEX_API_KEY: "codex-leftover", WIDGET_MODE: "on" },
      });
      expect(patch.status).toBe(200);

      const replace = await call("POST", envPath(), {
        GH_TOKEN: "***",
        CODEX_API_KEY: "codex-leftover",
        WIDGET_MODE: "off",
      });
      expect(replace.status).toBe(201);
      expect(await variables()).toEqual({
        GH_TOKEN: LEFTOVER,
        CODEX_API_KEY: "codex-leftover",
        WIDGET_MODE: "off",
      });
      expect(await record.resolve(agentId)).toEqual({ GH_TOKEN: STORED });
    });

    it.each(["***", LEFTOVER])(
      "a secret leftover sent as %s with secretKeys [] stays masked",
      async (value) => {
        await envs.patch(agentId, { GH_TOKEN: LEFTOVER });
        const res = await call("PATCH", envPath(), {
          env: { GH_TOKEN: value, WIDGET_MODE: "on" },
          secretKeys: [],
        });
        expect(res.status).toBe(200);

        const read = await (await call("GET", envPath())).json();
        expect(read).toMatchObject({
          env: { GH_TOKEN: "***", WIDGET_MODE: "on" },
          secretKeys: ["GH_TOKEN"],
        });
        expect((await variables()).GH_TOKEN).toBe(LEFTOVER);
      },
    );

    it("refuses a changed leftover", async () => {
      await envs.patch(agentId, { GH_TOKEN: LEFTOVER });
      const res = await call("PATCH", envPath(), {
        env: { GH_TOKEN: "rotated-value" },
      });
      expect(res.status).toBe(422);
      expect(await variables()).toEqual({ GH_TOKEN: LEFTOVER });
      expect(await record.names(agentId)).toEqual([]);
    });

    it("a bulk replace that omits a leftover deletes only the variable", async () => {
      await envs.patch(agentId, {
        GH_TOKEN: LEFTOVER,
        SLACK_BOT_TOKEN: LEFTOVER,
      });
      await record.set(agentId, {
        GH_TOKEN: STORED,
        SLACK_BOT_TOKEN: STORED,
        SLACK_APP_TOKEN: STORED,
      });
      await slackApps.save(agentId, { appId: "A0WIDGET1" });

      const res = await call("POST", envPath(), { WIDGET_MODE: "on" });
      expect(res.status).toBe(201);
      expect(await variables()).toEqual({ WIDGET_MODE: "on" });
      expect(await record.resolve(agentId)).toMatchObject({
        GH_TOKEN: STORED,
        SLACK_BOT_TOKEN: STORED,
        SLACK_APP_TOKEN: STORED,
      });
      expect((await slackApps.read(agentId)).appId).toBe("A0WIDGET1");
    });

    it.each([
      "GH_TOKEN",
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
      "GROQ_API_KEY",
      "ELEVENLABS_API_KEY",
      "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
    ])("DELETE of a leftover %s leaves the stored token", async (name) => {
      await envs.patch(agentId, { [name]: LEFTOVER });
      await record.set(agentId, { [name]: STORED });

      expect((await call("DELETE", `${envPath()}/${name}`)).status).toBe(204);
      expect(await variables()).toEqual({});
      expect(await record.resolve(agentId)).toEqual({ [name]: STORED });
    });

    it("DELETE of a chat app name removes only a leftover variable", async () => {
      await slackApps.save(agentId, {
        appId: "A0WIDGET1",
        signingSecret: STORED,
      });
      // A row an older release stored and the startup move left in place.
      await prisma.agentEnv.create({
        data: {
          agentId,
          key: "SLACK_SIGNING_SECRET",
          value: crypto.encrypt(LEFTOVER),
          secret: true,
        },
      });

      const res = await call("DELETE", `${envPath()}/SLACK_SIGNING_SECRET`);
      expect(res.status).toBe(204);
      expect(await prisma.agentEnv.count({ where: { agentId } })).toBe(0);
      expect(await slackApps.signingSecret(agentId)).toBe(STORED);
    });
  });

  describe("agent creation", () => {
    const create = (env: Record<string, string>) =>
      call("POST", "/agents", {
        name: "Widget Created",
        specialty: "specialist",
        accountId,
        env,
      });
    const created = () =>
      prisma.agent.findFirst({
        where: { accountId, name: "Widget Created" },
      });

    it.each(REFUSED)(
      "refuses %s in env and creates nothing",
      async (name, where) => {
        const res = await create({ [name]: "new-value" });
        expect(res.status).toBe(422);
        expect(await errorOf(res)).toContain(where);
        expect(await created()).toBeNull();
      },
    );

    it("accepts other variables", async () => {
      expect((await create({ WIDGET_MODE: "on" })).status).toBe(200);
      const agent = await created();
      expect((await variables(agent?.id ?? "")).WIDGET_MODE).toBe("on");
    });
  });

  describe("templates", () => {
    const scope = () => ({ accountId, specialty: "specialist" });
    const item = (key: string, value: string) => ({
      kind: "env" as const,
      key,
      payload: { value },
    });

    /** A template stored before the name was refused. */
    const storedTemplate = async () => {
      const template = await prisma.agentTemplate.create({
        data: scope(),
      });
      await prisma.agentTemplateItem.create({
        data: {
          templateId: template.id,
          kind: "env",
          key: "CODEX_API_KEY",
          payload: sealTemplateItemPayload(
            "env",
            { value: LEFTOVER, secret: true } as TemplateItemPayload,
            crypto,
          ),
        },
      });
      return template.id;
    };

    it.each(REFUSED)("refuses a new %s item", async (name) => {
      await expect(
        templates.replace({ kind: "admin" }, scope(), [item(name, "v")]),
      ).rejects.toThrow(`env key ${name}`);
      expect(await prisma.agentTemplate.count({ where: { accountId } })).toBe(
        0,
      );
    });

    it("re-saves a stored item unchanged, and refuses a change", async () => {
      const id = await storedTemplate();
      const masked = {
        kind: "env" as const,
        key: "CODEX_API_KEY",
        payload: { value: "***", secret: true },
      };

      await templates.replace({ kind: "admin" }, scope(), [
        masked,
        item("WIDGET_MODE", "on"),
      ]);
      await templates.putItem({ kind: "admin" }, id, {
        ...masked,
        payload: { value: LEFTOVER, secret: true },
      });
      await expect(
        templates.putItem({ kind: "admin" }, id, item("CODEX_API_KEY", "new")),
      ).rejects.toThrow("/model-sign-in");
      await expect(
        templates.replace({ kind: "admin" }, scope(), [
          item("CODEX_API_KEY", "new"),
        ]),
      ).rejects.toThrow("/model-sign-in");

      await templates.deleteItem({ kind: "admin" }, id, "env", "CODEX_API_KEY");
    });

    it("applying a stored item skips it and keeps an applied copy", async () => {
      await storedTemplate();
      await prisma.agentEnv.create({
        data: {
          agentId,
          key: "CODEX_API_KEY",
          value: crypto.encrypt(LEFTOVER),
          secret: true,
          source: "template",
        },
      });
      const fresh = (
        await prisma.agent.create({ data: { accountId, name: "Widget B" } })
      ).id;
      await prisma.agent.updateMany({
        where: { accountId },
        data: { specialty: "specialist" },
      });

      const kept = await engine.reconcile(agentId);
      expect(kept.conflicts).toContainEqual({
        kind: "env",
        key: "CODEX_API_KEY",
        reason: "denylisted_env_key",
      });
      await engine.reconcile(fresh);

      expect(await variables()).toEqual({ CODEX_API_KEY: LEFTOVER });
      expect(await variables(fresh)).toEqual({});
    });
  });
});
