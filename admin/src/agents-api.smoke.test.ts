/**
 * agent/src/agents-api.smoke.test.ts
 * Smoke tests for the admin CRUD API (admin/src/agents-api.ts).
 *
 * Uses app.request() — no real server, no real DB.
 * Services are injected as in-memory mocks.
 */

import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { sign } from "hono/jwt";
import type { Prisma } from "../prisma/client/client.ts";
import { getOwnerAgentSpecialty } from "./account-agent-create.ts";
import type { PatchAgentCronRunInput } from "./agent-cron-runs.ts";
import { AgentEnvService } from "./agent-envs.ts";
import {
  type McpServerStatusReportEntry,
  toAgentMcpServerView,
  validateMcpServerStatusReport,
} from "./agent-mcp-server-contract.ts";
import type {
  AgentProvisioner,
  ProvisionResult,
  ReconcileResult,
  ReconcileTarget,
} from "./agent-provisioner.ts";
import { makeInMemoryAgentTokenService } from "./agent-tokens.fixtures.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import type { AdminDeps } from "./agents-api.ts";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import { PLATFORM_OPS_ROUTES } from "./api-auth.ts";
import { NotFoundError } from "./errors.ts";
import { accessFor, appRow } from "./github-installation.fixtures.ts";
import {
  createGithubInstallationRepos,
  createGithubSync,
} from "./github-installation-wiring.ts";
import { GithubSyncService } from "./github-sync.ts";
import type { OpenWorkPort } from "./reconcile-open-work.ts";
import {
  repoLostAccessBlockReason,
  repoRemovedFromAgentBlockReason,
} from "./repo-removal-open-work.ts";
import type { SpecialtyType } from "./specialty-types.ts";
import { singleAccountTx } from "./test-support/single-account-tx.ts";
import { identityCrypto } from "./token-crypto.ts";

// ─── Fake SpecialtyTypeResolver ────────────────────────────────────────
//
// Mirrors the shape used by agent-cron-jobs.unit.test.ts's fakeRegistry —
// resolves a fixed set of manifests by specialty, with tryGetType()
// returning undefined (no fallback) for anything not in the map.

const CODING_TYPE: SpecialtyType = {
  name: "coding",
  displayName: "Coding Agent",
  templatesDir: "workspace/",
  tools: [
    "Read",
    "Write",
    "Edit",
    "Glob",
    "Grep",
    "Bash",
    "WebSearch",
    "WebFetch",
    "Skill",
    "Agent",
  ],
  requiredEnv: [],
};

function fakeSpecialtyTypes(
  // The self-serve specialty is registered too: account users are forced to it
  // (the platform test run points it at the fixture specialty, not "coding").
  byType: Record<string, SpecialtyType> = {
    coding: CODING_TYPE,
    [getOwnerAgentSpecialty()]: CODING_TYPE,
  },
): AdminDeps["specialtyRegistry"] {
  return {
    getType(specialty: string) {
      return byType[specialty] ?? (byType.coding as SpecialtyType);
    },
    tryGetType(specialty: string) {
      return byType[specialty];
    },
    listTypes() {
      return Object.entries(byType).map(([name, manifest]) => ({
        name,
        displayName: manifest.displayName,
      }));
    },
  };
}

// ─── Recording fake provisioner ───────────────────────────────────────────────

/**
 * In-memory AgentProvisioner double that records every provision/deprovision
 * call. Injected via deps — no mock.module, no global overrides.
 */
class RecordingProvisioner implements AgentProvisioner {
  readonly canProvision = true;

  readonly provisioned: string[] = [];
  readonly deprovisioned: string[] = [];
  readonly reconciled: ReconcileTarget[] = [];
  readonly reconcileOpts: Array<{ policyOnly?: boolean; dryRun?: boolean }> =
    [];
  reconcileResult: ReconcileResult = {
    recreated: [],
    migrated: [],
    noOwner: [],
    dryRun: false,
    updated: [],
    orphans: [],
    failed: [],
  };

  constructor(private readonly onProvision?: (agentId: string) => void) {}

  async provision(
    agentId: string,
    _opts?: { slug?: string },
  ): Promise<ProvisionResult> {
    this.onProvision?.(agentId);
    this.provisioned.push(agentId);
    return {
      resourceName: agentId,
      secretName: `${agentId}-token`,
      deploymentName: agentId,
    };
  }

  async deprovision(agentId: string): Promise<void> {
    this.deprovisioned.push(agentId);
  }

  async reconcile(
    agents: ReconcileTarget[],
    opts?: { policyOnly?: boolean; dryRun?: boolean },
  ): Promise<ReconcileResult> {
    this.reconciled.push(...agents);
    this.reconcileOpts.push(opts ?? {});
    return this.reconcileResult;
  }
}

// ─── Constants ────────────────────────────────────────────────────────────────

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const AGENT_ID = "agent-test-123";
const CRON_ID = "cron-test-456";
const TOKEN_ID = "token-test-789";
const TOOL_ID = "tool-test-abc";
const PLUGIN_ID = "plugin-test-def";
const RUN_ID = "run-test-111";

// ─── JWT helper ───────────────────────────────────────────────────────────────

async function makeSessionCookie(secret = SESSION_SECRET): Promise<string> {
  return sign(
    {
      isAdmin: true,
      userId: "user-123",
      email: "admin@example.com",
      name: "Admin User",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    secret,
    "HS256",
  );
}

// ─── Mock services ────────────────────────────────────────────────────────────

const MOCK_CRON = {
  id: CRON_ID,
  agentId: AGENT_ID,
  source: "custom",
  schedule: "0 9 * * 1-5",
  prompt: "daily standup",
  channel: "C123" as string | null,
  user: null as string | null,
  silent: false,
  enabled: true,
  preCheck: null as string | null,
  name: null as string | null,
  system: false,
  parentCronId: null as string | null,
  lockdownDisabledAt: null,
  runRequestedAt: null,
  runRequestedBy: null,
  createdAt: new Date("2024-01-01"),
  updatedAt: new Date("2024-01-01"),
};

// ─── In-memory AgentGitHubInstallationsService double ─────────────────────────

function makeInMemoryGitHubInstallationsService(): AdminDeps["agentGitHubInstallationsService"] {
  const rows = new Map<
    string,
    {
      id: string;
      agentId: string;
      reportedAt: Date;
      installations: Prisma.JsonValue;
      repoAccess: Prisma.JsonValue;
      createdAt: Date;
    }
  >();
  return {
    push: async (agentId, input) => {
      const existing = rows.get(agentId);
      const row = {
        id: existing?.id ?? "ghi-test-333",
        agentId,
        reportedAt: input.reportedAt,
        installations: input.installations as Prisma.JsonValue,
        repoAccess: (input.repoAccess === undefined
          ? (existing?.repoAccess ?? null)
          : input.repoAccess) as Prisma.JsonValue,
        createdAt: existing?.createdAt ?? new Date("2024-01-01"),
      };
      rows.set(agentId, row);
      return row;
    },
    get: async (agentId) => rows.get(agentId) ?? null,
  };
}

// Routes the runtime allow table does not list; declared as an extension would,
// because an undeclared runtime-kind route is refused.
const RUNTIME_DEMO_RULES = [
  { method: "GET", path: "/agents/{id}/envs" },
  { method: "GET", path: "/agents/{id}/tools" },
  { method: "GET", path: "/agents/{id}/cron-runs/stats" },
  { method: "GET", path: "/agents/{id}/cron-runs/outcomes" },
];

function makeMockDeps(): AdminDeps {
  return {
    runtimeTokenPolicy: RUNTIME_DEMO_RULES,
    agentService: {
      create: async (input: {
        name: string;
        slackId?: string | null;
        selfHosted?: boolean;
        restrictSlackToMembers?: boolean;
      }) => ({
        id: "agent-new-id",
        name: input.name,
        slackId: input.slackId ?? null,
        selfHosted: input.selfHosted ?? false,
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: input.restrictSlackToMembers ?? false,
        specialty: "coding",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        missingRequiredEnv: [],
      }),
      delete: async (_id: string) => {},
      list: async () => [
        {
          id: AGENT_ID,
          name: "Existing Agent",
          selfHosted: false,
          specialty: "coding",
        },
        {
          id: "agent-other-id",
          name: "Other Agent",
          selfHosted: false,
          specialty: "coding",
        },
      ],
      getSummary: async (id: string) =>
        id === AGENT_ID
          ? {
              id: AGENT_ID,
              name: "Existing Agent",
              selfHosted: false,
              specialty: "coding",
            }
          : null,
      getDetail: async (id: string) =>
        id === AGENT_ID
          ? {
              id: AGENT_ID,
              name: "Existing Agent",
              slackId: null,
              selfHosted: false,
              repos: [],
              reviewAuthorAllowlist: [],
              patchAuthorAllowlist: [],
              restrictSlackToMembers: false,
              specialty: "coding",
              createdAt: new Date("2024-01-01"),
              updatedAt: new Date("2024-01-01"),
              missingRequiredEnv: [],
            }
          : null,
      exists: async (id: string) => id === AGENT_ID,
      updateSelfHosted: async (
        id: string,
        input: {
          selfHosted?: boolean;
          accountId?: string;
          repos?: string[];
          restrictSlackToMembers?: boolean;
          slackId?: string | null;
          autoPostReviews?: boolean;
          allowSelfReview?: boolean;
          minConfidence?: number;
          maxFindings?: number;
          cleanupMergedWorktrees?: boolean;
          cleanupAfterDays?: number;
          reviewOnRequest?: boolean;
          reviewRetentionDays?: number;
        },
      ) => ({
        id,
        name: "Existing Agent",
        slackId: input.slackId ?? null,
        selfHosted: input.selfHosted ?? false,
        accountId: input.accountId,
        repos: input.repos ?? [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: input.restrictSlackToMembers ?? false,
        specialty: "coding",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        missingRequiredEnv: [],
        autoPostReviews: input.autoPostReviews,
        allowSelfReview: input.allowSelfReview,
        minConfidence: input.minConfidence,
        maxFindings: input.maxFindings,
        cleanupMergedWorktrees: input.cleanupMergedWorktrees,
        cleanupAfterDays: input.cleanupAfterDays,
        reviewOnRequest: input.reviewOnRequest,
        reviewRetentionDays: input.reviewRetentionDays,
      }),
      updateFields: async (
        id: string,
        input: {
          name?: string;
          repos?: string[];
          reviewAuthorAllowlist?: string[];
          patchAuthorAllowlist?: string[];
          restrictSlackToMembers?: boolean;
          selfHosted?: boolean;
          slackId?: string | null;
        },
      ) => ({
        id,
        name: input.name ?? "Existing Agent",
        slackId: input.slackId ?? null,
        selfHosted: input.selfHosted ?? false,
        repos: input.repos ?? [],
        reviewAuthorAllowlist: input.reviewAuthorAllowlist ?? [],
        patchAuthorAllowlist: input.patchAuthorAllowlist ?? [],
        restrictSlackToMembers: input.restrictSlackToMembers ?? false,
        specialty: "coding",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        missingRequiredEnv: [],
      }),
      // In-memory passthrough — no real Prisma transaction, matches the
      // AgentService.runTransaction contract closely enough for smoke tests
      // that never need real rollback-on-error semantics.
      runTransaction: async <T>(fn: (tx: never) => Promise<T>) =>
        fn(singleAccountTx()),
    },
    agentEnvService: {
      upsert: async () => {},
      patch: async () => {},
      getByAgentId: async () => ({
        env: { FOO: "bar", SECRET: "decrypted-value" },
        secretKeys: [],
      }),
      deleteKey: async () => {},
    },
    agentCronJobService: {
      list: async () => [MOCK_CRON],
      listWithRunSummary: async () => [
        {
          ...MOCK_CRON,
          lastRun: null,
          runCountToday: 0,
        },
      ],
      create: async () => ({
        id: CRON_ID,
        agentId: AGENT_ID,
        source: "custom",
        schedule: "0 9 * * 1-5",
        prompt: "daily standup",
        channel: "C123",
        user: null,
        silent: false,
        enabled: true,
        preCheck: null,
        name: null,
        system: false,
        parentCronId: null,
        lockdownDisabledAt: null,
        runRequestedAt: null,
        runRequestedBy: null,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      update: async () => ({
        id: CRON_ID,
        agentId: AGENT_ID,
        source: "custom",
        schedule: "0 10 * * 1-5",
        prompt: "updated standup",
        channel: "C123",
        user: null,
        silent: false,
        enabled: true,
        preCheck: null,
        name: null,
        system: false,
        parentCronId: null,
        lockdownDisabledAt: null,
        runRequestedAt: null,
        runRequestedBy: null,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      delete: async () => {},
      get: async (_agentId, _cronId) => ({
        id: CRON_ID,
        agentId: AGENT_ID,
        source: "custom",
        schedule: "0 9 * * 1-5",
        prompt: "daily standup",
        channel: "C123",
        user: null,
        silent: false,
        enabled: false,
        preCheck: "shipwright:check-dev-task.ts",
        name: null,
        system: false,
        parentCronId: null,
        lockdownDisabledAt: null,
        runRequestedAt: null,
        runRequestedBy: null,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      setEnabled: async (_agentId, _cronId, enabled) => ({
        id: CRON_ID,
        agentId: AGENT_ID,
        source: "custom",
        schedule: "0 9 * * 1-5",
        prompt: "daily standup",
        channel: "C123",
        user: null,
        silent: false,
        enabled,
        preCheck: null,
        name: null,
        system: false,
        parentCronId: null,
        lockdownDisabledAt: null,
        runRequestedAt: null,
        runRequestedBy: null,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      updatePreCheck: async (_agentId, _cronId, preCheck) => ({
        id: CRON_ID,
        agentId: AGENT_ID,
        source: "custom",
        schedule: "0 9 * * 1-5",
        prompt: "daily standup",
        channel: "C123",
        user: null,
        silent: false,
        enabled: true,
        preCheck,
        name: null,
        system: false,
        parentCronId: null,
        lockdownDisabledAt: null,
        runRequestedAt: null,
        runRequestedBy: null,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      reconcileSystemCrons: async () => ({
        created: 2,
        updated: 0,
        deleted: 0,
      }),
    },
    agentToolService: {
      list: async () => [
        {
          id: TOOL_ID,
          agentId: AGENT_ID,
          source: "custom",
          updatedAt: new Date("2024-01-01"),
          pattern: "Read",
          enabled: true,
          createdAt: new Date("2024-01-01"),
        },
      ],
      add: async () => ({
        id: TOOL_ID,
        agentId: AGENT_ID,
        source: "custom",
        updatedAt: new Date("2024-01-01"),
        pattern: "Read",
        enabled: true,
        createdAt: new Date("2024-01-01"),
      }),
      toggle: async () => ({
        id: TOOL_ID,
        agentId: AGENT_ID,
        source: "custom",
        updatedAt: new Date("2024-01-01"),
        pattern: "Read",
        enabled: false,
        createdAt: new Date("2024-01-01"),
      }),
      remove: async () => {},
    },
    agentTokenService: {
      create: async () => ({
        token: {
          id: TOKEN_ID,
          agentId: AGENT_ID,
          token: "sha256hash",
          kind: "runtime" as const,
          label: "test token",
          createdAt: new Date("2024-01-01"),
          revokedAt: null,
        },
        rawToken:
          "raw-hex-token-64chars-placeholder-pad-pad-pad-pad-pad-pad-pad",
      }),
      listForAgent: async () => [
        {
          id: TOKEN_ID,
          agentId: AGENT_ID,
          token: "sha256hashvalue",
          kind: "runtime" as const,
          label: "test token",
          createdAt: new Date("2024-01-01"),
          revokedAt: null,
        },
      ],
      revoke: async () => ({
        id: TOKEN_ID,
        agentId: AGENT_ID,
        token: "sha256hashvalue",
        kind: "runtime" as const,
        label: "test token",
        createdAt: new Date("2024-01-01"),
        revokedAt: new Date("2024-01-02"),
      }),
      validate: async () => ({ agentId: AGENT_ID, kind: "runtime" as const }),
    },
    agentPluginService: {
      list: async () => [
        {
          id: PLUGIN_ID,
          agentId: AGENT_ID,
          source: "custom",
          name: "shipwright@shipwright",
          version: "1.0.0",
          enabled: true,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        },
      ],
      add: async () => ({
        id: PLUGIN_ID,
        agentId: AGENT_ID,
        source: "custom",
        name: "shipwright@shipwright",
        version: "1.0.0",
        enabled: true,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      remove: async () => {},
      removeByName: async () => {},
    },
    agentMemberService: {
      exists: async () => false,
      listByEmail: async () => [],
      add: async (agentId: string, email: string) => ({
        id: "member-test-id",
        agentId,
        email,
        memberId: "member-1",
        createdAt: new Date("2024-01-01"),
      }),
      // Default: at least one member, so restrictSlackToMembers tests that
      // don't care about the zero-members warning path never see one
      // unexpectedly — tests exercising the warning override this.
      listByAgentId: async (agentId: string) => [
        {
          id: "member-test-id",
          agentId,
          email: "member@example.com",
          memberId: "member-1",
          createdAt: new Date("2024-01-01"),
        },
      ],
    },
    specialtyRegistry: fakeSpecialtyTypes(),
    agentChatTokenService: {
      upsertDailyByModel: async (
        _agentId: string,
        date: string,
        model: string,
      ) => ({
        id: "daily-test-id",
        agentId: _agentId,
        date,
        model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUsd: 0,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      }),
      queryStats: async () => ({
        totals: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheCreation: 0,
          total: 0,
        },
        byAgent: [],
        byModel: [],
        daily: [],
      }),
    },
    agentGitHubInstallationsService: makeInMemoryGitHubInstallationsService(),
    prisma: {
      agent: {
        create: async (args: {
          data: { name: string; slackId: string | null; selfHosted?: boolean };
        }) => ({
          id: "agent-new-id",
          name: args.data.name,
          slackId: args.data.slackId,
          selfHosted: args.data.selfHosted ?? false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        }),
        findUnique: async (args: { where: { id: string } }) =>
          args.where.id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
              }
            : null,
        findMany: async () => [
          { id: AGENT_ID, name: "Existing Agent", selfHosted: false },
          { id: "agent-other-id", name: "Other Agent", selfHosted: false },
        ],
        delete: async (args: { where: { id: string } }) => ({
          id: args.where.id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        }),
        update: async (args: {
          where: { id: string };
          data: { selfHosted?: boolean };
          select?: Record<string, boolean>;
        }) => ({
          id: args.where.id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: args.data.selfHosted ?? false,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
        }),
      },
      agentEnv: {
        findMany: async () => [],
      },
    } as unknown as AdminDeps["prisma"],
    agentCronRunService: {
      create: async () => ({
        id: RUN_ID,
        cronId: CRON_ID,
        agentId: AGENT_ID,
        startedAt: new Date("2024-01-01T09:00:00.000Z"),
        completedAt: null,
        skipped: false,
        skipReason: null,
        outcome: "success",
        error: null,
        itemType: null,
        itemId: null,
        commandVariant: null,
        sessionId: null,
        lastHeartbeatAt: null,
        baselineModel: null,
        baselineContextTokens: null,
        baselineInputTokens: null,
        baselineCacheCreationTokens: null,
        baselineCacheReadTokens: null,
        turns: null,
        toolCalls: null,
        contextFingerprint: null,
        pluginVersion: null,
        claudeCodeVersion: null,
        phaseId: null,
        createdAt: new Date("2024-01-01T09:00:00.000Z"),
      }),
      list: async () => ({
        items: [],
        total: 0,
        limit: 20,
        offset: 0,
      }),
      patch: async () => ({
        id: RUN_ID,
        cronId: CRON_ID,
        agentId: AGENT_ID,
        startedAt: new Date("2024-01-01T09:00:00.000Z"),
        completedAt: null,
        skipped: false,
        skipReason: null,
        outcome: null,
        error: null,
        itemType: null,
        itemId: null,
        commandVariant: null,
        sessionId: null,
        lastHeartbeatAt: null,
        baselineModel: null,
        baselineContextTokens: null,
        baselineInputTokens: null,
        baselineCacheCreationTokens: null,
        baselineCacheReadTokens: null,
        turns: null,
        toolCalls: null,
        contextFingerprint: null,
        pluginVersion: null,
        claudeCodeVersion: null,
        phaseId: null,
        createdAt: new Date("2024-01-01T09:00:00.000Z"),
        modelBreakdown: [],
      }),
    },
    agentCronRunStatsService: {
      outcomes: async () => ({ series: [] }),
      query: async () => ({
        totals: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheCreation: 0,
          total: 0,
        },
        byAgent: [],
        byCron: [],
        byModel: [],
        daily: [],
        byCronModel: [],
        byPhase: [],
      }),
    },
    provisioner: new RecordingProvisioner(),
    serviceIntegrations: [
      {
        name: "task-store",
        listTokensForAgent: async () => [],
        revokeToken: async () => {},
      },
    ],
    chatService: {
      listTokensForAgent: async () => [],
      revokeToken: async () => {},
      deleteThreadsForAgent: async () => ({ deleted: 0 }),
    },
    slack: {
      deleteApp: async () => {},
    },
    decrypt: (value: string) => value,
    sessionSecret: SESSION_SECRET,
  };
}

// ─── Auth smoke tests ──────────────────────────────────────────────────────────

describe("admin API — auth", () => {
  it("unauthenticated GET /agents/:id/envs returns 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`);
    expect(res.status).toBe(401);
  });

  it("unauthenticated POST /agents/:id/envs returns 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      method: "POST",
      body: JSON.stringify({ FOO: "bar" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(401);
  });

  it("unauthenticated DELETE /agents/:id/crons/:cronId returns 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "DELETE",
    });
    expect(res.status).toBe(401);
  });

  it("unauthenticated GET /agents/:id/tools returns 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tools`);
    expect(res.status).toBe(401);
  });

  it("unauthenticated GET /agents/:id/tokens returns 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tokens`);
    expect(res.status).toBe(401);
  });

  it("unauthenticated GET /agents/:id/plugins returns 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/plugins`);
    expect(res.status).toBe(401);
  });

  it("invalid JWT session cookie returns 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Cookie: "admin_session=not.a.valid.jwt" },
    });
    expect(res.status).toBe(401);
  });

  it("session cookie signed with wrong secret returns 401", async () => {
    const wrongCookie = await makeSessionCookie(
      "wrong-secret-32-bytes-exactly!!!",
    );
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Cookie: `admin_session=${wrongCookie}` },
    });
    expect(res.status).toBe(401);
  });
});

// ─── Env vars routes ──────────────────────────────────────────────────────────

describe("admin API — env vars", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("POST /agents/:id/envs with valid body returns 201", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      method: "POST",
      body: JSON.stringify({ FOO: "bar", BAZ: "qux" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
  });

  it("POST /agents/:id/envs with a non-JSON Content-Type returns 415", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      method: "POST",
      body: JSON.stringify({ FOO: "bar" }),
      headers: {
        "Content-Type": "text/plain",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(415);
  });

  it("POST /agents/:id/envs with a non-string value returns 400", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      method: "POST",
      body: JSON.stringify({ FOO: 123 }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });

  it("GET /agents/:id/envs returns decrypted env vars", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.env).toBeDefined();
    expect(body.env.FOO).toBe("bar");
    expect(body.env.SECRET).toBe("decrypted-value");
  });

  it("PATCH /agents/:id/envs updates specific keys (200)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      method: "PATCH",
      body: JSON.stringify({ env: { FOO: "updated" } }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
  });

  it("PATCH /agents/:id/envs with secretKeys designates key as secret (200)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      method: "PATCH",
      body: JSON.stringify({
        env: { MY_SECRET: "s3cr3t" },
        secretKeys: ["MY_SECRET"],
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
  });

  it("DELETE /agents/:id/envs/:key returns 204", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs/FOO`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(204);
  });

  it("GET /agents/:id/envs returns secretKeys array", async () => {
    const deps = makeMockDeps();
    // Override getByAgentId to return a secret key
    deps.agentEnvService = {
      ...deps.agentEnvService,
      getByAgentId: async () => ({
        env: { FOO: "bar", MY_SECRET: "***" },
        secretKeys: ["MY_SECRET"],
      }),
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.env).toBeDefined();
    expect(body.secretKeys).toBeDefined();
    expect(body.secretKeys).toContain("MY_SECRET");
    expect(body.env.MY_SECRET).toBe("***");
    expect(body.env.FOO).toBe("bar");
  });
});

// ─── Cron job routes ──────────────────────────────────────────────────────────

describe("admin API — cron jobs", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("POST /agents/:id/crons creates a cron job (201)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons`, {
      method: "POST",
      body: JSON.stringify({
        schedule: "0 9 * * 1-5",
        prompt: "daily standup",
        channel: "C123",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
  });

  it("PATCH /agents/:id/crons/:cronId updates content and returns 200", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({
        schedule: "0 10 * * 1-5",
        prompt: "updated standup",
        channel: "C123",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
  });

  it("PATCH /agents/:id/crons/:cronId with enabled-only toggles and returns 200", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.cron.enabled).toBe(false);
  });

  it("PATCH /agents/:id/crons/:cronId with content+enabled updates both and returns 200", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({
        schedule: "0 10 * * 1-5",
        prompt: "updated standup",
        channel: "C123",
        enabled: false,
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
  });

  it("PATCH /agents/:id/crons/:cronId with preCheck-only sets preCheck and returns 200", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ preCheck: "shipwright:check-review.ts" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.cron.preCheck).toBe("shipwright:check-review.ts");
  });

  it("PATCH /agents/:id/crons/:cronId with preCheck null clears preCheck and returns 200", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ preCheck: null }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.cron.preCheck).toBeNull();
  });

  it("PATCH /agents/:id/crons/:cronId with preCheck+enabled updates both and returns 200", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({
        preCheck: "shipwright:check-dev-task.ts",
        enabled: false,
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Response must come from get() so both writes are reflected
    expect(body.cron.preCheck).toBe("shipwright:check-dev-task.ts");
    expect(body.cron.enabled).toBe(false);
  });

  it("PATCH /agents/:id/crons/:cronId with only schedule returns 400", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ schedule: "0 10 * * 1-5" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });

  it("PATCH /agents/:id/crons/:cronId with empty body returns 400", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({}),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });

  it("PATCH /agents/:id/crons/:cronId on a system cron with content update returns 403", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentCronJobService: {
        ...base.agentCronJobService,
        get: async () => ({ ...MOCK_CRON, system: true }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({
        schedule: "0 10 * * 1-5",
        prompt: "updated standup",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(403);
  });

  it("PATCH /agents/:id/crons/:cronId on a system cron with an enabled-only update returns 200", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentCronJobService: {
        ...base.agentCronJobService,
        get: async () => ({ ...MOCK_CRON, system: true }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.cron.enabled).toBe(false);
  });

  it("PATCH /agents/:id/crons/:cronId on a system cron with enabled+preCheck returns 403", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentCronJobService: {
        ...base.agentCronJobService,
        get: async () => ({ ...MOCK_CRON, system: true }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "PATCH",
      body: JSON.stringify({
        enabled: true,
        preCheck: "shipwright:check-dev-task.ts",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(403);
  });

  it("DELETE /agents/:id/crons/:cronId returns 204", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(204);
  });

  it("POST /agents/:id/crons/reconcile returns reconciliation summary", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons/reconcile`, {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      created: expect.any(Number),
      updated: expect.any(Number),
      deleted: expect.any(Number),
    });
  });
});

// ─── GitHub installations snapshot routes ─────────────────────────────────────

describe("admin API — GitHub installations snapshot", () => {
  let cookie: string;
  const BODY = {
    reportedAt: "2026-01-01T00:00:00.000Z",
    installations: [
      { owner: "app-vitals", installationId: 11, state: "active" },
      {
        owner: "acme",
        installationId: 22,
        state: "error",
        lastError: "bad credentials",
      },
    ],
  };
  const put = (app: ReturnType<typeof createAdminApp>, body: unknown, h = {}) =>
    app.request(`/agents/${AGENT_ID}/github-installations`, {
      method: "PUT",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
        ...h,
      },
    });

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("PUT then GET round-trips the snapshot (200)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await put(app, BODY);
    expect(res.status).toBe(200);
    expect((await res.json()).snapshot.installations).toEqual(
      BODY.installations,
    );
    const getRes = await app.request(
      `/agents/${AGENT_ID}/github-installations`,
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.snapshot.agentId).toBe(AGENT_ID);
    expect(body.snapshot.reportedAt).toBe(BODY.reportedAt);
  });

  it("stores appId, slug and shadowed state per app+owner and returns them", async () => {
    const app = createAdminApp(makeMockDeps());
    const installations = [
      {
        owner: "acme",
        installationId: 1,
        state: "ok",
        appId: "100",
        slug: "a",
      },
      { owner: "acme", installationId: 2, state: "shadowed", appId: "200" },
    ];
    const res = await put(app, { ...BODY, installations });
    expect(res.status).toBe(200);
    expect((await res.json()).snapshot.installations).toEqual(installations);
  });

  it("rejects two rows for the same app and owner (400)", async () => {
    const app = createAdminApp(makeMockDeps());
    const row = { owner: "Acme", installationId: 1, state: "ok", appId: "100" };
    const res = await put(app, {
      ...BODY,
      installations: [row, { ...row, owner: "acme", installationId: 2 }],
    });
    expect(res.status).toBe(400);
  });

  it("accepts rows without appId (older agents, legacy app)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await put(app, BODY);
    expect(res.status).toBe(200);
  });

  it("a second PUT replaces the first, dropping a removed installation", async () => {
    const app = createAdminApp(makeMockDeps());
    await put(app, BODY);
    await put(app, {
      reportedAt: "2026-01-02T00:00:00.000Z",
      installations: [BODY.installations[0]],
    });
    const getRes = await app.request(
      `/agents/${AGENT_ID}/github-installations`,
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect((await getRes.json()).snapshot.installations).toEqual([
      BODY.installations[0],
    ]);
  });

  const REPOS = [
    {
      repo: "agent",
      owner: "app-vitals",
      read: true,
      write: false,
      checkedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      repo: "gone",
      owner: "app-vitals",
      read: false,
      write: false,
      checkedAt: "2026-01-01T00:00:00.000Z",
      error: "not_found",
    },
  ];

  it("PUT accepts repos and GET returns them as repoAccess (COS-44.1)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await put(app, { ...BODY, repos: REPOS });
    expect(res.status).toBe(200);
    expect((await res.json()).snapshot.repoAccess).toEqual(REPOS);
    const getRes = await app.request(
      `/agents/${AGENT_ID}/github-installations`,
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect((await getRes.json()).snapshot.repoAccess).toEqual(REPOS);
  });

  it("repoAccess is null until reported, and a push without repos keeps it", async () => {
    const app = createAdminApp(makeMockDeps());
    expect(
      (await (await put(app, BODY)).json()).snapshot.repoAccess,
    ).toBeNull();
    await put(app, { ...BODY, repos: REPOS });
    const again = await put(app, BODY);
    expect((await again.json()).snapshot.repoAccess).toEqual(REPOS);
  });

  it("rejects an unknown key or error class on a repos entry (400)", async () => {
    const app = createAdminApp(makeMockDeps());
    expect(
      (
        await put(app, {
          ...BODY,
          repos: [{ ...REPOS[0], token: "ghs_secret" }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await put(app, {
          ...BODY,
          repos: [{ ...REPOS[1], error: "kaboom" }],
        })
      ).status,
    ).toBe(400);
  });

  it("rejects an extra top-level field (400)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await put(app, { ...BODY, token: "ghs_secret" });
    expect(res.status).toBe(400);
  });

  it("rejects an extra field on an installation, e.g. a token (400)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await put(app, {
      reportedAt: BODY.reportedAt,
      installations: [{ ...BODY.installations[0], token: "ghs_secret" }],
    });
    expect(res.status).toBe(400);
  });

  it("rejects an over-long lastError (400)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await put(app, {
      reportedAt: BODY.reportedAt,
      installations: [{ ...BODY.installations[1], lastError: "x".repeat(501) }],
    });
    expect(res.status).toBe(400);
  });

  it("GET returns 404 when nothing has been reported", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/github-installations`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(404);
  });

  it("unauthenticated PUT and GET return 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const putRes = await app.request(
      `/agents/${AGENT_ID}/github-installations`,
      {
        method: "PUT",
        body: JSON.stringify(BODY),
        headers: { "Content-Type": "application/json" },
      },
    );
    expect(putRes.status).toBe(401);
    const getRes = await app.request(
      `/agents/${AGENT_ID}/github-installations`,
    );
    expect(getRes.status).toBe(401);
  });

  it("the agent's own bearer token is accepted (200)", async () => {
    const app = createAdminApp(
      makeDepsWithTokenValidation(async () => ({
        agentId: AGENT_ID,
        kind: "runtime" as const,
      })),
    );
    const res = await put(app, BODY, {
      Cookie: "",
      Authorization: `Bearer ${VALID_BEARER_TOKEN}`,
    });
    expect(res.status).toBe(200);
  });

  it("a bearer token owned by a different agent is rejected (403)", async () => {
    const app = createAdminApp(
      makeDepsWithTokenValidation(async () => ({
        agentId: "other-agent",
        kind: "runtime" as const,
      })),
    );
    const putRes = await put(app, BODY, {
      Cookie: "",
      Authorization: `Bearer ${VALID_BEARER_TOKEN}`,
    });
    expect(putRes.status).toBe(403);
    const getRes = await app.request(
      `/agents/${AGENT_ID}/github-installations`,
      { headers: { Authorization: `Bearer ${VALID_BEARER_TOKEN}` } },
    );
    expect(getRes.status).toBe(403);
  });
});

