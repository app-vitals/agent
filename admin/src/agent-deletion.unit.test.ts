/**
 * admin/src/agent-deletion.unit.test.ts
 *
 * Unit tests for deleteAgentFully() — the shared agent-deletion orchestration.
 * All dependencies (Prisma, provisioner, task-store, chat-service, Slack) are
 * injected in-memory doubles: no real DB, no network. Per this repo's isolation
 * contract — no mock.module(), no global overrides.
 */

import { describe, expect, it } from "bun:test";
import {
  type DeleteAgentFullyDeps,
  deleteAgentFully,
} from "./agent-deletion.ts";
import { NotFoundError } from "./errors.ts";
import { SecretDecryptError } from "./token-crypto.ts";

// ─── In-memory doubles ──────────────────────────────────────────────────────

interface EnvRow {
  key: string;
  value: string;
  secret: boolean;
}

interface AgentRow {
  id: string;
  name: string;
  anthropicFederationRuleId?: string | null;
  anthropicServiceAccountId?: string | null;
  k8sServiceAccountName?: string | null;
  accountId?: string | null;
  slackTeamId?: string | null;
}

/** Minimal in-memory Prisma double tracking whether the Agent row exists. */
class FakePrisma {
  deleted = false;
  constructor(
    private readonly row: AgentRow | null,
    private readonly envRows: EnvRow[] = [],
    private readonly recordNames: string[] = [],
    private readonly slackAppId: string | null = null,
  ) {}

  agentSlackApp = {
    findUnique: async (_args: {
      where: { agentId: string };
      select: { appId: true };
    }): Promise<{ appId: string | null } | null> =>
      this.slackAppId ? { appId: this.slackAppId } : null,
  };

  agent = {
    findUnique: async (_args: {
      where: { id: string };
      select: {
        id: true;
        name: true;
        anthropicFederationRuleId: true;
        anthropicServiceAccountId: true;
        k8sServiceAccountName: true;
        accountId: true;
        slackTeamId: true;
      };
    }) => {
      if (this.deleted || !this.row) return null;
      return {
        id: this.row.id,
        name: this.row.name,
        anthropicFederationRuleId: this.row.anthropicFederationRuleId ?? null,
        anthropicServiceAccountId: this.row.anthropicServiceAccountId ?? null,
        k8sServiceAccountName: this.row.k8sServiceAccountName ?? null,
        accountId: this.row.accountId ?? null,
        slackTeamId: this.row.slackTeamId ?? null,
      };
    },
    delete: async (_args: { where: { id: string } }): Promise<unknown> => {
      this.deleted = true;
      return {};
    },
  };

  agentEnv = {
    findMany: async (_args: {
      where: { agentId: string };
      select: { key: true; value: true; secret: true };
    }): Promise<EnvRow[]> => this.envRows,
  };

  agentRuntimeCredential = {
    findMany: async (_args: {
      where: { agentId: string };
      select: { name: true };
    }): Promise<{ name: string }[]> =>
      this.recordNames.map((name) => ({ name })),
  };
}

interface CallLog {
  deprovision: string[];
  tsListed: string[];
  tsRevoked: string[];
  csListed: string[];
  csRevoked: string[];
  threadsDeleted: string[];
  slackDeleted: Array<{ token: string; appId: string }>;
  identityRemoved: string[];
}

