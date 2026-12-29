/**
 * admin/src/model-sign-in.integration.test.ts
 * The model sign-in setting against a real PostgreSQL DB: which credential
 * warnings an agent gets, what the config bundle delivers after a method is
 * chosen or switched, who may choose an account secret, and the template
 * setting. All names and values are made up.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Hono } from "hono";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountService } from "./accounts.ts";
import { makeSessionCookie } from "./admin-ui.fixtures.ts";
import { AgentCronJobService } from "./agent-cron-jobs.ts";
import { AgentMemberService } from "./agent-members.ts";
import { AgentPluginService } from "./agent-plugins.ts";
import { NoopAgentProvisioner } from "./agent-provisioner.ts";
import { sealTemplateItemPayload } from "./agent-template-items.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentToolService } from "./agent-tools.ts";
import {
  AgentService,
  type CreateAgentFormInput,
  createAgent,
} from "./agents.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import {
  callerScopeDepsFromServices,
  createCallerScopeResolver,
} from "./caller-scope.ts";
import { ModelSignInService } from "./model-sign-in-service.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { createSecretsApp } from "./secrets-api.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import {
  createSecretDeliveryHarness,
  HARNESS_KEY,
  type SecretDeliveryHarness,
} from "./test-support/secret-delivery-harness.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const OAUTH = "sk-ant-oat01-made-up-own";
const API_KEY = "sk-ant-api03-made-up-own";
const SHARED = "sk-ant-api03-made-up-shared";
const GATEWAY_TOKEN = "made-up-gateway-token";
const GATEWAY_URL = "https://gateway.example.com";
const VALUES = [OAUTH, API_KEY, SHARED, GATEWAY_TOKEN];
const SESSION_SECRET = "s".repeat(32);
const CLAUDE_GROUP = "CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY";
const OWNER_SCOPE = { mayUseAccountSecrets: true };
const MEMBER_SCOPE = { mayUseAccountSecrets: false };

describeOrSkip("model sign-in", () => {
  let prisma: PrismaClient;
  let h: SecretDeliveryHarness;
  let agents: AgentService;
  let signIn: ModelSignInService;
  let logged: string[];
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    h = await createSecretDeliveryHarness(prisma);
    agents = new AgentService(prisma, undefined, undefined, {
      crypto: makeTokenCrypto(HARNESS_KEY),
    });
    signIn = new ModelSignInService({
      agents,
      env: h.envs,
      secrets: h.store,
    });
    logged = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((a) => String(a)).join(" "));
    };
    spies = (["log", "warn", "error", "info"] as const).map((m) =>
      spyOn(console, m).mockImplementation(capture),
    );
  });

  afterEach(async () => {
    for (const s of spies) s.mockRestore();
    for (const value of VALUES) expect(logged.join("\n")).not.toContain(value);
    await h.cleanup();
    await prisma.$disconnect();
  });

  const missing = async () =>
    (await agents.getDetail(h.agentId))?.missingRequiredEnv;

  const configEnv = async (): Promise<Record<string, string>> => {
    const res = await h.request(
      "runtime",
      "GET",
      `/agents/${h.agentId}/config`,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { env: Record<string, string> }).env;
  };

  const selfHosted = () =>
    prisma.agent.update({
      where: { id: h.agentId },
      data: { selfHosted: true },
    });

  /** Sign-in service of a deployment with shared Anthropic federation on. */
  const sharedFederation = () =>
    new ModelSignInService({
      agents,
      env: h.envs,
      secrets: h.store,
      anthropicFederationEnabled: true,
    });

  /** Signed in by its own federation rule. */
  const federate = () =>
    prisma.agent.update({
      where: { id: h.agentId },
      data: { anthropicFederationRuleId: "fdrl_made_up" },
    });

  async function accountSecret(
    name: string,
    delivery?: "broker" | "exposed",
  ): Promise<string> {
    const secret = await h.store.createAccountSecret(h.accountId, {
      name,
      value: SHARED,
    });
    if (delivery) {
      await h.store.attachAccountSecret(h.accountId, secret.id, {
        agentId: h.agentId,
        delivery,
      });
    }
    return secret.id;
  }

  describe("warnings", () => {
    it("an in-cluster agent with nothing is still told what to set", async () => {
      expect(await missing()).toEqual([CLAUDE_GROUP]);
    });

    it("a self-hosted agent handled by its host gets none", async () => {
      await selfHosted();
      expect(await missing()).toEqual([]);
      await signIn.save(h.agentId, { method: "host" }, MEMBER_SCOPE);
      expect(await missing()).toEqual([]);
    });

    it.each([
      [
        "gateway",
        {
          ANTHROPIC_AUTH_TOKEN: GATEWAY_TOKEN,
          ANTHROPIC_BASE_URL: GATEWAY_URL,
        },
      ],
      ["gateway token only", { ANTHROPIC_AUTH_TOKEN: GATEWAY_TOKEN }],
      ["API key", { ANTHROPIC_API_KEY: API_KEY }],
    ])("an existing %s agent gets none", async (_label, env) => {
      await h.envs.patch(h.agentId, env);
      expect(await missing()).toEqual([]);
    });

    it("an exposed secret counts as what the agent has", async () => {
      await h.store.setAgentSecret(h.agentId, "ANTHROPIC_API_KEY", {
        value: API_KEY,
        delivery: "exposed",
      });
      expect(await missing()).toEqual([]);
    });

    it("a federated agent gets none", async () => {
      const federated = new AgentService(prisma, undefined, undefined, {
        anthropicFederationEnabled: true,
      });
      const detail = await federated.getDetail(h.agentId);
      expect(detail?.missingRequiredEnv).toEqual([]);
    });

    it("a Claude method stored before federation asks for nothing", async () => {
      await prisma.agent.update({
        where: { id: h.agentId },
        data: { modelSignIn: "claude_api_key" },
      });
      expect(await missing()).toEqual(["ANTHROPIC_API_KEY"]);
      const federated = new AgentService(prisma, undefined, undefined, {
        anthropicFederationEnabled: true,
        crypto: makeTokenCrypto(HARNESS_KEY),
      });
      const detail = await federated.getDetail(h.agentId);
      expect(detail?.missingRequiredEnv).toEqual([]);
    });

    it("checks only the chosen method", async () => {
      await h.envs.patch(h.agentId, { ANTHROPIC_API_KEY: API_KEY });
      await prisma.agent.update({
        where: { id: h.agentId },
        data: { modelSignIn: "claude_subscription" },
      });
      expect(await missing()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
      await prisma.agent.update({
        where: { id: h.agentId },
        data: { modelSignIn: "gateway" },
      });
      expect(await missing()).toEqual([
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
      ]);
    });

    it("is satisfied by a chosen account secret until it goes away", async () => {
      const id = await accountSecret("TEAM_KEY");
      await signIn.save(
        h.agentId,
        { method: "claude_api_key", secretId: id },
        OWNER_SCOPE,
      );
      expect(await missing()).toEqual([]);
      await h.store.deleteAccountSecret(h.accountId, id, { confirm: true });
      expect(await missing()).toEqual(["ANTHROPIC_API_KEY"]);
      // A re-save cannot keep a secret that is gone.
      await expect(
        signIn.save(h.agentId, { method: "claude_api_key" }, OWNER_SCOPE),
      ).rejects.toMatchObject({
        statusCode: 422,
        message: expect.stringContaining("TEAM_KEY is no longer available"),
      });
      await signIn.save(
        h.agentId,
        { method: "claude_api_key", value: API_KEY },
        OWNER_SCOPE,
      );
      expect(await missing()).toEqual([]);
      expect(await configEnv()).toEqual({ ANTHROPIC_API_KEY: API_KEY });
    });
  });

  describe("saving with no value", () => {
    it("keeps an env var credential", async () => {
      await h.envs.patch(h.agentId, {
        ANTHROPIC_API_KEY: API_KEY,
        CLAUDE_CODE_OAUTH_TOKEN: OAUTH,
      });
      await signIn.save(h.agentId, { method: "claude_api_key" }, MEMBER_SCOPE);
      expect(await configEnv()).toEqual({ ANTHROPIC_API_KEY: API_KEY });
      expect(await missing()).toEqual([]);
    });

    it("exposes the agent's own brokered secret", async () => {
      await h.store.setAgentSecret(h.agentId, "ANTHROPIC_API_KEY", {
        value: API_KEY,
        delivery: "broker",
      });
      expect(await configEnv()).toEqual({});
      await signIn.save(h.agentId, { method: "claude_api_key" }, MEMBER_SCOPE);
      expect(await configEnv()).toEqual({ ANTHROPIC_API_KEY: API_KEY });
      expect(await missing()).toEqual([]);
    });

    it("keeps the account secret an owner chose", async () => {
      const id = await accountSecret("TEAM_KEY");
      await signIn.save(
        h.agentId,
        { method: "claude_api_key", secretId: id },
        OWNER_SCOPE,
      );
      expect(
        await signIn.save(h.agentId, { method: "claude_api_key" }, OWNER_SCOPE),
      ).toEqual({ method: "claude_api_key", secretName: "TEAM_KEY" });
      expect(await configEnv()).toEqual({ ANTHROPIC_API_KEY: SHARED });
      expect(await missing()).toEqual([]);
    });
  });

  describe("a shared gateway token", () => {
    const OTHER_URL = "https://other.example.com";
    const delivered = {
      ANTHROPIC_AUTH_TOKEN: SHARED,
      ANTHROPIC_BASE_URL: GATEWAY_URL,
    };

    beforeEach(async () => {
      const id = await accountSecret("TEAM_TOKEN");
      await signIn.save(
        h.agentId,
        { method: "gateway", secretId: id, baseUrl: GATEWAY_URL },
        OWNER_SCOPE,
      );
      expect(await configEnv()).toEqual(delivered);
      expect(await missing()).toEqual([]);
    });

    it("is withheld once the env var is changed, until changed back", async () => {
      await h.envs.patch(h.agentId, { ANTHROPIC_BASE_URL: OTHER_URL });
      expect(await configEnv()).toEqual({ ANTHROPIC_BASE_URL: OTHER_URL });
      expect(await missing()).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
      await h.envs.patch(h.agentId, { ANTHROPIC_BASE_URL: GATEWAY_URL });
      expect(await configEnv()).toEqual(delivered);
      expect(await missing()).toEqual([]);
    });

    it("is withheld when an exposed secret supplies another address", async () => {
      await h.envs.deleteKey(h.agentId, "ANTHROPIC_BASE_URL");
      expect(await configEnv()).toEqual({});
      await h.store.setAgentSecret(h.agentId, "ANTHROPIC_BASE_URL", {
        value: OTHER_URL,
        delivery: "exposed",
      });
      expect(await configEnv()).toEqual({ ANTHROPIC_BASE_URL: OTHER_URL });
      expect(await missing()).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    });

    it("goes to a new address only when an owner enters it", async () => {
      // Unchanged: a blank re-save keeps both.
      await signIn.save(h.agentId, { method: "gateway" }, OWNER_SCOPE);
      expect(await configEnv()).toEqual(delivered);

      await h.envs.patch(h.agentId, { ANTHROPIC_BASE_URL: OTHER_URL });
      await expect(
        signIn.save(h.agentId, { method: "gateway" }, OWNER_SCOPE),
      ).rejects.toThrow(/Enter the gateway address/);
      await signIn.save(
        h.agentId,
        { method: "gateway", baseUrl: OTHER_URL },
        OWNER_SCOPE,
      );
      expect(await configEnv()).toEqual({
        ...delivered,
        ANTHROPIC_BASE_URL: OTHER_URL,
      });
    });
  });

  describe("delivery", () => {
    it("an agent with no method gets the same env as before", async () => {
      const env = {
        ANTHROPIC_API_KEY: API_KEY,
        CLAUDE_CODE_OAUTH_TOKEN: OAUTH,
        ANTHROPIC_BASE_URL: GATEWAY_URL,
      };
      await h.envs.patch(h.agentId, env);
      expect(await configEnv()).toEqual(env);
    });

    it("switching removes the previous credential from every source", async () => {
      await h.envs.patch(h.agentId, { ANTHROPIC_AUTH_TOKEN: GATEWAY_TOKEN });
      await h.envs.patchFromTemplate(h.agentId, {
        ANTHROPIC_BASE_URL: GATEWAY_URL,
      });
      await h.store.setAgentSecret(h.agentId, "CODEX_API_KEY", {
        value: "sk-made-up-codex",
        delivery: "exposed",
      });
      const sharedId = await accountSecret("ANTHROPIC_API_KEY", "exposed");

      await signIn.save(
        h.agentId,
        { method: "claude_subscription", value: OAUTH },
        MEMBER_SCOPE,
      );
      expect(await configEnv()).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH });
      // Nothing shared is deleted.
      expect(
        (await h.store.getAccountSecret(h.accountId, sharedId)).usage.agents,
      ).toHaveLength(1);
    });

    it("a pasted value wins over an older env var of the same name", async () => {
      await h.envs.patch(h.agentId, {
        ANTHROPIC_API_KEY: "sk-ant-api03-made-up-old",
      });
      await signIn.save(
        h.agentId,
        { method: "claude_api_key", value: API_KEY },
        MEMBER_SCOPE,
      );
      expect((await configEnv()).ANTHROPIC_API_KEY).toBe(API_KEY);
      expect(
        (await h.envs.getByAgentId(h.agentId))?.env.ANTHROPIC_API_KEY,
      ).toBeUndefined();
    });

    it("an account secret is delivered under the method's variable only", async () => {
      const id = await accountSecret("TEAM_KEY");
      await signIn.save(
        h.agentId,
        { method: "claude_api_key", secretId: id },
        OWNER_SCOPE,
      );
      expect(await configEnv()).toEqual({ ANTHROPIC_API_KEY: SHARED });
      await signIn.save(h.agentId, { method: "host" }, MEMBER_SCOPE);
      expect(await configEnv()).toEqual({});
      expect((await h.store.listAccountSecrets(h.accountId)).length).toBe(1);
    });

    it("workload identity leaves a federated agent's API key out", async () => {
      await federate();
      await h.envs.patch(h.agentId, { ANTHROPIC_API_KEY: API_KEY });
      expect(await configEnv()).toEqual({ ANTHROPIC_API_KEY: API_KEY });
      await signIn.save(
        h.agentId,
        { method: "workload_identity" },
        MEMBER_SCOPE,
      );
      expect((await agents.getById(h.agentId))?.modelSignIn).toBe(
        "workload_identity",
      );
      expect(await configEnv()).not.toHaveProperty("ANTHROPIC_API_KEY");
    });

    it("codex and gateway set what they need", async () => {
      await signIn.save(
        h.agentId,
        { method: "codex_api_key", value: "sk-made-up-codex" },
        MEMBER_SCOPE,
      );
      expect(await configEnv()).toEqual({
        CODEX_API_KEY: "sk-made-up-codex",
        SHIPWRIGHT_AGENT_RUNTIME: "codex",
      });
      await signIn.save(
        h.agentId,
        { method: "gateway", value: GATEWAY_TOKEN, baseUrl: GATEWAY_URL },
        MEMBER_SCOPE,
      );
      expect(await configEnv()).toEqual({
        ANTHROPIC_AUTH_TOKEN: GATEWAY_TOKEN,
        ANTHROPIC_BASE_URL: GATEWAY_URL,
        SHIPWRIGHT_AGENT_RUNTIME: "claude",
      });
    });
  });

  describe("permissions and checks", () => {
    it("a chosen account secret is delivered to the agent's runtime only", async () => {
      const id = await accountSecret("TEAM_KEY");
      await signIn.save(
        h.agentId,
        { method: "claude_api_key", secretId: id },
        OWNER_SCOPE,
      );
      expect(await configEnv()).toEqual({ ANTHROPIC_API_KEY: SHARED });
      for (const caller of ["admin", "tools"] as const) {
        const res = await h.request(
          caller,
          "GET",
          `/agents/${h.agentId}/config`,
        );
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain(SHARED);
        expect(JSON.parse(text).env).not.toHaveProperty("ANTHROPIC_API_KEY");
      }
    });

    it("refuses an account secret the agent's own secret overrides", async () => {
      const id = await accountSecret("TEAM_KEY");
      await h.store.setAgentSecret(h.agentId, "TEAM_KEY", {
        value: API_KEY,
        delivery: "broker",
      });
      await expect(
        signIn.save(
          h.agentId,
          { method: "claude_api_key", secretId: id },
          OWNER_SCOPE,
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining("TEAM_KEY overrides"),
      });
      expect((await agents.getById(h.agentId))?.modelSignIn).toBeNull();
    });

    it("a rejected save writes nothing", async () => {
      await expect(
        signIn.save(
          h.agentId,
          { method: "claude_api_key", value: OAUTH },
          MEMBER_SCOPE,
        ),
      ).rejects.toThrow(/subscription token/);
      await expect(
        signIn.save(h.agentId, { method: "gateway" }, MEMBER_SCOPE),
      ).rejects.toThrow(/Paste the value/);
      expect(await h.store.listAgentSecrets(h.agentId)).toEqual([]);
      expect((await agents.getById(h.agentId))?.modelSignIn).toBeNull();
    });

    it("shared federation signs an in-cluster agent in without a rule of its own", async () => {
      expect(
        (await agents.getById(h.agentId))?.anthropicFederationRuleId,
      ).toBeNull();
      await expect(
        sharedFederation().save(
          h.agentId,
          { method: "claude_api_key", value: API_KEY },
          MEMBER_SCOPE,
        ),
      ).rejects.toMatchObject({
        statusCode: 422,
        message: expect.stringContaining("signs in with workload identity"),
      });
      expect(await h.store.listAgentSecrets(h.agentId)).toEqual([]);
      await sharedFederation().save(
        h.agentId,
        { method: "workload_identity" },
        MEMBER_SCOPE,
      );
      expect((await agents.getById(h.agentId))?.modelSignIn).toBe(
        "workload_identity",
      );
    });

    it("shared federation leaves a self-hosted agent to its own key", async () => {
      await selfHosted();
      await expect(
        sharedFederation().save(
          h.agentId,
          { method: "workload_identity" },
          MEMBER_SCOPE,
        ),
      ).rejects.toMatchObject({ statusCode: 422 });
      await sharedFederation().save(
        h.agentId,
        { method: "claude_api_key", value: API_KEY },
        MEMBER_SCOPE,
      );
      expect(await configEnv()).toEqual({ ANTHROPIC_API_KEY: API_KEY });
    });

    it("only an admin or owner chooses, or keeps, an account secret", async () => {
      const id = await accountSecret("TEAM_TOKEN");
      const choose = { method: "gateway", secretId: id, baseUrl: GATEWAY_URL };
      await expect(
        signIn.save(h.agentId, choose, MEMBER_SCOPE),
      ).rejects.toThrow(/account owner or an admin/);
      await signIn.save(h.agentId, choose, OWNER_SCOPE);
      // A member may not point the shared token somewhere else.
      await expect(
        signIn.save(
          h.agentId,
          { method: "gateway", baseUrl: "https://other.example.com" },
          MEMBER_SCOPE,
        ),
      ).rejects.toThrow(/account owner or an admin/);
    });
  });

  describe("API", () => {
    function api(): Hono {
      const app = new Hono();
      app.route(
        "/",
        createSecretsApp({
          secrets: h.store,
          modelSignIn: signIn,
          sessionSecret: SESSION_SECRET,
          adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
          agentTokenService: new AgentTokenService(prisma),
          callerScopeResolver: createCallerScopeResolver(
            callerScopeDepsFromServices({
              accountService: new AccountService(prisma),
              agentMemberService: new AgentMemberService(prisma),
            }),
          ),
          getAgentAccountId: async () => h.accountId,
        }),
      );
      return app;
    }

    const put = async (who: string, body: unknown): Promise<Response> => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (who === "admin") headers.Authorization = "Bearer tok-admin";
      else if (who === "runtime") {
        headers.Authorization = `Bearer ${h.runtimeToken}`;
      } else {
        headers.Cookie = `admin_session=${await makeSessionCookie(
          SESSION_SECRET,
          `u-${who}`,
          `${who}@gadget.test`,
          false,
        )}`;
      }
      return api().request(`/agents/${h.agentId}/model-sign-in`, {
        method: "PUT",
        headers,
        body: JSON.stringify(body),
      });
    };

    it("lets a member save their own value and never returns it", async () => {
      const res = await put("member", {
        method: "claude_api_key",
        value: API_KEY,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        method: "claude_api_key",
        secretName: null,
      });
    });

    it("answers a wrong value with 422 and no echo", async () => {
      const res = await put("admin", {
        method: "claude_subscription",
        value: API_KEY,
      });
      expect(res.status).toBe(422);
      expect(await res.text()).not.toContain(API_KEY);
    });

    it("refuses a Claude credential on a federated in-cluster agent with 422", async () => {
      await federate();
      const res = await put("admin", {
        method: "claude_api_key",
        value: API_KEY,
      });
      expect(res.status).toBe(422);
      const text = await res.text();
      expect(text).toContain("signs in with workload identity");
      expect(text).not.toContain(API_KEY);
      expect(await h.store.listAgentSecrets(h.agentId)).toEqual([]);
    });

    it("GET /agents does not list the account secret or gateway address", async () => {
      const id = await accountSecret("TEAM_TOKEN");
      await signIn.save(
        h.agentId,
        { method: "gateway", secretId: id, baseUrl: GATEWAY_URL },
        OWNER_SCOPE,
      );
      const res = await h.request("admin", "GET", "/agents");
      expect(res.status).toBe(200);
      const rows = (await res.json()) as Array<{ id: string }>;
      const row = rows.find((r) => r.id === h.agentId);
      expect(row).toBeDefined();
      for (const field of [
        "modelSignIn",
        "modelSignInSecret",
        "modelSignInApprovedUrl",
      ]) {
        expect(row).not.toHaveProperty(field);
      }
    });

    it("refuses agent tokens, outsiders and a member's account secret", async () => {
      const id = await accountSecret("TEAM_KEY");
      expect((await put("runtime", { method: "host" })).status).toBe(403);
      expect((await put("outsider", { method: "host" })).status).toBe(403);
      const body = { method: "claude_api_key", secretId: id };
      expect((await put("member", body)).status).toBe(403);
      expect((await put("owner", body)).status).toBe(200);
    });
  });

  const reconciler = () =>
    new AgentTemplateReconcileService(
      prisma,
      makeTokenCrypto(HARNESS_KEY),
      new SpecialtyTypes(),
    );

  const templateMethod = async (method: string, runtime?: string) => {
    const template = await prisma.agentTemplate.create({
      data: { accountId: h.accountId, specialty: "specialist" },
    });
    await prisma.agentTemplateItem.create({
      data: {
        templateId: template.id,
        kind: "setting",
        key: "modelSignIn",
        payload: { value: method },
      },
    });
    if (runtime === undefined) return;
    await prisma.agentTemplateItem.create({
      data: {
        templateId: template.id,
        kind: "env",
        key: "SHIPWRIGHT_AGENT_RUNTIME",
        payload: sealTemplateItemPayload(
          "env",
          { value: runtime },
          makeTokenCrypto(HARNESS_KEY),
        ),
      },
    });
  };

  describe("creation", () => {
    const NAME = "Second Gadget Agent";
    const services = () => ({
      agentService: agents,
      agentToolService: new AgentToolService(prisma),
      agentPluginService: new AgentPluginService(prisma),
      agentMemberService: new AgentMemberService(prisma),
      agentEnvService: h.envs,
      agentCronJobService: new AgentCronJobService(prisma),
      provisioner: new NoopAgentProvisioner(),
      specialtyRegistry: new SpecialtyTypes(),
      modelSignInService: signIn,
    });

    const create = (
      input: Partial<CreateAgentFormInput>,
      deps: Partial<Parameters<typeof createAgent>[0]> = {},
    ) =>
      createAgent({ ...services(), templateReconcile: reconciler(), ...deps }, {
        name: NAME,
        specialty: "specialist",
        accountId: h.accountId,
        memberCreator: { platformAdmin: true, ownerOfAccountId: null },
        ...input,
      } as CreateAgentFormInput);

    const created = () =>
      prisma.agent.findMany({ where: { accountId: h.accountId, name: NAME } });

    it("seeds a template's method when the request has no credential", async () => {
      await templateMethod("claude_subscription");
      expect((await create({})).ok).toBe(true);
      const [agent] = await created();
      expect(agent?.modelSignIn).toBe("claude_subscription");
      expect(agent?.templateApplied).toMatchObject({
        modelSignIn: "claude_subscription",
      });
    });

    it.each([
      ["codex_api_key", "claude", undefined, "codex_api_key"],
      ["claude_api_key", "claude", undefined, null],
      ["codex_api_key", "claude", "claude", null],
      ["claude_api_key", "codex", undefined, null],
    ])(
      "fits a Codex template's %s to the runtime the agent gets (form: %s, env: %s)",
      async (method, agentRuntime, envRuntime, expected) => {
        await templateMethod(method, "codex");
        const result = await create({
          agentRuntime,
          ...(envRuntime
            ? { env: { SHIPWRIGHT_AGENT_RUNTIME: envRuntime } }
            : {}),
        });
        expect(result.ok).toBe(true);
        const [agent] = await created();
        expect(agent?.modelSignIn).toBe(expected);
        const { env } = (await h.envs.getByAgentId(agent?.id as string)) ?? {};
        expect(env?.SHIPWRIGHT_AGENT_RUNTIME).toBe(envRuntime ?? "codex");
      },
    );

    it.each<[string, Partial<CreateAgentFormInput>]>([
      ["a credential field", { anthropicApiKey: API_KEY }],
      ["an env credential", { env: { ANTHROPIC_API_KEY: API_KEY } }],
    ])(
      "leaves a template's method out when the request has %s",
      async (_label, input) => {
        await templateMethod("claude_subscription");
        expect((await create(input)).ok).toBe(true);
        const [agent] = await created();
        expect(agent?.modelSignIn).toBeNull();
        const { rawToken } = await new AgentTokenService(prisma).create(
          agent?.id as string,
          "rt",
          "runtime",
        );
        const res = await h.app.request(`/agents/${agent?.id}/config`, {
          headers: { Authorization: `Bearer ${rawToken}` },
        });
        expect(res.status).toBe(200);
        const { env } = (await res.json()) as { env: Record<string, string> };
        expect(env.ANTHROPIC_API_KEY).toBe(API_KEY);
      },
    );

    it("removes the new agent when its method cannot be saved", async () => {
      expect(await create({ modelSignIn: "claude_api_key" })).toMatchObject({
        ok: false,
        errorCode: "invalid_model_sign_in",
      });
      expect(await created()).toEqual([]);
    });

    describe("under shared federation", () => {
      const createFederated = (input: Partial<CreateAgentFormInput>) =>
        create(input, {
          anthropicFederationEnabled: true,
          modelSignInService: sharedFederation(),
          provisioner: Object.assign(new NoopAgentProvisioner(), {
            canProvision: true,
          }),
        });

      it("creates an in-cluster agent with workload identity", async () => {
        const result = await createFederated({
          runtime: "in-cluster",
          modelSignIn: "workload_identity",
        });
        expect(result.ok).toBe(true);
        const [agent] = await created();
        expect(agent).toMatchObject({
          selfHosted: false,
          modelSignIn: "workload_identity",
          anthropicFederationRuleId: null,
        });
      });

      it.each<[string, Partial<CreateAgentFormInput>]>([
        [
          "an in-cluster agent with a Claude key",
          {
            runtime: "in-cluster",
            modelSignIn: "claude_api_key",
            modelSignInValue: API_KEY,
          },
        ],
        [
          "a self-hosted agent with workload identity",
          { modelSignIn: "workload_identity" },
        ],
      ])("refuses %s", async (_label, input) => {
        expect(await createFederated(input)).toMatchObject({
          ok: false,
          errorCode: "invalid_model_sign_in",
          errorMessage: expect.stringContaining("workload identity"),
        });
        expect(await created()).toEqual([]);
      });
    });

    const postAgent = (body: Record<string, unknown>) =>
      createAdminApp({
        ...services(),
        agentTemplateReconcileService: reconciler(),
        agentTokenService: new AgentTokenService(prisma),
        prisma,
        sessionSecret: SESSION_SECRET,
        adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
      } as unknown as AdminDeps).request("/agents", {
        method: "POST",
        headers: {
          Authorization: "Bearer tok-admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: NAME,
          specialty: "specialist",
          accountId: h.accountId,
          ...body,
        }),
      });

    it("POST /agents seeds a Codex template's method", async () => {
      await templateMethod("codex_api_key", "codex");
      expect((await postAgent({})).status).toBe(200);
      const [agent] = await created();
      expect(agent?.modelSignIn).toBe("codex_api_key");
    });

    it("POST /agents stores a gateway's account secret and approved address", async () => {
      const id = await accountSecret("TEAM_TOKEN");
      const res = await postAgent({
        modelSignIn: "gateway",
        modelSignInSecretId: id,
        modelSignInBaseUrl: GATEWAY_URL,
      });
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain(SHARED);
      const [agent] = await created();
      expect(agent).toMatchObject({
        modelSignIn: "gateway",
        modelSignInSecret: "TEAM_TOKEN",
        modelSignInApprovedUrl: GATEWAY_URL,
      });
      const { env } = (await h.envs.getByAgentId(agent?.id as string)) ?? {};
      expect(env?.ANTHROPIC_BASE_URL).toBe(GATEWAY_URL);
    });

    it("POST /agents answers a wrong value with 400 and no echo", async () => {
      const res = await postAgent({
        modelSignIn: "claude_subscription",
        modelSignInValue: API_KEY,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(API_KEY);
      expect(await created()).toEqual([]);
    });

    it("POST /agents returns the saved method and no longer lists its value", async () => {
      const res = await postAgent({
        modelSignIn: "claude_api_key",
        modelSignInValue: API_KEY,
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(API_KEY);
      const body = JSON.parse(text) as {
        modelSignIn: string | null;
        missingRequiredEnv: string[];
      };
      expect(body.modelSignIn).toBe("claude_api_key");
      expect(body.missingRequiredEnv).toEqual([]);
    });
  });

  describe("templates", () => {
    it("applies a template's method only while the agent holds the last applied one", async () => {
      await templateMethod("claude_subscription");
      const id = await accountSecret("TEAM_KEY");
      await signIn.save(
        h.agentId,
        { method: "claude_api_key", secretId: id },
        OWNER_SCOPE,
      );
      // Chosen on the agent: left alone.
      await reconciler().sync(h.agentId);
      expect((await agents.getById(h.agentId))?.modelSignIn).toBe(
        "claude_api_key",
      );
      await prisma.agent.update({
        where: { id: h.agentId },
        data: { templateApplied: { modelSignIn: "claude_api_key" } },
      });
      await reconciler().sync(h.agentId);
      const agent = await agents.getById(h.agentId);
      expect(agent?.modelSignIn).toBe("claude_subscription");
      // The secret chosen for the old method does not follow it.
      expect(agent?.modelSignInSecret).toBeNull();
    });
  });
});