// ─── Tool routes ──────────────────────────────────────────────────────────────

describe("admin API — tools", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("POST /agents/:id/tools creates a tool (201)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tools`, {
      method: "POST",
      body: JSON.stringify({ pattern: "Read" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
  });

  it("GET /agents/:id/tools returns list", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tools`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.tools)).toBe(true);
  });

  it("PATCH /agents/:id/tools/:toolId toggles enabled (200)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tools/${TOOL_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
  });

  it("DELETE /agents/:id/tools/:toolId returns 204", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tools/${TOOL_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(204);
  });
});

// ─── Token routes ─────────────────────────────────────────────────────────────

describe("admin API — tokens", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("POST /agents/:id/tokens returns 201 with rawToken field", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tokens`, {
      method: "POST",
      body: JSON.stringify({ label: "test token" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.rawToken).toBeDefined();
    expect(typeof body.rawToken).toBe("string");
    expect(body.token).toBeDefined();
  });

  it("POST /agents/:id/tokens returns 201 with rawToken when no body is sent", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tokens`, {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.rawToken).toBeDefined();
    expect(typeof body.rawToken).toBe("string");
    expect(body.token).toBeDefined();
  });

  it("POST /agents/:id/tokens with kind tools: list shows the kind", async () => {
    type Row = {
      id: string;
      agentId: string;
      token: string;
      label: string | null;
      kind: "runtime" | "tools";
      createdAt: Date;
      revokedAt: Date | null;
    };
    const rows: Row[] = [];
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentTokenService: {
        ...base.agentTokenService,
        create: async (agentId, label, kind = "runtime") => {
          const token: Row = {
            id: `tok-${rows.length + 1}`,
            agentId,
            token: "hash",
            label: label ?? null,
            kind,
            createdAt: new Date("2024-01-01"),
            revokedAt: null,
          };
          rows.push(token);
          return { token, rawToken: "raw" };
        },
        listForAgent: async () => rows,
      },
    };
    const app = createAdminApp(deps);
    const headers = {
      "Content-Type": "application/json",
      Cookie: `admin_session=${cookie}`,
    };
    const created = await app.request(`/agents/${AGENT_ID}/tokens`, {
      method: "POST",
      body: JSON.stringify({ label: "tools", kind: "tools" }),
      headers,
    });
    expect(created.status).toBe(201);
    expect((await created.json()).token.kind).toBe("tools");
    // Omitted kind defaults to runtime.
    await app.request(`/agents/${AGENT_ID}/tokens`, {
      method: "POST",
      body: JSON.stringify({ label: "default" }),
      headers,
    });
    const list = await app.request(`/agents/${AGENT_ID}/tokens`, { headers });
    expect(list.status).toBe(200);
    const { tokens } = await list.json();
    expect(tokens.map((t: { kind: string }) => t.kind)).toEqual([
      "tools",
      "runtime",
    ]);
  });

  it("POST /agents/:id/tokens rejects an invalid kind with 400", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tokens`, {
      method: "POST",
      body: JSON.stringify({ kind: "admin" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });

  it("GET /agents/:id/tokens returns list WITHOUT rawToken", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tokens`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.tokens)).toBe(true);
    // Each token should not expose rawToken
    for (const t of body.tokens) {
      expect(t.rawToken).toBeUndefined();
    }
  });

  it("DELETE /agents/:id/tokens/:tokenId returns 204", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/tokens/${TOKEN_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(204);
  });
});

// ─── Token revoke is bound to the owning agent ───────────────────────────────

describe("admin API — token revoke is bound to the owning agent", () => {
  const OTHER_AGENT_ID = "agent-test-other-999";

  it("DELETE /agents/A/tokens/<B's token> leaves B's token live", async () => {
    const tokenService = makeInMemoryAgentTokenService();
    const { token: tokenB, rawToken: rawB } =
      await tokenService.create(OTHER_AGENT_ID);
    const app = createAdminApp({
      ...makeMockDeps(),
      agentTokenService: tokenService,
    });
    const cookie = await makeSessionCookie();
    const res = await app.request(`/agents/${AGENT_ID}/tokens/${tokenB.id}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(204);
    expect((await tokenService.getById(tokenB.id))?.revokedAt).toBeNull();
    expect(await tokenService.validate(rawB)).toEqual({
      agentId: OTHER_AGENT_ID,
      kind: "runtime",
    });
  });

  it("DELETE /agents/B/tokens/<B's token> revokes it (owner path still works)", async () => {
    const tokenService = makeInMemoryAgentTokenService();
    const { token: tokenB, rawToken: rawB } =
      await tokenService.create(OTHER_AGENT_ID);
    const app = createAdminApp({
      ...makeMockDeps(),
      agentTokenService: tokenService,
    });
    const cookie = await makeSessionCookie();
    const res = await app.request(
      `/agents/${OTHER_AGENT_ID}/tokens/${tokenB.id}`,
      { method: "DELETE", headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect(res.status).toBe(204);
    expect(await tokenService.validate(rawB)).toBeNull();
  });
});

// ─── Plugin routes ────────────────────────────────────────────────────────────

describe("admin API — plugins", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("POST /agents/:id/plugins adds a plugin (201)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/plugins`, {
      method: "POST",
      body: JSON.stringify({ name: "shipwright@shipwright", version: "1.0.0" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
  });

  it("GET /agents/:id/plugins returns list", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/plugins`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.plugins)).toBe(true);
    expect(body.plugins).toHaveLength(1);
  });

  it("PATCH /agents/:id/plugins?name=<name> updates version (200)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(
      `/agents/${AGENT_ID}/plugins?name=${encodeURIComponent("shipwright@shipwright")}`,
      {
        method: "PATCH",
        body: JSON.stringify({ version: "2.0.0" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(200);
  });

  it("PATCH /agents/:id/plugins without name param returns 400", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/plugins`, {
      method: "PATCH",
      body: JSON.stringify({ version: "2.0.0" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });

  it("DELETE /agents/:id/plugins?name=<name> returns 204", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(
      `/agents/${AGENT_ID}/plugins?name=${encodeURIComponent("shipwright@shipwright")}`,
      {
        method: "DELETE",
        headers: { Cookie: `admin_session=${cookie}` },
      },
    );
    expect(res.status).toBe(204);
  });

  it("DELETE /agents/:id/plugins without name param returns 400", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/plugins`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(400);
  });
});

const ADMIN_API_KEY = "admin-key-for-create-tests";

// ─── Create agent smoke tests (APA-2.1) ───────────────────────────────────────

/**
 * AdminDeps wired with admin API key auth and an agentService.create() that
 * counts calls — used by the validation-failure tests below to assert zero
 * Agent rows are created.
 */
function makeMockDepsCountingCreateCalls(): {
  deps: AdminDeps;
  createCalls: () => number;
} {
  let createCalls = 0;
  const base = makeMockDeps();
  const deps: AdminDeps = {
    ...base,
    adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_API_KEY}:*`),
    agentService: {
      ...base.agentService,
      create: async (...args) => {
        createCalls++;
        return base.agentService.create(
          ...(args as Parameters<typeof base.agentService.create>),
        );
      },
    },
  };
  return { deps, createCalls: () => createCalls };
}

describe("admin API — POST /agents", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("valid input + admin API key → 200 with created agent matching GET /agents/:id shape", async () => {
    const deps: AdminDeps = {
      ...makeMockDeps(),
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_API_KEY}:*`),
    };
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "New Agent", specialty: "coding" }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_API_KEY}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Same shape GET /agents/:id returns (GetAgentResultSchema).
    expect(body).toMatchObject({
      id: expect.any(String),
      name: "New Agent",
      slackId: null,
      selfHosted: true,
      repos: [],
      reviewAuthorAllowlist: [],
      patchAuthorAllowlist: [],
      restrictSlackToMembers: false,
      specialty: "coding",
      missingRequiredEnv: [],
    });
    expect(typeof body.createdAt).toBe("string");
    expect(typeof body.updatedAt).toBe("string");
  });

  it("env.GH_TOKEN in the body is refused (422) and nothing is stored", async () => {
    const sets: Array<{ agentId: string; values: Record<string, string> }> = [];
    const deps: AdminDeps = {
      ...makeMockDeps(),
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_API_KEY}:*`),
      agentRuntimeCredentialService: {
        list: async () => [],
        resolve: async () => null,
        set: async (agentId: string, values: Record<string, string>) => {
          sets.push({ agentId, values });
        },
        delete: async () => 0,
      } as unknown as NonNullable<AdminDeps["agentRuntimeCredentialService"]>,
    };
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Token Agent",
        specialty: "coding",
        env: { GH_TOKEN: "ghp_example_token" },
      }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_API_KEY}`,
      },
    });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).toContain("Connections tab (GitHub card)");
    expect(text).not.toContain("ghp_example_token");
    expect(sets).toEqual([]);
  });

  it("valid input + session cookie → 200 (same admin auth tier as other admin-only routes)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Cookie Agent", specialty: "coding" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
  });

  // PAI-1.2: the owner is the authenticated caller, never a body field.
  function makeOwnerCaptureDeps(keySpec = `admin:${ADMIN_API_KEY}:*`): {
    deps: AdminDeps;
    created: Array<Record<string, unknown>>;
  } {
    const created: Array<Record<string, unknown>> = [];
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      adminApiKeys: parseAdminApiKeys(keySpec),
      agentService: {
        ...base.agentService,
        create: async (...args) => {
          created.push(args[0] as unknown as Record<string, unknown>);
          return base.agentService.create(
            ...(args as Parameters<typeof base.agentService.create>),
          );
        },
      },
    };
    return { deps, created };
  }

  it("session-cookie caller → created agent is owned by the caller's email (PAI-1.2)", async () => {
    const { deps, created } = makeOwnerCaptureDeps();
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Owned Agent", specialty: "coding" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    expect(created).toHaveLength(1);
    expect(created[0]?.ownerEmail).toBe("admin@example.com");
  });

  it("body-supplied ownerEmail is ignored; the caller's email is stored (PAI-1.2)", async () => {
    const { deps, created } = makeOwnerCaptureDeps();
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Spoof Agent",
        specialty: "coding",
        ownerEmail: "attacker@evil.example",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    expect(created).toHaveLength(1);
    expect(created[0]?.ownerEmail).toBe("admin@example.com");
  });

  it("bearer key whose name is not an email → ownerEmail unset, body owner ignored (PAI-1.2)", async () => {
    const { deps, created } = makeOwnerCaptureDeps();
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Key Agent",
        specialty: "coding",
        ownerEmail: "attacker@evil.example",
      }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_API_KEY}`,
      },
    });
    expect(res.status).toBe(200);
    expect(created).toHaveLength(1);
    expect("ownerEmail" in (created[0] ?? {})).toBe(false);
  });

  it("bearer key named like an email → that address (lower-cased) is the owner (PAI-1.2)", async () => {
    const { deps, created } = makeOwnerCaptureDeps(
      `Ops@Example.com:${ADMIN_API_KEY}:*`,
    );
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Ops Agent", specialty: "coding" }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_API_KEY}`,
      },
    });
    expect(res.status).toBe(200);
    expect(created[0]?.ownerEmail).toBe("ops@example.com");
  });

  it("same-basename repos under different owners → 400 naming both repos", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Collider",
        specialty: "coding",
        reposRaw: "acme/api\nglobex/api",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("acme/api");
    expect(text).toContain("globex/api");
  });

  it("no Authorization header and no session cookie → 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "New Agent", specialty: "coding" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(401);
  });

  it("invalid admin API key → 401 with WWW-Authenticate header", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_API_KEY}:*`),
      // A bearer token that matches neither the admin API key map nor a real
      // DB-issued per-agent token — the DB-token fallback path (validate())
      // must reject it explicitly, not silently accept it as it would with
      // makeMockDeps()'s default validate() (which always resolves truthy).
      agentTokenService: {
        ...base.agentTokenService,
        validate: async () => null,
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "New Agent", specialty: "coding" }),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer not-a-real-key",
      },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBeTruthy();
  });

  it("valid but non-admin-scoped bearer token → 403 (not the per-agent bearer tier)", async () => {
    const deps: AdminDeps = {
      ...makeMockDeps(),
      agentTokenService: {
        ...makeMockDeps().agentTokenService,
        validate: async () => ({ agentId: AGENT_ID, kind: "runtime" as const }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "New Agent", specialty: "coding" }),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer per-agent-token",
      },
    });
    expect(res.status).toBe(403);
  });

  it("missing name → 4xx and no Agent row created", async () => {
    const { deps, createCalls } = makeMockDepsCountingCreateCalls();
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ specialty: "coding" }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_API_KEY}`,
      },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(createCalls()).toBe(0);
  });

  it("unresolvable specialty → 4xx and no Agent row created", async () => {
    const { deps, createCalls } = makeMockDepsCountingCreateCalls();
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "New Agent", specialty: "no-such-type" }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_API_KEY}`,
      },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(createCalls()).toBe(0);
    const body = await res.json();
    expect(body.error).toContain("invalid_type");
  });
});

// ─── Delete agent smoke tests ─────────────────────────────────────────────────

describe("admin API — delete agent", () => {
  it("DELETE /agents/:id with session cookie → 200 + deprovisions + agentDeleted: true", async () => {
    const cookie = await makeSessionCookie();
    const provisioner = new RecordingProvisioner();
    const deps: AdminDeps = { ...makeMockDeps(), provisioner };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentDeleted).toBe(true);
    expect(body.completed).toContain("k8s");
    expect(body.failed).toEqual([]);
    expect(provisioner.deprovisioned).toEqual([AGENT_ID]);
  });

  it("DELETE /agents/:id with admin bearer → 200 + agentDeleted: true", async () => {
    const provisioner = new RecordingProvisioner();
    const deps: AdminDeps = {
      ...makeMockDeps(),
      provisioner,
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_API_KEY}:*`),
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentDeleted).toBe(true);
    expect(provisioner.deprovisioned).toEqual([AGENT_ID]);
  });

  it("DELETE /agents/:id with no request body still works (xoxpToken defaults to absent)", async () => {
    const cookie = await makeSessionCookie();
    const deps: AdminDeps = { ...makeMockDeps() };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentDeleted).toBe(true);
  });

  it("DELETE /agents/:id returns 200 + agentDeleted: false and preserves the row when deprovision (k8s) throws", async () => {
    const cookie = await makeSessionCookie();
    const deleted: string[] = [];
    // Provisioner whose deprovision() rejects with a non-NotFound error.
    // deleteAgentFully() catches this internally (records it as a failed
    // step) rather than throwing, so the row must survive and the response
    // must be 200 with agentDeleted: false — NOT a 500.
    const provisioner: AgentProvisioner = {
      canProvision: false,
      async provision(agentId: string): Promise<ProvisionResult> {
        return {
          resourceName: agentId,
          secretName: `${agentId}-token`,
          deploymentName: agentId,
        };
      },
      async deprovision(): Promise<void> {
        throw new Error("k8s API timeout");
      },
      async reconcile() {
        return {
          recreated: [],
          migrated: [],
          noOwner: [],
          dryRun: false,
          updated: [],
          orphans: [],
          failed: [],
        };
      },
    };
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      provisioner,
      // agentService.getDetail() backs the follow-up GET below.
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
              }
            : null,
      },
      // deleteAgentFully() (agent-deletion.ts) still reads/deletes via
      // prisma.agent directly — out of scope for this migration.
      prisma: {
        agent: {
          findUnique: async (args: { where: { id: string } }) =>
            args.where.id === AGENT_ID
              ? {
                  id: AGENT_ID,
                  name: "Existing Agent",
                  slackId: null,
                  selfHosted: false,
                  repos: [],
                  createdAt: new Date("2024-01-01"),
                  updatedAt: new Date("2024-01-01"),
                }
              : null,
          delete: async (args: { where: { id: string } }) => {
            deleted.push(args.where.id);
            return {
              id: args.where.id,
              name: "Existing Agent",
              slackId: null,
              createdAt: new Date("2024-01-01"),
              updatedAt: new Date("2024-01-01"),
            };
          },
        },
        agentEnv: { findMany: async () => [] },
      } as unknown as AdminDeps["prisma"],
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentDeleted).toBe(false);
    expect(body.failed).toEqual([{ step: "k8s", error: "k8s API timeout" }]);
    // The row was NOT deleted — preserved for retry.
    expect(deleted).toEqual([]);

    // Confirm via a follow-up GET that the row still exists.
    const getRes = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
  });

  it("DELETE /agents/:id returns 200 + agentDeleted: false when the task-store dependency fails, and the row is still GET-able", async () => {
    const cookie = await makeSessionCookie();
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      serviceIntegrations: [
        {
          name: "task-store",
          listTokensForAgent: async () => [{ id: "ts-1" }],
          revokeToken: async () => {
            throw new Error("task-store unreachable");
          },
        },
      ],
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentDeleted).toBe(false);
    expect(body.failed).toEqual([
      { step: "task-store-tokens", error: "task-store unreachable" },
    ]);

    const getRes = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
  });

  it("DELETE /agents/:id populates manualStepsRequired when the agent has secret AgentEnv rows", async () => {
    const cookie = await makeSessionCookie();
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      prisma: {
        ...base.prisma,
        agentEnv: {
          findMany: async () => [
            { key: "GH_TOKEN", value: "ghp_x", secret: true },
            { key: "PORT", value: "3000", secret: false },
          ],
        },
      } as unknown as AdminDeps["prisma"],
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentDeleted).toBe(true);
    const keys = body.manualStepsRequired.map((s: { key: string }) => s.key);
    expect(keys).toEqual(["GH_TOKEN"]);
  });

  it("DELETE /agents/:id with { xoxpToken } passes it through to the injected slack double", async () => {
    const cookie = await makeSessionCookie();
    const slackCalls: Array<{ token: string; appId: string }> = [];
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      prisma: {
        ...base.prisma,
        agentEnv: { findMany: async () => [] },
        agentSlackApp: { findUnique: async () => ({ appId: "A123" }) },
      } as unknown as AdminDeps["prisma"],
      slack: {
        deleteApp: async (token: string, appId: string) => {
          slackCalls.push({ token, appId });
        },
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "DELETE",
      body: JSON.stringify({ xoxpToken: "xoxp-user-token" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentDeleted).toBe(true);
    expect(body.completed).toContain("slack-app");
    expect(slackCalls).toEqual([{ token: "xoxp-user-token", appId: "A123" }]);
  });

  describe("DELETE /agents/:id with a stored Slack config token (SCT-4.1)", () => {
    const setup = (opts: {
      rejectFirst?: boolean;
      accountId?: string | null;
    }) => {
      const slackCalls: Array<{ token: string; appId: string }> = [];
      const mintedFor: Array<string | null> = [];
      let n = 0;
      // Only acct-1 has a stored token; tokens are per account with no
      // deployment-wide default (account-consistency-6.3).
      const slackConfigTokens = {
        get: async (a: string | null) =>
          a === "acct-1" ? { accountId: "acct-1" } : null,
        resolveForAccount: async (a: string) =>
          a === "acct-1" ? { accountId: "acct-1" } : null,
        withSlackConfigAccessToken: async <T>(
          scope: string | null,
          fn: (t: string) => Promise<T>,
        ) => {
          mintedFor.push(scope);
          try {
            return await fn(`minted-${++n}`);
          } catch (err) {
            if (!/token_revoked/.test(String(err))) throw err;
            mintedFor.push(scope);
            return fn(`minted-${++n}`);
          }
        },
      } as unknown as NonNullable<AdminDeps["slackConfigTokens"]>;
      const base = makeMockDeps();
      const deps: AdminDeps = {
        ...base,
        prisma: {
          ...base.prisma,
          agent: {
            ...base.prisma.agent,
            findUnique: async () => ({
              id: AGENT_ID,
              name: "Test Agent",
              accountId:
                opts.accountId === undefined ? "acct-1" : opts.accountId,
            }),
          },
          agentEnv: { findMany: async () => [] },
          agentSlackApp: { findUnique: async () => ({ appId: "A123" }) },
        } as unknown as AdminDeps["prisma"],
        slack: {
          deleteApp: async (token: string, appId: string) => {
            slackCalls.push({ token, appId });
            if (opts.rejectFirst && slackCalls.length === 1) {
              throw new Error(
                "Slack apps.manifest.delete failed: token_revoked",
              );
            }
          },
        },
        slackConfigTokens,
      };
      return { app: createAdminApp(deps), slackCalls, mintedFor };
    };
    const del = async (
      app: ReturnType<typeof createAdminApp>,
      body?: Record<string, string>,
    ) => {
      const cookie = await makeSessionCookie();
      return app.request(`/agents/${AGENT_ID}`, {
        method: "DELETE",
        ...(body ? { body: JSON.stringify(body) } : {}),
        headers: {
          ...(body ? { "Content-Type": "application/json" } : {}),
          Cookie: `admin_session=${cookie}`,
        },
      });
    };

    it("no body → the Slack app is deleted with a minted token", async () => {
      const { app, slackCalls } = setup({});
      const res = await del(app);
      const body = await res.json();
      expect(body.agentDeleted).toBe(true);
      expect(body.completed).toContain("slack-app");
      expect(body.manualStepsRequired).toEqual([]);
      expect(slackCalls).toEqual([{ token: "minted-1", appId: "A123" }]);
    });

    it("the agent's account row is used", async () => {
      const { app, mintedFor } = setup({ accountId: "acct-1" });
      await del(app);
      expect(mintedFor).toEqual(["acct-1"]);
    });

    it("another account's row never applies: the Slack app is a manual step", async () => {
      const { app, slackCalls, mintedFor } = setup({ accountId: "acct-2" });
      const body = await (await del(app)).json();
      expect(mintedFor).toEqual([]);
      expect(slackCalls).toEqual([]);
      expect(
        (body.manualStepsRequired as { key: string }[]).map((s) => s.key),
      ).toContain("SLACK_APP_ID");
    });

    it("a pasted xoxpToken wins over the stored token", async () => {
      const { app, slackCalls, mintedFor } = setup({});
      await del(app, { xoxpToken: "xoxp-user-token" });
      expect(slackCalls).toEqual([{ token: "xoxp-user-token", appId: "A123" }]);
      expect(mintedFor).toEqual([]);
    });

    it("token_revoked → one forced rotate + retry, deletion succeeds", async () => {
      const { app, slackCalls } = setup({ rejectFirst: true });
      const body = await (await del(app)).json();
      expect(body.agentDeleted).toBe(true);
      expect(slackCalls.map((c) => c.token)).toEqual(["minted-1", "minted-2"]);
    });
  });

  it("DELETE /agents/:id unknown id → 404 (no deprovision)", async () => {
    const cookie = await makeSessionCookie();
    const provisioner = new RecordingProvisioner();
    const deps: AdminDeps = { ...makeMockDeps(), provisioner };
    const app = createAdminApp(deps);
    const res = await app.request("/agents/does-not-exist", {
      method: "DELETE",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(404);
    expect(provisioner.deprovisioned).toEqual([]);
  });

  it("DELETE /agents/:id without auth → 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, { method: "DELETE" });
    expect(res.status).toBe(401);
  });

  it("DELETE /agents/:id with per-agent bearer → 403", async () => {
    const provisioner = new RecordingProvisioner();
    const deps: AdminDeps = {
      ...makeDepsWithTokenValidation(async () => ({
        agentId: AGENT_ID,
        kind: "runtime" as const,
      })),
      provisioner,
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${VALID_BEARER_TOKEN}` },
    });
    expect(res.status).toBe(403);
    expect(provisioner.deprovisioned).toEqual([]);
  });
});

// ─── Reconcile route smoke tests ─────────────────────────────────────────────

describe("admin API — POST /agents/reconcile", () => {
  it("POST /agents/reconcile without auth → 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request("/agents/reconcile", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("POST /agents/reconcile with per-agent bearer → 403", async () => {
    const deps = makeDepsWithTokenValidation(async () => ({
      agentId: AGENT_ID,
      kind: "runtime" as const,
    }));
    const app = createAdminApp(deps);
    const res = await app.request("/agents/reconcile", {
      method: "POST",
      headers: { Authorization: `Bearer ${VALID_BEARER_TOKEN}` },
    });
    expect(res.status).toBe(403);
  });

  it("POST /agents/reconcile with admin session → calls reconcile and returns { recreated, updated, orphans }", async () => {
    const cookie = await makeSessionCookie();
    const provisioner = new RecordingProvisioner();
    provisioner.reconcileResult = {
      recreated: ["agent-abc"],
      updated: ["agent-stale"],
      orphans: ["agent-orphan"],
      migrated: ["agent-moved"],
      noOwner: ["agent-noowner"],
      dryRun: false,
      failed: [],
    };
    const deps: AdminDeps = { ...makeMockDeps(), provisioner };
    const app = createAdminApp(deps);
    const res = await app.request("/agents/reconcile", {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      recreated: ["agent-abc"],
      updated: ["agent-stale"],
      orphans: ["agent-orphan"],
    });
  });

  it("POST /agents/reconcile with admin bearer → 200", async () => {
    const provisioner = new RecordingProvisioner();
    const deps: AdminDeps = {
      ...makeMockDeps(),
      provisioner,
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_API_KEY}:*`),
    };
    const app = createAdminApp(deps);
    const res = await app.request("/agents/reconcile", {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("recreated");
    expect(body).toHaveProperty("orphans");
  });

  function reconcileDeps(provisioner: RecordingProvisioner): AdminDeps {
    const base = makeMockDeps();
    return {
      ...base,
      provisioner,
      agentService: {
        ...base.agentService,
        list: async () => [
          {
            id: AGENT_ID,
            name: "Regular Agent",
            selfHosted: false,
            specialty: "coding",
            ownerEmail: "jane.doe@example.com",
            anthropicIdentityName: null,
            anthropicServiceAccountId: null,
            anthropicFederationRuleId: null,
            k8sServiceAccountName: null,
          },
        ],
      },
    };
  }

  it("POST /agents/reconcile is not a dry run by default and passes the agents' identity fields", async () => {
    const cookie = await makeSessionCookie();
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(reconcileDeps(provisioner));
    const res = await app.request("/agents/reconcile", {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    expect(provisioner.reconcileOpts).toEqual([{ dryRun: false }]);
    expect(provisioner.reconciled).toEqual([
      {
        id: AGENT_ID,
        slug: "Regular Agent",
        ownerEmail: "jane.doe@example.com",
        anthropicIdentityName: null,
        anthropicServiceAccountId: null,
        anthropicFederationRuleId: null,
        k8sServiceAccountName: null,
        specialty: "coding",
      },
    ]);
  });

  it("POST /agents/reconcile?dryRun=true passes dryRun to the provisioner and returns the report", async () => {
    const cookie = await makeSessionCookie();
    const provisioner = new RecordingProvisioner();
    provisioner.reconcileResult = {
      recreated: [],
      updated: [AGENT_ID],
      orphans: [],
      failed: [],
      migrated: [AGENT_ID],
      noOwner: ["agent-noowner"],
      dryRun: true,
    };
    const app = createAdminApp(reconcileDeps(provisioner));
    const res = await app.request("/agents/reconcile?dryRun=true", {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    expect(provisioner.reconcileOpts).toEqual([{ dryRun: true }]);
    const body = await res.json();
    expect(body).toMatchObject({
      migrated: [AGENT_ID],
      noOwner: ["agent-noowner"],
      dryRun: true,
    });
  });

  it("POST /agents/reconcile rejects a non-boolean dryRun", async () => {
    const cookie = await makeSessionCookie();
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(reconcileDeps(provisioner));
    const res = await app.request("/agents/reconcile?dryRun=maybe", {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(400);
    expect(provisioner.reconcileOpts).toEqual([]);
  });

  it("GET /agents does not expose owner or identity fields", async () => {
    const cookie = await makeSessionCookie();
    const app = createAdminApp(reconcileDeps(new RecordingProvisioner()));
    const res = await app.request("/agents", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body[0]).toEqual({
      id: AGENT_ID,
      name: "Regular Agent",
      selfHosted: false,
      specialty: "coding",
    });
  });
});

// ─── Federation credential strip route smoke tests (WIF-2.2) ────────────────

function makeStripDeps(): {
  deps: AdminDeps;
  store: Map<string, Map<string, string>>;
} {
  const store = new Map<string, Map<string, string>>([
    [
      "managed-a",
      new Map([
        ["ANTHROPIC_API_KEY", "sk-secret-a"],
        ["CLAUDE_CODE_OAUTH_TOKEN", "oauth-secret-a"],
        ["SLACK_BOT_TOKEN", "xoxb-keep"],
      ]),
    ],
    ["managed-b", new Map([["SLACK_BOT_TOKEN", "xoxb-b"]])],
    ["managed-c", new Map([["ANTHROPIC_AUTH_TOKEN", "auth-secret-c"]])],
    ["self-hosted-1", new Map([["ANTHROPIC_API_KEY", "sk-self"]])],
  ]);
  const base = makeMockDeps();
  const agent = (id: string, selfHosted: boolean) => ({
    id,
    name: id,
    selfHosted,
    specialty: "coding",
  });
  const deps: AdminDeps = {
    ...base,
    adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_API_KEY}:*`),
    agentService: {
      ...base.agentService,
      list: async () => [
        agent("managed-a", false),
        agent("managed-b", false),
        agent("managed-c", false),
        agent("self-hosted-1", true),
      ],
    },
    agentEnvService: {
      ...base.agentEnvService,
      getByAgentId: async (id: string) => {
        const m = store.get(id);
        if (m === undefined || m.size === 0) return null;
        return {
          env: Object.fromEntries([...m.keys()].map((k) => [k, "***"])),
          secretKeys: [...m.keys()],
        };
      },
      deleteKey: async (id: string, key: string) => {
        store.get(id)?.delete(key);
      },
    },
  };
  return { deps, store };
}

const stripAuth = { Authorization: `Bearer ${ADMIN_API_KEY}` };

describe("admin API — POST /agents/federation/strip-credentials", () => {
  it("without auth → 401", async () => {
    const app = createAdminApp(makeStripDeps().deps);
    const res = await app.request("/agents/federation/strip-credentials", {
      method: "POST",
    });
    expect(res.status).toBe(401);
  });

  it("with per-agent bearer → 403 and nothing deleted", async () => {
    const { deps, store } = makeStripDeps();
    const app = createAdminApp({
      ...deps,
      agentTokenService: {
        ...deps.agentTokenService,
        validate: async () => ({
          agentId: "managed-a",
          kind: "runtime" as const,
        }),
      },
    });
    const res = await app.request(
      "/agents/federation/strip-credentials?dryRun=false",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${VALID_BEARER_TOKEN}` },
      },
    );
    expect(res.status).toBe(403);
    expect(store.get("managed-a")?.has("ANTHROPIC_API_KEY")).toBe(true);
  });

  it("with the bearer of an agent whose id is literally 'federation' → 403 and nothing deleted", async () => {
    // The route-scope check passes for this token, so the handler's own
    // admin guard is what rejects it.
    const { deps, store } = makeStripDeps();
    const app = createAdminApp({
      ...deps,
      agentTokenService: {
        ...deps.agentTokenService,
        validate: async () => ({
          agentId: "federation",
          kind: "runtime" as const,
        }),
      },
    });
    const res = await app.request(
      "/agents/federation/strip-credentials?dryRun=false",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${VALID_BEARER_TOKEN}` },
      },
    );
    expect(res.status).toBe(403);
    expect(store.get("managed-a")?.has("ANTHROPIC_API_KEY")).toBe(true);
  });

  it("defaults to a dry run that lists affected agents and changes nothing", async () => {
    const { deps, store } = makeStripDeps();
    const app = createAdminApp(deps);
    const res = await app.request("/agents/federation/strip-credentials", {
      method: "POST",
      headers: stripAuth,
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("secret");
    const body = JSON.parse(text);
    expect(body.dryRun).toBe(true);
    expect(body.agents).toEqual([
      {
        agentId: "managed-a",
        keys: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
      },
      { agentId: "managed-c", keys: ["ANTHROPIC_AUTH_TOKEN"] },
    ]);
    expect(store.get("managed-a")?.size).toBe(3);
    expect(store.get("managed-c")?.size).toBe(1);
  });

  it("dryRun=false deletes the keys, spares others and self-hosted, and is idempotent", async () => {
    const { deps, store } = makeStripDeps();
    const app = createAdminApp(deps);
    const res = await app.request(
      "/agents/federation/strip-credentials?dryRun=false",
      { method: "POST", headers: stripAuth },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dryRun).toBe(false);
    expect(body.agents.map((a: { agentId: string }) => a.agentId)).toEqual([
      "managed-a",
      "managed-c",
    ]);
    expect([...(store.get("managed-a")?.keys() ?? [])]).toEqual([
      "SLACK_BOT_TOKEN",
    ]);
    expect(store.get("managed-b")?.get("SLACK_BOT_TOKEN")).toBe("xoxb-b");
    expect(store.get("managed-c")?.size).toBe(0);
    expect(store.get("self-hosted-1")?.get("ANTHROPIC_API_KEY")).toBe(
      "sk-self",
    );

    const second = await app.request(
      "/agents/federation/strip-credentials?dryRun=false",
      { method: "POST", headers: stripAuth },
    );
    expect(await second.json()).toEqual({ dryRun: false, agents: [] });
  });
});

// ─── Bearer token auth smoke tests ───────────────────────────────────────────

const VALID_BEARER_TOKEN = "valid-bearer-token-value";

function makeDepsWithTokenValidation(
  validateFn: AgentTokenService["validate"],
): AdminDeps {
  return {
    ...makeMockDeps(),
    agentTokenService: {
      ...makeMockDeps().agentTokenService,
      validate: validateFn,
    },
  };
}

describe("admin API — bearer token auth", () => {
  it("GET /agents/:id/envs accepts a valid bearer token (200)", async () => {
    const deps = makeDepsWithTokenValidation(async () => ({
      agentId: AGENT_ID,
      kind: "runtime" as const,
    }));
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Authorization: `Bearer ${VALID_BEARER_TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  it("GET /agents/:id/tools accepts a valid bearer token (200)", async () => {
    const deps = makeDepsWithTokenValidation(async () => ({
      agentId: AGENT_ID,
      kind: "runtime" as const,
    }));
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/tools`, {
      headers: { Authorization: `Bearer ${VALID_BEARER_TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  it("returns 401 when bearer token is invalid (validate returns null)", async () => {
    const deps = makeDepsWithTokenValidation(async () => null);
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Authorization: "Bearer invalid-token" },
    });
    expect(res.status).toBe(401);
  });

  it("does NOT fall through to cookie when Authorization header is present but invalid", async () => {
    // Valid session cookie present, but invalid bearer → should still 401
    const cookie = await makeSessionCookie();
    const deps = makeDepsWithTokenValidation(async () => null);
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: {
        Authorization: "Bearer invalid-token",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(401);
  });

  it("session cookie auth still works after middleware update", async () => {
    const cookie = await makeSessionCookie();
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/envs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
  });
});

// ─── Interrupted cron runs ────────────────────────────────────────────────────

describe("admin API — POST /agents/:id/cron-runs/interrupted", () => {
  interface MarkCall {
    agentId: string;
    startedBefore: Date;
  }

  function makeDeps(kind: "runtime" | "tools" = "runtime") {
    const calls: MarkCall[] = [];
    const base = makeDepsWithTokenValidation(async () => ({
      agentId: AGENT_ID,
      kind,
    }));
    const deps: AdminDeps = {
      ...base,
      agentCronRunInterruptionService: {
        markInterrupted: async (agentId, startedBefore) => {
          calls.push({ agentId, startedBefore });
          return [
            {
              id: RUN_ID,
              itemType: "task",
              itemId: "ABC-1.1",
              phaseId: null,
              sessionId: "session-1",
              startedAt: new Date("2026-01-01T08:00:00.000Z"),
              lastHeartbeatAt: null,
            },
          ];
        },
      },
    };
    return { deps, calls };
  }

  const post = (
    deps: AdminDeps,
    agentId: string,
    body: unknown,
    token: string | null = VALID_BEARER_TOKEN,
  ) =>
    createAdminApp(deps).request(`/agents/${agentId}/cron-runs/interrupted`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });

  const BODY = { startedBefore: "2026-01-02T00:00:00.000Z" };

  for (const kind of ["runtime", "tools"] as const) {
    it(`an agent's own ${kind} token marks its runs (200)`, async () => {
      const { deps, calls } = makeDeps(kind);
      const res = await post(deps, AGENT_ID, BODY);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        runs: [
          {
            id: RUN_ID,
            itemType: "task",
            itemId: "ABC-1.1",
            phaseId: null,
            sessionId: "session-1",
            startedAt: "2026-01-01T08:00:00.000Z",
            lastHeartbeatAt: null,
          },
        ],
      });
      expect(calls).toEqual([
        { agentId: AGENT_ID, startedBefore: new Date(BODY.startedBefore) },
      ]);
    });

    it(`a ${kind} token cannot mark another agent's runs (403)`, async () => {
      const { deps, calls } = makeDeps(kind);
      const res = await post(deps, "another-agent", BODY);
      expect(res.status).toBe(403);
      expect(calls).toEqual([]);
    });
  }

  it("returns 401 without credentials", async () => {
    const { deps, calls } = makeDeps();
    const res = await post(deps, AGENT_ID, BODY, null);
    expect(res.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("returns 503 when the service is not wired", async () => {
    const { deps } = makeDeps();
    const res = await post(
      { ...deps, agentCronRunInterruptionService: undefined },
      AGENT_ID,
      BODY,
    );
    expect(res.status).toBe(503);
  });

  it("returns 400 when startedBefore is missing or not a datetime", async () => {
    const { deps, calls } = makeDeps();
    expect((await post(deps, AGENT_ID, {})).status).toBe(400);
    expect(
      (await post(deps, AGENT_ID, { startedBefore: "yesterday" })).status,
    ).toBe(400);
    expect(calls).toEqual([]);
  });
});

// ─── Zod request-body validation ──────────────────────────────────────────────

describe("admin API — Zod validation", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("POST /agents/:id/crons with missing required fields returns 400 from Zod", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/crons`, {
      method: "POST",
      body: JSON.stringify({ prompt: "missing schedule field" }), // schedule is required
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
  });
});

// ─── Provision agent smoke tests ──────────────────────────────────────────────

describe("admin API — provision agent", () => {
  it("POST /agents/:id/provision without auth → 401", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}/provision`, {
      method: "POST",
    });
    expect(res.status).toBe(401);
  });

  it("POST /agents/:id/provision with per-agent bearer → 403 (no provision call)", async () => {
    const provisioner = new RecordingProvisioner();
    const deps: AdminDeps = {
      ...makeDepsWithTokenValidation(async () => ({
        agentId: AGENT_ID,
        kind: "runtime" as const,
      })),
      provisioner,
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/provision`, {
      method: "POST",
      headers: { Authorization: `Bearer ${VALID_BEARER_TOKEN}` },
    });
    expect(res.status).toBe(403);
    expect(provisioner.provisioned).toEqual([]);
  });

  it("POST /agents/does-not-exist/provision with session cookie → 404 (no provision call)", async () => {
    const cookie = await makeSessionCookie();
    const provisioner = new RecordingProvisioner();
    const deps: AdminDeps = { ...makeMockDeps(), provisioner };
    const app = createAdminApp(deps);
    const res = await app.request("/agents/does-not-exist/provision", {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(404);
    expect(provisioner.provisioned).toEqual([]);
  });

  it("POST /agents/:id/provision with admin bearer → 200 with provision result", async () => {
    const provisioner = new RecordingProvisioner();
    const deps: AdminDeps = {
      ...makeMockDeps(),
      provisioner,
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_API_KEY}:*`),
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/provision`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      resourceName: AGENT_ID,
      secretName: `${AGENT_ID}-token`,
      deploymentName: AGENT_ID,
    });
    expect(provisioner.provisioned).toEqual([AGENT_ID]);
  });

  it("POST /agents/:id/provision on self-hosted agent returns 200 { skipped: true } without calling provisioner", async () => {
    const cookie = await makeSessionCookie();
    const provisioner = new RecordingProvisioner();
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      provisioner,
      agentService: {
        ...base.agentService,
        getSummary: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Self-Hosted Agent",
                selfHosted: true,
                specialty: "coding",
              }
            : null,
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/provision`, {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ skipped: true, reason: "self-hosted" });
    expect(provisioner.provisioned).toEqual([]);
  });
});

// ─── selfHosted field smoke tests ─────────────────────────────────────────────

describe("admin API — selfHosted field", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("GET /agents includes selfHosted in response", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        list: async () => [
          {
            id: AGENT_ID,
            name: "Existing Agent",
            selfHosted: false,
            specialty: "coding",
          },
          {
            id: "agent-other-id",
            name: "Other Agent",
            selfHosted: true,
            specialty: "coding",
          },
        ],
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request("/agents", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body[0].selfHosted).toBeDefined();
    expect(typeof body[0].selfHosted).toBe("boolean");
  });

  it("GET /agents/:id returns full agent record with selfHosted", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(AGENT_ID);
    expect(typeof body.selfHosted).toBe("boolean");
  });

  it("GET /agents/:id unknown id → 404", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request("/agents/does-not-exist", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(404);
  });

  it("PATCH /agents/:id with {selfHosted: true} updates flag and returns 200", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ selfHosted: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.selfHosted).toBe(true);
  });

  it("PATCH /agents/:id with {slackId} backfills the field and returns 200 with slackId in response (UAP-1.3)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ slackId: "U0AALR8M69X" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.slackId).toBe("U0AALR8M69X");
  });

  it("PATCH /agents/:id with {slackId: null} clears the field and returns 200 with slackId: null (UAP-1.3)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ slackId: null }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.slackId).toBe(null);
  });

  describe("service readiness and reset (AENV-3.4)", () => {
    const SERVICES = { db: { image: "docker.io/postgres@sha256:aa" } };

    function depsWithReadiness(
      provisioner: AgentProvisioner,
      services: unknown = SERVICES,
    ): AdminDeps {
      const base = makeMockDeps();
      return {
        ...base,
        provisioner,
        agentService: {
          ...base.agentService,
          getDetail: async (id: string) => ({
            ...(await base.agentService.getDetail(id)),
            services,
          }),
        } as AdminDeps["agentService"],
      } as AdminDeps;
    }

    function provisionerWith(
      state: "ready" | "not_ready" | "missing",
      resets: string[] = [],
    ): AgentProvisioner {
      return {
        ...new RecordingProvisioner(),
        serviceReadiness: async (_id: string, names: readonly string[]) =>
          names.map((service) => ({ service, state })),
        resetService: async (_id: string, service: string) => {
          resets.push(service);
          state = "ready";
        },
      } as unknown as AgentProvisioner;
    }

    const asAdmin = () => ({ Cookie: `admin_session=${cookie}` });
    const reset = (app: ReturnType<typeof createAdminApp>, service = "db") =>
      app.request(`/agents/${AGENT_ID}/services/${service}/reset`, {
        method: "POST",
        headers: asAdmin(),
      });

    it("GET /agents/:id lists each service's readiness", async () => {
      const app = createAdminApp(depsWithReadiness(provisionerWith("ready")));
      const res = await app.request(`/agents/${AGENT_ID}`, {
        headers: asAdmin(),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).serviceReadiness).toEqual([
        { service: "db", state: "ready" },
      ]);
    });

    it("GET /agents/:id returns an empty list for an agent with no services", async () => {
      const app = createAdminApp(
        depsWithReadiness(provisionerWith("ready"), null),
      );
      const res = await app.request(`/agents/${AGENT_ID}`, {
        headers: asAdmin(),
      });
      expect((await res.json()).serviceReadiness).toEqual([]);
    });

    it("GET /agents/:id reports not_ready when readiness cannot be read", async () => {
      const failing = {
        ...new RecordingProvisioner(),
        serviceReadiness: async () => {
          throw new Error("cluster unreachable");
        },
      } as unknown as AgentProvisioner;
      const app = createAdminApp(depsWithReadiness(failing));
      const res = await app.request(`/agents/${AGENT_ID}`, {
        headers: asAdmin(),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).serviceReadiness).toEqual([
        { service: "db", state: "not_ready" },
      ]);
    });

    it("POST reset restarts the service and the status returns to ready", async () => {
      const resets: string[] = [];
      const app = createAdminApp(
        depsWithReadiness(provisionerWith("not_ready", resets)),
      );
      const res = await reset(app);
      expect(res.status).toBe(200);
      expect(resets).toEqual(["db"]);
      expect(await res.json()).toEqual({ service: "db", state: "ready" });
      const status = await app.request(`/agents/${AGENT_ID}`, {
        headers: asAdmin(),
      });
      expect((await status.json()).serviceReadiness).toEqual([
        { service: "db", state: "ready" },
      ]);
    });

    it("POST reset is 404 for a service the agent does not have", async () => {
      const resets: string[] = [];
      const app = createAdminApp(
        depsWithReadiness(provisionerWith("ready", resets)),
      );
      expect((await reset(app, "other")).status).toBe(404);
      expect(resets).toEqual([]);
    });

    it("POST reset needs the same access as editing the agent", async () => {
      const resets: string[] = [];
      const app = createAdminApp(
        depsWithReadiness(provisionerWith("ready", resets)),
      );
      const res = await app.request(`/agents/${AGENT_ID}/services/db/reset`, {
        method: "POST",
      });
      expect(res.status).toBe(401);
      expect(resets).toEqual([]);
      expect(
        PLATFORM_OPS_ROUTES.some(
          (r) => r.path === "/agents/{id}/services/{service}/reset",
        ),
      ).toBe(true);
    });
  });

  describe("PATCH /agents/:id services (AENV-2.3)", () => {
    function depsWithServices(
      prepare: (
        accountId: string,
        yaml: string,
      ) => ReturnType<NonNullable<AdminDeps["agentServices"]>["prepare"]>,
      seen: { saved?: unknown } = {},
    ): AdminDeps {
      const base = makeMockDeps();
      return {
        ...base,
        agentService: {
          ...base.agentService,
          getDetail: async (id: string) => ({
            ...(await base.agentService.getDetail(id)),
            accountId: "acct-1",
          }),
        } as AdminDeps["agentService"],
        agentServices: {
          prepare,
          save: async (_id: string, services: unknown) => {
            seen.saved = services;
            return services as never;
          },
        },
      } as AdminDeps;
    }

    const patch = (app: ReturnType<typeof createAdminApp>, body: unknown) =>
      app.request(`/agents/${AGENT_ID}`, {
        method: "PATCH",
        body: JSON.stringify(body),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      });

    it("saves the prepared (digest-pinned) services map", async () => {
      const seen: { saved?: unknown } = {};
      const stored = { db: { image: "docker.io/postgres@sha256:aa" } };
      const calls: Array<[string, string]> = [];
      const app = createAdminApp(
        depsWithServices(async (acct, yaml) => {
          calls.push([acct, yaml]);
          return { ok: true, services: stored as never };
        }, seen),
      );
      const res = await patch(app, {
        services: "services:\n  db:\n    image: postgres:16\n",
      });
      expect(res.status).toBe(200);
      expect(calls[0]?.[0]).toBe("acct-1");
      expect(seen.saved).toEqual(stored);
      expect((await res.json()).services).toEqual(stored);
    });

    it("rejects a non-allowlisted image with an add-to-allowlist action", async () => {
      const seen: { saved?: unknown } = {};
      const app = createAdminApp(
        depsWithServices(
          async () => ({
            ok: false,
            rejection: {
              error: 'Image "redis:7" is not on the account allowlist',
              code: "image_not_allowlisted",
              image: "redis:7",
              action: { type: "add_to_allowlist", image: "redis:7" },
            },
          }),
          seen,
        ),
      );
      const res = await patch(app, { services: "x" });
      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.code).toBe("image_not_allowlisted");
      expect(body.image).toBe("redis:7");
      expect(body.action).toEqual({
        type: "add_to_allowlist",
        image: "redis:7",
      });
      expect("saved" in seen).toBe(false);
    });

    it("clears services with null without calling the preparer", async () => {
      const seen: { saved?: unknown } = { saved: "unset" };
      const app = createAdminApp(
        depsWithServices(async () => {
          throw new Error("must not be called");
        }, seen),
      );
      const res = await patch(app, { services: null });
      expect(res.status).toBe(200);
      expect(seen.saved).toBeNull();
    });

    it("is 422 when the deployment has no services support", async () => {
      const app = createAdminApp(makeMockDeps());
      const res = await patch(app, { services: "x" });
      expect(res.status).toBe(422);
    });
  });

  it("PATCH /agents/:id unknown id → 404", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request("/agents/does-not-exist", {
      method: "PATCH",
      body: JSON.stringify({ selfHosted: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(404);
  });

  it("POST /agents/reconcile excludes self-hosted agents and response includes updated field", async () => {
    const provisioner = new RecordingProvisioner();
    provisioner.reconcileResult = {
      recreated: [],
      migrated: [],
      noOwner: [],
      dryRun: false,
      updated: [],
      orphans: [],
      failed: [],
    };

    // Track which agents are passed to reconcile
    const agentsPassed: Array<{ id: string; slug?: string }> = [];
    const trackingProvisioner: AdminDeps["provisioner"] = {
      canProvision: false,
      async provision(agentId, opts) {
        return provisioner.provision(agentId, opts);
      },
      async deprovision(agentId) {
        return provisioner.deprovision(agentId);
      },
      async reconcile(agents) {
        agentsPassed.push(...agents);
        return provisioner.reconcileResult;
      },
    };

    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      provisioner: trackingProvisioner,
      agentService: {
        ...base.agentService,
        list: async () => [
          {
            id: AGENT_ID,
            name: "Regular Agent",
            selfHosted: false,
            specialty: "coding",
          },
          {
            id: "self-hosted-id",
            name: "Self-Hosted Agent",
            selfHosted: true,
            specialty: "coding",
          },
        ],
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request("/agents/reconcile", {
      method: "POST",
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Response must include updated field
    expect(body).toHaveProperty("updated");
    expect(Array.isArray(body.updated)).toBe(true);
    // Self-hosted agent must NOT be passed to the provisioner
    expect(agentsPassed.map((a) => a.id)).not.toContain("self-hosted-id");
    // Regular agent IS passed
    expect(agentsPassed.map((a) => a.id)).toContain(AGENT_ID);
  });
});

// ─── restrictSlackToMembers field + zero-members warning banner ───────────────

describe("admin API — restrictSlackToMembers field", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("PATCH /agents/:id with {restrictSlackToMembers: true} updates flag and returns 200", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.restrictSlackToMembers).toBe(true);
  });

  it("PATCH /agents/:id with restrictSlackToMembers:true and zero AgentMember rows includes a warning banner", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentMemberService: {
        ...base.agentMemberService,
        listByAgentId: async () => [],
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.warning).toBe("string");
    expect(body.warning).toContain("no members");
  });

  it("PATCH /agents/:id with restrictSlackToMembers:true and existing AgentMember rows has no warning", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentMemberService: {
        ...base.agentMemberService,
        listByAgentId: async () => [
          {
            id: "member-1",
            agentId: AGENT_ID,
            email: "member@example.com",
            memberId: "member-1",
            createdAt: new Date("2024-01-01"),
          },
        ],
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.warning).toBeUndefined();
  });

  it("PATCH /agents/:id with restrictSlackToMembers:false never includes a warning, even with zero members", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentMemberService: {
        ...base.agentMemberService,
        listByAgentId: async () => [],
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ restrictSlackToMembers: false }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.warning).toBeUndefined();
  });
});

