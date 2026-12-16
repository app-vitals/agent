/**
 * runtime/runtime-credentials.integration.test.ts
 * Runtime resolution of the Slack tokens against the real admin API and a real
 * PostgreSQL DB: the admin app (real AgentRuntimeCredentialService and
 * AgentEnvService, real AES-256-GCM crypto, a real runtime-kind token) serves
 * `runtime-credentials/resolved`, the runtime's RuntimeCredentialSource fetches
 * it, the result is laid over the env bundle as syncConfig() does, and Slack
 * startup (startSlackIfPossible with fake Bolt/WebClient) runs from that env.
 * Covers a migrated agent (record only), an unmigrated agent (bundle only) and
 * a reinstall after migration (record wins over a stale bundle).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { WebClient } from "@slack/web-api";
import { AgentEnvService } from "../admin/src/agent-envs.ts";
import { AgentRuntimeCredentialService } from "../admin/src/agent-runtime-credentials.ts";
import { AgentTokenService } from "../admin/src/agent-tokens.ts";
import { AgentService } from "../admin/src/agents.ts";
import { createAdminApp, parseAdminApiKeys } from "../admin/src/agents-api.ts";
import { createAdminPrismaClient } from "../admin/src/prisma-client.ts";
import { defaultAccountId } from "../admin/src/test-support/fixture-account.ts";
import { makeTokenCrypto } from "../admin/src/token-crypto.ts";
import {
  RuntimeCredentialSource,
  withRuntimeCredentials,
} from "./runtime-credentials.ts";
import { hasSlackCredentials } from "./slack.ts";
import {
  createSlackStartGuard,
  startSlackIfPossible,
} from "./slack-startup.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const API_URL = "http://admin.example.test";

describeOrSkip("runtime resolution of the Slack tokens", () => {
  const prisma = TEST_DB ? createAdminPrismaClient(TEST_DB) : (null as never);
  const crypto = makeTokenCrypto(KEY);
  const envs = new AgentEnvService(prisma, crypto);
  const record = new AgentRuntimeCredentialService(prisma, crypto);
  let agentId: string;
  let runtimeKey: string;
  let app: ReturnType<typeof createAdminApp>;

  beforeEach(async () => {
    const tokens = new AgentTokenService(prisma);
    agentId = (
      await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          name: "Sprocket Runtime",
        },
      })
    ).id;
    runtimeKey = (await tokens.create(agentId, "rt", "runtime")).rawToken;
    app = createAdminApp({
      agentService: new AgentService(prisma),
      agentTokenService: tokens,
      agentRuntimeCredentialService: record,
      sessionSecret: "test-admin-session-secret-32-bytes!",
      adminApiKeys: parseAdminApiKeys("admin:unused-admin-key:*"),
      agentMemberService: {
        exists: async () => false,
        listByEmail: async () => [],
      },
    } as never);
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: agentId } });
  });

  /** One syncConfig()-style tick: bundle + record -> env -> Slack start. */
  async function syncAndStart() {
    const src = new RuntimeCredentialSource({
      apiUrl: API_URL,
      agentId,
      apiKey: runtimeKey,
      fetch: ((url: string, init?: RequestInit) =>
        app.request(url.slice(API_URL.length), init)) as typeof fetch,
      log: () => {},
    });
    const bundle = await envs.getConfigBundle(agentId);
    const env = withRuntimeCredentials(bundle?.env ?? {}, await src.refresh());
    let started: { botToken: string; appToken: string } | undefined;
    let appStarted = false;
    const ok = await startSlackIfPossible({
      buildSlackConfig: () => ({
        botToken: env.SLACK_BOT_TOKEN ?? "",
        appToken: env.SLACK_APP_TOKEN ?? "",
        signingSecret: "",
      }),
      hasSlackCredentials,
      isAppStarted: () => appStarted,
      createSlackApp: () => ({
        start: async () => {
          started = {
            botToken: env.SLACK_BOT_TOKEN ?? "",
            appToken: env.SLACK_APP_TOKEN ?? "",
          };
        },
      }),
      setApp: () => {
        appStarted = true;
      },
      createSlackClient: () => ({}) as WebClient,
      setSlackClient: () => {},
      markSlackConnected: () => {},
      sendBackOnlineDm: async () => {},
      guard: createSlackStartGuard(),
    });
    return { ok, started, env };
  }

  it("a migrated agent (record only) starts Slack from the record", async () => {
    await record.set(agentId, {
      SLACK_BOT_TOKEN: "xoxb-record-sprocket",
      SLACK_APP_TOKEN: "xapp-record-sprocket",
    });
    const { ok, started } = await syncAndStart();
    expect(ok).toBe(true);
    expect(started).toEqual({
      botToken: "xoxb-record-sprocket",
      appToken: "xapp-record-sprocket",
    });
  });

  it("an unmigrated agent (bundle only) starts Slack from the bundle", async () => {
    await envs.patch(agentId, {
      SLACK_BOT_TOKEN: "xoxb-bundle-sprocket",
      SLACK_APP_TOKEN: "xapp-bundle-sprocket",
    });
    const { ok, started } = await syncAndStart();
    expect(ok).toBe(true);
    expect(started).toEqual({
      botToken: "xoxb-bundle-sprocket",
      appToken: "xapp-bundle-sprocket",
    });
  });

  it("the record wins over a stale bundle value, per name", async () => {
    await envs.patch(agentId, {
      SLACK_BOT_TOKEN: "xoxb-stale-sprocket",
      SLACK_APP_TOKEN: "xapp-bundle-sprocket",
    });
    await record.set(agentId, { SLACK_BOT_TOKEN: "xoxb-fresh-sprocket" });
    const { started } = await syncAndStart();
    expect(started).toEqual({
      botToken: "xoxb-fresh-sprocket",
      appToken: "xapp-bundle-sprocket",
    });
  });

  it("neither store has the tokens: Slack is not started", async () => {
    const { ok, started } = await syncAndStart();
    expect(ok).toBe(false);
    expect(started).toBeUndefined();
  });
});