function makeDeps(opts: {
  prisma: FakePrisma;
  envRows?: EnvRow[];
  tsTokens?: { id: string }[];
  csTokens?: { id: string }[];
  fail?: Partial<{
    deprovision: Error;
    tsRevoke: Error;
    csRevoke: Error;
    threads: Error;
    slack: Error;
  }>;
  /** Give the provisioner a removeAnthropicIdentity (absent by default). */
  withIdentityRemoval?: boolean;
  /** Stored Slack config token resolver (absent by default). */
  slackConfigTokens?: DeleteAgentFullyDeps["slackConfigTokens"];
}): { deps: DeleteAgentFullyDeps; log: CallLog } {
  const log: CallLog = {
    deprovision: [],
    tsListed: [],
    tsRevoked: [],
    csListed: [],
    csRevoked: [],
    threadsDeleted: [],
    slackDeleted: [],
    identityRemoved: [],
  };

  const deps: DeleteAgentFullyDeps = {
    prisma: opts.prisma,
    provisioner: {
      deprovision: async (agentId, _o) => {
        log.deprovision.push(agentId);
        if (opts.fail?.deprovision) throw opts.fail.deprovision;
      },
      ...(opts.withIdentityRemoval
        ? {
            removeAnthropicIdentity: async (agentId: string) => {
              log.identityRemoved.push(agentId);
            },
          }
        : {}),
    },
    serviceIntegrations: [
      {
        name: "task-store",
        listTokensForAgent: async (agentId) => {
          log.tsListed.push(agentId);
          return opts.tsTokens ?? [];
        },
        revokeToken: async (id) => {
          log.tsRevoked.push(id);
          if (opts.fail?.tsRevoke) throw opts.fail.tsRevoke;
        },
      },
    ],
    chatService: {
      listTokensForAgent: async (agentId) => {
        log.csListed.push(agentId);
        return opts.csTokens ?? [];
      },
      revokeToken: async (id) => {
        log.csRevoked.push(id);
        if (opts.fail?.csRevoke) throw opts.fail.csRevoke;
      },
      deleteThreadsForAgent: async (agentId) => {
        log.threadsDeleted.push(agentId);
        if (opts.fail?.threads) throw opts.fail.threads;
        return { deleted: 0 };
      },
    },
    slack: {
      deleteApp: async (token, appId) => {
        log.slackDeleted.push({ token, appId });
        if (opts.fail?.slack) throw opts.fail.slack;
      },
    },
    // Identity decrypt: env values in these tests are stored "plaintext".
    decrypt: (value) => value,
    ...(opts.slackConfigTokens
      ? { slackConfigTokens: opts.slackConfigTokens }
      : {}),
  };

  return { deps, log };
}

const AGENT = { id: "agent-1", name: "dude-bot" };

// ─── AC1: Happy path ─────────────────────────────────────────────────────────

describe("deleteAgentFully — happy path", () => {
  it("runs every automated step, deletes the Agent row, and returns agentDeleted: true", async () => {
    const envRows: EnvRow[] = [
      { key: "GH_TOKEN", value: "ghp_x", secret: true },
      { key: "PORT", value: "3000", secret: false },
    ];
    const prisma = new FakePrisma(AGENT, envRows, [], "A123");
    const { deps, log } = makeDeps({
      prisma,
      tsTokens: [{ id: "ts-1" }],
      csTokens: [{ id: "cs-1" }],
    });

    const result = await deleteAgentFully(AGENT.id, deps, {
      xoxpToken: "xoxp-user",
    });

    expect(result.agentDeleted).toBe(true);
    expect(result.failed).toEqual([]);
    expect(result.completed).toEqual([
      "k8s",
      "task-store-tokens",
      "chat-service-tokens-and-threads",
      "slack-app",
    ]);
    // Agent row actually deleted.
    expect(prisma.deleted).toBe(true);
    // Each dependency was actually driven.
    expect(log.deprovision).toEqual([AGENT.id]);
    expect(log.tsRevoked).toEqual(["ts-1"]);
    expect(log.csRevoked).toEqual(["cs-1"]);
    expect(log.threadsDeleted).toEqual([AGENT.id]);
    expect(log.slackDeleted).toEqual([{ token: "xoxp-user", appId: "A123" }]);
    // Checklist contains the manual GH_TOKEN reminder; Slack was auto-deleted
    // so it is NOT in the manual list; non-secret PORT is excluded.
    const keys = result.manualStepsRequired.map((s) => s.key);
    expect(keys).toEqual(["GH_TOKEN"]);
  });

  it("omits the slack-app step entirely when no app ID is stored", async () => {
    const prisma = new FakePrisma(AGENT, [
      { key: "GH_TOKEN", value: "ghp_x", secret: true },
    ]);
    const { deps, log } = makeDeps({ prisma });

    const result = await deleteAgentFully(AGENT.id, deps, {
      xoxpToken: "xoxp-user",
    });

    expect(result.agentDeleted).toBe(true);
    expect(result.completed).not.toContain("slack-app");
    expect(log.slackDeleted).toEqual([]);
    expect(result.manualStepsRequired.map((s) => s.key)).toEqual(["GH_TOKEN"]);
  });
});

// ─── AC2: Partial failure ────────────────────────────────────────────────────