// ─── agent-policy fields (APM-1.3) ─────────────────────────────────────────────

describe("admin API — agent policy fields", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("GET /agents/:id returns the six agent-policy fields with Prisma-column defaults when unset", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.autoPostReviews).toBe(true);
    expect(body.allowSelfReview).toBe(false);
    expect(body.minConfidence).toBe(75);
    expect(body.maxFindings).toBe(5);
    expect(body.cleanupMergedWorktrees).toBe(true);
    expect(body.cleanupAfterDays).toBe(14);
    expect(body.reviewOnRequest).toBe(true);
    expect(body.reviewRetentionDays).toBe(30);
  });

  it("PATCH /agents/:id updates all six agent-policy fields and returns them", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({
        autoPostReviews: false,
        allowSelfReview: true,
        minConfidence: 90,
        maxFindings: 3,
        cleanupMergedWorktrees: false,
        cleanupAfterDays: 30,
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.autoPostReviews).toBe(false);
    expect(body.allowSelfReview).toBe(true);
    expect(body.minConfidence).toBe(90);
    expect(body.maxFindings).toBe(3);
    expect(body.cleanupMergedWorktrees).toBe(false);
    expect(body.cleanupAfterDays).toBe(30);
  });

  it("PATCH /agents/:id omitting the agent-policy fields leaves them at their defaults", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ selfHosted: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.autoPostReviews).toBe(true);
    expect(body.minConfidence).toBe(75);
  });
});

// ─── owner and Anthropic identity fields (PAI-2.5) ────────────────────────────

describe("admin API — owner and Anthropic identity fields (PAI-2.5)", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  function identityDeps(): AdminDeps {
    const base = makeMockDeps();
    return {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
                ownerEmail: "jane.doe@example.com",
                anthropicIdentityName: "shipwright-existing-agent",
                anthropicServiceAccountId: "svac_01ABC",
                anthropicFederationRuleId: "fdrl_01XYZ",
                k8sServiceAccountName: "agent-existing-agent",
              }
            : null,
      },
    };
  }

  it("GET /agents/:id returns ownerEmail, anthropicIdentityName, anthropicServiceAccountId and anthropicFederationRuleId when set", async () => {
    const app = createAdminApp(identityDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ownerEmail).toBe("jane.doe@example.com");
    expect(body.anthropicIdentityName).toBe("shipwright-existing-agent");
    expect(body.anthropicServiceAccountId).toBe("svac_01ABC");
    expect(body.anthropicFederationRuleId).toBe("fdrl_01XYZ");
  });

  it("GET /agents/:id returns all four identity fields as null when unset", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ownerEmail).toBeNull();
    expect(body.anthropicIdentityName).toBeNull();
    expect(body.anthropicServiceAccountId).toBeNull();
    expect(body.anthropicFederationRuleId).toBeNull();
  });

  it("GET /agents/:id never exposes k8sServiceAccountName", async () => {
    const app = createAdminApp(identityDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect("k8sServiceAccountName" in body).toBe(false);
  });

  it("GET /agents list route still omits the identity fields", async () => {
    const base = identityDeps();
    const app = createAdminApp({
      ...base,
      agentService: {
        ...base.agentService,
        list: async () => [
          {
            id: AGENT_ID,
            name: "Existing Agent",
            selfHosted: false,
            specialty: "coding",
            ownerEmail: "jane.doe@example.com",
            anthropicIdentityName: "shipwright-existing-agent",
            anthropicServiceAccountId: "svac_01ABC",
            anthropicFederationRuleId: "fdrl_01XYZ",
            k8sServiceAccountName: "agent-existing-agent",
          },
        ],
      },
    });
    const res = await app.request("/agents", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const [row] = await res.json();
    expect("ownerEmail" in row).toBe(false);
    expect("anthropicServiceAccountId" in row).toBe(false);
  });
});

// ─── specialty field smoke tests ───────────────────────────────────────────────

describe("admin API — specialty field", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("GET /agents includes specialty in each list entry", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request("/agents", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body[0].specialty).toBe("coding");
  });

  it("GET /agents/:id includes specialty in the full record", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.specialty).toBe("coding");
  });

  it.each([["exposes the owning accountId", "acct-a", "acct-a"]])(
    "GET /agents/:id %s",
    async (_name, stored, expected) => {
      const base = makeMockDeps();
      const deps: AdminDeps = {
        ...base,
        agentService: {
          ...base.agentService,
          getDetail: async (id: string) => ({
            ...(await base.agentService.getDetail(id))!,
            ...(stored !== undefined ? { accountId: stored } : {}),
          }),
        },
      };
      const res = await createAdminApp(deps).request(`/agents/${AGENT_ID}`, {
        headers: { Cookie: `admin_session=${cookie}` },
      });
      expect(res.status).toBe(200);
      expect((await res.json()).accountId).toBe(expected);
    },
  );
});

// ─── missingRequiredEnv field smoke tests (ATS-4.2) ────────────────────────────

describe("admin API — missingRequiredEnv field", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("GET /agents/:id includes an empty missingRequiredEnv array when nothing is missing", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.missingRequiredEnv)).toBe(true);
    expect(body.missingRequiredEnv).toEqual([]);
  });

  it("GET /agents/:id surfaces missing required env keys by name only — no values in the raw response JSON", async () => {
    const base = makeMockDeps();
    const SECRET_VALUE = "sk-super-secret-decrypted-value";
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
              }
            : null,
      },
      // Sanity: even if the env service were consulted, it must never leak a
      // decrypted value into this route's response — it isn't consulted at
      // all by GET /agents/:id, but assert the raw JSON is clean regardless.
      agentEnvService: {
        ...base.agentEnvService,
        getByAgentId: async () => ({
          env: { CLAUDE_CODE_OAUTH_TOKEN: SECRET_VALUE },
          secretKeys: ["CLAUDE_CODE_OAUTH_TOKEN"],
        }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain(SECRET_VALUE);
    const body = JSON.parse(rawText);
    expect(body.missingRequiredEnv).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });
});

// ─── repos field smoke tests ──────────────────────────────────────────────────

describe("admin API — repos field", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("PATCH /agents/:id with repos: ['my-repo'] returns 400 (missing org)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ repos: ["my-repo"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/org\/repo/i);
  });

  it("PATCH /agents/:id with repos: ['my-org/my-repo'] returns 200", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
              }
            : null,
        updateSelfHosted: async (
          id: string,
          input: { selfHosted?: boolean; repos?: string[] },
        ) => ({
          id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: input.selfHosted ?? false,
          repos: input.repos ?? [],
          reviewAuthorAllowlist: [],
          patchAuthorAllowlist: [],
          restrictSlackToMembers: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          missingRequiredEnv: [],
        }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ repos: ["my-org/my-repo"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.repos).toEqual(["my-org/my-repo"]);
  });

  it("PATCH /agents/:id with repos: [] clears repos and returns 200 with repos: []", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: ["my-org/my-repo"],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
              }
            : null,
        updateSelfHosted: async (
          id: string,
          input: { selfHosted?: boolean; repos?: string[] },
        ) => ({
          id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: input.selfHosted ?? false,
          repos: input.repos ?? [],
          reviewAuthorAllowlist: [],
          patchAuthorAllowlist: [],
          restrictSlackToMembers: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          missingRequiredEnv: [],
        }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ repos: [] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.repos).toEqual([]);
  });

  it("GET /agents/:id returns repos field (empty array for existing agents)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.repos)).toBe(true);
    expect(body.repos).toEqual([]);
  });
});

