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
import { AgentMemberService } from "./agent-members.ts";
import { AgentTemplateReconcileService } from "./agent-template-reconcile.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { parseAdminApiKeys } from "./agents-api.ts";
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

    it("refuses agent tokens, outsiders and a member's account secret", async () => {
      const id = await accountSecret("TEAM_KEY");
      expect((await put("runtime", { method: "host" })).status).toBe(403);
      expect((await put("outsider", { method: "host" })).status).toBe(403);
      const body = { method: "claude_api_key", secretId: id };
      expect((await put("member", body)).status).toBe(403);
      expect((await put("owner", body)).status).toBe(200);
    });
  });

  describe("templates", () => {
    const reconciler = () =>
      new AgentTemplateReconcileService(
        prisma,
        makeTokenCrypto(HARNESS_KEY),
        new SpecialtyTypes(),
      );

    it("applies a template's method only while the agent holds the last applied one", async () => {
      const template = await prisma.agentTemplate.create({
        data: { accountId: h.accountId, specialty: "specialist" },
      });
      await prisma.agentTemplateItem.create({
        data: {
          templateId: template.id,
          kind: "setting",
          key: "modelSignIn",
          payload: { value: "claude_subscription" },
        },
      });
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
