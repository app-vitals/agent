/**
 * agent/src/runtime/cutover-validate.integration.test.ts
 * Integration tests for cutover-validate using in-memory doubles.
 * No database or network required — runs unconditionally.
 */

import { describe, expect, it } from "bun:test";
import type {
  AgentConfigResponse,
  AgentCronJob,
} from "@app-vitals/agent-admin";
import {
  type CutoverConfigClient,
  validateCutover,
} from "./cutover-validate.ts";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const AGENT_ID = "agent-cutover-test";

function makeCron(id: string): AgentCronJob {
  return {
    id,
    agentId: AGENT_ID,
    source: "custom",
    schedule: "0 9 * * *",
    prompt: "/shipwright:dev-task",
    channel: "C123456",
    user: null,
    silent: false,
    enabled: true,
    preCheck: null,
    name: "dev-task",
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    system: false,
    parentCronId: null,
    lockdownDisabledAt: null,
    runRequestedAt: null,
    runRequestedBy: null,
  };
}

function makeConfig(
  env: Record<string, string>,
  apps: AgentConfigResponse["apps"] = [],
): AgentConfigResponse {
  return {
    specialty: "coding",
    env,
    apps,
    allowedTools: [],
    plugins: [],
    repos: [],
    reviewAuthorAllowlist: [],
    patchAuthorAllowlist: [],
    restrictSlackToMembers: false,
    memberEmails: [],
    autoPostReviews: true,
    allowSelfReview: false,
    minConfidence: 75,
    maxFindings: 5,
    cleanupMergedWorktrees: true,
    cleanupAfterDays: 14,
  };
}

// ─── Recorded double ──────────────────────────────────────────────────────────

class RecordedAgentConfigClient implements CutoverConfigClient {
  constructor(
    private readonly config: AgentConfigResponse,
    private readonly crons: AgentCronJob[],
  ) {}

  async getConfig(_agentId: string): Promise<AgentConfigResponse> {
    return this.config;
  }