// ─── reviewAuthorAllowlist field smoke tests ──────────────────────────────────
// DBR-2.4: the legacy authorAllowlist column/field has been removed —
// reviewAuthorAllowlist is now the sole allowlist field on create/patch/get.

describe("admin API — reviewAuthorAllowlist field", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("PATCH /agents/:id with reviewAuthorAllowlist: ['not valid'] returns 400 (invalid login)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ reviewAuthorAllowlist: ["not valid"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/github login/i);
  });

  it("PATCH /agents/:id with reviewAuthorAllowlist: ['octocat'] returns 200", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
              }
            : null,
        updateSelfHosted: async (
          id: string,
          input: {
            selfHosted?: boolean;
            repos?: string[];
            reviewAuthorAllowlist?: string[];
          },
        ) => ({
          id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: input.selfHosted ?? false,
          repos: input.repos ?? [],
          reviewAuthorAllowlist: input.reviewAuthorAllowlist ?? [],
          patchAuthorAllowlist: [],
          restrictSlackToMembers: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          missingRequiredEnv: [],
        }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ reviewAuthorAllowlist: ["octocat"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reviewAuthorAllowlist).toEqual(["octocat"]);
  });

  it("PATCH /agents/:id with reviewAuthorAllowlist: [] clears it and returns 200 with reviewAuthorAllowlist: []", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: ["octocat"],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
              }
            : null,
        updateSelfHosted: async (
          id: string,
          input: {
            selfHosted?: boolean;
            repos?: string[];
            reviewAuthorAllowlist?: string[];
          },
        ) => ({
          id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: input.selfHosted ?? false,
          repos: input.repos ?? [],
          reviewAuthorAllowlist: input.reviewAuthorAllowlist ?? [],
          patchAuthorAllowlist: [],
          restrictSlackToMembers: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          missingRequiredEnv: [],
        }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ reviewAuthorAllowlist: [] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reviewAuthorAllowlist).toEqual([]);
  });

  it("GET /agents/:id returns reviewAuthorAllowlist field (empty array for existing agents)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.reviewAuthorAllowlist)).toBe(true);
    expect(body.reviewAuthorAllowlist).toEqual([]);
  });

  // ─── DBR-2.4 regression: the legacy field must be gone for good ───────────

  it("GET /agents/:id response does not include the removed authorAllowlist field", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty("authorAllowlist");
  });

  it("PATCH /agents/:id response does not include the removed authorAllowlist field", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
              }
            : null,
        updateSelfHosted: async (
          id: string,
          input: { selfHosted?: boolean; reviewAuthorAllowlist?: string[] },
        ) => ({
          id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: input.selfHosted ?? false,
          repos: [],
          reviewAuthorAllowlist: input.reviewAuthorAllowlist ?? [],
          patchAuthorAllowlist: [],
          restrictSlackToMembers: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          missingRequiredEnv: [],
        }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ reviewAuthorAllowlist: ["octocat"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty("authorAllowlist");
  });
});

// ─── patchAuthorAllowlist field smoke tests (DBR-1.1) ─────────────────────────
// patchAuthorAllowlist is independent of reviewAuthorAllowlist. Every case
// below sends a *valid* reviewAuthorAllowlist alongside it, so a 400 can
// only have come from patchAuthorAllowlist's own isGithubLogin refine — drop
// that refine on either schema and these fail.

describe("admin API — patchAuthorAllowlist field", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("PATCH /agents/:id with patchAuthorAllowlist: ['not valid'] returns 400 (invalid login)", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({
        reviewAuthorAllowlist: ["octocat"],
        patchAuthorAllowlist: ["not valid"],
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/github login/i);
  });

  it("PATCH /agents/:id with patchAuthorAllowlist: ['octocat'] returns 200", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
              }
            : null,
        updateSelfHosted: async (
          id: string,
          input: {
            selfHosted?: boolean;
            repos?: string[];
            patchAuthorAllowlist?: string[];
          },
        ) => ({
          id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: input.selfHosted ?? false,
          repos: input.repos ?? [],
          reviewAuthorAllowlist: [],
          patchAuthorAllowlist: input.patchAuthorAllowlist ?? [],
          restrictSlackToMembers: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          missingRequiredEnv: [],
        }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ patchAuthorAllowlist: ["octocat"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.patchAuthorAllowlist).toEqual(["octocat"]);
  });
});

// ─── trialExpiresAt / trialExpiryWarnedAt fields (ATE-1.1) ───────────────────
// trialExpiresAt is a user-settable nullable scalar wired through PATCH/GET
// /agents/:id, following the slackId pattern. trialExpiryWarnedAt is GET-only
// (written internally by ATE-2.1's warning check, not yet built) — it is
// deliberately absent from PatchAgentBodySchema, so a PATCH body can never
// set it.

describe("admin API — trialExpiresAt field", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("GET /agents/:id returns trialExpiresAt: null and trialExpiryWarnedAt: null for an agent that never set them", async () => {
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.trialExpiresAt).toBe(null);
    expect(body.trialExpiryWarnedAt).toBe(null);
  });

  it("PATCH /agents/:id with {trialExpiresAt} sets it, and a subsequent GET reflects it", async () => {
    // In-memory agent row shared between the PATCH and the follow-up GET, to
    // exercise real persistence semantics rather than just response echo.
    let trialExpiresAt: Date | null = null;
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
                trialExpiresAt,
                trialExpiryWarnedAt: null,
              }
            : null,
        updateSelfHosted: async (
          id: string,
          input: { selfHosted?: boolean; trialExpiresAt?: Date | null },
        ) => {
          if (input.trialExpiresAt !== undefined) {
            trialExpiresAt = input.trialExpiresAt;
          }
          return {
            id,
            name: "Existing Agent",
            slackId: null,
            selfHosted: input.selfHosted ?? false,
            repos: [],
            reviewAuthorAllowlist: [],
            patchAuthorAllowlist: [],
            restrictSlackToMembers: false,
            specialty: "coding",
            createdAt: new Date("2024-01-01"),
            updatedAt: new Date("2024-01-01"),
            missingRequiredEnv: [],
            trialExpiresAt,
            trialExpiryWarnedAt: null,
          };
        },
      },
    };
    const app = createAdminApp(deps);

    const patchRes = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ trialExpiresAt: "2026-12-01T00:00:00Z" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.trialExpiresAt).toBe("2026-12-01T00:00:00.000Z");

    const getRes = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.trialExpiresAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("PATCH /agents/:id with {trialExpiresAt: null} clears it, and a subsequent GET reflects null", async () => {
    let trialExpiresAt: Date | null = new Date("2026-12-01T00:00:00Z");
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? {
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
                trialExpiresAt,
                trialExpiryWarnedAt: null,
              }
            : null,
        updateSelfHosted: async (
          id: string,
          input: { selfHosted?: boolean; trialExpiresAt?: Date | null },
        ) => {
          if (input.trialExpiresAt !== undefined) {
            trialExpiresAt = input.trialExpiresAt;
          }
          return {
            id,
            name: "Existing Agent",
            slackId: null,
            selfHosted: input.selfHosted ?? false,
            repos: [],
            reviewAuthorAllowlist: [],
            patchAuthorAllowlist: [],
            restrictSlackToMembers: false,
            specialty: "coding",
            createdAt: new Date("2024-01-01"),
            updatedAt: new Date("2024-01-01"),
            missingRequiredEnv: [],
            trialExpiresAt,
            trialExpiryWarnedAt: null,
          };
        },
      },
    };
    const app = createAdminApp(deps);

    const patchRes = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ trialExpiresAt: null }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.trialExpiresAt).toBe(null);

    const getRes = await app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.trialExpiresAt).toBe(null);
  });

  it("PATCH /agents/:id omitting trialExpiresAt does not pass it to the service (existing value untouched)", async () => {
    const base = makeMockDeps();
    let capturedInput: { selfHosted?: boolean; trialExpiresAt?: Date | null } =
      {};
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        updateSelfHosted: async (
          id: string,
          input: { selfHosted?: boolean; trialExpiresAt?: Date | null },
        ) => {
          capturedInput = input;
          return {
            id,
            name: "Existing Agent",
            slackId: null,
            selfHosted: input.selfHosted ?? false,
            repos: [],
            reviewAuthorAllowlist: [],
            patchAuthorAllowlist: [],
            restrictSlackToMembers: false,
            specialty: "coding",
            createdAt: new Date("2024-01-01"),
            updatedAt: new Date("2024-01-01"),
            missingRequiredEnv: [],
            // The service layer would echo back the persisted (untouched)
            // value here — simulated directly since this mock has no state.
            trialExpiresAt: new Date("2026-12-01T00:00:00Z"),
            trialExpiryWarnedAt: null,
          };
        },
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ selfHosted: true }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    expect("trialExpiresAt" in capturedInput).toBe(false);
    const body = await res.json();
    expect(body.trialExpiresAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("PATCH /agents/:id with {trialExpiresAt} does not accept trialExpiryWarnedAt in the body (read-only field ignored)", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        updateSelfHosted: async (
          id: string,
          input: { selfHosted?: boolean },
        ) => ({
          id,
          name: "Existing Agent",
          slackId: null,
          selfHosted: input.selfHosted ?? false,
          repos: [],
          reviewAuthorAllowlist: [],
          patchAuthorAllowlist: [],
          restrictSlackToMembers: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          missingRequiredEnv: [],
          trialExpiresAt: null,
          // trialExpiryWarnedAt stays null regardless of what the request
          // body contains — it isn't part of PatchAgentBodySchema at all.
          trialExpiryWarnedAt: null,
        }),
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({
        trialExpiresAt: "2026-12-01T00:00:00Z",
        trialExpiryWarnedAt: "2026-11-01T00:00:00Z",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.trialExpiryWarnedAt).toBe(null);
  });
});

// ─── Cron runs smoke tests ────────────────────────────────────────────────────

describe("admin API — cron runs", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("POST /agents/:id/crons/:cronId/runs returns 201 with run record", async () => {
    const deps = makeMockDepsWithRunService();
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      method: "POST",
      body: JSON.stringify({
        startedAt: "2026-01-01T08:00:00.000Z",
        skipped: false,
        outcome: "success",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.run).toBeDefined();
    expect(body.run.id).toBeDefined();
    expect(body.run.cronId).toBe(CRON_ID);
    expect(body.run.agentId).toBe(AGENT_ID);
  });

  it("POST /agents/:id/crons/:cronId/runs accepts and round-trips an optional phaseId", async () => {
    const deps = makeMockDepsWithRunService({ phaseId: "phase-cron-1" });
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      method: "POST",
      body: JSON.stringify({
        startedAt: "2026-01-01T08:00:00.000Z",
        skipped: false,
        outcome: "success",
        phaseId: "phase-cron-1",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.run.phaseId).toBe("phase-cron-1");
  });

  it("POST /agents/:id/crons/:cronId/runs without phaseId returns phaseId: null (legacy behavior)", async () => {
    const deps = makeMockDepsWithRunService();
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      method: "POST",
      body: JSON.stringify({
        startedAt: "2026-01-01T08:00:00.000Z",
        skipped: false,
        outcome: "success",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.run.phaseId).toBeNull();
  });

  it("POST /agents/:id/crons/:cronId/runs accepts and round-trips itemType/itemId for a task item", async () => {
    const deps = makeMockDepsWithRunService({
      itemType: "task",
      itemId: "WLS-2.2",
    });
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      method: "POST",
      body: JSON.stringify({
        startedAt: "2026-01-01T08:00:00.000Z",
        skipped: false,
        outcome: "success",
        itemType: "task",
        itemId: "WLS-2.2",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.run.itemType).toBe("task");
    expect(body.run.itemId).toBe("WLS-2.2");
  });

  it("POST /agents/:id/crons/:cronId/runs accepts and round-trips itemType/itemId for a PR item", async () => {
    const deps = makeMockDepsWithRunService({
      itemType: "pr",
      itemId: "acme/x#123",
    });
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      method: "POST",
      body: JSON.stringify({
        startedAt: "2026-01-01T08:00:00.000Z",
        skipped: false,
        outcome: "success",
        itemType: "pr",
        itemId: "acme/x#123",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.run.itemType).toBe("pr");
    expect(body.run.itemId).toBe("acme/x#123");
  });

  it("POST /agents/:id/crons/:cronId/runs without itemType/itemId returns both null (skipped tick with no dispatch)", async () => {
    const deps = makeMockDepsWithRunService();
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      method: "POST",
      body: JSON.stringify({
        startedAt: "2026-01-01T08:00:00.000Z",
        skipped: false,
        outcome: "success",
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.run.itemType).toBeNull();
    expect(body.run.itemId).toBeNull();
  });

  it("POST /agents/:id/crons/:cronId/runs returns 404 for unknown cronId", async () => {
    const deps = makeMockDepsWithRunService({ notFound: true });
    const app = createAdminApp(deps);
    const res = await app.request(
      `/agents/${AGENT_ID}/crons/nonexistent-cron/runs`,
      {
        method: "POST",
        body: JSON.stringify({
          startedAt: "2026-01-01T08:00:00.000Z",
          skipped: false,
        }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(404);
  });

  it("GET /agents/:id/crons/:cronId/runs returns 200 with paginated list", async () => {
    const deps = makeMockDepsWithRunService();
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.items)).toBe(true);
    expect(typeof body.total).toBe("number");
    expect(typeof body.limit).toBe("number");
    expect(typeof body.offset).toBe("number");
    // phaseId is exposed per run (null for legacy/no-phase runs)
    expect(body.items[0].phaseId).toBeNull();
  });

  it("GET /agents/:id/crons/:cronId/runs accepts itemId and phaseId query params end-to-end", async () => {
    const base = makeMockDepsWithRunService();
    const listCalls: Array<{
      cronId: string;
      agentId: string;
      opts: unknown;
    }> = [];
    const deps: AdminDeps = {
      ...base,
      agentCronRunService: {
        ...base.agentCronRunService,
        list: async (cronId, agentId, opts) => {
          listCalls.push({ cronId, agentId, opts });
          return {
            items: [],
            total: 0,
            limit: opts?.limit ?? 20,
            offset: opts?.offset ?? 0,
          };
        },
      },
    };
    const app = createAdminApp(deps);

    const res = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs?itemId=acme%2Fx%23123&phaseId=phase-cron-review`,
      { headers: { Cookie: `admin_session=${cookie}` } },
    );

    expect(res.status).toBe(200);
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0].opts).toMatchObject({
      itemId: "acme/x#123",
      phaseId: "phase-cron-review",
    });
  });

  it("GET /agents/:id/crons/:cronId/runs omits itemId/phaseId from list() opts when not passed as query params", async () => {
    const base = makeMockDepsWithRunService();
    const listCalls: Array<{ opts: unknown }> = [];
    const deps: AdminDeps = {
      ...base,
      agentCronRunService: {
        ...base.agentCronRunService,
        list: async (_cronId, _agentId, opts) => {
          listCalls.push({ opts });
          return {
            items: [],
            total: 0,
            limit: opts?.limit ?? 20,
            offset: opts?.offset ?? 0,
          };
        },
      },
    };
    const app = createAdminApp(deps);

    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });

    expect(res.status).toBe(200);
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0].opts).toMatchObject({
      itemId: undefined,
      phaseId: undefined,
    });
  });

  it("GET /agents/:id/crons/:cronId/runs exposes phaseId when the run has one", async () => {
    const deps = makeMockDepsWithRunService({ phaseId: "phase-cron-review" });
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0].phaseId).toBe("phase-cron-review");
  });

  it("GET /agents/:id/crons/:cronId/runs exposes itemType/itemId when the run has them", async () => {
    const deps = makeMockDepsWithRunService({
      itemType: "pr",
      itemId: "acme/x#123",
    });
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0].itemType).toBe("pr");
    expect(body.items[0].itemId).toBe("acme/x#123");
  });

  it("GET /agents/:id/crons/:cronId/runs returns itemType/itemId: null for runs without them", async () => {
    const deps = makeMockDepsWithRunService();
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0].itemType).toBeNull();
    expect(body.items[0].itemId).toBeNull();
  });

  it("GET /agents/:id/crons/:cronId/runs includes modelBreakdown in each item", async () => {
    const deps = makeMockDepsWithRunService({
      modelBreakdown: [
        {
          model: "claude-sonnet-4-5",
          inputTokens: 200,
          outputTokens: 100,
          cacheReadTokens: 8,
          cacheCreationTokens: 4,
          costUsd: 0.002,
        },
        {
          model: "claude-haiku-4-5",
          inputTokens: 50,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          costUsd: 0.0005,
        },
      ],
    });
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items).toHaveLength(1);
    expect(Array.isArray(body.items[0].modelBreakdown)).toBe(true);
    expect(body.items[0].modelBreakdown).toHaveLength(2);
    expect(body.items[0].modelBreakdown[0]).toEqual({
      model: "claude-sonnet-4-5",
      inputTokens: 200,
      outputTokens: 100,
      cacheReadTokens: 8,
      cacheCreationTokens: 4,
      costUsd: 0.002,
    });
  });

  it("PATCH /agents/:id/crons/:cronId/runs/:runId returns 200 with updated run including token fields", async () => {
    const deps = makeMockDepsWithRunService();
    const app = createAdminApp(deps);
    const res = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          completedAt: "2026-01-01T08:05:00.000Z",
          outcome: "success",
          modelBreakdown: [
            {
              model: "claude-sonnet-4-5",
              inputTokens: 1000,
              outputTokens: 500,
              cacheReadTokens: 100,
              cacheCreationTokens: 50,
              costUsd: 0.01,
            },
          ],
        }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.run).toBeDefined();
    expect(body.run.id).toBe(RUN_ID);
    expect(body.run.inputTokens).toBe(1000);
    expect(body.run.outputTokens).toBe(500);
  });

  it("PATCH /agents/:id/crons/:cronId/runs/:runId returns 404 when ownership check fails", async () => {
    const deps = makeMockDepsWithRunService({ notFound: true });
    const app = createAdminApp(deps);
    const res = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({ outcome: "success" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(404);
  });

  it("PATCH /agents/:id/crons/:cronId/runs/:runId returns 404 when runId belongs to a different cronId (cross-cron access)", async () => {
    // Run belongs to CRON_ID, but the request URL uses a different cronId (cron-other-999).
    // The service must enforce cronId ownership and throw NotFoundError.
    const CRON_OTHER_ID = "cron-other-999";
    const deps = makeMockDepsWithRunService({ wrongCronId: CRON_OTHER_ID });
    const app = createAdminApp(deps);
    const res = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_OTHER_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({ outcome: "success" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    // cronId in URL doesn't match the run's actual cronId — must 404
    expect(res.status).toBe(404);
  });

  it("PATCH /agents/:id/crons/:cronId/runs/:runId with empty body returns 400", async () => {
    const deps = makeMockDepsWithRunService();
    const app = createAdminApp(deps);
    const res = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({}),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(400);
  });

  it("PATCH then GET /agents/:id/crons/:cronId/runs/:runId round trips sessionId", async () => {
    const deps = makeMockDepsWithStatefulRunService();
    const app = createAdminApp(deps);

    const patchRes = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({ sessionId: "session-abc-123" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.run.sessionId).toBe("session-abc-123");

    const listRes = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs`,
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.items[0].sessionId).toBe("session-abc-123");
  });

  it("PATCH then GET /agents/:id/crons/:cronId/runs/:runId round trips lastHeartbeatAt", async () => {
    const deps = makeMockDepsWithStatefulRunService();
    const app = createAdminApp(deps);

    const patchRes = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          lastHeartbeatAt: "2026-01-01T08:00:03.000Z",
        }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.run.lastHeartbeatAt).toBe("2026-01-01T08:00:03.000Z");

    const listRes = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs`,
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.items[0].lastHeartbeatAt).toBe("2026-01-01T08:00:03.000Z");
  });

  it("PATCH /agents/:id/crons/:cronId/runs/:runId clears lastHeartbeatAt when explicitly set to null", async () => {
    const deps = makeMockDepsWithStatefulRunService();
    const app = createAdminApp(deps);

    await app.request(`/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ lastHeartbeatAt: "2026-01-01T08:00:03.000Z" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    const clearRes = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({ lastHeartbeatAt: null }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(clearRes.status).toBe(200);
    const clearBody = await clearRes.json();
    expect(clearBody.run.lastHeartbeatAt).toBeNull();
  });

  it("PATCH /agents/:id/crons/:cronId/runs/:runId forwards run telemetry + skillUsage to the service and serializes the new fields", async () => {
    const { deps, calls } = makeMockDepsWithTelemetryRunService();
    const app = createAdminApp(deps);
    const skillRow = {
      kind: "skill",
      name: "shipwright:task-store",
      invocations: 1,
      turns: 3,
      inputTokens: 12,
      outputTokens: 100,
      cacheReadTokens: 219_200,
      cacheCreationTokens: 9_300,
      invokeContextDelta: 9_103,
    };
    const res = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          outcome: "completed",
          contextBaseline: {
            model: "claude-sonnet-4-6",
            contextTokens: 79_188,
            inputTokens: 2,
            cacheCreationTokens: 41_415,
            cacheReadTokens: 37_771,
          },
          turns: 12,
          toolCalls: 7,
          contextFingerprint: "abc123def456",
          pluginVersion: "1.363.0",
          claudeCodeVersion: "2.1.285",
          skillUsage: [skillRow],
        }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      contextBaseline: {
        model: "claude-sonnet-4-6",
        contextTokens: 79_188,
        inputTokens: 2,
        cacheCreationTokens: 41_415,
        cacheReadTokens: 37_771,
      },
      turns: 12,
      toolCalls: 7,
      contextFingerprint: "abc123def456",
      pluginVersion: "1.363.0",
      claudeCodeVersion: "2.1.285",
      skillUsage: [skillRow],
    });
    const body = await res.json();
    expect(body.run.contextBaseline).toEqual({
      model: "claude-sonnet-4-6",
      contextTokens: 79_188,
      inputTokens: 2,
      cacheCreationTokens: 41_415,
      cacheReadTokens: 37_771,
    });
    expect(body.run.turns).toBe(12);
    expect(body.run.toolCalls).toBe(7);
    expect(body.run.contextFingerprint).toBe("abc123def456");
    expect(body.run.pluginVersion).toBe("1.363.0");
    expect(body.run.claudeCodeVersion).toBe("2.1.285");
  });

  it("PATCH /agents/:id/crons/:cronId/runs/:runId from a pre-telemetry agent build succeeds and serializes telemetry as null", async () => {
    const { deps, calls } = makeMockDepsWithTelemetryRunService();
    const app = createAdminApp(deps);
    const res = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({ outcome: "completed" }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    for (const key of [
      "contextBaseline",
      "turns",
      "toolCalls",
      "contextFingerprint",
      "pluginVersion",
      "claudeCodeVersion",
      "skillUsage",
    ]) {
      expect(key in calls[0]).toBe(false);
    }
    const body = await res.json();
    expect(body.run.contextBaseline).toBeNull();
    expect(body.run.turns).toBeNull();
    expect(body.run.toolCalls).toBeNull();
    expect(body.run.contextFingerprint).toBeNull();
    expect(body.run.pluginVersion).toBeNull();
    expect(body.run.claudeCodeVersion).toBeNull();
  });

  it("PATCH /agents/:id/crons/:cronId/runs/:runId rejects a skillUsage row with an unknown kind (400)", async () => {
    const { deps, calls } = makeMockDepsWithTelemetryRunService();
    const app = createAdminApp(deps);
    const res = await app.request(
      `/agents/${AGENT_ID}/crons/${CRON_ID}/runs/${RUN_ID}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          skillUsage: [
            {
              kind: "bogus",
              name: "x",
              invocations: 1,
              turns: 1,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
          ],
        }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("GET /agents/:id/crons/summary response includes lastRun and runCountToday", async () => {
    const deps = makeMockDepsWithRunSummary();
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/summary`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.crons)).toBe(true);
    expect(body.crons).toHaveLength(1);
    const cron = body.crons[0];
    expect("lastRun" in cron).toBe(true);
    expect("runCountToday" in cron).toBe(true);
    expect(typeof cron.runCountToday).toBe("number");
  });

  it("GET /agents/:id/crons/summary response includes parentCronId — null for a top-level cron, set for a parented one", async () => {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      agentCronJobService: {
        ...base.agentCronJobService,
        listWithRunSummary: async () => [
          {
            id: CRON_ID,
            agentId: AGENT_ID,
            source: "custom",
            schedule: "0 9 * * 1-5",
            prompt: "daily standup",
            channel: "C123",
            user: null,
            silent: false,
            enabled: true,
            preCheck: null,
            name: null,
            system: false,
            parentCronId: null,
            lockdownDisabledAt: null,
            runRequestedAt: null,
            runRequestedBy: null,
            createdAt: new Date("2024-01-01"),
            updatedAt: new Date("2024-01-01"),
            lastRun: null,
            runCountToday: 0,
          },
          {
            id: "cron-child-1",
            agentId: AGENT_ID,
            source: "custom",
            schedule: "0 9 * * 1-5",
            prompt: "phase-only child cron",
            channel: null,
            user: null,
            silent: true,
            enabled: true,
            preCheck: null,
            name: "shipwright-dev-task",
            system: true,
            lockdownDisabledAt: null,
            runRequestedAt: null,
            runRequestedBy: null,
            parentCronId: CRON_ID,
            createdAt: new Date("2024-01-01"),
            updatedAt: new Date("2024-01-01"),
            lastRun: null,
            runCountToday: 0,
          },
        ],
      },
    };
    const app = createAdminApp(deps);
    const res = await app.request(`/agents/${AGENT_ID}/crons/summary`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.crons).toHaveLength(2);
    const topLevel = body.crons.find((c: { id: string }) => c.id === CRON_ID);
    const child = body.crons.find(
      (c: { id: string }) => c.id === "cron-child-1",
    );
    expect(topLevel.parentCronId).toBeNull();
    expect(child.parentCronId).toBe(CRON_ID);
  });
});

// ─── Mock factories for run service tests ────────────────────────────────────

function makeMockDepsWithRunService(opts?: {
  notFound?: boolean;
  /** If set, patch() throws NotFoundError when called with this cronId (simulates cross-cron access). */
  wrongCronId?: string;
  /** If set, list() returns this modelBreakdown array on the mock run. */
  modelBreakdown?: Array<{
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    costUsd: number;
  }>;
  /** If set, create()/list() return this phaseId on the mock run; defaults to null. */
  phaseId?: string | null;
  /** If set, create()/list() return this itemType on the mock run; defaults to null. */
  itemType?: string | null;
  /** If set, create()/list() return this itemId on the mock run; defaults to null. */
  itemId?: string | null;
}): AdminDeps {
  const mockRun = {
    id: RUN_ID,
    cronId: CRON_ID,
    agentId: AGENT_ID,
    startedAt: new Date("2026-01-01T08:00:00.000Z"),
    completedAt: null,
    skipped: false,
    skipReason: null,
    outcome: "success",
    error: null,
    itemType: opts?.itemType ?? null,
    itemId: opts?.itemId ?? null,
    commandVariant: null,
    sessionId: null,
    lastHeartbeatAt: null,
    baselineModel: null,
    baselineContextTokens: null,
    baselineInputTokens: null,
    baselineCacheCreationTokens: null,
    baselineCacheReadTokens: null,
    turns: null,
    toolCalls: null,
    contextFingerprint: null,
    pluginVersion: null,
    claudeCodeVersion: null,
    phaseId: opts?.phaseId ?? null,
    createdAt: new Date("2026-01-01T08:00:00.000Z"),
  };

  const mockRunWithBreakdown = {
    ...mockRun,
    modelBreakdown: (opts?.modelBreakdown ?? []).map((entry, i) => ({
      id: `breakdown-${i}`,
      cronRunId: RUN_ID,
      ...entry,
    })),
  };

  const base = makeMockDeps();
  return {
    ...base,
    agentCronRunService: {
      create: opts?.notFound
        ? async () => {
            throw new (await import("./errors.ts")).NotFoundError(
              "cron not found",
            );
          }
        : async () => mockRun,
      list: async () => ({
        items: [mockRunWithBreakdown],
        total: 1,
        limit: 20,
        offset: 0,
      }),
      patch: opts?.notFound
        ? async () => {
            throw new (await import("./errors.ts")).NotFoundError(
              "run not found",
            );
          }
        : opts?.wrongCronId !== undefined
          ? async (_runId: string, _agentId: string, cronId: string) => {
              // Simulate cronId validation: run belongs to CRON_ID; any other cronId → 404
              if (cronId !== CRON_ID) {
                throw new (await import("./errors.ts")).NotFoundError(
                  `cron run ${_runId} not found`,
                );
              }
              return { ...mockRun, modelBreakdown: [] };
            }
          : async () => ({
              ...mockRun,
              completedAt: new Date("2026-01-01T08:05:00.000Z"),
              outcome: "success",
              modelBreakdown: [
                {
                  id: "breakdown-0",
                  cronRunId: RUN_ID,
                  model: "claude-sonnet-4-5",
                  inputTokens: 1000,
                  outputTokens: 500,
                  cacheReadTokens: 100,
                  cacheCreationTokens: 50,
                  costUsd: 0.01,
                },
              ],
            }),
    },
  };
}

/**
 * Like makeMockDepsWithRunService, but patch()/list() share a mutable
 * in-memory run record so a PATCH followed by a GET reflects the write —
 * used to exercise round-trip behavior (e.g. sessionId persistence) that a
 * fixed-return mock can't verify.
 */
function makeMockDepsWithStatefulRunService(): AdminDeps {
  const state: { run: Record<string, unknown> } = {
    run: {
      id: RUN_ID,
      cronId: CRON_ID,
      agentId: AGENT_ID,
      startedAt: new Date("2026-01-01T08:00:00.000Z"),
      completedAt: null,
      skipped: false,
      skipReason: null,
      outcome: "success",
      error: null,
      itemType: null,
      itemId: null,
      sessionId: null,
      lastHeartbeatAt: null,
      baselineModel: null,
      baselineContextTokens: null,
      baselineInputTokens: null,
      baselineCacheCreationTokens: null,
      baselineCacheReadTokens: null,
      turns: null,
      toolCalls: null,
      contextFingerprint: null,
      pluginVersion: null,
      claudeCodeVersion: null,
      phaseId: null,
      createdAt: new Date("2026-01-01T08:00:00.000Z"),
      modelBreakdown: [],
    },
  };

  const base = makeMockDeps();
  return {
    ...base,
    agentCronRunService: {
      create: async () => state.run as never,
      list: async () => ({
        items: [state.run as never],
        total: 1,
        limit: 20,
        offset: 0,
      }),
      patch: async (
        _runId: string,
        _agentId: string,
        _cronId: string,
        input: { sessionId?: string | null; lastHeartbeatAt?: Date | null },
      ) => {
        if (input.sessionId !== undefined) {
          state.run = { ...state.run, sessionId: input.sessionId };
        }
        if (input.lastHeartbeatAt !== undefined) {
          state.run = { ...state.run, lastHeartbeatAt: input.lastHeartbeatAt };
        }
        return state.run as never;
      },
    },
  };
}

