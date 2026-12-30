/**
 * SWI-17.2: the signed Slack provision-state cookie carries non-secret
 * deferred GitHub inputs (githubOrg, ghAppPublic, resumeGithub) alongside
 * ghConnectError, and completeConnect() hands them back. Older cookies without
 * the fields must keep verifying.
 */
import { describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import {
  isSlackReinstall,
  SlackProvisioningService,
} from "./slack-provisioning-service.ts";

const SECRET = "test-admin-session-secret-32-bytes!";
const AGENT_ID = "agent-1";
const CALLBACK =
  "https://example.com/admin/agents/agent-1/connect-slack/callback";

function makeService(
  record: {
    set: (a: string, v: Record<string, string>) => Promise<unknown[]>;
  } | null = {
    set: async () => [],
  },
  patches: Array<Record<string, string>> = [],
  reconciles: string[] = [],
) {
  return new SlackProvisioningService({
    slackClient: {
      createAppManifest: async () => ({
        appId: "A1",
        oauthRedirectUrl: "https://slack.com/oauth/v2/authorize?x=1",
        clientId: "cid",
        clientSecret: "csecret",
        signingSecret: "ssecret",
      }),
      updateAppManifest: async () => {},
      exchangeOAuthCode: async () => ({ botToken: "xoxb-bot" }),
      authTest: async () => ({ userId: "U1" }),
    },
    agentService: {
      getDetail: async () => ({ id: AGENT_ID, name: "a", accountId: null }),
      updateFields: async () => ({}),
    },
    agentEnvService: {
      patch: async (_id: string, v: Record<string, string>) => {
        patches.push(v);
      },
      getConfigBundle: async () => null,
    },
    runtimeCredentials: record
      ? { ...record, names: async () => [] }
      : undefined,
    agentCronJobService: {
      reconcileSystemCrons: async (id: string) => {
        reconciles.push(id);
        return {};
      },
    },
    sessionSecret: SECRET,
    appBaseUrl: "https://example.com",
    secretEnvVars: new Set(),
  } as unknown as ConstructorParameters<typeof SlackProvisioningService>[0]);
}

function decode(token: string): Record<string, unknown> {
  return JSON.parse(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf-8"),
  );
}

describe("SlackProvisioningService deferred GitHub state", () => {
  it("startConnect folds deferred non-secret GitHub inputs into the signed state", async () => {
    const r = await makeService().startConnect(
      AGENT_ID,
      "xoxe.xoxp-secret-token",
      CALLBACK,
      undefined,
      { githubOrg: "my-org", ghAppPublic: true, resumeGithub: true },
    );
    if (!r.ok) throw new Error("expected ok");
    const payload = decode(r.provisionStateToken);
    expect(payload.githubOrg).toBe("my-org");
    expect(payload.ghAppPublic).toBe(true);
    expect(payload.resumeGithub).toBe(true);
    expect(JSON.stringify(payload)).not.toContain("xoxe.xoxp");
  });

  it("startConnect without deferred inputs omits the fields", async () => {
    const r = await makeService().startConnect(
      AGENT_ID,
      "xoxe.xoxp-t",
      CALLBACK,
    );
    if (!r.ok) throw new Error("expected ok");
    const payload = decode(r.provisionStateToken);
    expect("githubOrg" in payload).toBe(false);
    expect("ghAppPublic" in payload).toBe(false);
    expect("resumeGithub" in payload).toBe(false);
  });

  it("completeConnect returns the deferred inputs and ghConnectError", async () => {
    const svc = makeService();
    const r = await svc.startConnect(
      AGENT_ID,
      "xoxe.xoxp-t",
      CALLBACK,
      "pat failed",
      { githubOrg: "my-org", ghAppPublic: false, resumeGithub: true },
    );
    if (!r.ok) throw new Error("expected ok");
    const out = await svc.completeConnect(
      r.provisionStateToken,
      "code",
      CALLBACK,
    );
    if (out.outcome !== "needs_app_token") throw new Error(out.outcome);
    expect(out.ghConnectError).toBe("pat failed");
    expect(out.githubOrg).toBe("my-org");
    expect(out.ghAppPublic).toBe(false);
    expect(out.resumeGithub).toBe(true);
  });

  it("an older cookie without the new fields still verifies", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await sign(
      {
        agentId: AGENT_ID,
        clientId: "c",
        clientSecret: "s",
        signingSecret: "g",
        appId: "A",
        iat: now,
        exp: now + 300,
      },
      SECRET,
      "HS256",
    );
    const out = await makeService().completeConnect(token, "code", CALLBACK);
    if (out.outcome !== "needs_app_token") throw new Error(out.outcome);
    expect(out.githubOrg).toBeUndefined();
    expect(out.ghAppPublic).toBeUndefined();
    expect(out.resumeGithub).toBeUndefined();
  });
});