describe("deleteAgentFully — runtime credential record in the checklist", () => {
  it("lists a GitHub PAT stored only in the record", async () => {
    const prisma = new FakePrisma(AGENT, [], ["GH_TOKEN"]);
    const { deps } = makeDeps({ prisma });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.agentDeleted).toBe(true);
    const step = result.manualStepsRequired.find((s) => s.key === "GH_TOKEN");
    expect(step?.message).toContain("github.com/settings/tokens");
  });

  it("lists a name once when both the env and the record hold it", async () => {
    const prisma = new FakePrisma(
      AGENT,
      [{ key: "GH_TOKEN", value: "ghp_x", secret: true }],
      ["GH_TOKEN"],
    );
    const { deps } = makeDeps({ prisma });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.manualStepsRequired.map((s) => s.key)).toEqual(["GH_TOKEN"]);
  });

  it("lists a record value even when the env row is marked non-secret", async () => {
    const prisma = new FakePrisma(
      AGENT,
      [{ key: "GH_TOKEN", value: "ghp_x", secret: false }],
      ["GH_TOKEN"],
    );
    const { deps } = makeDeps({ prisma });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.manualStepsRequired.map((s) => s.key)).toEqual(["GH_TOKEN"]);
  });

  it("leaves out platform-minted and Slack-app-managed record names", async () => {
    const prisma = new FakePrisma(
      AGENT,
      [],
      ["SHIPWRIGHT_AGENT_TOOLS_API_KEY", "SLACK_BOT_TOKEN", "GROQ_API_KEY"],
    );
    const { deps } = makeDeps({ prisma });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.manualStepsRequired.map((s) => s.key)).toEqual([
      "GROQ_API_KEY",
    ]);
  });

  it("lists the agent's own secret-store names once, never a value", async () => {
    const prisma = Object.assign(new FakePrisma(AGENT, [], ["GH_TOKEN"]), {
      agentSecret: {
        findMany: async () => [{ name: "WIDGET_TOKEN" }, { name: "GH_TOKEN" }],
      },
    });
    const { deps } = makeDeps({ prisma });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.manualStepsRequired.map((s) => s.key).sort()).toEqual([
      "GH_TOKEN",
      "WIDGET_TOKEN",
    ]);
  });
});

describe("deleteAgentFully — partial failure", () => {
  it("does not delete the Agent row, records the failed step, and still runs the others", async () => {
    const prisma = new FakePrisma(AGENT, []);
    const { deps, log } = makeDeps({
      prisma,
      tsTokens: [{ id: "ts-1" }],
      fail: { tsRevoke: new Error("task-store down") },
    });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.agentDeleted).toBe(false);
    // Agent row still present.
    expect(prisma.deleted).toBe(false);
    // The failing step is captured with its message.
    expect(result.failed).toEqual([
      { step: "task-store-tokens", error: "task-store down" },
    ]);
    // Other steps still ran (not skipped) — K8s + chat-service completed.
    expect(result.completed).toContain("k8s");
    expect(result.completed).toContain("chat-service-tokens-and-threads");
    expect(log.deprovision).toEqual([AGENT.id]);
    expect(log.threadsDeleted).toEqual([AGENT.id]);
  });

  it("attempts every token in a step even if one revoke throws, then records the step failed", async () => {
    const prisma = new FakePrisma(AGENT, []);
    const { deps, log } = makeDeps({
      prisma,
      tsTokens: [{ id: "ts-1" }, { id: "ts-2" }],
      fail: { tsRevoke: new Error("boom") },
    });

    const result = await deleteAgentFully(AGENT.id, deps);

    // Both tokens were attempted despite the first throwing.
    expect(log.tsRevoked).toEqual(["ts-1", "ts-2"]);
    expect(result.failed[0].step).toBe("task-store-tokens");
    expect(result.agentDeleted).toBe(false);
  });
});

// ─── AC3: Retry after partial failure ────────────────────────────────────────

describe("deleteAgentFully — retry", () => {
  it("completes remaining steps and deletes the row on a second, healthy call", async () => {
    const prisma = new FakePrisma(AGENT, []);

    // First call: task-store revoke fails.
    const first = makeDeps({
      prisma,
      tsTokens: [{ id: "ts-1" }],
      fail: { tsRevoke: new Error("task-store down") },
    });
    const r1 = await deleteAgentFully(AGENT.id, first.deps);
    expect(r1.agentDeleted).toBe(false);
    expect(prisma.deleted).toBe(false);

    // Second call: dependency healthy again; underlying steps are idempotent
    // (K8s already gone, token already effectively revoked) — no errors on
    // re-run, and this time the row is deleted.
    const second = makeDeps({ prisma, tsTokens: [{ id: "ts-1" }] });
    const r2 = await deleteAgentFully(AGENT.id, second.deps);

    expect(r2.agentDeleted).toBe(true);
    expect(r2.failed).toEqual([]);
    expect(prisma.deleted).toBe(true);
    // Re-running already-completed steps didn't error.
    expect(second.log.deprovision).toEqual([AGENT.id]);
    expect(second.log.tsRevoked).toEqual(["ts-1"]);
  });
});