/**
 * patch() records each input it receives and returns a run whose telemetry
 * columns mirror that input the way AgentCronRunService.patch() persists
 * them (contextBaseline spread onto baseline* columns) — so a smoke test can
 * assert both the route→service passthrough and the serialized shape.
 */
function makeMockDepsWithTelemetryRunService(): {
  deps: AdminDeps;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  const base = makeMockDeps();
  const deps: AdminDeps = {
    ...base,
    agentCronRunService: {
      ...base.agentCronRunService,
      patch: async (
        _runId: string,
        _agentId: string,
        _cronId: string,
        input: PatchAgentCronRunInput,
      ) => {
        calls.push({ ...input });
        return {
          id: RUN_ID,
          cronId: CRON_ID,
          agentId: AGENT_ID,
          startedAt: new Date("2026-01-01T08:00:00.000Z"),
          completedAt: null,
          skipped: false,
          skipReason: null,
          outcome: input.outcome ?? null,
          error: null,
          itemType: null,
          itemId: null,
          commandVariant: null,
          sessionId: null,
          lastHeartbeatAt: null,
          phaseId: null,
          createdAt: new Date("2026-01-01T08:00:00.000Z"),
          baselineModel: input.contextBaseline?.model ?? null,
          baselineContextTokens: input.contextBaseline?.contextTokens ?? null,
          baselineInputTokens: input.contextBaseline?.inputTokens ?? null,
          baselineCacheCreationTokens:
            input.contextBaseline?.cacheCreationTokens ?? null,
          baselineCacheReadTokens:
            input.contextBaseline?.cacheReadTokens ?? null,
          turns: input.turns ?? null,
          toolCalls: input.toolCalls ?? null,
          contextFingerprint: input.contextFingerprint ?? null,
          pluginVersion: input.pluginVersion ?? null,
          claudeCodeVersion: input.claudeCodeVersion ?? null,
          modelBreakdown: [],
        };
      },
    },
  };
  return { deps, calls };
}

function makeMockDepsWithRunSummary(): AdminDeps {
  const base = makeMockDeps();
  return {
    ...base,
    agentCronJobService: {
      ...base.agentCronJobService,
      listWithRunSummary: async () => [
        {
          id: CRON_ID,
          agentId: AGENT_ID,
          source: "custom",
          schedule: "0 9 * * 1-5",
          prompt: "daily standup",
          channel: "C123",
          user: null,
          silent: false,
          enabled: true,
          preCheck: null,
          name: null,
          system: false,
          parentCronId: null,
          lockdownDisabledAt: null,
          runRequestedAt: null,
          runRequestedBy: null,
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          lastRun: {
            startedAt: new Date("2024-01-01T09:00:00.000Z"),
            completedAt: new Date("2024-01-01T09:00:05.000Z"),
            skipped: false,
            outcome: "success",
          },
          runCountToday: 3,
        },
      ],
    },
  };
}

describe("admin API — PATCH /agents/:id repo collisions", () => {
  it("repos with same-basename different-owner entries → 400 naming both repos", async () => {
    const cookie = await makeSessionCookie();
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ repos: ["acme/api", "globex/api"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("acme/api");
    expect(text).toContain("globex/api");
  });

  it("repos with the same owner and name listed twice are not a collision", async () => {
    const cookie = await makeSessionCookie();
    const app = createAdminApp(makeMockDeps());
    const res = await app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ repos: ["acme/api", "acme/web"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
  });
});

// ─── Non-admin (member) cookie scoping ─────────────────────────────────────────

describe("non-admin session cookie scoping", () => {
  const MEMBER_EMAIL = "member@example.com";
  let memberCookie: string;
  let adminCookie: string;

  beforeAll(async () => {
    const mk = (isAdmin: boolean) =>
      sign(
        {
          isAdmin,
          userId: "user-m",
          email: MEMBER_EMAIL,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        SESSION_SECRET,
        "HS256",
      );
    memberCookie = await mk(false);
    adminCookie = await mk(true);
  });

  function makeMemberDeps(): AdminDeps {
    const base = makeMockDeps();
    return {
      ...base,
      agentMemberService: {
        ...base.agentMemberService,
        exists: async (agentId: string, email: string) =>
          agentId === AGENT_ID && email === MEMBER_EMAIL,
        listByEmail: async (email: string) =>
          email === MEMBER_EMAIL
            ? [
                {
                  id: "m1",
                  agentId: AGENT_ID,
                  email,
                  memberId: "member-1",
                  createdAt: new Date("2024-01-01"),
                },
              ]
            : [],
      },
    };
  }

  const req = (
    app: ReturnType<typeof createAdminApp>,
    cookie: string,
    path: string,
    method = "GET",
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });

  it("GET /agents returns only member agents for a non-admin cookie", async () => {
    const app = createAdminApp(makeMemberDeps());
    const res = await req(app, memberCookie, "/agents");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    expect(body.map((a) => a.id)).toEqual([AGENT_ID]);
  });

  it("GET /agents returns all agents for an admin cookie", async () => {
    const app = createAdminApp(makeMemberDeps());
    const res = await req(app, adminCookie, "/agents");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    expect(body.length).toBeGreaterThan(1);
  });

  it("GET /agents/:id succeeds for a member agent", async () => {
    const app = createAdminApp(makeMemberDeps());
    const res = await req(app, memberCookie, `/agents/${AGENT_ID}`);
    expect(res.status).toBe(200);
  });

  it("GET/PATCH/DELETE on an agent outside membership return 403", async () => {
    const app = createAdminApp(makeMemberDeps());
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const res = await req(
        app,
        memberCookie,
        "/agents/agent-other-id",
        method,
        method === "PATCH" ? { selfHosted: true } : undefined,
      );
      expect(res.status).toBe(403);
    }
    expect(
      (await req(app, memberCookie, "/agents/agent-other-id/envs")).status,
    ).toBe(403);
  });

  it("POST /agents, POST /agents/reconcile, and cross-agent stats return 403", async () => {
    const app = createAdminApp(makeMemberDeps());
    expect(
      (
        await req(app, memberCookie, "/agents", "POST", {
          name: "x",
          specialty: "coding",
        })
      ).status,
    ).toBe(403);
    expect(
      (await req(app, memberCookie, "/agents/reconcile", "POST")).status,
    ).toBe(403);
    expect(
      (
        await req(
          app,
          memberCookie,
          "/agents/all/cron-runs/stats?from=2026-01-01&to=2026-01-02",
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          app,
          memberCookie,
          "/agents/chat-tokens/daily/stats?from=2026-01-01&to=2026-01-02",
        )
      ).status,
    ).toBe(403);
  });
});

// ─── SSP-4.2: account users create / delete their own agents ────────────────

describe("admin API — account users create and delete agents (SSP-4.2)", () => {
  const ACCOUNT_EMAIL = "owner@acct-a.example.com";
  const ACCOUNT_AGENT_ID = "agent-in-acct-a";

  async function accountCookie(email = ACCOUNT_EMAIL): Promise<string> {
    return sign(
      {
        isAdmin: false,
        userId: "user-acct",
        email,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
  }

  function makeAccountDeps(
    accountId: string | null,
    role: "owner" | "member" = "owner",
  ): {
    deps: AdminDeps;
    created: Array<Record<string, unknown>>;
  } {
    const base = makeMockDeps();
    const created: Array<Record<string, unknown>> = [];
    const deps: AdminDeps = {
      ...base,
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId,
        agentIds: accountId ? [ACCOUNT_AGENT_ID] : [],
        role,
      }),
      agentService: {
        ...base.agentService,
        create: async (input, tx) => {
          created.push(input as unknown as Record<string, unknown>);
          return base.agentService.create(input, tx);
        },
      },
    };
    return { deps, created };
  }

  const post = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    cookie: string,
  ) =>
    app.request("/agents", {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });

  it("account user creates an agent stamped with their own accountId and the default type", async () => {
    const { deps, created } = makeAccountDeps("acct-a");
    const res = await post(
      createAdminApp(deps),
      { name: "Mine", specialty: "coding" },
      await accountCookie(),
    );
    expect(res.status).toBe(200);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      accountId: "acct-a",
      specialty: getOwnerAgentSpecialty(),
    });
  });

  it("ignores a client-supplied accountId and specialty", async () => {
    const { deps, created } = makeAccountDeps("acct-a");
    const res = await post(
      createAdminApp(deps),
      { name: "Sneaky", specialty: "other-type", accountId: "acct-b" },
      await accountCookie(),
    );
    expect(res.status).toBe(200);
    expect(created[0]).toMatchObject({
      accountId: "acct-a",
      specialty: getOwnerAgentSpecialty(),
    });
  });

  it("an account member (not owner) gets 403 on create", async () => {
    const { deps, created } = makeAccountDeps("acct-a", "member");
    const res = await post(
      createAdminApp(deps),
      { name: "Nope", specialty: "coding", accountId: "acct-a" },
      await accountCookie(),
    );
    expect(res.status).toBe(403);
    expect(created).toHaveLength(0);
  });

  it("non-admin without an account (flag off / no membership) gets 403 on create", async () => {
    const { deps, created } = makeAccountDeps(null);
    const res = await post(
      createAdminApp(deps),
      { name: "Nope", specialty: "coding" },
      await accountCookie(),
    );
    expect(res.status).toBe(403);
    expect(created).toHaveLength(0);
  });

  // A transaction double answering the few queries createAgent() makes for
  // account assignment and the quota check.
  function fakeTx(accounts: string[], opts: { agents?: number } = {}) {
    return {
      account: {
        findMany: async () => accounts.map((id) => ({ id })),
      },
      $queryRaw: async () => [{ status: "active", maxAgents: 1 }],
      agent: { count: async () => opts.agents ?? 0 },
      agentEnv: { findMany: async () => [] },
    } as never;
  }

  function depsWithAccounts(
    accounts: string[],
    opts: { agents?: number } = {},
    accountId: string | null = "acct-a",
  ) {
    const made = makeAccountDeps(accountId);
    const tx = fakeTx(accounts, opts);
    made.deps = {
      ...made.deps,
      agentService: {
        ...made.deps.agentService,
        runTransaction: async (fn: (tx: never) => Promise<unknown>) => fn(tx),
      } as never,
    };
    return made;
  }

  it("platform admin create with no accounts is rejected: an agent needs an account", async () => {
    const { deps, created } = depsWithAccounts([]);
    const res = await post(
      createAdminApp(deps),
      { name: "Admin Made", specialty: "coding" },
      await makeSessionCookie(),
    );
    expect(res.status).toBe(400);
    expect(created).toEqual([]);
  });

  it("platform admin create with one account assigns it without asking", async () => {
    const { deps, created } = depsWithAccounts(["acct-only"]);
    const res = await post(
      createAdminApp(deps),
      { name: "Admin Made", specialty: "coding" },
      await makeSessionCookie(),
    );
    expect(res.status).toBe(200);
    expect(created[0]).toMatchObject({
      accountId: "acct-only",
      specialty: "coding",
    });
  });

  it("platform admin create with several accounts and none named is a clear 400", async () => {
    const { deps, created } = depsWithAccounts(["acct-a", "acct-b"]);
    const res = await post(
      createAdminApp(deps),
      { name: "Admin Made", specialty: "coding" },
      await makeSessionCookie(),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "Choose the account",
    );
    expect(created).toHaveLength(0);
  });

  it("platform admin create with several accounts uses the named account and type", async () => {
    const { deps, created } = depsWithAccounts(["acct-a", "acct-b"]);
    const res = await post(
      createAdminApp(deps),
      { name: "Admin Made", specialty: "coding", accountId: "acct-b" },
      await makeSessionCookie(),
    );
    expect(res.status).toBe(200);
    expect(created[0]).toMatchObject({
      accountId: "acct-b",
      specialty: "coding",
    });
  });

  it("platform admin is not limited by the account's agent limit", async () => {
    const { deps, created } = depsWithAccounts(["acct-a"], { agents: 5 });
    const res = await post(
      createAdminApp(deps),
      { name: "Admin Made", specialty: "coding" },
      await makeSessionCookie(),
    );
    expect(res.status).toBe(200);
    expect(created).toHaveLength(1);
  });

  it("an owner at the limit gets the neutral limit message", async () => {
    const { deps, created } = depsWithAccounts(["acct-a"], { agents: 1 });
    const res = await post(
      createAdminApp(deps),
      { name: "Mine", specialty: "coding" },
      await accountCookie(),
    );
    expect(res.status).toBe(403);
    const message = ((await res.json()) as { error: string }).error;
    expect(message).toContain("agent limit");
    expect(message.toLowerCase()).not.toContain("trial");
    expect(message).not.toContain("@");
    expect(created).toHaveLength(0);
  });

  it.each([
    ["quota_exceeded", "agent limit"],
    ["account_inactive", "not active"],
  ])("surfaces %s as a clear 403 error", async (code, fragment) => {
    const { deps } = makeAccountDeps("acct-a");
    const app = createAdminApp({
      ...deps,
      agentService: {
        ...deps.agentService,
        // Real createAgent() reports quota/inactive from inside the tx.
        runTransaction: async () => ({ ok: false, errorCode: code }) as never,
      },
    });
    const res = await post(
      app,
      { name: "Q", specialty: "coding" },
      await accountCookie(),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain(fragment);
  });

  // Management (here: DELETE) needs a platform admin or the owner of the
  // agent's own account; members and owners of other accounts are 403.
  const deleteAs = async (
    role: "owner" | "member",
    agentAccountId: string,
    callerAccountId = "acct-a",
  ) => {
    const { deps } = makeAccountDeps(callerAccountId, role);
    const base = deps.prisma;
    const app = createAdminApp({
      ...deps,
      agentService: {
        ...deps.agentService,
        getDetail: async (id: string) => {
          const detail = await deps.agentService.getDetail(AGENT_ID);
          return detail && { ...detail, id, accountId: agentAccountId };
        },
      },
      prisma: {
        ...base,
        agent: {
          ...base.agent,
          findUnique: async () => ({
            id: ACCOUNT_AGENT_ID,
            name: "Mine",
            slackId: null,
            selfHosted: true,
            repos: [],
            createdAt: new Date("2024-01-01"),
            updatedAt: new Date("2024-01-01"),
          }),
        },
      } as unknown as AdminDeps["prisma"],
    });
    return app.request(`/agents/${ACCOUNT_AGENT_ID}`, {
      method: "DELETE",
      headers: { Cookie: `admin_session=${await accountCookie()}` },
    });
  };

  it("account owner can delete an agent in their own account", async () => {
    expect((await deleteAs("owner", "acct-a")).status).toBe(200);
  });

  it("account member gets 403 deleting an agent in their own account", async () => {
    expect((await deleteAs("member", "acct-a")).status).toBe(403);
  });

  it("owner of another account gets 403 even when they hold access to the agent", async () => {
    expect((await deleteAs("owner", "acct-b")).status).toBe(403);
  });

  it("account member can still read the agent (GET) in their account scope", async () => {
    const { deps } = makeAccountDeps("acct-a", "member");
    const res = await createAdminApp({
      ...deps,
      agentService: {
        ...deps.agentService,
        getDetail: async (id: string) => {
          const detail = await deps.agentService.getDetail(AGENT_ID);
          return detail && { ...detail, id, accountId: "acct-a" };
        },
      },
    }).request(`/agents/${ACCOUNT_AGENT_ID}`, {
      headers: { Cookie: `admin_session=${await accountCookie()}` },
    });
    expect(res.status).toBe(200);
  });

  it("account user gets 403 deleting another account's agent", async () => {
    const { deps } = makeAccountDeps("acct-a");
    const res = await createAdminApp(deps).request("/agents/agent-in-acct-b", {
      method: "DELETE",
      headers: { Cookie: `admin_session=${await accountCookie()}` },
    });
    expect(res.status).toBe(403);
  });

  it("account user gets 403 reading another account's agent", async () => {
    const { deps } = makeAccountDeps("acct-a");
    const res = await createAdminApp(deps).request("/agents/agent-in-acct-b", {
      headers: { Cookie: `admin_session=${await accountCookie()}` },
    });
    expect(res.status).toBe(403);
  });
});

// ─── SSP-5.3: admin assigns / reassigns an agent to an account ──────────────

describe("admin API — PATCH /agents/:id accountId (SSP-5.3)", () => {
  const patch = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    });

  it("admin sets accountId and the in-cluster agent is reconciled with it", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp({ ...makeMockDeps(), provisioner });
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { accountId: "acct-b" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accountId: string }).accountId).toBe(
      "acct-b",
    );
    expect(provisioner.reconciled).toEqual([
      {
        id: AGENT_ID,
        slug: "Existing Agent",
        accountId: "acct-b",
        specialty: "coding",
      },
    ]);
  });

  it("rejects clearing accountId with null: an agent always has an account", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp({ ...makeMockDeps(), provisioner });
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { accountId: null },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(400);
    expect(provisioner.reconciled).toEqual([]);
  });

  it("skips reconcile for a self-hosted agent", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp({ ...makeMockDeps(), provisioner });
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { accountId: "acct-b", selfHosted: true },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect(provisioner.reconciled).toEqual([]);
  });

  it("does not reconcile when accountId is not in the body", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp({ ...makeMockDeps(), provisioner });
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { repos: ["org/repo"] },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect(provisioner.reconciled).toEqual([]);
  });

  it("returns 404 when the account does not exist (FK violation)", async () => {
    const base = makeMockDeps();
    const app = createAdminApp({
      ...base,
      agentService: {
        ...base.agentService,
        updateSelfHosted: async () => {
          throw Object.assign(new Error("fk"), { code: "P2003" });
        },
      },
    });
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { accountId: "nope" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(404);
  });

  it("non-admin session member gets 403 and nothing changes", async () => {
    const provisioner = new RecordingProvisioner();
    const base = makeMockDeps();
    let updated = false;
    const app = createAdminApp({
      ...base,
      provisioner,
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: [AGENT_ID],
      }),
      agentService: {
        ...base.agentService,
        updateSelfHosted: async (...args) => {
          updated = true;
          return base.agentService.updateSelfHosted(...args);
        },
      },
    });
    const cookie = await sign(
      {
        isAdmin: false,
        userId: "user-acct",
        email: "owner@acct-a.example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const res = await patch(
      app,
      { accountId: "acct-evil" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(403);
    expect(updated).toBe(false);
    expect(provisioner.reconciled).toEqual([]);
  });
});

// ─── PATCH /agents/:id selfHosted — platform admin only to change ────────────
// A self-hosted agent may mint runtime tokens, which read env and GitHub App
// credentials from /config, so a non-admin must not flip the flag.

describe("admin API — PATCH /agents/:id selfHosted is admin-only to change", () => {
  // The account owner of the agent's account: passes the management check in
  // the auth middleware, so any 403 comes from the handler's selfHosted gate.
  function ownerApp(): {
    app: ReturnType<typeof createAdminApp>;
    updates: Array<{ selfHosted?: boolean }>;
  } {
    const base = makeMockDeps();
    const updates: Array<{ selfHosted?: boolean }> = [];
    const app = createAdminApp({
      ...base,
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: [AGENT_ID],
        role: "owner",
      }),
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) => {
          const detail = await base.agentService.getDetail(id);
          return detail && { ...detail, accountId: "acct-a" };
        },
        updateSelfHosted: async (...args) => {
          updates.push(args[1]);
          return base.agentService.updateSelfHosted(...args);
        },
      },
    });
    return { app, updates };
  }
  const ownerCookie = () =>
    sign(
      {
        isAdmin: false,
        userId: "user-owner",
        email: "owner@acct-a.example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
  const patch = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    cookie: string,
  ) =>
    app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });

  it("non-admin account owner setting selfHosted: true gets 403 and nothing changes", async () => {
    const { app, updates } = ownerApp();
    const res = await patch(app, { selfHosted: true }, await ownerCookie());
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain(
      "selfHosted",
    );
    expect(updates).toEqual([]);
  });

  it("non-admin account owner echoing the current selfHosted value is allowed", async () => {
    const { app, updates } = ownerApp();
    const res = await patch(
      app,
      { selfHosted: false, repos: ["org/repo"] },
      await ownerCookie(),
    );
    expect(res.status).toBe(200);
    expect(updates.length).toBe(1);
  });

  it("non-admin account owner PATCH without selfHosted is unaffected", async () => {
    const { app } = ownerApp();
    const res = await patch(app, { repos: ["org/repo"] }, await ownerCookie());
    expect(res.status).toBe(200);
  });

  it("admin may still change selfHosted", async () => {
    const { app, updates } = ownerApp();
    const res = await patch(
      app,
      { selfHosted: true },
      await makeSessionCookie(),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { selfHosted: boolean }).selfHosted).toBe(
      true,
    );
    expect(updates[0]?.selfHosted).toBe(true);
  });
});

describe("admin API — PATCH /agents/:id trialExpiresAt is admin-only to change", () => {
  const CURRENT = "2030-01-01T00:00:00.000Z";
  const OPS = "trial-ops-token";

  function makeApp(current: string | null) {
    const base = makeMockDeps();
    const updates: unknown[] = [];
    const app = createAdminApp({
      ...base,
      adminApiKeys: parseAdminApiKeys(`operator:${OPS}:platform.ops`),
      callerScopeResolver: async (email) => ({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: [AGENT_ID],
        role: email.startsWith("owner") ? "owner" : "member",
      }),
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) => {
          const detail = await base.agentService.getDetail(id);
          return (
            detail && {
              ...detail,
              accountId: "acct-a",
              trialExpiresAt: current === null ? null : new Date(current),
            }
          );
        },
        updateSelfHosted: async (...args) => {
          updates.push(args[1]);
          return base.agentService.updateSelfHosted(...args);
        },
      },
    });
    return { app, updates };
  }

  const sessionHeaders = async (
    email: string,
  ): Promise<Record<string, string>> => ({
    Cookie: `admin_session=${await sign(
      {
        isAdmin: false,
        userId: `u-${email}`,
        email,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    )}`,
  });
  const callers: [string, () => Promise<Record<string, string>>][] = [
    ["account owner", () => sessionHeaders("owner@acct-a.example.com")],
    ["agent member", () => sessionHeaders("member@acct-a.example.com")],
    ["platform.ops key", async () => ({ Authorization: `Bearer ${OPS}` })],
  ];
  const patch = (
    app: ReturnType<typeof createAdminApp>,
    trialExpiresAt: string | null,
    headers: Record<string, string>,
  ) =>
    app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ trialExpiresAt }),
      headers: { "Content-Type": "application/json", ...headers },
    });

  for (const [name, headers] of callers) {
    it(`${name} gets 403 when changing, clearing or setting it`, async () => {
      for (const [current, next] of [
        [CURRENT, "2031-01-01T00:00:00Z"],
        [CURRENT, null],
        [null, CURRENT],
      ] as const) {
        const { app, updates } = makeApp(current);
        const res = await patch(app, next, await headers());
        expect(res.status).toBe(403);
        expect(((await res.json()) as { error: string }).error).toContain(
          "trialExpiresAt",
        );
        expect(updates).toEqual([]);
      }
    });

    it(`${name} may echo the current value`, async () => {
      for (const [current, next] of [
        [CURRENT, "2030-01-01T00:00:00Z"],
        [null, null],
      ] as const) {
        const { app } = makeApp(current);
        expect((await patch(app, next, await headers())).status).toBe(200);
      }
    });
  }

  it("a platform admin may change and clear it", async () => {
    for (const next of ["2031-01-01T00:00:00Z", null]) {
      const { app, updates } = makeApp(CURRENT);
      const res = await patch(app, next, {
        Cookie: `admin_session=${await makeSessionCookie()}`,
      });
      expect(res.status).toBe(200);
      expect(updates.length).toBe(1);
    }
  });
});

// ─── COS-49.1: PATCH /agents/:id podServiceAccountName ───────────────────────

describe("admin API — PATCH /agents/:id podServiceAccountName (COS-49.1)", () => {
  const patch = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    });

  const FEDERATED = {
    ownerEmail: "jane.doe@example.com",
    anthropicIdentityName: "id",
    anthropicServiceAccountId: "svac_1",
    anthropicFederationRuleId: "fdrl_1",
    k8sServiceAccountName: "agent-sa",
  };

  function depsFor(opts: {
    provisioner: RecordingProvisioner;
    enabled?: boolean;
    existing?: Record<string, unknown>;
    updated?: Array<Record<string, unknown>>;
  }): AdminDeps {
    const base = makeMockDeps();
    return {
      ...base,
      provisioner: opts.provisioner,
      podServiceAccountEnabled: opts.enabled ?? true,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) => {
          const d = await base.agentService.getDetail(id);
          return d ? ({ ...d, ...opts.existing } as typeof d) : d;
        },
        updateSelfHosted: async (id, input) => {
          opts.updated?.push(input as Record<string, unknown>);
          return {
            ...(await base.agentService.updateSelfHosted(id, input)),
            podServiceAccountName:
              (input as { podServiceAccountName?: string | null })
                .podServiceAccountName ?? null,
          };
        },
      },
    };
  }

  it("admin sets the value: 200, serialized, and reconcile invoked once with the previous value", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(
      depsFor({
        provisioner,
        existing: { podServiceAccountName: "old-sa" },
      }),
    );
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { podServiceAccountName: "new-sa" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { podServiceAccountName: string })
        .podServiceAccountName,
    ).toBe("new-sa");
    expect(provisioner.reconciled).toHaveLength(1);
    expect(provisioner.reconciled[0]).toMatchObject({
      id: AGENT_ID,
      podServiceAccountName: "new-sa",
      previousPodServiceAccountName: "old-sa",
    });
  });

  it("null clears the value and passes the previous one", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(
      depsFor({ provisioner, existing: { podServiceAccountName: "old-sa" } }),
    );
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { podServiceAccountName: null },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect(provisioner.reconciled[0]).toMatchObject({
      podServiceAccountName: null,
      previousPodServiceAccountName: "old-sa",
    });
  });

  it("409 naming the flag when it is off; nothing written or reconciled", async () => {
    const provisioner = new RecordingProvisioner();
    const updated: Array<Record<string, unknown>> = [];
    const app = createAdminApp(
      depsFor({ provisioner, enabled: false, updated }),
    );
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { podServiceAccountName: "sa" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain(
      "SHIPWRIGHT_K8S_AGENT_POD_SERVICE_ACCOUNT_ENABLED",
    );
    expect(updated).toEqual([]);
    expect(provisioner.reconciled).toEqual([]);
  });

  it("422 for an agent with a per-agent federated identity", async () => {
    const provisioner = new RecordingProvisioner();
    const updated: Array<Record<string, unknown>> = [];
    const app = createAdminApp(
      depsFor({ provisioner, existing: FEDERATED, updated }),
    );
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { podServiceAccountName: "sa" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(422);
    expect(updated).toEqual([]);
    expect(provisioner.reconciled).toEqual([]);
  });

  it("403 for a non-admin session member", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp({
      ...depsFor({ provisioner }),
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: [AGENT_ID],
      }),
    });
    const cookie = await sign(
      {
        isAdmin: false,
        userId: "user-acct",
        email: "owner@acct-a.example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const res = await patch(
      app,
      { podServiceAccountName: "sa" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(403);
    expect(provisioner.reconciled).toEqual([]);
  });

  it("rejects a value that is not an RFC 1123 label (400)", async () => {
    const app = createAdminApp(
      depsFor({ provisioner: new RecordingProvisioner() }),
    );
    const cookie = await makeSessionCookie();
    for (const bad of ["Bad_Name", "-lead", "a".repeat(64), ""]) {
      const res = await patch(
        app,
        { podServiceAccountName: bad },
        { Cookie: `admin_session=${cookie}` },
      );
      expect(res.status).toBe(400);
    }
  });

  it("logs an audit line with agent, old, new and caller name but never the key", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp({
      ...depsFor({
        provisioner,
        existing: { podServiceAccountName: "old-sa" },
      }),
      adminApiKeys: parseAdminApiKeys(`ops-key-name:${ADMIN_API_KEY}:*`),
    });
    const spy = spyOn(console, "info").mockImplementation(() => {});
    try {
      const res = await patch(
        app,
        { podServiceAccountName: "new-sa" },
        { Authorization: `Bearer ${ADMIN_API_KEY}` },
      );
      expect(res.status).toBe(200);
      const lines = spy.mock.calls.map((c) => String(c[0]));
      const line = lines.find((l) => l.includes("podServiceAccountName"));
      expect(line).toBeDefined();
      expect(line).toContain(AGENT_ID);
      expect(line).toContain("old-sa");
      expect(line).toContain("new-sa");
      expect(line).toContain("ops-key-name");
      expect(lines.join("\n")).not.toContain(ADMIN_API_KEY);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not touch the provisioner when the field is absent", async () => {
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(depsFor({ provisioner, enabled: false }));
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { repos: ["org/repo"] },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect(provisioner.reconciled).toEqual([]);
  });
});

// ─── WIF-2.1: Anthropic credential guards under federation ───────────────────

