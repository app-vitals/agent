/**
 * admin/src/agent-slack-app.integration.test.ts
 * The agent's Slack app details (agent-slack-app.ts) against a real PostgreSQL
 * DB with strict crypto: saved at provisioning, used by manifest sync and agent
 * deletion, moved off env vars on upgrade, and backfilled from the bot token.
 * No Slack variable is seeded except to build old rows for the upgrade cases.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  BASE_SLACK_CLIENT,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import {
  type DeleteAgentFullyDeps,
  deleteAgentFully,
} from "./agent-deletion.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentRuntimeCredentialService } from "./agent-runtime-credentials.ts";
import {
  AgentSlackAppService,
  backfillSlackAppIds,
  SLACK_APP_ENV_NAMES,
} from "./agent-slack-app.ts";
import { AgentService } from "./agents.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { SlackProvisioningService } from "./slack-provisioning-service.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeSecretTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000052";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const BASE_URL = "https://example.com";
const APP_ID = "A0MADEUP1";
const CLIENT_ID = "1111.2222";
const CLIENT_SECRET = "made-up-client-secret-5c1d";
const SIGNING_SECRET = "made-up-signing-secret-9e2f";
const BOT_TOKEN = "xoxb-made-up-bot";
const XOXP = "xoxe.xoxp-1-made-up";
const OTHER_APP = {
  appId: "A0OTHER99",
  clientId: "3333.4444",
  clientSecret: "made-up-other-client",
  signingSecret: "made-up-other-signing",
};

describeOrSkip("agent Slack app details", () => {
  const prisma: PrismaClient = createAdminPrismaClient(TEST_DB ?? "");
  const crypto = makeSecretTokenCrypto({ key: KEY, env: {} });
  const envs = new AgentEnvService(prisma, crypto);
  const record = new AgentRuntimeCredentialService(prisma, crypto);
  const slackApps = new AgentSlackAppService(prisma, crypto);
  let agentId: string;

  async function createAgent(name: string): Promise<string> {
    const agent = await prisma.agent.create({
      data: { accountId: await defaultAccountId(prisma), name },
    });
    return agent.id;
  }

  /** A row as an older release wrote it: straight into AgentEnv. */
  async function seedOldRow(
    id: string,
    key: string,
    value: string,
    stored = crypto.encrypt(value),
  ): Promise<void> {
    await prisma.agentEnv.create({
      data: { agentId: id, key, value: stored, secret: true },
    });
  }

  const envKeys = async (id: string): Promise<string[]> =>
    (await prisma.agentEnv.findMany({ where: { agentId: id } }))
      .map((r) => r.key)
      .sort();

  beforeEach(async () => {
    await prisma.agent.deleteMany();
    agentId = await createAgent("widget-agent");
  });
  afterEach(async () => {
    await prisma.agent.deleteMany();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  function slackDouble() {
    const calls = {
      updated: [] as string[],
      deleted: [] as string[],
      exchanged: [] as string[][],
    };
    const client = {
      ...BASE_SLACK_CLIENT,
      createAppManifest: async () => ({
        appId: APP_ID,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        signingSecret: SIGNING_SECRET,
        oauthRedirectUrl: "https://slack.example/oauth",
      }),
      updateAppManifest: async (_t: string, appId: string) => {
        calls.updated.push(appId);
      },
      exchangeOAuthCode: async (
        _code: string,
        clientId: string,
        clientSecret: string,
      ) => {
        calls.exchanged.push([clientId, clientSecret]);
        return { botToken: BOT_TOKEN };
      },
      authTest: async () => ({ userId: "U0BOT" }),
      deleteApp: async (_t: string, appId: string) => {
        calls.deleted.push(appId);
      },
    };
    return { client, calls };
  }

  /** A Slack double whose manifest call creates OTHER_APP. */
  function otherAppClient(): ReturnType<typeof slackDouble>["client"] {
    return {
      ...slackDouble().client,
      createAppManifest: async () => ({
        ...OTHER_APP,
        oauthRedirectUrl: "https://slack.example/oauth",
      }),
    };
  }

  function provisioning(client: ReturnType<typeof slackDouble>["client"]) {
    return new SlackProvisioningService({
      slackClient: client,
      agentService: new AgentService(prisma),
      agentCronJobService: {
        reconcileSystemCrons: async () => ({
          created: 0,
          updated: 0,
          deleted: 0,
        }),
      },
      sessionSecret: SESSION_SECRET,
      appBaseUrl: BASE_URL,
      runtimeCredentials: record,
      slackApps,
    });
  }

  async function connect(
    client: ReturnType<typeof slackDouble>["client"],
  ): Promise<void> {
    const service = provisioning(client);
    const started = await service.startConnect(agentId, XOXP, `${BASE_URL}/cb`);
    if (!started.ok) throw new Error(started.error);
    await service.completeConnect(
      started.provisionStateToken,
      "code",
      `${BASE_URL}/cb`,
    );
    await service.saveAppToken(agentId, "xapp-made-up");
  }

  function deletionDeps(
    client: ReturnType<typeof slackDouble>["client"],
  ): DeleteAgentFullyDeps {
    return {
      prisma,
      provisioner: { deprovision: async () => {} },
      serviceIntegrations: [],
      chatService: {
        listTokensForAgent: async () => [],
        revokeToken: async () => {},
        deleteThreadsForAgent: async () => 0,
      },
      slack: client,
      decrypt: crypto.decrypt,
    } as unknown as DeleteAgentFullyDeps;
  }

  /** The agent's Overview page, as an admin sees it. */
  async function overviewPage(): Promise<string> {
    const app = createAdminUIApp(
      makeMockDeps({
        agentService: new AgentService(prisma),
        agentEnvService: envs,
        agentRuntimeCredentialService: record,
        agentSlackAppService: slackApps,
      }),
    );
    const res = await app.request(`/admin/agents/${agentId}`, {
      headers: { Cookie: `admin_session=${await makeSessionCookie()}` },
    });
    expect(res.status).toBe(200);
    return res.text();
  }

  async function post(
    client: ReturnType<typeof slackDouble>["client"],
    path: string,
    fields: Record<string, string>,
    session?: string,
  ): Promise<Response> {
    const app = createAdminUIApp(
      makeMockDeps({
        agentService: new AgentService(prisma),
        agentEnvService: envs,
        agentRuntimeCredentialService: record,
        agentSlackAppService: slackApps,
        slackClient: client,
      }),
    );
    return app.request(path, {
      method: "POST",
      body: new URLSearchParams(fields).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: `admin_session=${session ?? (await makeSessionCookie())}`,
      },
      redirect: "manual",
    });
  }

  // ── provisioning, sync, deletion ─────────────────────────────────────────

  it("connect saves the details, writing no Slack variable and storing no plain secret", async () => {
    const { client } = slackDouble();
    await connect(client);

    expect(await slackApps.read(agentId)).toEqual({
      appId: APP_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      signingSecret: SIGNING_SECRET,
    });
    const row = await prisma.agentSlackApp.findUniqueOrThrow({
      where: { agentId },
    });
    expect(JSON.stringify(row)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(row)).not.toContain(SIGNING_SECRET);
    expect(await envKeys(agentId)).toEqual([]);
    expect(await slackApps.view(agentId)).toEqual({
      appId: APP_ID,
      clientId: CLIENT_ID,
      hasClientSecret: true,
      hasSigningSecret: true,
    });
  });

  it("gives the runtime the signing secret and never the client secret", async () => {
    await connect(slackDouble().client);
    const resolved = await record.resolve(agentId);
    expect(resolved.SLACK_SIGNING_SECRET).toBe(SIGNING_SECRET);
    expect(resolved.SLACK_BOT_TOKEN).toBe(BOT_TOKEN);
    expect(JSON.stringify(resolved)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(await record.list(agentId))).not.toContain("SIGNING");
  });

  it("still gives the runtime the bot token when the signing secret cannot be decrypted", async () => {
    await connect(slackDouble().client);
    await prisma.agentSlackApp.update({
      where: { agentId },
      data: { signingSecretEncrypted: "not-ciphertext" },
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const resolved = await record.resolve(agentId);
      expect(resolved.SLACK_BOT_TOKEN).toBe(BOT_TOKEN);
      expect(resolved).not.toHaveProperty("SLACK_SIGNING_SECRET");
    } finally {
      errors.mockRestore();
    }
  });

  it("syncs the manifest and starts a reinstall for a newly connected agent", async () => {
    const { client, calls } = slackDouble();
    await connect(client);
    const res = await post(client, `/admin/agents/${agentId}/sync-manifest`, {
      xoxpToken: XOXP,
    });
    expect(calls.updated).toEqual([APP_ID]);
    expect(res.headers.get("location")).toStartWith(
      "https://slack.com/oauth/v2/authorize?",
    );
    expect(res.headers.get("location")).toContain(`client_id=${CLIENT_ID}`);
  });

  it("deletes the Slack app of a newly connected agent", async () => {
    const { client, calls } = slackDouble();
    await connect(client);
    const result = await deleteAgentFully(agentId, deletionDeps(client), {
      xoxpToken: XOXP,
    });
    expect(calls.deleted).toEqual([APP_ID]);
    expect(result.completed).toContain("slack-app");
    expect(result.agentDeleted).toBe(true);
    expect(await prisma.agentSlackApp.count()).toBe(0);
  });

  it("saves the details of a first connect that is never completed", async () => {
    const started = await provisioning(slackDouble().client).startConnect(
      agentId,
      XOXP,
      `${BASE_URL}/cb`,
    );
    expect(started.ok).toBe(true);
    expect(await slackApps.read(agentId)).toEqual({
      appId: APP_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      signingSecret: SIGNING_SECRET,
    });
  });

  it("saves the details when connect is started from the admin UI", async () => {
    const res = await post(
      slackDouble().client,
      `/admin/agents/${agentId}/connect-slack`,
      { xoxpToken: XOXP },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toStartWith("https://slack.example/");
    expect(await slackApps.read(agentId)).toEqual({
      appId: APP_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      signingSecret: SIGNING_SECRET,
    });
  });

  it("keeps the installed app's details when a second connect is abandoned", async () => {
    await connect(slackDouble().client);
    await provisioning(otherAppClient()).startConnect(
      agentId,
      XOXP,
      `${BASE_URL}/cb`,
    );
    expect((await slackApps.read(agentId)).appId).toBe(APP_ID);
  });

  it("replaces the details when a second connect to another app completes", async () => {
    await connect(slackDouble().client);
    await connect(otherAppClient());
    expect(await slackApps.read(agentId)).toEqual(OTHER_APP);
  });

  it("lets an agent with no stored app id have it entered, then syncs", async () => {
    const { client, calls } = slackDouble();
    await record.set(agentId, { SLACK_BOT_TOKEN: BOT_TOKEN });
    expect(await overviewPage()).toContain(
      `action="/admin/agents/${agentId}/slack-app"`,
    );
    const saved = await post(client, `/admin/agents/${agentId}/slack-app`, {
      appId: APP_ID,
    });
    expect(saved.headers.get("location")).toContain("success=slack_app_saved");
    const res = await post(client, `/admin/agents/${agentId}/sync-manifest`, {
      xoxpToken: XOXP,
    });
    expect(calls.updated).toEqual([APP_ID]);
    expect(res.headers.get("location")).toContain("success=manifest_synced");
  });

  it("keeps the other details when the form changes only the app id", async () => {
    await slackApps.save(agentId, {
      appId: APP_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      signingSecret: SIGNING_SECRET,
    });
    // A browser submits every input, the untouched ones as empty strings.
    const res = await post(
      slackDouble().client,
      `/admin/agents/${agentId}/slack-app`,
      {
        appId: OTHER_APP.appId,
        clientId: "",
        clientSecret: "",
        signingSecret: "",
      },
    );
    expect(res.headers.get("location")).toContain("success=slack_app_saved");
    expect(await slackApps.read(agentId)).toEqual({
      appId: OTHER_APP.appId,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      signingSecret: SIGNING_SECRET,
    });
  });

  it("refuses the details from a signed-in user who cannot manage the agent", async () => {
    const res = await post(
      slackDouble().client,
      `/admin/agents/${agentId}/slack-app`,
      { appId: APP_ID, clientSecret: CLIENT_SECRET },
      await makeSessionCookie(
        SESSION_SECRET,
        "outsider-sub",
        "outsider@example.com",
        false,
      ),
    );
    expect(res.status).toBe(403);
    expect(await prisma.agentSlackApp.count()).toBe(0);
  });

  it("rejects a malformed app id and stores nothing", async () => {
    const res = await post(
      slackDouble().client,
      `/admin/agents/${agentId}/slack-app`,
      { appId: "not an id", clientSecret: CLIENT_SECRET },
    );
    expect(res.headers.get("location")).toContain("error=");
    expect(res.headers.get("location")).not.toContain(CLIENT_SECRET);
    expect(await prisma.agentSlackApp.count()).toBe(0);
  });

  // ── env writes and reads ─────────────────────────────────────────────────

  const ALL = {
    SLACK_APP_ID: APP_ID,
    SLACK_CLIENT_ID: CLIENT_ID,
    SLACK_CLIENT_SECRET: CLIENT_SECRET,
    SLACK_SIGNING_SECRET: SIGNING_SECRET,
  };

  async function expectNotListed(): Promise<void> {
    const reads = JSON.stringify([
      await envs.getByAgentId(agentId),
      await envs.getConfigBundle(agentId),
      await envs.listAll(),
    ]);
    for (const name of SLACK_APP_ENV_NAMES) expect(reads).not.toContain(name);
    expect(reads).not.toContain(CLIENT_SECRET);
    expect(reads).not.toContain(SIGNING_SECRET);
  }

  it("redirects patch and bulk replace of the four names into the details", async () => {
    await envs.patch(agentId, { ...ALL, WIDGET: "1" });
    expect(await envKeys(agentId)).toEqual(["WIDGET"]);
    expect((await slackApps.read(agentId)).clientSecret).toBe(CLIENT_SECRET);
    await expectNotListed();

    // A replace that omits them keeps them: they are not variables.
    await envs.upsert(agentId, { OTHER: "2" });
    expect((await slackApps.read(agentId)).appId).toBe(APP_ID);

    await envs.upsert(agentId, { SLACK_APP_ID: "A0NEWER22" });
    expect((await slackApps.read(agentId)).appId).toBe("A0NEWER22");
    expect(await envKeys(agentId)).toEqual([]);
  });

  it("keeps a detail on an env delete; an empty service write clears it", async () => {
    await envs.patch(agentId, ALL);
    await envs.deleteKey(agentId, "SLACK_CLIENT_SECRET");
    await envs.patch(agentId, { SLACK_CLIENT_ID: "" });
    expect(await slackApps.read(agentId)).toEqual({
      appId: APP_ID,
      clientSecret: CLIENT_SECRET,
      signingSecret: SIGNING_SECRET,
    });
  });

  // ── upgrade from old rows ────────────────────────────────────────────────

  async function seedAllOld(id: string): Promise<void> {
    for (const [k, v] of Object.entries(ALL)) await seedOldRow(id, k, v);
  }

  it("hides old rows from env reads and serves them before they are moved", async () => {
    await seedAllOld(agentId);
    await expectNotListed();
    expect((await slackApps.read(agentId)).clientSecret).toBe(CLIENT_SECRET);
    expect((await record.resolve(agentId)).SLACK_SIGNING_SECRET).toBe(
      SIGNING_SECRET,
    );
    await envs.upsert(agentId, { OTHER: "2" });
    expect(await envKeys(agentId)).toEqual(
      [...SLACK_APP_ENV_NAMES, "OTHER"].sort(),
    );
  });

  it("moves old rows without loss, removes them, and is safe to repeat", async () => {
    await seedAllOld(agentId);
    await seedOldRow(agentId, "WIDGET", "1");

    expect(await slackApps.moveFromEnv()).toEqual({ moved: 4, failed: 0 });
    expect(await envKeys(agentId)).toEqual(["WIDGET"]);
    expect(await slackApps.read(agentId)).toEqual({
      appId: APP_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      signingSecret: SIGNING_SECRET,
    });
    expect(await slackApps.moveFromEnv()).toEqual({ moved: 0, failed: 0 });
  });

  it("deletes the Slack app of a moved agent", async () => {
    await seedAllOld(agentId);
    await slackApps.moveFromEnv();
    const { client, calls } = slackDouble();
    await deleteAgentFully(agentId, deletionDeps(client), { xoxpToken: XOXP });
    expect(calls.deleted).toEqual([APP_ID]);
  });

  it("leaves an unreadable row in place, logs no value, and moves the rest", async () => {
    await seedOldRow(agentId, "SLACK_APP_ID", APP_ID);
    await seedOldRow(agentId, "SLACK_CLIENT_SECRET", "", "plain-old-value");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await slackApps.moveFromEnv()).toEqual({ moved: 1, failed: 1 });
      expect(JSON.stringify(errors.mock.calls)).not.toContain(
        "plain-old-value",
      );
    } finally {
      errors.mockRestore();
    }
    expect(await envKeys(agentId)).toEqual(["SLACK_CLIENT_SECRET"]);
  });

  // ── app id backfill ──────────────────────────────────────────────────────

  function lookup(appIds: Record<string, string>) {
    const asked: string[] = [];
    return {
      asked,
      client: {
        getBotAppId: async (token: string) => {
          asked.push(token);
          const appId = appIds[token];
          if (!appId) throw new Error("Slack bots.info failed: bot_not_found");
          return appId;
        },
      },
    };
  }

  it("backfills the app id from the bot token, and reports a failed lookup without throwing", async () => {
    await record.set(agentId, { SLACK_BOT_TOKEN: "xoxb-good" });
    const broken = await createAgent("broken-agent");
    await record.set(broken, { SLACK_BOT_TOKEN: "xoxb-bad" });
    const known = await createAgent("known-agent");
    await record.set(known, { SLACK_BOT_TOKEN: "xoxb-known" });
    await slackApps.save(known, { appId: "A0KNOWN11" });
    await createAgent("no-slack-agent");

    const slack = lookup({ "xoxb-good": APP_ID });
    const errors: string[] = [];
    const reported: unknown[] = [];
    const result = await backfillSlackAppIds({
      prisma,
      slackApps,
      runtimeCredentials: record,
      agentEnvs: envs,
      slack: slack.client,
      logger: { log: () => {}, error: (m: string) => errors.push(m) },
      reporter: { captureException: (e: unknown) => reported.push(e) },
    });

    expect(result).toEqual({ stored: 1, failed: 1 });
    expect((await slackApps.read(agentId)).appId).toBe(APP_ID);
    expect((await slackApps.read(broken)).appId).toBeUndefined();
    expect(slack.asked.sort()).toEqual(["xoxb-bad", "xoxb-good"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(broken);
    expect(errors[0]).toContain("bot_not_found");
    expect(errors[0]).not.toContain("xoxb-bad");
    expect(reported).toHaveLength(1);
  });

  it("backfills an agent whose only bot token is an old env row", async () => {
    await seedOldRow(agentId, "SLACK_BOT_TOKEN", "xoxb-old");
    const result = await backfillSlackAppIds({
      prisma,
      slackApps,
      runtimeCredentials: record,
      agentEnvs: envs,
      slack: lookup({ "xoxb-old": APP_ID }).client,
      logger: { log: () => {}, error: () => {} },
    });
    expect(result).toEqual({ stored: 1, failed: 0 });
    expect((await slackApps.read(agentId)).appId).toBe(APP_ID);
  });

  it("does not throw when the candidates cannot be read", async () => {
    const errors: string[] = [];
    const result = await backfillSlackAppIds({
      prisma: {
        agentEnv: { findMany: async () => [] },
        agentRuntimeCredential: {
          findMany: async () => {
            throw new Error("db down");
          },
        },
      } as unknown as PrismaClient,
      slackApps,
      runtimeCredentials: record,
      agentEnvs: envs,
      slack: lookup({}).client,
      logger: { log: () => {}, error: (m: string) => errors.push(m) },
    });
    expect(result).toEqual({ stored: 0, failed: 0 });
    expect(errors[0]).toContain("db down");
  });
});