// ─── AC4: Slack app present but no token supplied ────────────────────────────

describe("deleteAgentFully — Slack app without a token", () => {
  it("adds a manual Slack checklist entry and does NOT mark agentDeleted: false", async () => {
    const prisma = new FakePrisma(AGENT, [], [], "A999");
    const { deps, log } = makeDeps({ prisma });

    // No xoxpToken supplied.
    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.agentDeleted).toBe(true);
    expect(prisma.deleted).toBe(true);
    expect(log.slackDeleted).toEqual([]);
    expect(result.completed).not.toContain("slack-app");
    expect(result.failed).toEqual([]);

    const slackStep = result.manualStepsRequired.find(
      (s) => s.key === "SLACK_APP_ID",
    );
    expect(slackStep).toBeDefined();
    expect(slackStep?.message).toContain("A999");
    expect(slackStep?.message).toContain("no Slack user token was supplied");
  });

  it("records slack-app as failed (row not deleted) when a token IS supplied but the delete throws", async () => {
    const prisma = new FakePrisma(AGENT, [], [], "A999");
    const { deps } = makeDeps({
      prisma,
      fail: { slack: new Error("slack rejected") },
    });

    const result = await deleteAgentFully(AGENT.id, deps, {
      xoxpToken: "xoxp-user",
    });

    expect(result.agentDeleted).toBe(false);
    expect(prisma.deleted).toBe(false);
    expect(result.failed).toEqual([
      { step: "slack-app", error: "slack rejected" },
    ]);
  });
});

describe("deleteAgentFully — unreadable old SLACK_APP_ID row (not yet moved)", () => {
  it("records slack-app as failed with the failure class and still returns a result", async () => {
    const prisma = new FakePrisma(AGENT, [
      { key: "SLACK_APP_ID", value: "A-legacy", secret: true },
      { key: "GH_TOKEN", value: "ghp_x", secret: true },
    ]);
    const { deps, log } = makeDeps({ prisma, tsTokens: [{ id: "ts-1" }] });
    deps.decrypt = () => {
      throw new SecretDecryptError("plaintext");
    };

    const result = await deleteAgentFully(AGENT.id, deps, {
      xoxpToken: "xoxp-user",
    });

    expect(result.agentDeleted).toBe(false);
    expect(prisma.deleted).toBe(false);
    expect(result.completed).toEqual([
      "k8s",
      "task-store-tokens",
      "chat-service-tokens-and-threads",
    ]);
    expect(result.failed).toEqual([
      {
        step: "slack-app",
        error: "could not read stored SLACK_APP_ID (class=plaintext)",
      },
    ]);
    expect(result.failed[0]?.error).not.toContain("A-legacy");
    expect(log.slackDeleted).toEqual([]);
    expect(result.manualStepsRequired.map((s) => s.key)).toEqual(["GH_TOKEN"]);
  });
});

// ─── Stored Slack config token (SCT-4.1) ─────────────────────────────────────

/**
 * Fake resolver: `rows` are the accounts with a stored token. Like the real
 * service there is no deployment-wide default: an account sees only its own.
 */
function fakeStored(rows: string[], rejectFirst = false, slackTeamId?: string) {
  const minted: Array<{ scope: string | null; token: string }> = [];
  let rotations = 0;
  const resolver = {
    get: async (accountId: string | null) =>
      accountId && rows.includes(accountId) ? { accountId, slackTeamId } : null,
    resolveForAccount: async (accountId: string) =>
      rows.includes(accountId) ? { accountId, slackTeamId } : null,
    withSlackConfigAccessToken: async <T>(
      scope: string | null,
      fn: (t: string) => Promise<T>,
    ) => {
      const first = `minted-${scope ?? "default"}-${++rotations}`;
      minted.push({ scope, token: first });
      try {
        return await fn(first);
      } catch (err) {
        if (!rejectFirst) throw err;
        const second = `minted-${scope ?? "default"}-${++rotations}`;
        minted.push({ scope, token: second });
        return fn(second);
      }
    },
  } as unknown as DeleteAgentFullyDeps["slackConfigTokens"];
  return { resolver, minted };
}