describe("admin API — Anthropic credential guards (WIF-2.1)", () => {
  const CODE = "anthropic_credentials_blocked_federation";

  /** Real AgentEnvService over a minimal in-memory Prisma fake. */
  function envServiceFor(opts: { selfHosted: boolean; federation: boolean }) {
    const writes: string[] = [];
    const prisma = {
      agent: {
        findUnique: async () => ({ id: AGENT_ID, selfHosted: opts.selfHosted }),
      },
      agentEnv: {
        updateMany: async () => ({ count: 0 }),
        deleteMany: async () => ({ count: 0 }),
        findMany: async () => [],
        findUnique: async () => null,
        create: async ({ data }: { data: { key: string } }) => {
          writes.push(data.key);
        },
        upsert: async ({ create }: { create: { key: string } }) => {
          writes.push(create.key);
        },
      },
      $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
    };
    const service = new AgentEnvService(
      prisma as never,
      identityCrypto,
      undefined,
      opts.federation,
    );
    return { service, writes };
  }

  function appFor(opts: { selfHosted: boolean; federation: boolean }) {
    const { service, writes } = envServiceFor(opts);
    const base = makeMockDeps();
    const app = createAdminApp({
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) => {
          const agent = await base.agentService.getDetail(id);
          return agent && { ...agent, selfHosted: opts.selfHosted };
        },
      },
      agentEnvService: service,
      provisioner: new RecordingProvisioner(),
      anthropicFederationEnabled: opts.federation,
    });
    return { app, writes };
  }

  const send = async (
    app: ReturnType<typeof createAdminApp>,
    method: string,
    path: string,
    body: unknown,
  ) =>
    app.request(path, {
      method,
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${await makeSessionCookie()}`,
      },
    });

  for (const key of [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
  ]) {
    it(`POST /agents/:id/envs rejects ${key} with 400 + stable code`, async () => {
      const { app, writes } = appFor({ selfHosted: false, federation: true });
      const res = await send(app, "POST", `/agents/${AGENT_ID}/envs`, {
        FOO: "bar",
        [key]: "",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; code: string };
      expect(body.code).toBe(CODE);
      expect(body.error).toContain(key);
      expect(writes).toEqual([]);
    });

    it(`PATCH /agents/:id/envs rejects ${key} with 400 + stable code`, async () => {
      const { app, writes } = appFor({ selfHosted: false, federation: true });
      const res = await send(app, "PATCH", `/agents/${AGENT_ID}/envs`, {
        env: { [key]: "secret-value" },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; code: string };
      expect(body.code).toBe(CODE);
      expect(JSON.stringify(body)).not.toContain("secret-value");
      expect(writes).toEqual([]);
    });
  }

  for (const [label, opts] of [
    ["a self-hosted agent", { selfHosted: true, federation: true }],
    ["federation disabled", { selfHosted: false, federation: false }],
  ] as const) {
    it(`${label}: the keys are refused as names managed elsewhere (422)`, async () => {
      const { app, writes } = appFor(opts);
      const res = await send(app, "PATCH", `/agents/${AGENT_ID}/envs`, {
        env: { ANTHROPIC_API_KEY: "sk-ant" },
      });
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: string }).error).toContain(
        "/model-sign-in",
      );
      expect(writes).toEqual([]);
    });
  }

  describe("POST /agents (createAgent)", () => {
    const create = (
      federation: boolean | undefined,
      body: Record<string, unknown>,
    ) => {
      const provisioner = new RecordingProvisioner();
      const app = createAdminApp({
        ...makeMockDeps(),
        provisioner,
        anthropicFederationEnabled: federation,
      });
      return { provisioner, res: send(app, "POST", "/agents", body) };
    };

    it("rejects claudeCodeOauthToken for an in-cluster agent under federation (400)", async () => {
      const { provisioner, res } = create(true, {
        name: "Fed Agent",
        specialty: "coding",
        runtime: "in-cluster",
        claudeCodeOauthToken: "sk-ant-oat-secret",
      });
      const r = await res;
      expect(r.status).toBe(400);
      const text = await r.text();
      expect(text).toContain(CODE);
      expect(text).not.toContain("sk-ant-oat-secret");
      expect(provisioner.provisioned).toEqual([]);
    });

    it("rejects anthropicApiKey for an in-cluster agent under federation (400)", async () => {
      const { res } = create(true, {
        name: "Fed Agent",
        specialty: "coding",
        runtime: "in-cluster",
        anthropicApiKey: "sk-ant-api-secret",
      });
      expect((await res).status).toBe(400);
    });

    it("agentRuntime codex is accepted under federation for in-cluster agents; Claude keys still blocked", async () => {
      const ok = await create(true, {
        name: "Codex Fed",
        specialty: "coding",
        runtime: "in-cluster",
        agentRuntime: "codex",
        codexApiKey: "cx-secret",
      }).res;
      expect(ok.status).toBe(200);
      expect(await ok.text()).not.toContain("cx-secret");
      const blocked = await create(true, {
        name: "Codex Fed 2",
        specialty: "coding",
        runtime: "in-cluster",
        agentRuntime: "codex",
        anthropicApiKey: "sk-ant-api-secret",
      }).res;
      expect(blocked.status).toBe(400);
    });

    it("forwards agentRuntime/codexApiKey/codexModel into the agent env", async () => {
      const patches: Record<string, string>[] = [];
      const base = makeMockDeps();
      const app = createAdminApp({
        ...base,
        provisioner: new RecordingProvisioner(),
        agentEnvService: {
          ...base.agentEnvService,
          patch: async (_id: string, env: Record<string, string>) => {
            patches.push(env);
          },
        },
      });
      const r = await send(app, "POST", "/agents", {
        name: "Codex Env",
        specialty: "coding",
        agentRuntime: "codex",
        codexApiKey: "cx",
        codexModel: "gpt-x",
      });
      expect(r.status).toBe(200);
      const env = Object.assign({}, ...patches) as Record<string, string>;
      expect(env.SHIPWRIGHT_AGENT_RUNTIME).toBe("codex");
      expect(env.CODEX_API_KEY).toBe("cx");
      expect(env.CODEX_MODEL).toBe("gpt-x");
    });

    it("agentRuntime claude and no agentRuntime both create (200)", async () => {
      for (const extra of [{ agentRuntime: "claude" }, {}]) {
        const r = await create(undefined, {
          name: "Plain",
          specialty: "coding",
          ...extra,
        }).res;
        expect(r.status).toBe(200);
      }
    });

    it("rejects an unknown agentRuntime (400)", async () => {
      const r = await create(undefined, {
        name: "Bad",
        specialty: "coding",
        agentRuntime: "gemini",
      }).res;
      expect(r.status).toBe(400);
    });

    it("allows credentials for a self-hosted agent under federation", async () => {
      const { res } = create(true, {
        name: "Local Agent",
        specialty: "coding",
        claudeCodeOauthToken: "tok",
      });
      expect((await res).status).toBe(200);
    });

    it("allows credentials when federation is disabled", async () => {
      const { res } = create(undefined, {
        name: "Plain Agent",
        specialty: "coding",
        runtime: "in-cluster",
        claudeCodeOauthToken: "tok",
      });
      expect((await res).status).toBe(200);
    });
  });
});

// ─── repos add/remove (COS-30.1) ────────────────────────────────────────────

describe("admin API — POST/DELETE /agents/:id/repos", () => {
  const READ = "repos-read-token";
  const OPS = "repos-ops-token";
  const makeRepoApp = (initial: string[]) => {
    let repos = [...initial];
    const base = makeMockDeps();
    const detail = () => ({
      id: AGENT_ID,
      name: "Existing Agent",
      slackId: null,
      selfHosted: false,
      repos: [...repos],
      reviewAuthorAllowlist: [],
      patchAuthorAllowlist: [],
      restrictSlackToMembers: false,
      specialty: "coding",
      createdAt: new Date("2024-01-01"),
      updatedAt: new Date("2024-01-01"),
      missingRequiredEnv: [],
    });
    return createAdminApp({
      ...base,
      adminApiKeys: parseAdminApiKeys(
        `reader:${READ}:platform.read,operator:${OPS}:platform.ops`,
      ),
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) => (id === AGENT_ID ? detail() : null),
        updateSelfHosted: async (_id: string, input: { repos?: string[] }) => {
          if (input.repos) repos = input.repos;
          return detail();
        },
      },
    });
  };
  const call = (
    app: ReturnType<typeof makeRepoApp>,
    method: string,
    path: string,
    body?: unknown,
    token = OPS,
  ) =>
    app.request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    });
  const url = `/agents/${AGENT_ID}/repos`;

  it("adds two repos to an agent with one, preserving order", async () => {
    const app = makeRepoApp(["a/one"]);
    const res = await call(app, "POST", url, { repos: ["b/two", "c/three"] });
    expect(res.status).toBe(200);
    expect((await res.json()).repos).toEqual(["a/one", "b/two", "c/three"]);
  });

  it("is idempotent when the repo is already present", async () => {
    const app = makeRepoApp(["a/one", "b/two"]);
    const res = await call(app, "POST", url, { repos: ["a/one"] });
    expect(res.status).toBe(200);
    expect((await res.json()).repos).toEqual(["a/one", "b/two"]);
  });

  it("400s on a basename collision with the same message as PATCH", async () => {
    const app = makeRepoApp(["b/x"]);
    const res = await call(app, "POST", url, { repos: ["a/x"] });
    expect(res.status).toBe(400);
    const patch = await call(app, "PATCH", `/agents/${AGENT_ID}`, {
      repos: ["b/x", "a/x"],
    });
    expect(patch.status).toBe(400);
    expect((await res.json()).error).toBe((await patch.json()).error);
  });

  it("400s on a malformed repo entry", async () => {
    const app = makeRepoApp([]);
    expect((await call(app, "POST", url, { repos: ["nope"] })).status).toBe(
      400,
    );
  });

  it("404s adding to an unknown agent", async () => {
    const app = makeRepoApp([]);
    const res = await call(app, "POST", "/agents/missing/repos", {
      repos: ["a/b"],
    });
    expect(res.status).toBe(404);
  });

  it("deletes one repo, preserving the rest", async () => {
    const app = makeRepoApp(["a/one", "b/two", "c/three"]);
    const res = await call(app, "DELETE", `${url}/b/two`);
    expect(res.status).toBe(200);
    expect((await res.json()).repos).toEqual(["a/one", "c/three"]);
  });

  it("404s deleting a repo the agent lacks", async () => {
    const app = makeRepoApp(["a/one"]);
    expect((await call(app, "DELETE", `${url}/z/nope`)).status).toBe(404);
  });

  it("platform.read is 403 and platform.ops is 200", async () => {
    const app = makeRepoApp(["a/one"]);
    expect(
      (await call(app, "POST", url, { repos: ["b/two"] }, READ)).status,
    ).toBe(403);
    expect(
      (await call(app, "DELETE", `${url}/a/one`, undefined, READ)).status,
    ).toBe(403);
    expect(
      (await call(app, "POST", url, { repos: ["b/two"] }, OPS)).status,
    ).toBe(200);
    expect(
      (await call(app, "DELETE", `${url}/a/one`, undefined, OPS)).status,
    ).toBe(200);
  });

  it("does not shadow GET /agents/repos (resolves as /agents/{id}, not a repos route)", async () => {
    const app = makeRepoApp([]);
    const res = await call(app, "GET", "/agents/repos");
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/agent repos not found/);
  });
});

// ─── Repo removal blocks open work (IRM-1.7) ─────────────────────────────────

describe("admin API — repo removal blocks open work", () => {
  const MEMBER_EMAIL = "member@example.com";
  const ADMIN_KEY = "irm-admin-key";
  const ITEMS = [{ id: "T-1", repo: "a/one", title: "work" }];
  const makeApp = (initial: string[], port?: Partial<OpenWorkPort> | null) => {
    let repos = [...initial];
    const calls: unknown[][] = [];
    const base = makeMockDeps();
    const detail = () => ({
      id: AGENT_ID,
      name: "Existing Agent",
      slackId: null,
      selfHosted: false,
      repos: [...repos],
      reviewAuthorAllowlist: [],
      patchAuthorAllowlist: [],
      restrictSlackToMembers: false,
      specialty: "coding",
      createdAt: new Date("2024-01-01"),
      updatedAt: new Date("2024-01-01"),
      missingRequiredEnv: [],
    });
    const openWork: OpenWorkPort | undefined =
      port === null
        ? undefined
        : {
            listOpenWork: async (...a) => {
              calls.push(["list", ...a]);
              return ITEMS;
            },
            blockOpenWork: async (...a) => {
              calls.push(["block", ...a]);
            },
            ...port,
          };
    const app = createAdminApp({
      ...base,
      ...(openWork ? { openWork } : {}),
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_KEY}:*`),
      agentMemberService: {
        ...base.agentMemberService,
        exists: async (agentId: string, email: string) =>
          agentId === AGENT_ID && email === MEMBER_EMAIL,
        listByEmail: async (email: string) =>
          email === MEMBER_EMAIL
            ? [
                {
                  id: "m1",
                  agentId: AGENT_ID,
                  email,
                  memberId: "member-1",
                  createdAt: new Date("2024-01-01"),
                },
              ]
            : [],
      },
      agentService: {
        ...base.agentService,
        exists: async () => true,
        getDetail: async (id: string) => (id === AGENT_ID ? detail() : null),
        updateSelfHosted: async (_id: string, input: { repos?: string[] }) => {
          if (input.repos) repos = input.repos;
          return detail();
        },
      },
    });
    return { app, calls, repos: () => repos };
  };
  const adminCall = (
    app: ReturnType<typeof createAdminApp>,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_KEY}`,
      },
    });
  const memberCall = async (
    app: ReturnType<typeof createAdminApp>,
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const cookie = await sign(
      {
        isAdmin: false,
        userId: "user-m",
        email: MEMBER_EMAIL,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    return app.request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
  };
  const url = `/agents/${AGENT_ID}/repos`;
  const blockCall = (repo: string) => [
    "block",
    AGENT_ID,
    [repo],
    repoRemovedFromAgentBlockReason(repo),
  ];

  it("DELETE as platform admin blocks open work with a reason naming the repo", async () => {
    const { app, calls } = makeApp(["a/one", "b/two"]);
    const res = await adminCall(app, "DELETE", `${url}/a/one`);
    expect(res.status).toBe(200);
    expect((await res.json()).repos).toEqual(["b/two"]);
    expect(calls).toEqual([blockCall("a/one")]);
  });

  it("DELETE as a session member is 403 and touches nothing", async () => {
    const { app, calls, repos } = makeApp(["a/one", "b/two"]);
    const res = await memberCall(app, "DELETE", `${url}/a/one`);
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
    expect(repos()).toEqual(["a/one", "b/two"]);
  });

  it("a port failure is a warning and the removal still succeeds", async () => {
    const { app, repos } = makeApp(["a/one"], {
      blockOpenWork: async () => {
        throw new Error("store down");
      },
    });
    const res = await adminCall(app, "DELETE", `${url}/a/one`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.repos).toEqual([]);
    expect(body.warning).toContain("store down");
    expect(repos()).toEqual([]);
  });

  it("DELETE without a port just removes the repo", async () => {
    const { app } = makeApp(["a/one"], null);
    const res = await adminCall(app, "DELETE", `${url}/a/one`);
    expect(res.status).toBe(200);
    expect((await res.json()).warning).toBeUndefined();
  });

  it("PATCH that drops repos blocks only the dropped ones", async () => {
    const { app, calls } = makeApp(["a/one", "b/two", "c/three"]);
    const res = await adminCall(app, "PATCH", `/agents/${AGENT_ID}`, {
      repos: ["b/two"],
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([blockCall("a/one"), blockCall("c/three")]);
  });

  it("PATCH as a session member is 403 and touches nothing", async () => {
    const { app, calls } = makeApp(["a/one", "b/two", "c/three"]);
    const res = await memberCall(app, "PATCH", `/agents/${AGENT_ID}`, {
      repos: ["b/two"],
    });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("adding a repo (POST, or PATCH that only adds) never touches open work", async () => {
    const { app, calls } = makeApp(["a/one"]);
    expect(
      (await adminCall(app, "POST", url, { repos: ["b/two"] })).status,
    ).toBe(200);
    expect(
      (
        await adminCall(app, "PATCH", `/agents/${AGENT_ID}`, {
          repos: ["a/one", "b/two", "c/three"],
        })
      ).status,
    ).toBe(200);
    expect(calls).toEqual([]);
  });

  it("preview lists open work for admin and member without changing anything", async () => {
    const { app, calls, repos } = makeApp(["a/one", "b/two"]);
    for (const res of [
      await adminCall(app, "GET", `${url}/a/one/removal-preview`),
      await memberCall(app, "GET", `${url}/a/one/removal-preview`),
    ]) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        repo: "a/one",
        openWork: ITEMS,
        warnings: [],
      });
    }
    expect(calls.every((c) => c[0] === "list")).toBe(true);
    expect(repos()).toEqual(["a/one", "b/two"]);
  });

  it("preview is empty with no port, warns on a port failure, 404s for a repo the agent lacks", async () => {
    const none = makeApp(["a/one"], null);
    expect(
      await (
        await adminCall(none.app, "GET", `${url}/a/one/removal-preview`)
      ).json(),
    ).toEqual({ repo: "a/one", openWork: [], warnings: [] });
    const failing = makeApp(["a/one"], {
      listOpenWork: async () => {
        throw new Error("nope");
      },
    });
    const body = await (
      await adminCall(failing.app, "GET", `${url}/a/one/removal-preview`)
    ).json();
    expect(body.openWork).toEqual([]);
    expect(body.warnings[0]).toContain("nope");
    expect(
      (await adminCall(failing.app, "GET", `${url}/z/nope/removal-preview`))
        .status,
    ).toBe(404);
  });
});

// ─── Platform scopes (COS-28.1) ─────────────────────────────────────────────

describe("platform.read / platform.ops keys over the real route table", () => {
  const READ = "platform-read-token";
  const OPS = "platform-ops-token";
  const makeApp = () =>
    createAdminApp({
      ...makeMockDeps(),
      adminApiKeys: parseAdminApiKeys(
        `reader:${READ}:platform.read,operator:${OPS}:platform.ops`,
      ),
    });
  const send = (
    app: ReturnType<typeof makeApp>,
    token: string,
    method: string,
    path: string,
    body: unknown = {},
  ) =>
    app.request(path, {
      method,
      body: method === "GET" ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    });
  const fill = (path: string) =>
    path
      .replace("{id}", AGENT_ID)
      .replace("{cronId}", CRON_ID)
      .replace(/\{[^}]+\}/g, "x");

  it("platform.read lists and reads agents but cannot mutate", async () => {
    const app = makeApp();
    expect((await send(app, READ, "GET", "/agents")).status).toBe(200);
    expect((await send(app, READ, "GET", `/agents/${AGENT_ID}`)).status).toBe(
      200,
    );
    expect(
      (await send(app, READ, "PATCH", `/agents/${AGENT_ID}`, { repos: [] }))
        .status,
    ).toBe(403);
  });

  describe("fleet-wide stats routes", () => {
    const AGENT_KEY = "agent-scoped-token";
    const MEMBER_EMAIL = "member@example.com";
    const ROUTES = [
      "/agents/all/cron-runs/stats",
      "/agents/all/cron-runs/outcomes",
      "/agents/all/cron-runs/recovery",
      "/agents/chat-tokens/daily/stats",
    ];
    const statsApp = () => {
      const base = makeMockDeps();
      return createAdminApp({
        ...base,
        agentCronRunRecoveryService: {
          report: async () => ({
            groups: [],
            totals: {
              runs: 0,
              cutOff: 0,
              resumed: 0,
              startedOver: { sameAgent: 0, otherAgent: 0 },
              notPickedUp: 0,
              minutesLost: 0,
              maxInARow: 0,
            },
          }),
        },
        agentTokenService: {
          ...base.agentTokenService,
          validate: async (t: string) =>
            t === AGENT_KEY
              ? { agentId: AGENT_ID, kind: "runtime" as const }
              : null,
        },
        adminApiKeys: parseAdminApiKeys(
          `root:root-token:*,reader:${READ}:platform.read,operator:${OPS}:platform.ops`,
        ),
      });
    };
    const memberCookie = () =>
      sign(
        {
          isAdmin: false,
          userId: "user-m",
          email: MEMBER_EMAIL,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        SESSION_SECRET,
        "HS256",
      );

    for (const path of ROUTES) {
      it(`${path}: admin, platform.read and platform.ops get 200; others keep 403/401`, async () => {
        const app = statsApp();
        for (const token of ["root-token", READ, OPS]) {
          expect((await send(app, token, "GET", path)).status).toBe(200);
        }
        expect((await send(app, AGENT_KEY, "GET", path)).status).toBe(403);
        const member = await app.request(path, {
          headers: { Cookie: `admin_session=${await memberCookie()}` },
        });
        expect(member.status).toBe(403);
        expect((await app.request(path)).status).toBe(401);
      });
    }

    it("platform.read still cannot mutate accounts or agents", async () => {
      const app = statsApp();
      expect(
        (await send(app, READ, "POST", "/agents", { name: "x" })).status,
      ).toBe(403);
      expect(
        (await send(app, READ, "PATCH", `/agents/${AGENT_ID}`, { repos: [] }))
          .status,
      ).toBe(403);
    });
  });

  it("platform.ops can patch repos but not accountId, envs, or delete", async () => {
    const app = makeApp();
    expect(
      (await send(app, OPS, "PATCH", `/agents/${AGENT_ID}`, { repos: [] }))
        .status,
    ).toBe(200);
    expect(
      (
        await send(app, OPS, "PATCH", `/agents/${AGENT_ID}`, {
          accountId: "acct-1",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send(app, OPS, "PATCH", `/agents/${AGENT_ID}/envs`, {
          env: { A: "b" },
        })
      ).status,
    ).toBe(403);
    expect((await send(app, OPS, "DELETE", `/agents/${AGENT_ID}`)).status).toBe(
      403,
    );
  });

  it("platform.ops cannot change imageId (AENV-1.3)", async () => {
    const app = makeApp();
    const res = await send(app, OPS, "PATCH", `/agents/${AGENT_ID}`, {
      imageId: null,
    });
    expect(res.status).toBe(403);
  });

  it("platform.ops cannot change services, but other fields still work", async () => {
    const app = makeApp();
    const services = await send(app, OPS, "PATCH", `/agents/${AGENT_ID}`, {
      services: null,
    });
    expect(services.status).toBe(403);
    const withRepos = await send(app, OPS, "PATCH", `/agents/${AGENT_ID}`, {
      repos: [],
      slackId: "U123",
    });
    expect(withRepos.status).toBe(200);
  });

  it("platform.ops cannot change imageId or services in a mixed body", async () => {
    const app = makeApp();
    const res = await send(app, OPS, "PATCH", `/agents/${AGENT_ID}`, {
      repos: [],
      services: null,
      imageId: null,
    });
    expect(res.status).toBe(403);
  });

  it("POST /agents/reconcile: platform.ops 200, platform.read 403, agent token 403, admin 200", async () => {
    const app = createAdminApp({
      ...makeMockDeps(),
      provisioner: new RecordingProvisioner(),
      adminApiKeys: parseAdminApiKeys(
        `reader:${READ}:platform.read,operator:${OPS}:platform.ops,root:admin-key:*,own:agent-key:${AGENT_ID}`,
      ),
    });
    expect((await send(app, OPS, "POST", "/agents/reconcile")).status).toBe(
      200,
    );
    expect((await send(app, READ, "POST", "/agents/reconcile")).status).toBe(
      403,
    );
    expect(
      (await send(app, "agent-key", "POST", "/agents/reconcile")).status,
    ).toBe(403);
    expect(
      (await send(app, "admin-key", "POST", "/agents/reconcile")).status,
    ).toBe(200);
  });

  it("every mounted PLATFORM_OPS_ROUTES entry is reachable with platform.ops and 403 with platform.read", async () => {
    const app = makeApp();
    for (const r of PLATFORM_OPS_ROUTES) {
      const path = fill(r.path);
      const ops = await send(app, OPS, r.method, path);
      // Not mounted yet: the auth middleware passes, the router 404s. The
      // repos, ask and chat-credentials routes are mounted by their own
      // follow-up tasks (later COS-28.x / ask-scopes tasks).
      const mounted = ops.status !== 404 || r.path === "/agents/{id}";
      if (mounted) {
        expect(ops.status).not.toBe(403);
      }
      // /accounts/... routes live in the account images app, not this one
      // (covered by account-images-api.smoke.test.ts).
      if (!mounted && r.path.startsWith("/accounts/")) continue;
      expect((await send(app, READ, r.method, path)).status).toBe(403);
    }
  });

  it("an off-list mutating route (POST /agents/{id}/envs) is 403 for both scopes", async () => {
    const app = makeApp();
    for (const token of [READ, OPS]) {
      const res = await send(app, token, "POST", `/agents/${AGENT_ID}/envs`, {
        env: { A: "b" },
      });
      expect(res.status).toBe(403);
    }
  });
});

// ─── Chat credentials (COS-32.1) ────────────────────────────────────────────

describe("chat-credentials routes", () => {
  const ADMIN = "admin-key";
  const READ = "platform-read-token";
  const OPS = "platform-ops-token";
  const OWN = AGENT_ID; // an agent's own key is its id

  function fakeClient() {
    const revoked: string[] = [];
    const minted: Array<{ label: string; agentId?: string }> = [];
    return {
      revoked,
      minted,
      client: {
        async mintToken(label: string, agentId?: string) {
          minted.push({ label, agentId });
          return { id: "tok-1", rawToken: "ct_secret" };
        },
        async revokeToken(id: string) {
          revoked.push(id);
        },
        async listTokensForAgent(agentId: string) {
          return agentId === AGENT_ID
            ? [{ id: "tok-1", label: "ask-caller" }]
            : [];
        },
      },
    };
  }

  const makeApp = (over: Partial<AdminDeps> = {}) =>
    createAdminApp({
      ...makeMockDeps(),
      adminApiKeys: parseAdminApiKeys(
        `root:${ADMIN}:*,reader:${READ}:platform.read,operator:${OPS}:platform.ops,own:${OWN}:${AGENT_ID}`,
      ),
      chatCredentialsEnabled: true,
      chatCredentials: fakeClient().client,
      ...over,
    });
  const send = (
    app: ReturnType<typeof makeApp>,
    token: string,
    method: string,
    path = `/agents/${AGENT_ID}/chat-credentials`,
    body: unknown = { label: "ask-caller" },
  ) =>
    app.request(path, {
      method,
      body:
        method === "GET" || method === "DELETE"
          ? undefined
          : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    });
  const revokePath = `/agents/${AGENT_ID}/chat-credentials/tok-1`;

  it("flag off → 404 on every route", async () => {
    const app = makeApp({ chatCredentialsEnabled: false });
    expect((await send(app, ADMIN, "POST")).status).toBe(404);
    expect((await send(app, ADMIN, "GET")).status).toBe(404);
    expect((await send(app, ADMIN, "DELETE", revokePath)).status).toBe(404);
  });

  it("platform.read → 403", async () => {
    const app = makeApp();
    expect((await send(app, READ, "POST")).status).toBe(403);
    expect((await send(app, READ, "GET")).status).toBe(403);
    expect((await send(app, READ, "DELETE", revokePath)).status).toBe(403);
  });

  it("the agent's own key → 403", async () => {
    const app = makeApp();
    expect((await send(app, OWN, "POST")).status).toBe(403);
    expect((await send(app, OWN, "GET")).status).toBe(403);
    expect((await send(app, OWN, "DELETE", revokePath)).status).toBe(403);
  });

  it("* and platform.ops → 201 with rawToken and agentId === {id}", async () => {
    const { client, minted } = fakeClient();
    const app = makeApp({ chatCredentials: client });
    for (const token of [ADMIN, OPS]) {
      const res = await send(app, token, "POST");
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        tokenId: "tok-1",
        rawToken: "ct_secret",
        label: "ask-caller",
        agentId: AGENT_ID,
      });
    }
    expect(minted.every((m) => m.agentId === AGENT_ID)).toBe(true);
  });

  it("GET lists credentials without raw values", async () => {
    const res = await send(makeApp(), OPS, "GET");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      credentials: [
        { tokenId: "tok-1", label: "ask-caller", agentId: AGENT_ID },
      ],
    });
    expect(JSON.stringify(body)).not.toContain("rawToken");
  });

  it("DELETE → 204 and the client saw revokeToken(tokenId)", async () => {
    const { client, revoked } = fakeClient();
    const res = await send(
      makeApp({ chatCredentials: client }),
      ADMIN,
      "DELETE",
      revokePath,
    );
    expect(res.status).toBe(204);
    expect(revoked).toEqual(["tok-1"]);
  });

  it("DELETE of a token not scoped to the agent → 404, no revoke", async () => {
    const { client, revoked } = fakeClient();
    const res = await send(
      makeApp({ chatCredentials: client }),
      ADMIN,
      "DELETE",
      `/agents/${AGENT_ID}/chat-credentials/other-agents-token`,
    );
    expect(res.status).toBe(404);
    expect(revoked).toEqual([]);
  });

  it("client absent → 503", async () => {
    const app = makeApp({ chatCredentials: undefined });
    expect((await send(app, ADMIN, "POST")).status).toBe(503);
    expect((await send(app, ADMIN, "GET")).status).toBe(503);
    expect((await send(app, ADMIN, "DELETE", revokePath)).status).toBe(503);
  });

  it("a body containing agentId → 400, nothing minted", async () => {
    const { client, minted } = fakeClient();
    const res = await send(
      makeApp({ chatCredentials: client }),
      ADMIN,
      "POST",
      undefined,
      {
        label: "x",
        agentId: "someone-else",
      },
    );
    expect(res.status).toBe(400);
    expect(minted).toEqual([]);
  });
});

// ─── SAL-1.2: PATCH /agents/:id specialty ────────────────────────────────────

describe("admin API — PATCH /agents/:id specialty (SAL-1.2)", () => {
  const patch = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    });

  function depsFor(opts: {
    provisioner: RecordingProvisioner;
    events: string[];
    failCrons?: boolean;
  }): AdminDeps {
    const base = makeMockDeps();
    return {
      ...base,
      provisioner: opts.provisioner,
      specialtyRegistry: fakeSpecialtyTypes({
        coding: CODING_TYPE,
        specialist: CODING_TYPE,
      }),
      agentService: {
        ...base.agentService,
        updateSelfHosted: async (id, input) => {
          opts.events.push("write");
          return {
            ...(await base.agentService.updateSelfHosted(id, input)),
            specialty: (input as { specialty?: string }).specialty ?? "coding",
          };
        },
      },
      agentCronJobService: {
        ...base.agentCronJobService,
        reconcileSystemCrons: async () => {
          opts.events.push("crons");
          if (opts.failCrons) throw new Error("cron boom");
          return { created: 0, updated: 0, deleted: 0 };
        },
      },
    };
  }

  it("platform admin changes specialty: write, then crons, then workload reconcile", async () => {
    const events: string[] = [];
    const provisioner = new RecordingProvisioner();
    const origReconcile = provisioner.reconcile.bind(provisioner);
    provisioner.reconcile = async (agents, o) => {
      events.push("workload");
      return origReconcile(agents, o);
    };
    const app = createAdminApp(depsFor({ provisioner, events }));
    const cookie = await makeSessionCookie();
    const infos: string[] = [];
    const origInfo = console.info;
    console.info = (...a: unknown[]) => {
      infos.push(a.join(" "));
    };
    let res: Response;
    try {
      res = await patch(
        app,
        { specialty: "specialist" },
        { Cookie: `admin_session=${cookie}` },
      );
    } finally {
      console.info = origInfo;
    }
    expect(res.status).toBe(200);
    expect((await res.json()).specialty).toBe("specialist");
    expect(events).toEqual(["write", "crons", "workload"]);
    expect(provisioner.reconciled.map((r) => r.specialty)).toEqual([
      "specialist",
    ]);
    const audit = infos.filter((l) => l.includes("specialty changed"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toContain(AGENT_ID);
    expect(audit[0]).toContain("old=coding");
    expect(audit[0]).toContain("new=specialist");
    expect(audit[0]).toContain("caller=");
  });

  it("returns 403 for a non-admin session member and changes nothing", async () => {
    const events: string[] = [];
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp({
      ...depsFor({ provisioner, events }),
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: [AGENT_ID],
      }),
    });
    const cookie = await sign(
      {
        isAdmin: false,
        userId: "user-acct",
        email: "owner@acct-a.example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const res = await patch(
      app,
      { specialty: "specialist" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(403);
    expect(events).toEqual([]);
    expect(provisioner.reconciled).toEqual([]);
  });

  it("returns 422 for an unknown specialty and changes nothing", async () => {
    const events: string[] = [];
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(depsFor({ provisioner, events }));
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { specialty: "no-such-type" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(422);
    expect(events).toEqual([]);
    expect(provisioner.reconciled).toEqual([]);
  });

  it("is a no-op for the current specialty: 200, no reconcile, no log", async () => {
    const events: string[] = [];
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(depsFor({ provisioner, events }));
    const cookie = await makeSessionCookie();
    const infos: string[] = [];
    const origInfo = console.info;
    console.info = (...a: unknown[]) => {
      infos.push(a.join(" "));
    };
    let res: Response;
    try {
      res = await patch(
        app,
        { specialty: "coding" },
        { Cookie: `admin_session=${cookie}` },
      );
    } finally {
      console.info = origInfo;
    }
    expect(res.status).toBe(200);
    expect(events).not.toContain("crons");
    expect(provisioner.reconciled).toEqual([]);
    expect(infos.filter((l) => l.includes("specialty changed"))).toEqual([]);
  });

  it("returns a reconcile failure in `warning` instead of a 5xx", async () => {
    const events: string[] = [];
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(depsFor({ provisioner, events }));
    const cookie = await makeSessionCookie();
    provisioner.reconcileResult = {
      ...provisioner.reconcileResult,
      failed: [{ agentId: AGENT_ID, error: "k8s down" }],
    };
    const res = await patch(
      app,
      { specialty: "specialist" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect((await res.json()).warning).toContain("k8s down");
  });

  it("returns a cron reconcile failure in `warning` and still reconciles the workload", async () => {
    const events: string[] = [];
    const provisioner = new RecordingProvisioner();
    const app = createAdminApp(
      depsFor({ provisioner, events, failCrons: true }),
    );
    const cookie = await makeSessionCookie();
    const res = await patch(
      app,
      { specialty: "specialist" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(200);
    expect((await res.json()).warning).toContain("cron boom");
    expect(provisioner.reconciled.map((r) => r.specialty)).toEqual([
      "specialist",
    ]);
  });
});

// ─── PUT /agents/:id/baked-marketplaces (PMK-1.4) ─────────────────────────────

describe("admin API — baked marketplaces report", () => {
  const BAKED_URL = `/agents/${AGENT_ID}/baked-marketplaces`;
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  /** Deps whose agentService stores/serves the baked list in memory. */
  function makeBakedDeps(tokenAgentId: string) {
    let baked: string[] = [];
    const base = makeDepsWithTokenValidation(async () => ({
      agentId: tokenAgentId,
      kind: "runtime" as const,
    }));
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) => {
          const d = await base.agentService.getDetail(id);
          return d ? { ...d, bakedMarketplaces: baked } : null;
        },
        setBakedMarketplaces: async (_id: string, names: string[]) => {
          baked = names;
          return names;
        },
      },
    };
    return { deps, stored: () => baked };
  }

  const bearerPut = (app: ReturnType<typeof createAdminApp>, body: unknown) =>
    app.request(BAKED_URL, {
      method: "PUT",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VALID_BEARER_TOKEN}`,
      },
    });
  const bearerGet = (app: ReturnType<typeof createAdminApp>) =>
    app.request(`/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });

  it("stores the names for the agent's own key and GET shows them", async () => {
    const app = createAdminApp(makeBakedDeps(AGENT_ID).deps);
    const res = await bearerPut(app, { names: ["vitals-os", "shipwright"] });
    expect(res.status).toBe(200);
    expect((await res.json()).bakedMarketplaces).toEqual([
      "vitals-os",
      "shipwright",
    ]);
    expect((await (await bearerGet(app)).json()).bakedMarketplaces).toEqual([
      "vitals-os",
      "shipwright",
    ]);
  });

  it("overwrites rather than appends", async () => {
    const app = createAdminApp(makeBakedDeps(AGENT_ID).deps);
    await bearerPut(app, { names: ["vitals-os", "shipwright"] });
    await bearerPut(app, { names: ["vitals-os"] });
    expect((await (await bearerGet(app)).json()).bakedMarketplaces).toEqual([
      "vitals-os",
    ]);
  });

  it("another agent's key is rejected (403) and stores nothing", async () => {
    const { deps, stored } = makeBakedDeps("other-agent");
    const res = await bearerPut(createAdminApp(deps), { names: ["x"] });
    expect(res.status).toBe(403);
    expect(stored()).toEqual([]);
  });

  it("an admin session is rejected (403): only the agent's own key reports", async () => {
    const { deps, stored } = makeBakedDeps(AGENT_ID);
    const res = await createAdminApp(deps).request(BAKED_URL, {
      method: "PUT",
      body: JSON.stringify({ names: ["x"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(403);
    expect(stored()).toEqual([]);
  });

  it("rejects unknown body fields (400)", async () => {
    const { deps } = makeBakedDeps(AGENT_ID);
    const res = await bearerPut(createAdminApp(deps), {
      names: [],
      extra: 1,
    });
    expect(res.status).toBe(400);
  });

  it("PATCH /agents/:id cannot set the baked list", async () => {
    const { deps, stored } = makeBakedDeps(AGENT_ID);
    await createAdminApp(deps).request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ bakedMarketplaces: ["evil"] }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(stored()).toEqual([]);
  });
});

// ─── PUT /agents/:id/mcp-servers/status (MCP setup UX 2.1) ───────────────────

describe("admin API — MCP server status report", () => {
  const STATUS_URL = `/agents/${AGENT_ID}/mcp-servers/status`;
  const LIST_URL = `/agents/${AGENT_ID}/mcp-servers`;
  const CRED = "sk-smoke-fake-backend-credential";
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  /** In-memory MCP servers built on the real contract mapping. */
  function makeStatusDeps(
    kind: "runtime" | "tools",
    tokenAgentId = AGENT_ID,
    withReport = true,
  ) {
    const now = new Date("2026-01-01T00:00:00Z");
    const statuses = new Map<
      string,
      { state: string; tools: string[]; reportedAt: Date }
    >();
    const row = (name: string, toolAllowlist: string[]) => ({
      id: `id-${name}`,
      agentId: AGENT_ID,
      name,
      transport: "http",
      command: null,
      args: [],
      url: "https://mcp.example.com/mcp",
      toolAllowlist,
      enabled: true,
      credentialsEncrypted: `cipher-${CRED}`,
      credentialKeys: ["Authorization"],
      authorizedBy: null,
      identityLabel: null,
      createdAt: now,
      updatedAt: now,
    });
    const rows = [row("docs", ["search"]), row("files", [])];
    const base = makeDepsWithTokenValidation(async () => ({
      agentId: tokenAgentId,
      kind,
    }));
    const service = {
      list: async () =>
        rows.map((r) =>
          toAgentMcpServerView({
            ...r,
            backendStatus: statuses.get(r.name) ?? null,
          }),
        ),
      listResolved: async () => [],
      create: async () => {
        throw new Error("unused");
      },
      update: async () => {
        throw new Error("unused");
      },
      delete: async () => false,
    };
    const statusService = {
      reportStatus: async (
        _agentId: string,
        entries: McpServerStatusReportEntry[],
      ) => {
        statuses.clear();
        for (const e of validateMcpServerStatusReport(entries)) {
          statuses.set(e.name, { ...e, reportedAt: now });
        }
        return statuses.size;
      },
    };
    const deps: AdminDeps = {
      ...base,
      agentMcpServerService: service as AdminDeps["agentMcpServerService"],
      ...(withReport ? { agentMcpServerStatusService: statusService } : {}),
    };
    return { app: createAdminApp(deps), statuses };
  }

  const put = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    headers: Record<string, string> = {
      Authorization: `Bearer ${VALID_BEARER_TOKEN}`,
    },
  ) =>
    app.request(STATUS_URL, {
      method: "PUT",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    });

  const report = {
    servers: [
      { name: "docs", state: "connected", tools: ["search", "fetch"] },
      { name: "files", state: "zero_tools", tools: ["read"] },
    ],
  };

  it("stores the runtime key's report; the masked list returns it without credentials", async () => {
    const { app } = makeStatusDeps("runtime");
    const res = await put(app, report);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: 2 });

    const list = await app.request(LIST_URL, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(CRED);
    expect(text).not.toContain("cipher-");
    const { servers } = JSON.parse(text) as {
      servers: Array<{
        name: string;
        credentials: Record<string, string>;
        backendStatus: unknown;
      }>;
    };
    expect(servers.map((s) => [s.name, s.backendStatus])).toEqual([
      [
        "docs",
        {
          state: "connected",
          tools: ["search", "fetch"],
          reportedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      [
        "files",
        {
          state: "zero_tools",
          tools: ["read"],
          reportedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    ]);
    expect(servers[0]?.credentials).toEqual({ Authorization: "***" });
  });

  it("refuses the tools key, another agent's key and an admin session (403)", async () => {
    for (const { app, statuses } of [
      makeStatusDeps("tools"),
      makeStatusDeps("runtime", "other-agent"),
    ]) {
      expect((await put(app, report)).status).toBe(403);
      expect(statuses.size).toBe(0);
    }
    const { app, statuses } = makeStatusDeps("runtime");
    const res = await put(app, report, { Cookie: `admin_session=${cookie}` });
    expect(res.status).toBe(403);
    expect(statuses.size).toBe(0);
    expect((await put(app, report, {})).status).toBe(401);
  });

  it("rejects an unknown state or an extra field (400)", async () => {
    const { app } = makeStatusDeps("runtime");
    expect(
      (
        await put(app, {
          servers: [{ name: "docs", state: "bogus", tools: [] }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await put(app, {
          servers: [
            { name: "docs", state: "failed", tools: [], url: "https://x" },
          ],
        })
      ).status,
    ).toBe(400);
  });

  it("answers 503 when the service cannot store status", async () => {
    const { app } = makeStatusDeps("runtime", AGENT_ID, false);
    expect((await put(app, report)).status).toBe(503);
  });
});

// ─── GHE-2.1: PATCH /agents/:id githubUsername ───────────────────────────────

describe("admin API — PATCH /agents/:id githubUsername (GHE-2.1)", () => {
  const OPS = "ghe-ops-token";
  const AGENT_KEY = "ghe-agent-token";

  function setup() {
    const updated: Array<Record<string, unknown>> = [];
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      adminApiKeys: parseAdminApiKeys(
        `root:${ADMIN_API_KEY}:*,operator:${OPS}:platform.ops`,
      ),
      agentTokenService: {
        ...base.agentTokenService,
        validate: async (t: string) =>
          t === AGENT_KEY
            ? { agentId: AGENT_ID, kind: "runtime" as const }
            : null,
      },
      agentService: {
        ...base.agentService,
        updateSelfHosted: async (id, input) => {
          updated.push(input as Record<string, unknown>);
          return {
            ...(await base.agentService.updateSelfHosted(id, input)),
            githubUsername:
              (input as { githubUsername?: string | null }).githubUsername ??
              null,
          };
        },
      },
    };
    return { app: createAdminApp(deps), updated };
  }

  const patch = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers },
    });

  it("platform admin sets it: 200, lower-cased, returned", async () => {
    const { app, updated } = setup();
    const res = await patch(
      app,
      { githubUsername: "Octo-Cat" },
      { Authorization: `Bearer ${ADMIN_API_KEY}` },
    );
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { githubUsername: string }).githubUsername,
    ).toBe("octo-cat");
    expect(updated[0]).toMatchObject({ githubUsername: "octo-cat" });
  });

  it("platform admin clears it with null", async () => {
    const { app, updated } = setup();
    const res = await patch(
      app,
      { githubUsername: null },
      { Authorization: `Bearer ${ADMIN_API_KEY}` },
    );
    expect(res.status).toBe(200);
    expect(updated[0]).toMatchObject({ githubUsername: null });
  });

  it("403 for a non-admin session member", async () => {
    const base = makeMockDeps();
    const memberApp = createAdminApp({
      ...base,
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: [AGENT_ID],
      }),
    });
    const cookie = await sign(
      {
        isAdmin: false,
        userId: "user-acct",
        email: "owner@acct-a.example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const res = await patch(
      memberApp,
      { githubUsername: "octocat" },
      { Cookie: `admin_session=${cookie}` },
    );
    expect(res.status).toBe(403);
  });

  it("403 for a platform.ops key", async () => {
    const { app, updated } = setup();
    const res = await patch(
      app,
      { githubUsername: "octocat" },
      { Authorization: `Bearer ${OPS}` },
    );
    expect(res.status).toBe(403);
    expect(updated).toEqual([]);
  });

  it("403 for an agent-scoped key", async () => {
    const { app, updated } = setup();
    const res = await patch(
      app,
      { githubUsername: "octocat" },
      { Authorization: `Bearer ${AGENT_KEY}` },
    );
    expect(res.status).toBe(403);
    expect(updated).toEqual([]);
  });

  it("422 for invalid GitHub login syntax; nothing written", async () => {
    const { app, updated } = setup();
    for (const bad of ["-lead", "trail-", "a--b", "a".repeat(40), "", "a b"]) {
      const res = await patch(
        app,
        { githubUsername: bad },
        { Authorization: `Bearer ${ADMIN_API_KEY}` },
      );
      expect(res.status).toBe(422);
    }
    expect(updated).toEqual([]);
  });

  it("logs the caller name and agent id but never the username or key", async () => {
    const { app } = setup();
    const spy = spyOn(console, "info").mockImplementation(() => {});
    try {
      const res = await patch(
        app,
        { githubUsername: "secret-login" },
        { Authorization: `Bearer ${ADMIN_API_KEY}` },
      );
      expect(res.status).toBe(200);
      const lines = spy.mock.calls.map((c) => String(c[0]));
      const line = lines.find((l) => l.includes("githubUsername"));
      expect(line).toContain(AGENT_ID);
      expect(line).toContain("root");
      expect(lines.join("\n")).not.toContain("secret-login");
      expect(lines.join("\n")).not.toContain(ADMIN_API_KEY);
    } finally {
      spy.mockRestore();
    }
  });
});

// ─── IRM-1.2 / IRM-3.1: installation repos list and GitHub Sync ───────────────

describe("admin API — agent App installation repos and GitHub Sync (IRM-1.2, IRM-3.1)", () => {
  const OPS = "irm-ops-token";
  const READER = "irm-read-token";
  const AGENT_KEY = "irm-agent-token";
  const { privateKey: PEM } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const cassette: Record<string, { status: number; body: unknown }> =
    JSON.parse(
      readFileSync(
        new URL("./fixtures/github-enterprise-cassette.json", import.meta.url)
          .pathname,
        "utf-8",
      ),
    );
  // The recorded org installation belongs to App 777 (installation 501) and
  // covers acme-eng/repo-1 and repo-2.
  const INST = "/enterprises/acme/apps/organizations/acme-eng/installations";
  const routes: Record<string, string | unknown> = {
    "GET /enterprises/acme/installation": "enterprise_installation_success",
    "POST /app/installations/4242/access_tokens": "access_token_success",
    "GET /enterprises/acme/apps/installable_organizations":
      "installable_orgs_success",
    [`GET ${INST}`]: "org_installations_success",
    [`GET ${INST}/501/repositories`]: "install_repos_success",
    [`PATCH ${INST}/501/repositories`]: "install_selection_success",
    [`PATCH ${INST}/501/repositories/add`]: "install_repos_add_success",
    [`PATCH ${INST}/501/repositories/remove`]: "install_repos_remove_success",
  };
  const LIST = `GET ${INST}/501/repositories`;

  function setup(
    opts: {
      /** The agent has no GitHub App row. */
      noApp?: boolean;
      username?: string | null;
      known?: boolean;
      override?: Record<string, string>;
      agentRepos?: string[];
      pushable?: string[];
      openWork?: Partial<OpenWorkPort> | null;
      /** Seeded GLC cache rows read by the list route. */
      snapshots?: Array<Record<string, unknown>>;
      accessRows?: Array<Record<string, unknown>>;
      /** Which Apps are stored (GFU-2.2); default both. */
      apps?: "both" | "lookup_only" | "lookup_missing";
    } = {},
  ) {
    const audits: Array<Record<string, unknown>> = [];
    const gh: string[] = [];
    const patches: Array<{ key: string; names: string[] }> = [];
    const events: unknown[][] = [];
    const state = {
      repos: [...(opts.agentRepos ?? ["acme-eng/repo-2"])],
      installed: ["acme-eng/repo-1", "acme-eng/repo-2"],
    };
    const table = { ...routes, ...(opts.override ?? {}) };
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(input.toString());
      const key = `${init?.method ?? "GET"} ${u.pathname}`;
      gh.push(key);
      // The recorded installable orgs are org-1/org-2; this agent's App lives on acme-eng.
      if (key === "GET /enterprises/acme/apps/installable_organizations") {
        return new Response(JSON.stringify([{ id: 5010, login: "acme-eng" }]), {
          status: 200,
        });
      }
      const name = table[key] as string | undefined;
      if (!name) throw new Error(`no route for ${key}`);
      const entry = cassette[name];
      if (!entry) throw new Error(`no cassette entry ${name}`);
      // The installation's repo list follows the changes applied to it.
      if (key === LIST && name === "install_repos_success") {
        return new Response(
          JSON.stringify(
            state.installed.map((full_name, i) => ({
              id: i + 1,
              name: full_name.split("/")[1],
              full_name,
            })),
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (key === `PATCH ${INST}/501/repositories`) {
        // GIS-1.2: the "all" to "selected" switch (installation repos become the list).
        if (entry.status === 200) {
          const names =
            (
              JSON.parse(String(init?.body ?? "{}")) as {
                repositories?: string[];
              }
            ).repositories ?? [];
          patches.push({ key, names });
          events.push(["switch", names]);
          state.installed = names.map((n) => `acme-eng/${n}`);
        }
        return new Response(JSON.stringify(entry.body), {
          status: entry.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (key.startsWith("PATCH") && entry.status === 200) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          repositories?: string[];
        };
        const names = body.repositories ?? [];
        patches.push({ key, names });
        events.push([key.endsWith("/add") ? "addRepos" : "removeRepos", names]);
        const full = names.map((n) =>
          `acme-eng/${n}`.replace("acme-eng/acme-eng/", "acme-eng/"),
        );
        state.installed = key.endsWith("/add")
          ? [...state.installed, ...full]
          : state.installed.filter((r) => !full.includes(r));
      }
      return new Response(JSON.stringify(entry.body), {
        status: entry.status,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    // Sync reads the cache (GLC-2.3): unless a test seeds its own rows, serve a
    // complete, fresh cache that mirrors `pushable` over the installed, agent
    // and pushable repos.
    const checkedAt = new Date();
    const pushableRepos = opts.pushable ?? [
      "acme-eng/repo-1",
      "acme-eng/repo-3",
    ];
    const universe = [
      ...new Set([...state.installed, ...state.repos, ...pushableRepos]),
    ];
    const defaultSnapshots = [
      {
        org: "acme-eng",
        completedAt: checkedAt,
        totalCount: state.installed.length,
        lastError: null,
        rateLimitResetAt: null,
        repos: state.installed.map((fullName) => ({ fullName })),
      },
    ];
    const defaultAccess = universe.map((f) => ({
      repo: f.split("/")[1],
      status: "ok",
      canPush: pushableRepos.includes(f),
      level: pushableRepos.includes(f) ? "write" : "none",
      checkedAt,
      attempts: 0,
      lastError: null,
    }));
    const prisma = {
      agent: {
        findUnique: async () =>
          opts.known === false
            ? null
            : {
                id: AGENT_ID,
                accountId: "acct-1",
                repos: [...state.repos],
                githubUsername:
                  opts.username === undefined ? "dev" : opts.username,
              },
        update: async (args: { data: { repos: string[] } }) => {
          events.push(["setRepos", args.data.repos]);
          state.repos = args.data.repos;
        },
      },
      agentGitHubApp: {
        findMany: async () => (opts.noApp ? [] : [appRow("777")]),
      },
      gitHubRepoSnapshot: {
        findMany: async () => opts.snapshots ?? defaultSnapshots,
      },
      gitHubRepoAccess: {
        findMany: async () => opts.accessRows ?? defaultAccess,
      },
      gitHubReconcileAudit: {
        create: async (args: { data: Record<string, unknown> }) => {
          events.push(["audit"]);
          audits.push(args.data);
          return { id: `audit-${audits.length}` };
        },
      },
    } as unknown as Parameters<
      typeof createGithubInstallationRepos
    >[0]["prisma"];
    const openWork: OpenWorkPort | undefined =
      opts.openWork === null
        ? undefined
        : {
            listOpenWork: async (...a) => {
              events.push(["list", ...a]);
              return [{ id: "T-1", repo: "acme-eng/repo-2", title: "fix it" }];
            },
            blockOpenWork: async (...a) => {
              events.push(["block", ...a]);
            },
            ...opts.openWork,
          };
    const wiring = {
      prisma,
      appService: {
        get: async (role: string) =>
          (opts.apps === "lookup_missing" ||
          (opts.apps === "lookup_only" && role === "installer")
            ? null
            : { appId: 12345, enterpriseSlug: "acme" }) as never,
        getPrivateKey: async (role: string) =>
          opts.apps === "lookup_missing" ||
          (opts.apps === "lookup_only" && role === "installer")
            ? null
            : PEM,
      },
      access: async (username: string) => {
        const base = await accessFor(
          opts.pushable ?? ["acme-eng/repo-1", "acme-eng/repo-3"],
        )(username);
        if (base.status === "unconfigured") return base;
        const [org] = base.access.orgs;
        return {
          ...base,
          access: {
            ...base.access,
            orgs: org ? [{ ...org, org: "acme-eng" }] : [],
          },
        };
      },
      fetchFn,
    };
    const githubInstallationRepos = createGithubInstallationRepos(wiring);
    const githubSync = createGithubSync({
      ...wiring,
      ...(openWork ? { openWork } : {}),
      syncOverrides: {
        lookupRepos: async () => [
          { org: "acme-eng", completedAt: checkedAt, repos: universe },
        ],
        // The live permission call agrees with `pushable`.
        verifyPush: async (_user, repo) => pushableRepos.includes(repo),
      },
    });
    const base = makeMockDeps();
    const app = createAdminApp({
      ...base,
      adminApiKeys: parseAdminApiKeys(
        `root:${ADMIN_API_KEY}:*,operator:${OPS}:platform.ops,reader:${READER}:platform.read`,
      ),
      agentTokenService: {
        ...base.agentTokenService,
        validate: async (t: string) =>
          t === AGENT_KEY
            ? { agentId: AGENT_ID, kind: "runtime" as const }
            : null,
      },
      githubInstallationRepos,
      githubSync,
    });
    return { app, audits, gh, patches, events, state };
  }

  const asAdmin = { Authorization: `Bearer ${ADMIN_API_KEY}` };
  const url = (id = AGENT_ID) => `/agents/${id}/github-installation/repos`;
  const previewUrl = `/agents/${AGENT_ID}/github-sync/preview`;
  const applyUrl = `/agents/${AGENT_ID}/github-sync/apply`;
  const apply = (
    app: ReturnType<typeof createAdminApp>,
    body: unknown,
    headers: Record<string, string> = asAdmin,
  ) =>
    app.request(applyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  const T0 = new Date("2026-11-20T10:00:00.000Z");
  const seededSnapshot = (over: Record<string, unknown> = {}) => ({
    org: "acme-eng",
    completedAt: T0,
    totalCount: 2,
    lastError: null,
    rateLimitResetAt: null,
    repos: [{ fullName: "acme-eng/repo-1" }, { fullName: "acme-eng/repo-2" }],
    ...over,
  });
  const accessRow = (repo: string, status: string, canPush = false) => ({
    repo,
    status,
    canPush,
  });

  it("GET reads the cache: repos with push hints from cached access rows, no GitHub call", async () => {
    const { app, gh } = setup({
      snapshots: [seededSnapshot()],
      accessRows: [
        accessRow("repo-1", "ok", true),
        accessRow("repo-2", "ok", false),
      ],
    });
    const res = await app.request(url(), { headers: asAdmin });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      appId: 777,
      complete: true,
      reposSeen: 2,
      totalCount: 2,
      syncedAt: T0.toISOString(),
      orgs: [
        {
          org: "acme-eng",
          complete: true,
          reposSeen: 2,
          totalCount: 2,
          syncedAt: T0.toISOString(),
          repos: [
            { fullName: "acme-eng/repo-1", userCanPush: true },
            { fullName: "acme-eng/repo-2", userCanPush: false },
          ],
        },
      ],
    });
    expect(gh).toEqual([]);
  });

  it("GET omits hints for a partial or errored cache, never reporting false", async () => {
    for (const snapshots of [
      [seededSnapshot({ completedAt: null, totalCount: 5 })],
      [seededSnapshot({ completedAt: null, lastError: "boom" })],
    ]) {
      const { app, gh } = setup({
        snapshots,
        accessRows: [accessRow("repo-1", "ok", true)],
      });
      const body = (await (
        await app.request(url(), { headers: asAdmin })
      ).json()) as {
        complete: boolean;
        orgs: { repos: Record<string, unknown>[] }[];
      };
      expect(body.complete).toBe(false);
      expect(body.orgs[0]?.repos.map((r) => "userCanPush" in r)).toEqual([
        false,
        false,
      ]);
      expect(gh).toEqual([]);
    }
    const errored = setup({
      snapshots: [seededSnapshot()],
      accessRows: [
        accessRow("repo-1", "ok", true),
        accessRow("repo-2", "error"),
      ],
    });
    const eb = (await (
      await errored.app.request(url(), { headers: asAdmin })
    ).json()) as { orgs: { repos: Record<string, unknown>[] }[] };
    expect(eb.orgs[0]?.repos.some((r) => r.userCanPush === false)).toBe(false);
  });

  it("GET with no bound username omits hints and makes no GitHub call", async () => {
    const { app, gh } = setup({
      username: null,
      snapshots: [seededSnapshot()],
      accessRows: [accessRow("repo-1", "ok", true)],
    });
    const body = (await (
      await app.request(url(), { headers: asAdmin })
    ).json()) as {
      orgs: { repos: Record<string, unknown>[] }[];
    };
    expect(body.orgs[0]?.repos.map((r) => "userCanPush" in r)).toEqual([
      false,
      false,
    ]);
    expect(gh).toEqual([]);
  });

  it("the direct add and remove routes are gone", async () => {
    const { app, audits, gh } = setup();
    for (const [method, path] of [
      ["POST", url()],
      ["POST", `${url()}/remove`],
      ["GET", `/agents/${AGENT_ID}/github-lost-access/preview`],
      ["POST", `/agents/${AGENT_ID}/github-lost-access/remove`],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: { "Content-Type": "application/json", ...asAdmin },
        body:
          method === "POST" ? JSON.stringify({ repos: ["a/b"] }) : undefined,
      });
      expect([404, 405]).toContain(res.status);
    }
    expect(audits).toEqual([]);
    expect(gh).toEqual([]);
  });

  it("403 for ops, read and agent keys on every route; no GitHub call, no audit", async () => {
    const { app, audits, gh } = setup();
    for (const key of [OPS, READER, AGENT_KEY]) {
      const h = { Authorization: `Bearer ${key}` };
      expect((await app.request(url(), { headers: h })).status).toBe(403);
      expect((await app.request(previewUrl, { headers: h })).status).toBe(403);
      expect(
        (await apply(app, { appAdds: ["acme-eng/repo-3"] }, h)).status,
      ).toBe(403);
    }
    expect(audits).toEqual([]);
    expect(gh).toEqual([]);
  });

  it("403 for a non-admin session member", async () => {
    const cookie = await sign(
      {
        isAdmin: false,
        userId: "user-acct",
        email: "owner@acct-a.example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const memberApp = createAdminApp({
      ...makeMockDeps(),
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: [AGENT_ID],
      }),
    });
    const res = await memberApp.request(url(), {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(403);
  });

  it("404 for an unknown agent on every route", async () => {
    const { app, audits } = setup({ known: false });
    expect((await app.request(url(), { headers: asAdmin })).status).toBe(404);
    expect((await app.request(previewUrl, { headers: asAdmin })).status).toBe(
      404,
    );
    expect((await apply(app, { appAdds: ["acme-eng/repo-3"] })).status).toBe(
      404,
    );
    expect(audits).toEqual([]);
  });

  it("422 naming the missing GitHub App when the agent has none on the list route; sync is skipped", async () => {
    const { app, audits } = setup({ noApp: true });
    const res = await app.request(url(), { headers: asAdmin });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain("no GitHub App");
    const pre = await app.request(previewUrl, { headers: asAdmin });
    expect(await pre.json()).toMatchObject({ status: "skipped" });
    expect(audits).toEqual([]);
  });

  describe("App roles (GFU-2.2)", () => {
    const LOOKUP_ONLY = "Only the lookup GitHub App is configured";
    const LOOKUP_MISSING = "The lookup GitHub App is not configured";

    it("both Apps: no appsState or reason on any response", async () => {
      const { app } = setup();
      const list = await (
        await app.request(url(), { headers: asAdmin })
      ).json();
      expect(list).not.toHaveProperty("appsState");
      expect(list).not.toHaveProperty("reason");
      const pre = await (
        await app.request(previewUrl, { headers: asAdmin })
      ).json();
      expect(pre).toMatchObject({ status: "previewed" });
      expect(pre).not.toHaveProperty("appsState");
    });

    it("lookup-only: list is the cached crawl with a lookup-only reason; no GitHub call", async () => {
      const { app, gh } = setup({ apps: "lookup_only" });
      const res = await app.request(url(), { headers: asAdmin });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        appsState: string;
        reason: string;
        orgs: unknown[];
      };
      expect(body.appsState).toBe("lookup_only");
      expect(body.reason).toContain(LOOKUP_ONLY);
      expect(body.orgs.length).toBeGreaterThan(0);
      expect(gh).toEqual([]);
    });

    it("lookup-missing: list carries a distinct lookup-missing reason", async () => {
      const { app } = setup({ apps: "lookup_missing" });
      const body = (await (
        await app.request(url(), { headers: asAdmin })
      ).json()) as { appsState: string; reason: string };
      expect(body.appsState).toBe("lookup_missing");
      expect(body.reason).toContain(LOOKUP_MISSING);
      expect(body.reason).not.toContain(LOOKUP_ONLY);
    });

    it("lookup-only: sync preview and apply are skipped with the lookup-only reason; nothing changed", async () => {
      const { app, audits, gh } = setup({ apps: "lookup_only" });
      const pre = await (
        await app.request(previewUrl, { headers: asAdmin })
      ).json();
      expect(pre).toMatchObject({
        status: "skipped",
        appsState: "lookup_only",
      });
      expect((pre as { reason: string }).reason).toContain(LOOKUP_ONLY);
      const ap = await apply(app, { appAdds: ["acme-eng/repo-3"] });
      expect(await ap.json()).toMatchObject({
        status: "skipped",
        appsState: "lookup_only",
      });
      expect(audits).toEqual([]);
      expect(gh).toEqual([]);
    });

    it("lookup-missing: sync preview and apply are skipped with a distinct reason", async () => {
      const { app, audits } = setup({ apps: "lookup_missing" });
      const pre = (await (
        await app.request(previewUrl, { headers: asAdmin })
      ).json()) as { status: string; appsState: string; reason: string };
      expect(pre.status).toBe("skipped");
      expect(pre.appsState).toBe("lookup_missing");
      expect(pre.reason).toContain(LOOKUP_MISSING);
      expect(pre.reason).not.toContain(LOOKUP_ONLY);
      const ap = (await (
        await apply(app, { appAdds: ["acme-eng/repo-3"] })
      ).json()) as { appsState: string };
      expect(ap.appsState).toBe("lookup_missing");
      expect(audits).toEqual([]);
    });

    it("an unbound user still gets the existing no-username reason first", async () => {
      const { app } = setup({ apps: "lookup_only", username: null });
      const pre = (await (
        await app.request(previewUrl, { headers: asAdmin })
      ).json()) as { reason: string };
      expect(pre.reason).not.toContain(LOOKUP_ONLY);
    });

    it("the 422 for a missing GitHub App keeps its text in every state", async () => {
      for (const apps of ["both", "lookup_only", "lookup_missing"] as const) {
        const { app } = setup({ noApp: true, apps });
        const res = await app.request(url(), { headers: asAdmin });
        expect(res.status).toBe(422);
        expect(JSON.stringify(await res.json())).toContain("no GitHub App");
      }
    });
  });

  it("503 when the Apps are not wired", async () => {
    const app = createAdminApp({
      ...makeMockDeps(),
      adminApiKeys: parseAdminApiKeys(`root:${ADMIN_API_KEY}:*`),
    });
    expect((await app.request(url(), { headers: asAdmin })).status).toBe(503);
    expect((await app.request(previewUrl, { headers: asAdmin })).status).toBe(
      503,
    );
    expect((await apply(app, { appAdds: ["acme-eng/repo-3"] })).status).toBe(
      503,
    );
  });

  it("sync preview lists app adds, app removes, agent removes and the open work, changing nothing", async () => {
    const { app, audits, patches, events, state } = setup();
    const res = await app.request(previewUrl, { headers: asAdmin });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "previewed",
      appAdds: ["acme-eng/repo-3"],
      appRemoves: ["acme-eng/repo-2"],
      agentRemoves: ["acme-eng/repo-2"],
      skippedOrgs: [],
      openWork: [{ id: "T-1", repo: "acme-eng/repo-2", title: "fix it" }],
      warnings: [],
    });
    expect(audits).toEqual([]);
    expect(patches).toEqual([]);
    expect(events.map((e) => e[0])).toEqual(["list"]);
    expect(state.repos).toEqual(["acme-eng/repo-2"]);
  });

  it("sync preview and apply carry skippedOrgs detail next to the unchanged reason", async () => {
    const accessRows = [
      { ...accessRow("repo-1", "ok", true), checkedAt: T0, attempts: 0 },
      {
        ...accessRow("repo-2", "error"),
        checkedAt: T0,
        attempts: 2,
        lastError: "rate limited",
      },
    ];
    const expected = {
      org: "acme-eng",
      reason: "access data is incomplete",
      detail: {
        lookupSnapshotFound: true,
        totalRepos: 3,
        reposWithOkAccess: 1,
        reposMissingAnswer: 2,
        errorRows: 1,
        terminalRows: 0,
        maxAttempts: 2,
        rowErrors: ["rate limited"],
      },
    };
    const { app } = setup({ accessRows });
    const pre = (await (
      await app.request(previewUrl, { headers: asAdmin })
    ).json()) as { skippedOrgs: unknown[]; warnings: string[] };
    expect(pre.skippedOrgs).toMatchObject([expected]);
    expect(pre.warnings).toEqual([
      "acme-eng: skipped (access data is incomplete)",
    ]);
    const { app: app2 } = setup({ accessRows });
    const applied = (await (
      await apply(app2, { appRemoves: ["acme-eng/repo-2"] })
    ).json()) as { skippedOrgs: unknown[] };
    expect(applied.skippedOrgs).toMatchObject([expected]);
  });

  it("sync preview reports a failing open-work port as a warning", async () => {
    const { app } = setup({
      openWork: {
        listOpenWork: async () => {
          throw new Error("store down");
        },
      },
    });
    const body = (await (
      await app.request(previewUrl, { headers: asAdmin })
    ).json()) as { openWork: unknown[]; warnings: string[] };
    expect(body.openWork).toEqual([]);
    expect(body.warnings.join()).toContain("store down");
  });

  it("sync apply changes the confirmed repos, audits once, blocks open work; a second preview has nothing to do", async () => {
    const { app, audits, events, state } = setup();
    const res = await apply(app, {
      appAdds: ["acme-eng/repo-3", "acme-eng/repo-1"],
      appRemoves: ["acme-eng/repo-2"],
      agentRemoves: ["acme-eng/repo-2"],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "applied",
      auditId: "audit-1",
      appAdds: ["acme-eng/repo-3"],
      appRemoves: ["acme-eng/repo-2"],
      agentRemoves: ["acme-eng/repo-2"],
      notApplied: [
        {
          repo: "acme-eng/repo-1",
          reason: "already on the agent installation",
        },
      ],
      skippedOrgs: [],
      warnings: [],
    });
    expect(events).toEqual([
      ["addRepos", ["repo-3"]],
      ["removeRepos", ["repo-2"]],
      ["setRepos", []],
      ["audit"],
      [
        "block",
        AGENT_ID,
        ["acme-eng/repo-2"],
        repoLostAccessBlockReason("acme-eng/repo-2"),
      ],
    ]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      agentId: AGENT_ID,
      caller: "root",
      planHash: "sync:apply",
      result: { status: "applied" },
    });
    expect(state.repos).toEqual([]);
    const again = await app.request(previewUrl, { headers: asAdmin });
    expect(await again.json()).toMatchObject({
      status: "previewed",
      appAdds: [],
      appRemoves: [],
      agentRemoves: [],
      openWork: [],
    });
  });

  it("sync apply: a failing open-work port is a warning, not a failed call", async () => {
    const { app, audits } = setup({
      openWork: {
        blockOpenWork: async () => {
          throw new Error("store down");
        },
      },
    });
    const res = await apply(app, { agentRemoves: ["acme-eng/repo-2"] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; warnings: string[] };
    expect(body.status).toBe("applied");
    expect(body.warnings[0]).toContain("store down");
    expect(audits).toHaveLength(1);
  });

  it("sync apply: 502 and a failed audit entry when GitHub refuses a change", async () => {
    const { app, audits, state } = setup({
      override: {
        [`PATCH ${INST}/501/repositories/add`]: "install_repos_add_403",
      },
    });
    const res = await apply(app, {
      appAdds: ["acme-eng/repo-3"],
      agentRemoves: ["acme-eng/repo-2"],
    });
    expect(res.status).toBe(502);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.result).toMatchObject({ status: "failed" });
    expect(state.repos).toEqual(["acme-eng/repo-2"]);
  });

  it("sync apply: skipped for an unbound user, nothing changed, no audit", async () => {
    const { app, audits, gh } = setup({ username: null });
    const res = await apply(app, { appAdds: ["acme-eng/repo-3"] });
    expect(await res.json()).toMatchObject({ status: "skipped" });
    expect(audits).toEqual([]);
    expect(gh).toEqual([]);
  });

  it("sync apply: 422 for more than 10 removals without confirmRemovals; nothing changed", async () => {
    const many = Array.from({ length: 11 }, (_, i) => `acme-eng/r${i}`);
    const { app, audits, state } = setup({ agentRepos: many });
    const res = await apply(app, { agentRemoves: many });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain("confirmRemovals");
    expect(audits).toEqual([]);
    expect(state.repos).toEqual(many);
    const ok = await apply(app, { agentRemoves: many, confirmRemovals: true });
    expect(ok.status).toBe(200);
    expect(state.repos).toEqual([]);
  });

  // GIS-1.2: an agent App installed on All repositories is skipped, never switched.
  const allSnapshot = () => [
    {
      org: "acme-eng",
      completedAt: new Date(),
      totalCount: 2,
      lastError: null,
      rateLimitResetAt: null,
      repositorySelection: "all",
      repos: [{ fullName: "acme-eng/repo-1" }, { fullName: "acme-eng/repo-2" }],
    },
  ];
  const ALL_REPOS_MESSAGE =
    "Sync does not work when the app has access to all repositories; uninstall the app and install again with selected repositories.";

  it("sync preview reports an 'all' installation as skipped with the reinstall message", async () => {
    const { app, gh } = setup({ snapshots: allSnapshot() });
    const res = await app.request(previewUrl, { headers: asAdmin });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      appRemoves: string[];
      skippedOrgs: { org: string; reason: string }[];
      selectionSwitches?: unknown;
    };
    expect(body.skippedOrgs).toEqual([
      { org: "acme-eng", reason: ALL_REPOS_MESSAGE },
    ]);
    expect(body.appRemoves).toEqual([]);
    expect(body.selectionSwitches).toBeUndefined();
    expect(gh.filter((c) => c.startsWith("PATCH"))).toEqual([]);
  });

  it("sync apply on an 'all' installation never calls the installation PATCH", async () => {
    const { app, audits, gh } = setup({ snapshots: allSnapshot() });
    const res = await apply(app, {
      appRemoves: ["acme-eng/repo-2"],
      appAdds: ["acme-eng/repo-3"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      skippedOrgs: { org: string; reason: string }[];
      selectionSwitches?: unknown;
    };
    expect(body.status).toBe("noop");
    expect(body.skippedOrgs).toEqual([
      { org: "acme-eng", reason: ALL_REPOS_MESSAGE },
    ]);
    expect(body.selectionSwitches).toBeUndefined();
    expect(gh.filter((c) => c.startsWith("PATCH"))).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("sync apply: noop when nothing confirmed still applies; 400 for bad names", async () => {
    const { app, audits } = setup();
    const res = await apply(app, { appRemoves: ["acme-eng/repo-1"] });
    expect(await res.json()).toMatchObject({ status: "noop" });
    expect((await apply(app, { appAdds: ["nope"] })).status).toBe(400);
    expect(audits).toEqual([]);
  });
});

describe("admin API — accountId filter on the agent list and stats", () => {
  async function cookieFor(isAdmin: boolean): Promise<string> {
    return sign(
      {
        isAdmin,
        userId: "user-filter",
        email: "filter@example.com",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
  }

  function makeDeps(ownAccountId: string): AdminDeps {
    const base = makeMockDeps();
    const rows = [
      { id: "agent-a1", accountId: "acct-a" },
      { id: "agent-b1", accountId: "acct-b" },
    ].map((r) => ({
      ...r,
      name: r.id,
      selfHosted: false,
      specialty: "coding",
    }));
    return {
      ...base,
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: ownAccountId,
        agentIds: ["agent-a1", "agent-b1"],
        role: "owner",
      }),
      agentService: { ...base.agentService, list: async () => rows },
    };
  }

  const get = async (deps: AdminDeps, path: string, admin: boolean) =>
    createAdminApp(deps).request(path, {
      headers: { Cookie: `admin_session=${await cookieFor(admin)}` },
    });

  it("a non-admin naming an account outside its own gets 403 on GET /agents", async () => {
    const res = await get(
      makeDeps("acct-a"),
      "/agents?accountId=acct-b",
      false,
    );
    expect(res.status).toBe(403);
  });

  it("a non-admin naming its own account gets only that account's agents", async () => {
    const res = await get(
      makeDeps("acct-a"),
      "/agents?accountId=acct-a",
      false,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    expect(body.map((a) => a.id)).toEqual(["agent-a1"]);
  });

  it("an admin may filter GET /agents by any account", async () => {
    const res = await get(makeDeps("acct-a"), "/agents?accountId=acct-b", true);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    expect(body.map((a) => a.id)).toEqual(["agent-b1"]);
  });

  it("a non-admin naming an account gets 403 on the fleet-wide stats routes", async () => {
    for (const path of [
      "/agents/all/cron-runs/stats?accountId=acct-b",
      "/agents/chat-tokens/daily/stats?accountId=acct-b",
    ]) {
      const res = await get(makeDeps("acct-a"), path, false);
      expect(res.status).toBe(403);
    }
  });
});

describe("GitHub Sync routes with several Apps", () => {
  const asAdmin = { Authorization: `Bearer ${ADMIN_API_KEY}` };
  const orgAccess = (org: string, repos: Record<string, boolean>) => ({
    org,
    status: "ok" as const,
    unresolved: 0,
    repos: Object.entries(repos).map(([n, canPush]) => ({
      fullName: `${org}/${n}`,
      level: canPush ? ("write" as const) : ("read" as const),
      canPush,
    })),
  });

  function makeApp() {
    const calls: unknown[][] = [];
    const installs: Record<number, { org: string; repos: string[] }[]> = {
      1: [{ org: "org-a", repos: ["org-a/keep", "org-a/lost"] }],
      2: [{ org: "org-b", repos: ["org-b/keep", "org-b/lost"] }],
    };
    const githubSync = new GithubSyncService({
      agents: {
        get: async () => ({
          id: AGENT_ID,
          githubUsername: "octo",
          appId: 1,
          apps: [{ appId: 1 }, { appId: 2 }],
          repos: [],
        }),
        setRepos: async () => {},
      },
      access: async () => ({
        status: "ok",
        access: {
          username: "octo",
          outcome: "ok",
          userVerified: true,
          orgs: [
            orgAccess("org-a", { keep: true, lost: false, extra: true }),
            orgAccess("org-b", { keep: true, lost: false, extra: true }),
          ],
          unresolved: 0,
          complete: true,
          checkedAt: "2026-11-11T00:00:00.000Z",
        },
      }),
      installation: {
        listInstalled: async (appId) =>
          installs[appId]
            ? { status: "found", orgs: installs[appId] }
            : { status: "none" },
        addRepos: async (appId, org, repos) => {
          calls.push(["add", appId, org, [...repos]]);
        },
        removeRepos: async (appId, org, repos) => {
          calls.push(["remove", appId, org, [...repos]]);
        },
      },
      audit: { write: async () => "audit-1" },
    });
    const base = makeMockDeps();
    const app = createAdminApp({
      ...base,
      adminApiKeys: parseAdminApiKeys(`root:${ADMIN_API_KEY}:*`),
      githubSync,
    });
    return { app, calls };
  }

  it("preview lists changes for orgs on different Apps; apply routes each to its App", async () => {
    const { app, calls } = makeApp();
    const prev = await app.request(`/agents/${AGENT_ID}/github-sync/preview`, {
      headers: asAdmin,
    });
    expect(prev.status).toBe(200);
    const body = (await prev.json()) as {
      appAdds: string[];
      appRemoves: string[];
    };
    expect(body.appAdds).toEqual(["org-a/extra", "org-b/extra"]);
    expect(body.appRemoves).toEqual(["org-a/lost", "org-b/lost"]);

    const res = await app.request(`/agents/${AGENT_ID}/github-sync/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...asAdmin },
      body: JSON.stringify({
        appAdds: body.appAdds,
        appRemoves: body.appRemoves,
        agentRemoves: [],
      }),
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      ["add", 1, "org-a", ["org-a/extra"]],
      ["add", 2, "org-b", ["org-b/extra"]],
      ["remove", 1, "org-a", ["org-a/lost"]],
      ["remove", 2, "org-b", ["org-b/lost"]],
    ]);
  });
});