  async getCrons(_agentId: string): Promise<AgentCronJob[]> {
    return this.crons;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeApp(
  over: Partial<NonNullable<AgentConfigResponse["apps"]>[number]> = {},
): NonNullable<AgentConfigResponse["apps"]>[number] {
  return {
    id: "row-1",
    appId: "12345",
    slug: null,
    clientId: null,
    installationId: "67890",
    priority: 1,
    privateKey:
      "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----",
    clientSecret: null,
    ...over,
  };
}

function makeAppAuthEnv(): Record<string, string> {
  return { SLACK_BOT_TOKEN: "xoxb-test-token" };
}

function makePatEnv(): Record<string, string> {
  return {
    SLACK_BOT_TOKEN: "xoxb-test-token",
    GH_TOKEN: "ghp_faketoken123",
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("validateCutover", () => {
  it("returns all passing when SLACK_BOT_TOKEN + GitHub App creds + crons present", async () => {
    const client = new RecordedAgentConfigClient(
      makeConfig(makeAppAuthEnv(), [makeApp()]),
      [makeCron("cron-1")],
    );
    const results = await validateCutover(client, AGENT_ID);
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it("returns all passing when SLACK_BOT_TOKEN + GH_TOKEN (PAT) + crons present", async () => {
    const client = new RecordedAgentConfigClient(makeConfig(makePatEnv()), [
      makeCron("cron-1"),
    ]);
    const results = await validateCutover(client, AGENT_ID);
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it("counts a GH_TOKEN in the runtime credential record as PAT auth", async () => {
    const { GH_TOKEN: _g, ...env } = makePatEnv();
    const client = new RecordedAgentConfigClient(makeConfig(env), [
      makeCron("cron-1"),
    ]);
    const without = await validateCutover(client, AGENT_ID);
    expect(without.find((r) => r.name === "github_auth")?.passed).toBe(false);
    const withRecord = await validateCutover(client, AGENT_ID, {
      runtimeCredentialNames: ["GH_TOKEN"],
    });
    expect(withRecord.find((r) => r.name === "github_auth")?.passed).toBe(true);
  });

  it("does NOT fail when SLACK_BOT_TOKEN is missing — a chat-only agent is a supported configuration", async () => {
    const { SLACK_BOT_TOKEN: _s, ...env } = makeAppAuthEnv();
    const client = new RecordedAgentConfigClient(makeConfig(env, [makeApp()]), [
      makeCron("cron-1"),
    ]);
    const results = await validateCutover(client, AGENT_ID);
    const slackCheck = results.find((r) => r.name === "SLACK_BOT_TOKEN");
    expect(slackCheck).toBeDefined();
    expect(slackCheck?.passed).toBe(true);
    expect(slackCheck?.message).toContain("chat-only");
    // The whole run still passes — nothing else depended on Slack.
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it("reports SLACK_BOT_TOKEN as present when it is set", async () => {
    const client = new RecordedAgentConfigClient(
      makeConfig(makeAppAuthEnv(), [makeApp()]),
      [makeCron("cron-1")],
    );
    const results = await validateCutover(client, AGENT_ID);
    const slackCheck = results.find((r) => r.name === "SLACK_BOT_TOKEN");
    expect(slackCheck?.passed).toBe(true);
    expect(slackCheck?.message).toBe("SLACK_BOT_TOKEN is present");
  });

  it("names no failing check when only SLACK_BOT_TOKEN is missing", async () => {
    const { SLACK_BOT_TOKEN: _s, ...env } = makeAppAuthEnv();
    const client = new RecordedAgentConfigClient(makeConfig(env, [makeApp()]), [
      makeCron("cron-1"),
    ]);
    const results = await validateCutover(client, AGENT_ID);
    expect(results.filter((r) => !r.passed)).toEqual([]);
  });

  it("fails when GitHub auth credentials are missing", async () => {
    const client = new RecordedAgentConfigClient(
      makeConfig({ SLACK_BOT_TOKEN: "xoxb-token" }),
      [makeCron("cron-1")],
    );
    const results = await validateCutover(client, AGENT_ID);
    const githubCheck = results.find((r) => r.name === "github_auth");
    expect(githubCheck).toBeDefined();
    expect(githubCheck?.passed).toBe(false);
  });

  it("fails when no crons are present", async () => {
    const client = new RecordedAgentConfigClient(
      makeConfig(makeAppAuthEnv(), [makeApp()]),
      [],
    );
    const results = await validateCutover(client, AGENT_ID);
    const cronCheck = results.find((r) => r.name === "crons");
    expect(cronCheck).toBeDefined();
    expect(cronCheck?.passed).toBe(false);
  });

  it("reports all failing checks when multiple checks fail", async () => {
    const client = new RecordedAgentConfigClient(makeConfig({}), []);
    const results = await validateCutover(client, AGENT_ID);
    const failed = results.filter((r) => !r.passed);
    expect(failed.length).toBeGreaterThanOrEqual(2);
    const names = failed.map((r) => r.name);
    expect(names).toContain("github_auth");
    expect(names).toContain("crons");
    // Slack is informational — an empty env does not fail it.
    expect(names).not.toContain("SLACK_BOT_TOKEN");
  });

  it("passes with an App id + key and no installation pin (the pin is optional)", async () => {
    const client = new RecordedAgentConfigClient(
      makeConfig(makeAppAuthEnv(), [makeApp({ installationId: null })]),
      [makeCron("cron-1")],
    );
    const results = await validateCutover(client, AGENT_ID);
    const githubCheck = results.find((r) => r.name === "github_auth");
    expect(githubCheck?.passed).toBe(true);
  });

  it("fails when the App private key is missing (partial App creds)", async () => {
    const client = new RecordedAgentConfigClient(
      makeConfig(makeAppAuthEnv(), [makeApp({ privateKey: "" })]),
      [makeCron("cron-1")],
    );
    const results = await validateCutover(client, AGENT_ID);
    const githubCheck = results.find((r) => r.name === "github_auth");
    expect(githubCheck?.passed).toBe(false);
    expect(githubCheck?.message).toContain("GitHub App (id + private key)");
  });

  it("fails when only disabled crons are present", async () => {
    const disabledCron: AgentCronJob = {
      ...makeCron("cron-disabled"),
      enabled: false,
    };
    const client = new RecordedAgentConfigClient(
      makeConfig(makeAppAuthEnv(), [makeApp()]),
      [disabledCron],
    );
    const results = await validateCutover(client, AGENT_ID);
    const cronCheck = results.find((r) => r.name === "crons");
    expect(cronCheck).toBeDefined();
    expect(cronCheck?.passed).toBe(false);
  });
});