describe("deleteAgentFully — stored Slack config token", () => {
  const withApp = (accountId: string | null) =>
    new FakePrisma({ ...AGENT, accountId }, [], [], "A777");

  it("deletes the Slack app with a minted token when none is pasted", async () => {
    const { resolver, minted } = fakeStored(["acct-1"]);
    const { deps, log } = makeDeps({
      prisma: withApp("acct-1"),
      slackConfigTokens: resolver,
    });
    const result = await deleteAgentFully(AGENT.id, deps);
    expect(result.agentDeleted).toBe(true);
    expect(result.completed).toContain("slack-app");
    expect(result.manualStepsRequired.map((s) => s.key)).not.toContain(
      "SLACK_APP_ID",
    );
    expect(log.slackDeleted).toEqual([
      { token: "minted-acct-1-1", appId: "A777" },
    ]);
    expect(minted).toHaveLength(1);
  });

  it("never uses another account's token (no inheritance): manual step", async () => {
    const { resolver, minted } = fakeStored(["acct-2"]);
    const { deps, log } = makeDeps({
      prisma: withApp("acct-1"),
      slackConfigTokens: resolver,
    });
    const result = await deleteAgentFully(AGENT.id, deps);
    expect(minted).toEqual([]);
    expect(log.slackDeleted).toEqual([]);
    expect(result.manualStepsRequired.map((s) => s.key)).toContain(
      "SLACK_APP_ID",
    );
  });

  it("an agent with no account has no stored token: manual step", async () => {
    const { resolver, minted } = fakeStored(["acct-1"]);
    const { deps } = makeDeps({
      prisma: withApp(null),
      slackConfigTokens: resolver,
    });
    const result = await deleteAgentFully(AGENT.id, deps);
    expect(minted).toEqual([]);
    expect(result.manualStepsRequired.map((s) => s.key)).toContain(
      "SLACK_APP_ID",
    );
  });

  it("a pasted token wins over the stored one", async () => {
    const { resolver, minted } = fakeStored(["acct-1"]);
    const { deps, log } = makeDeps({
      prisma: withApp("acct-1"),
      slackConfigTokens: resolver,
    });
    await deleteAgentFully(AGENT.id, deps, { xoxpToken: "xoxp-paste" });
    expect(log.slackDeleted).toEqual([{ token: "xoxp-paste", appId: "A777" }]);
    expect(minted).toEqual([]);
  });

  it("keeps the manual step when neither a pasted nor a stored token exists", async () => {
    const { resolver } = fakeStored([]);
    const { deps, log } = makeDeps({
      prisma: withApp("acct-1"),
      slackConfigTokens: resolver,
    });
    const result = await deleteAgentFully(AGENT.id, deps);
    expect(log.slackDeleted).toEqual([]);
    expect(result.manualStepsRequired.map((s) => s.key)).toContain(
      "SLACK_APP_ID",
    );
  });

  it("retries once with a rotated token when Slack reports token_revoked", async () => {
    const { resolver } = fakeStored(["acct-1"], true);
    const prisma = withApp("acct-1");
    const { deps, log } = makeDeps({ prisma, slackConfigTokens: resolver });
    let calls = 0;
    deps.slack = {
      deleteApp: async (token, appId) => {
        log.slackDeleted.push({ token, appId });
        if (++calls === 1)
          throw new Error("Slack apps.manifest.delete failed: token_revoked");
      },
    };
    const result = await deleteAgentFully(AGENT.id, deps);
    expect(result.agentDeleted).toBe(true);
    expect(log.slackDeleted.map((c) => c.token)).toEqual([
      "minted-acct-1-1",
      "minted-acct-1-2",
    ]);
  });

  it("records slack-app failed when minting the token fails", async () => {
    const resolver = {
      get: async () => ({ accountId: "acct-1" }),
      resolveForAccount: async () => ({ accountId: "acct-1" }),
      withSlackConfigAccessToken: async () => {
        throw new Error("rotation failed");
      },
    } as unknown as DeleteAgentFullyDeps["slackConfigTokens"];
    const { deps } = makeDeps({
      prisma: withApp("acct-1"),
      slackConfigTokens: resolver,
    });
    const result = await deleteAgentFully(AGENT.id, deps);
    expect(result.agentDeleted).toBe(false);
    expect(result.failed).toEqual([
      { step: "slack-app", error: "rotation failed" },
    ]);
  });
});

// ─── Edge: unknown agent ─────────────────────────────────────────────────────