// ─── Token mint kind: runtime tokens only for admins and self-hosted agents ──

describe("admin API — POST /agents/:id/tokens mint kind", () => {
  const OWNER = "owner@acct-a.example.com";
  const cookieFor = (isAdmin: boolean) =>
    sign(
      {
        isAdmin,
        userId: "user-mint",
        email: isAdmin ? "admin@example.com" : OWNER,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );

  function makeApp(selfHosted: boolean) {
    const base = makeMockDeps();
    return createAdminApp({
      ...base,
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: [AGENT_ID],
        role: "owner",
      }),
      // Echo the requested kind so the response shows what the route minted.
      agentTokenService: {
        ...base.agentTokenService,
        create: async (agentId, label, kind = "runtime") => ({
          token: {
            id: TOKEN_ID,
            agentId,
            token: "hash",
            label: label ?? null,
            kind,
            createdAt: new Date("2024-01-01"),
            revokedAt: null,
          },
          rawToken: "raw",
        }),
      },
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) => {
          const detail = await base.agentService.getDetail(id);
          return detail && { ...detail, accountId: "acct-a", selfHosted };
        },
      },
    });
  }

  const mint = async (
    app: ReturnType<typeof createAdminApp>,
    isAdmin: boolean,
    body?: unknown,
  ) =>
    app.request(`/agents/${AGENT_ID}/tokens`, {
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        Cookie: `admin_session=${await cookieFor(isAdmin)}`,
      },
    });

  it("an owner on a normal agent gets a tools token when kind is omitted or tools", async () => {
    const app = makeApp(false);
    for (const body of [undefined, {}, { kind: "tools" }]) {
      const res = await mint(app, false, body);
      expect(res.status).toBe(201);
      expect((await res.json()).token.kind).toBe("tools");
    }
  });

  it("an owner on a normal agent gets 403 for an explicit runtime kind", async () => {
    const res = await mint(makeApp(false), false, { kind: "runtime" });
    expect(res.status).toBe(403);
  });

  it("an owner on a self-hosted agent mints runtime by default and on request", async () => {
    const app = makeApp(true);
    for (const body of [undefined, { kind: "runtime" }]) {
      const res = await mint(app, false, body);
      expect(res.status).toBe(201);
      expect((await res.json()).token.kind).toBe("runtime");
    }
  });

  it("an admin mints runtime by default and on request", async () => {
    const app = makeApp(false);
    for (const body of [undefined, { kind: "runtime" }]) {
      const res = await mint(app, true, body);
      expect(res.status).toBe(201);
      expect((await res.json()).token.kind).toBe("runtime");
    }
  });
});

