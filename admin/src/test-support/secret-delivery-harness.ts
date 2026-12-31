/**
 * admin/src/test-support/secret-delivery-harness.ts
 * Integration-test harness for secret delivery: the runtime API and the admin
 * API mounted as in production, over real services, real auth (session
 * cookies, admin key, DB agent tokens), the real caller-scope resolver and
 * strict AES-256-GCM crypto. All names and values are made up.
 */

import { Hono } from "hono";
import type { PrismaClient } from "../../prisma/client/client.ts";
import { AccountService } from "../accounts.ts";
import { makeSessionCookie } from "../admin-ui.fixtures.ts";
import { AgentCredentialRouteService } from "../agent-credential-routes.ts";
import { AgentEnvService } from "../agent-envs.ts";
import { AgentMcpServerService } from "../agent-mcp-servers.ts";
import { AgentMemberService } from "../agent-members.ts";
import { AgentPluginService } from "../agent-plugins.ts";
import { AgentTokenService } from "../agent-tokens.ts";
import { AgentService } from "../agents.ts";
import { createAdminApp, parseAdminApiKeys } from "../agents-api.ts";
import { createAgentRuntimeApp } from "../api.ts";
import {
  callerScopeDepsFromServices,
  createCallerScopeResolver,
} from "../caller-scope.ts";
import { createExposedSecretKeyLister } from "../config-env.ts";
import type { GoogleServiceAccountTokens } from "../google-service-account-tokens.ts";
import { SecretStoreService } from "../secret-store.ts";
import { makeStrictTokenCrypto, makeTokenCrypto } from "../token-crypto.ts";

export const HARNESS_KEY: string =
  "0000000000000000000000000000000000000000000000000000000000000021";
const SESSION_SECRET = "s".repeat(32);
const OWNER = "owner@gadget.test";
const MEMBER = "member@gadget.test";
export const HARNESS_ADMIN_TOKEN: string = "tok-gadget-admin";

export type HarnessCaller =
  | "admin"
  | "owner"
  | "member"
  | "runtime"
  | "tools"
  | "envKey";

export interface SecretDeliveryHarnessOptions {
  /** Wire the secret store into the services. Defaults to true. */
  wireSecrets?: boolean;
  /** The secret store's key; null closes the store. */
  storeKey?: string | null;
  /** Anthropic federation is on. Defaults to false. */
  anthropicFederationEnabled?: boolean;
  /** Tokens for Google service account routes. Defaults to none allowed. */
  googleTokens?: GoogleServiceAccountTokens;
}

export interface SecretDeliveryHarness {
  app: Hono;
  store: SecretStoreService;
  envs: AgentEnvService;
  accountId: string;
  agentId: string;
  runtimeToken: string;
  /** Another app over the same rows (e.g. with no secret store wired). */
  appWith(options: SecretDeliveryHarnessOptions): Hono;
  request(
    caller: HarnessCaller,
    method: string,
    path: string,
    body?: unknown,
    app?: Hono,
  ): Promise<Response>;
  cleanup(): Promise<void>;
}

export async function createSecretDeliveryHarness(
  prisma: PrismaClient,
): Promise<SecretDeliveryHarness> {
  const crypto = makeTokenCrypto(HARNESS_KEY);
  const accountId = (
    await prisma.account.create({ data: { name: "Gadget Co" } })
  ).id;
  await prisma.accountMember.createMany({
    data: [
      { accountId, email: OWNER, role: "owner" },
      { accountId, email: MEMBER, role: "member" },
    ],
  });
  const agentId = (
    await prisma.agent.create({
      data: { accountId, name: "Gadget Agent", specialty: "specialist" },
    })
  ).id;
  const member = await prisma.accountMember.findUniqueOrThrow({
    where: { email: MEMBER },
  });
  await prisma.agentMember.create({
    data: { agentId, memberId: member.id },
  });
  const tokens = new AgentTokenService(prisma);
  const runtimeToken = (await tokens.create(agentId, "rt", "runtime")).rawToken;
  const toolsToken = (await tokens.create(agentId, "tl", "tools")).rawToken;
  const envs = new AgentEnvService(prisma, crypto);
  const store = new SecretStoreService(
    prisma,
    makeStrictTokenCrypto(HARNESS_KEY),
  );
  const adminApiKeys = parseAdminApiKeys(
    `root:${HARNESS_ADMIN_TOKEN}:*,bot:tok-gadget-envkey:${agentId}`,
  );

  function appWith(options: SecretDeliveryHarnessOptions = {}): Hono {
    const secrets =
      options.wireSecrets === false
        ? undefined
        : new SecretStoreService(
            prisma,
            options.storeKey === null
              ? null
              : makeStrictTokenCrypto(options.storeKey ?? HARNESS_KEY),
          );
    const agentService = new AgentService(prisma);
    const agentMemberService = new AgentMemberService(prisma);
    const callerScopeResolver = createCallerScopeResolver(
      callerScopeDepsFromServices({
        accountService: new AccountService(prisma),
        agentMemberService,
      }),
    );
    const agentPluginService = new AgentPluginService(prisma);
    const secretDeps = secrets
      ? { agentSecretService: secrets, modelSignInSecretStore: secrets }
      : {};
    const { anthropicFederationEnabled } = options;
    const app = new Hono();
    app.route(
      "/agents",
      createAgentRuntimeApp({
        agentEnvService: envs,
        agentService,
        agentPluginService,
        agentCronJobService: { list: async () => [] },
        agentTokenService: tokens,
        sessionSecret: SESSION_SECRET,
        adminApiKeys,
        ...secretDeps,
        anthropicFederationEnabled,
      }),
    );
    app.route(
      "/",
      createAdminApp({
        agentService,
        agentEnvService: envs,
        agentTokenService: tokens,
        agentMemberService,
        callerScopeResolver,
        agentCredentialRouteService: new AgentCredentialRouteService(
          prisma,
          crypto,
          undefined,
          envs,
          undefined,
          undefined,
          secrets,
          options.googleTokens,
        ),
        agentMcpServerService: new AgentMcpServerService(
          prisma,
          crypto,
          undefined,
          undefined,
          secrets,
        ),
        sessionSecret: SESSION_SECRET,
        adminApiKeys,
        anthropicFederationEnabled,
        listExposedSecretKeys: createExposedSecretKeyLister({
          agentService,
          agentEnvService: envs,
          ...secretDeps,
          anthropicFederationEnabled,
        }),
      } as never),
    );
    return app;
  }

  const app = appWith();

  async function headers(
    caller: HarnessCaller,
  ): Promise<Record<string, string>> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (caller === "owner" || caller === "member") {
      const email = caller === "owner" ? OWNER : MEMBER;
      h.Cookie = `admin_session=${await makeSessionCookie(
        SESSION_SECRET,
        `u-${caller}`,
        email,
        false,
      )}`;
      return h;
    }
    const bearer = {
      admin: HARNESS_ADMIN_TOKEN,
      runtime: runtimeToken,
      tools: toolsToken,
      envKey: "tok-gadget-envkey",
    }[caller];
    h.Authorization = `Bearer ${bearer}`;
    return h;
  }

  return {
    app,
    store,
    envs,
    accountId,
    agentId,
    runtimeToken,
    appWith,
    async request(caller, method, path, body, target = app) {
      return target.request(path, {
        method,
        headers: await headers(caller),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    },
    async cleanup() {
      await prisma.agent.deleteMany({ where: { accountId } });
      await prisma.account.deleteMany({ where: { id: accountId } });
    },
  };
}