describe("SlackProvisioningService token storage", () => {
  it("writes the bot token to the runtime record only, never the env bundle", async () => {
    const writes: Array<Record<string, string>> = [];
    const patches: Array<Record<string, string>> = [];
    const svc = makeService(
      {
        set: async (_a, v) => {
          writes.push(v);
          return [];
        },
      },
      patches,
    );
    const r = await svc.startConnect(
      AGENT_ID,
      "xoxe.xoxp-secret-token",
      CALLBACK,
      undefined,
    );
    if (!r.ok) throw new Error("expected ok");
    await svc.completeConnect(r.provisionStateToken, "code", CALLBACK);
    expect(writes).toEqual([{ SLACK_BOT_TOKEN: "xoxb-bot" }]);
    expect(patches).toEqual([]);
  });

  it("writes the app token to the runtime record only", async () => {
    const writes: Array<Record<string, string>> = [];
    const patches: Array<Record<string, string>> = [];
    const svc = makeService(
      {
        set: async (_a, v) => {
          writes.push(v);
          return [];
        },
      },
      patches,
    );
    const r = await svc.saveAppToken(AGENT_ID, "xapp-1-token");
    expect(r.ok).toBe(true);
    expect(writes).toEqual([{ SLACK_APP_TOKEN: "xapp-1-token" }]);
    expect(patches).toEqual([]);
  });
});

describe("SlackProvisioningService without a runtime credential record", () => {
  it("completeConnect rejects and stores the bot token nowhere", async () => {
    const patches: Array<Record<string, string>> = [];
    const svc = makeService(null, patches);
    const r = await svc.startConnect(AGENT_ID, "xoxe.xoxp-t", CALLBACK);
    if (!r.ok) throw new Error("expected ok");
    await expect(
      svc.completeConnect(r.provisionStateToken, "code", CALLBACK),
    ).rejects.toThrow("the runtime credential record is not configured");
    expect(patches).toEqual([]);
  });

  it("saveAppToken fails and stores the app token nowhere", async () => {
    const patches: Array<Record<string, string>> = [];
    const reconciles: string[] = [];
    const svc = makeService(null, patches, reconciles);
    const r = await svc.saveAppToken(AGENT_ID, "xapp-1-token");
    if (r.ok) throw new Error("expected a failure");
    expect(r.error).toContain(
      "the runtime credential record is not configured",
    );
    expect(patches).toEqual([]);
    expect(reconciles).toEqual([]);
  });
});

describe("isSlackReinstall", () => {
  it("is false unless the record has both tokens", () => {
    expect(isSlackReinstall([])).toBe(false);
    expect(isSlackReinstall(["SLACK_BOT_TOKEN"])).toBe(false);
    expect(isSlackReinstall(["SLACK_APP_TOKEN"])).toBe(false);
  });

  it("is true when the record has both tokens", () => {
    expect(isSlackReinstall(["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"])).toBe(true);
  });
});