describe("PATCH /agents/:id review threshold bounds", () => {
  async function patch(body: Record<string, unknown>) {
    const cookie = await makeSessionCookie();
    const base = makeMockDeps();
    let writes = 0;
    const service = new AgentService(
      {
        agent: {
          update: async () => {
            writes++;
            return {};
          },
        },
      } as never,
      { tryGetType: () => undefined } as never,
    );
    const deps: AdminDeps = {
      ...base,
      agentService: {
        ...base.agentService,
        updateSelfHosted: service.updateSelfHosted.bind(service),
      },
    };
    const res = await createAdminApp(deps).request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    return { res, writes: () => writes };
  }

  it("returns 422 for minConfidence 150 and writes nothing", async () => {
    const { res, writes } = await patch({ minConfidence: 150 });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain("minConfidence");
    expect(writes()).toBe(0);
  });

  it("returns 422 for maxFindings 0 and writes nothing", async () => {
    const { res, writes } = await patch({ maxFindings: 0 });
    expect(res.status).toBe(422);
    expect(writes()).toBe(0);
  });
});

// ─── review request and retention settings ────────────────────────────────────

describe("admin API — review request and retention settings", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  function patch(app: ReturnType<typeof createAdminApp>, body: unknown) {
    return app.request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
  }

  it("PATCH /agents/:id updates both fields and returns them", async () => {
    const res = await patch(createAdminApp(makeMockDeps()), {
      reviewOnRequest: false,
      reviewRetentionDays: 90,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reviewOnRequest).toBe(false);
    expect(body.reviewRetentionDays).toBe(90);
  });

  it("PATCH /agents/:id accepts the range bounds 0 and 3650", async () => {
    for (const days of [0, 3650]) {
      const res = await patch(createAdminApp(makeMockDeps()), {
        reviewRetentionDays: days,
      });
      expect(res.status).toBe(200);
      expect((await res.json()).reviewRetentionDays).toBe(days);
    }
  });

  it("PATCH /agents/:id rejects a non-integer or out-of-range retention with 400", async () => {
    for (const days of [-1, 3651, 1.5, "30", null]) {
      const res = await patch(createAdminApp(makeMockDeps()), {
        reviewRetentionDays: days,
      });
      expect(res.status).toBe(400);
    }
  });

  it("PATCH /agents/:id rejects a non-boolean reviewOnRequest with 400", async () => {
    const res = await patch(createAdminApp(makeMockDeps()), {
      reviewOnRequest: "yes",
    });
    expect(res.status).toBe(400);
  });

  it("POST /agents rejects an out-of-range retention with 400", async () => {
    const app = createAdminApp(makeMockDeps());
    for (const days of [-1, 3651, 2.5]) {
      const res = await app.request("/agents", {
        method: "POST",
        body: JSON.stringify({
          name: "New Agent",
          specialty: "coding",
          reviewRetentionDays: days,
        }),
        headers: {
          "Content-Type": "application/json",
          Cookie: `admin_session=${cookie}`,
        },
      });
      expect(res.status).toBe(400);
    }
  });

  it("POST /agents forwards both fields to the service and omits them when unset", async () => {
    const base = makeMockDeps();
    const seen: Array<Record<string, unknown>> = [];
    const app = createAdminApp({
      ...base,
      agentService: {
        ...base.agentService,
        create: async (...args) => {
          seen.push(args[0] as unknown as Record<string, unknown>);
          return base.agentService.create(
            ...(args as Parameters<typeof base.agentService.create>),
          );
        },
      },
    });
    const res = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "New Agent",
        specialty: "coding",
        reviewOnRequest: false,
        reviewRetentionDays: 7,
      }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res.status).toBe(200);
    expect(seen[0]?.reviewOnRequest).toBe(false);
    expect(seen[0]?.reviewRetentionDays).toBe(7);

    const res2 = await app.request("/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Other Agent", specialty: "coding" }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${cookie}`,
      },
    });
    expect(res2.status).toBe(200);
    expect(seen[1]).not.toHaveProperty("reviewOnRequest");
    expect(seen[1]).not.toHaveProperty("reviewRetentionDays");
  });
});

describe("admin API — PATCH /agents/:id imageId (AENV-1.3)", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  function imageDeps(currentImageId: string | null = null) {
    const base = makeMockDeps();
    const updates: Array<Record<string, unknown>> = [];
    const deps: AdminDeps = {
      ...base,
      accountImageService: {
        get: async (accountId: string, id: string) => {
          if (accountId === "acc-own" && id === "img-own")
            return { id } as never;
          if (accountId === "acc-b" && id === "img-b") return { id } as never;
          throw new NotFoundError("Image not found");
        },
      },
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID
            ? ({
                id: AGENT_ID,
                name: "Existing Agent",
                slackId: null,
                selfHosted: false,
                repos: [],
                reviewAuthorAllowlist: [],
                patchAuthorAllowlist: [],
                restrictSlackToMembers: false,
                specialty: "coding",
                accountId: "acc-own",
                imageId: currentImageId,
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                missingRequiredEnv: [],
              } as never)
            : null,
        updateSelfHosted: async (
          id: string,
          input: Record<string, unknown>,
        ) => {
          updates.push(input);
          return {
            id,
            name: "Existing Agent",
            slackId: null,
            selfHosted: false,
            specialty: "coding",
            createdAt: new Date("2024-01-01"),
            updatedAt: new Date("2024-01-01"),
            missingRequiredEnv: [],
            imageId: (input.imageId as string | null | undefined) ?? null,
          } as never;
        },
      },
    };
    return { deps, updates };
  }

  function patch(deps: AdminDeps, body: unknown, sessionCookie = cookie) {
    return createAdminApp(deps).request(`/agents/${AGENT_ID}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${sessionCookie}`,
      },
    });
  }

  it("assigns an image of the agent's account and returns it", async () => {
    const { deps, updates } = imageDeps();
    const res = await patch(deps, { imageId: "img-own" });
    expect(res.status).toBe(200);
    expect((await res.json()).imageId).toBe("img-own");
    expect(updates[0]?.imageId).toBe("img-own");
  });

  it("unassigns with null", async () => {
    const { deps, updates } = imageDeps();
    const res = await patch(deps, { imageId: null });
    expect(res.status).toBe(200);
    expect((await res.json()).imageId).toBeNull();
    expect(updates[0]).toHaveProperty("imageId", null);
  });

  it("rejects an image of another account and changes nothing", async () => {
    const { deps, updates } = imageDeps();
    const res = await patch(deps, { imageId: "img-other-account" });
    expect(res.status).toBe(422);
    expect(updates).toHaveLength(0);
  });

  async function scopedCookie(role: "owner" | "member", agentIds: string[]) {
    const cookieValue = await sign(
      {
        isAdmin: false,
        userId: "user-acct",
        email: `${role}@acc-own.example.com`,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );
    const resolver: AdminDeps["callerScopeResolver"] = async () => ({
      kind: "scoped",
      accountId: "acc-own",
      agentIds,
      role,
    });
    return { cookieValue, resolver };
  }

  for (const role of ["owner", "member"] as const) {
    it(`non-admin account ${role} can set an own-account image and clear it`, async () => {
      const { deps: imgDeps, updates } = imageDeps();
      const { cookieValue, resolver } = await scopedCookie(role, [AGENT_ID]);
      const deps: AdminDeps = { ...imgDeps, callerScopeResolver: resolver };
      let res = await patch(deps, { imageId: "img-own" }, cookieValue);
      expect(res.status).toBe(200);
      expect(updates[0]?.imageId).toBe("img-own");
      res = await patch(deps, { imageId: null }, cookieValue);
      expect(res.status).toBe(200);
      expect(updates[1]).toHaveProperty("imageId", null);
    });

    it(`non-admin account ${role} gets 422 for a foreign image and 403 for githubUsername`, async () => {
      const { deps: imgDeps, updates } = imageDeps();
      const { cookieValue, resolver } = await scopedCookie(role, [AGENT_ID]);
      const deps: AdminDeps = { ...imgDeps, callerScopeResolver: resolver };
      expect(
        (await patch(deps, { imageId: "img-b" }, cookieValue)).status,
      ).toBe(422);
      expect(
        (await patch(deps, { githubUsername: "someone" }, cookieValue)).status,
      ).toBe(403);
      expect(updates).toHaveLength(0);
    });
  }

  it("validates imageId against the new account when accountId changes too", async () => {
    const { deps, updates } = imageDeps();
    const res = await patch(deps, { accountId: "acc-b", imageId: "img-own" });
    expect(res.status).toBe(422);
    expect(updates).toHaveLength(0);
  });

  it("assigns an image of the new account alongside the account move", async () => {
    const { deps, updates } = imageDeps("img-own");
    const res = await patch(deps, { accountId: "acc-b", imageId: "img-b" });
    expect(res.status).toBe(200);
    expect(updates[0]).toMatchObject({ accountId: "acc-b", imageId: "img-b" });
  });

  it("rejects an account move that would keep the old account's image", async () => {
    const { deps, updates } = imageDeps("img-own");
    const res = await patch(deps, { accountId: "acc-b" });
    expect(res.status).toBe(422);
    expect(updates).toHaveLength(0);
  });

  it("allows an account move that clears the image", async () => {
    const { deps, updates } = imageDeps("img-own");
    const res = await patch(deps, { accountId: "acc-b", imageId: null });
    expect(res.status).toBe(200);
    expect(updates[0]).toMatchObject({ accountId: "acc-b", imageId: null });
  });
});

describe("admin API — GET /agents/:id/images", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  function imagesDeps() {
    const base = makeMockDeps();
    const deps: AdminDeps = {
      ...base,
      accountImageListService: {
        list: async (accountId: string) =>
          accountId === "acc-own"
            ? ([
                {
                  id: "img-own",
                  accountId,
                  registryId: "reg-1",
                  repository: "team/agent",
                  tag: "1.0.0",
                  digest: null,
                  resolvedAt: null,
                  scanStatus: "not_scanned",
                  platformBaseVersion: "0.9.0",
                  createdAt: new Date("2024-01-01"),
                  updatedAt: new Date("2024-01-01"),
                },
              ] as never)
            : [],
      },
      accountRegistryService: {
        list: async () =>
          [
            {
              id: "reg-1",
              host: "registry.example",
              hasCredential: true,
            },
          ] as never,
      },
      agentService: {
        ...base.agentService,
        getDetail: async (id: string) =>
          id === AGENT_ID ? ({ id, accountId: "acc-own" } as never) : null,
      },
    };
    return deps;
  }

  const get = (deps: AdminDeps, id = AGENT_ID, c: string | null = cookie) =>
    createAdminApp(deps).request(`/agents/${id}/images`, {
      headers: c ? { Cookie: `admin_session=${c}` } : {},
    });

  const memberCookie = (email: string) =>
    sign(
      {
        isAdmin: false,
        userId: "user-acct",
        email,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      SESSION_SECRET,
      "HS256",
    );

  it("admin gets the account's images with the registry host and no credential", async () => {
    const res = await get(imagesDeps());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      images: [
        {
          id: "img-own",
          registryHost: "registry.example",
          repository: "team/agent",
          tag: "1.0.0",
          digest: null,
          digestState: "unresolved",
          platformBaseVersion: "0.9.0",
        },
      ],
    });
    expect(text).not.toMatch(/credential|secret|password/i);
  });

  for (const role of ["owner", "member"] as const) {
    it(`${role} with access gets 200`, async () => {
      const deps: AdminDeps = {
        ...imagesDeps(),
        callerScopeResolver: async () => ({
          kind: "scoped",
          accountId: "acc-own",
          agentIds: [AGENT_ID],
          role,
        }),
      };
      const res = await get(
        deps,
        AGENT_ID,
        await memberCookie(`${role}@x.test`),
      );
      expect(res.status).toBe(200);
      expect((await res.json()).images).toHaveLength(1);
    });
  }

  it("a caller without access to the agent gets 403", async () => {
    const deps: AdminDeps = {
      ...imagesDeps(),
      callerScopeResolver: async () => ({
        kind: "scoped",
        accountId: "acc-own",
        agentIds: ["another-agent"],
        role: "member",
      }),
    };
    const res = await get(deps, AGENT_ID, await memberCookie("m@x.test"));
    expect(res.status).toBe(403);
  });

  it("an unauthenticated caller gets 401 and an unknown agent 404", async () => {
    expect((await get(imagesDeps(), AGENT_ID, null)).status).toBe(401);
    expect((await get(imagesDeps(), "nope")).status).toBe(404);
  });
});