describe("deleteAgentFully — unknown agent", () => {
  it("throws NotFoundError when the Agent row is absent", async () => {
    const prisma = new FakePrisma(null);
    const { deps } = makeDeps({ prisma });

    await expect(deleteAgentFully("nope", deps)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

// ─── Per-agent Anthropic identity ────────────────────────────────────────────

describe("deleteAgentFully — anthropic identity step", () => {
  it("runs no anthropic-identity step for an agent without identity IDs", async () => {
    const prisma = new FakePrisma(AGENT);
    const { deps, log } = makeDeps({ prisma, withIdentityRemoval: true });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.agentDeleted).toBe(true);
    expect(result.completed).not.toContain("anthropic-identity");
    expect(log.identityRemoved).toEqual([]);
  });

  it("runs the step right after k8s when the agent has an identity", async () => {
    const prisma = new FakePrisma({
      ...AGENT,
      anthropicServiceAccountId: "svac_1",
    });
    const { deps, log } = makeDeps({ prisma, withIdentityRemoval: true });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(log.identityRemoved).toEqual([AGENT.id]);
    expect(result.completed.slice(0, 2)).toEqual(["k8s", "anthropic-identity"]);
    expect(result.agentDeleted).toBe(true);
  });

  it("fails the step and lists the identity pieces when the provisioner cannot remove them", async () => {
    const prisma = new FakePrisma({
      ...AGENT,
      anthropicFederationRuleId: "fdrl_1",
      anthropicServiceAccountId: "svac_1",
      k8sServiceAccountName: "dude-bot-sa",
    });
    const { deps } = makeDeps({ prisma });

    const result = await deleteAgentFully(AGENT.id, deps);

    expect(result.agentDeleted).toBe(false);
    expect(prisma.deleted).toBe(false);
    expect(result.failed.map((f) => f.step)).toEqual(["anthropic-identity"]);
    expect(result.manualStepsRequired.map((s) => s.key)).toEqual([
      "anthropicFederationRuleId",
      "anthropicServiceAccountId",
      "k8sServiceAccountName",
    ]);
  });
});

describe("deleteAgentFully — Slack workspace mismatch (SWI-18.3)", () => {
  const withApp = (slackTeamId: string | null) =>
    new FakePrisma(
      { ...AGENT, accountId: "acct-1", slackTeamId },
      [],
      [],
      "A777",
    );

  it("mismatch + no pasted token: manual step, no Slack call, row still deleted", async () => {
    const { resolver, minted } = fakeStored(["acct-1"], false, "T-stored");
    const prisma = withApp("T-app");
    const { deps, log } = makeDeps({ prisma, slackConfigTokens: resolver });
    const result = await deleteAgentFully(AGENT.id, deps);
    expect(result.agentDeleted).toBe(true);
    expect(result.failed).toEqual([]);
    expect(prisma.deleted).toBe(true);
    expect(log.slackDeleted).toEqual([]);
    expect(minted).toEqual([]);
    const step = result.manualStepsRequired.find(
      (s) => s.key === "SLACK_APP_ID",
    );
    expect(step?.message).toContain("different Slack workspace");
    expect(step?.message).toContain("api.slack.com/apps");
  });

  it("mismatch + pasted token: app deleted with the pasted token", async () => {
    const { resolver, minted } = fakeStored(["acct-1"], false, "T-stored");
    const { deps, log } = makeDeps({
      prisma: withApp("T-app"),
      slackConfigTokens: resolver,
    });
    const result = await deleteAgentFully(AGENT.id, deps, {
      xoxpToken: "xoxp-paste",
    });
    expect(result.completed).toContain("slack-app");
    expect(log.slackDeleted).toEqual([{ token: "xoxp-paste", appId: "A777" }]);
    expect(minted).toEqual([]);
  });

  it("match: stored token is used", async () => {
    const { resolver } = fakeStored(["acct-1"], false, "T-same");
    const { deps, log } = makeDeps({
      prisma: withApp("T-same"),
      slackConfigTokens: resolver,
    });
    const result = await deleteAgentFully(AGENT.id, deps);
    expect(result.completed).toContain("slack-app");
    expect(log.slackDeleted).toEqual([
      { token: "minted-acct-1-1", appId: "A777" },
    ]);
  });

  it("null agent team id: stored token is used (legacy)", async () => {
    const { resolver } = fakeStored(["acct-1"], false, "T-stored");
    const { deps, log } = makeDeps({
      prisma: withApp(null),
      slackConfigTokens: resolver,
    });
    await deleteAgentFully(AGENT.id, deps);
    expect(log.slackDeleted).toHaveLength(1);
  });
});
