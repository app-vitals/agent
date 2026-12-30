/**
 * admin/src/agent-deletion.ts
 *
 * `deleteAgentFully()` — the single shared orchestration both agent-delete entry
 * points (DELETE /agents/:id and the admin-ui "danger zone") are wired into.
 * Previously each caller independently ran
 * `provisioner.deprovision()` + `prisma.agent.delete()` with no shared cleanup,
 * so any fix to one drifted from the other. This module centralizes the full
 * teardown so there is one place to fix.
 *
 * ── Critical ordering ──────────────────────────────────────────────────────
 * The Agent DB row is deleted LAST, and only once every automatable cleanup
 * step has succeeded. This makes the whole operation IDEMPOTENT and RETRYABLE:
 * a caller can re-invoke `deleteAgentFully` after a partial failure and it only
 * re-attempts what didn't finish, because every underlying step is itself
 * individually idempotent:
 *   - K8s deprovision swallows 404 (agent-provisioner.ts deprovision()).
 *   - Token revoke on an already-revoked token is a no-op (token-service).
 *   - Thread delete tolerates 404 (chat-service deleteThreadsForAgent()).
 *
 * The Agent row is the retry anchor: while it still exists, a retry re-reads it
 * and re-runs the remaining cleanup; once it's deleted, the operation is done.
 *
 * Steps, in order:
 *   1. Read the Agent row, its AgentEnv rows and its runtime credential
 *      record names.
 *   2. K8s deprovision (Deployment + Secret + PVC).
 *      Then, only for an agent with a per-agent Anthropic identity, remove it:
 *      archive the federation rule, then the Anthropic service account, then
 *      delete the K8s ServiceAccount (Anthropic refuses to archive a service
 *      account while a live rule references it). A failure keeps the row and
 *      adds the leftover pieces to the manual-steps checklist.
 *   3. Revoke task-store token(s).
 *   4. Revoke chat-service token(s) + delete chat threads.
 *   5. (Optional) Delete the Slack app, gated on a supplied user token.
 *   6. Build the secret checklist (always included, never blocks). A secret
 *      stored only in the runtime credential record (e.g. a GitHub PAT set
 *      through /agents/:id/runtime-credentials) is listed too, as is every
 *      secret-store secret of the agent's own (names only).
 *   7. If every automatable step succeeded → delete the Agent row.
 *   8. Otherwise → leave the Agent row in place so the caller can retry.
 *
 * Out of scope (decided during planning): no mutation of task-store Task rows
 * for the deleted agent — tasks keep their historical assignment.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import {
  buildManualStepsChecklist,
  type LeftoverIdentity,
  type ManualStep,
} from "./agent-deletion-checklist.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import { PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES } from "./agent-runtime-credentials.ts";
import type { ChatServiceProvisioningClient } from "./chat-service-provisioning-client.ts";
import { NotFoundError } from "./errors.ts";
import type { DeletionServiceIntegration } from "./service-integration.ts";
import {
  hasStoredSlackConfigToken,
  resolveSlackConfigTokenRequirement,
  type SlackConfigTokenResolver,
  withSlackConfigToken,
} from "./slack-config-token.ts";
import type { SlackProvisioningClient } from "./slack-provisioning-client.ts";
import { SecretDecryptError } from "./token-crypto.ts";

// ─── Step identifiers ─────────────────────────────────────────────────────────

/**
 * Stable identifiers for each automatable cleanup step. Used both in the
 * `completed` list and to tag entries in the `failed` array so a caller (or a
 * test) can tell exactly which dependency broke.
 */
type DeleteAgentStep =
  | "k8s"
  | "anthropic-identity"
  | `${string}-tokens`
  | "chat-service-tokens-and-threads"
  | "slack-app";

/** A step that threw, with its error message for the caller to log/surface. */
interface FailedStep {
  step: DeleteAgentStep;
  error: string;
}

// ─── Result ────────────────────────────────────────────────────────────────────

interface DeleteAgentResult {
  /**
   * True only when every automatable step succeeded AND the Agent row was
   * deleted. False when any step failed (the row is left in place for retry).
   */
  agentDeleted: boolean;
  /** Steps that completed successfully, in execution order. */
  completed: DeleteAgentStep[];
  /**
   * Steps that failed. Empty when `agentDeleted` is true. A failed step does
   * NOT abort the remaining steps — they are still attempted so a single retry
   * makes maximum forward progress.
   */
  failed: FailedStep[];
  /**
   * Operator-facing manual reminders (hand-pasted secrets with no automated
   * revocation, plus an optional Slack-app entry when a token wasn't supplied).
   * Always populated; never blocks the delete.
   */
  manualStepsRequired: ManualStep[];
}

// ─── Dependencies (DI boundary) ─────────────────────────────────────────────────

/**
 * Minimal Prisma surface this orchestration needs: read the Agent row, read its
 * AgentEnv rows, and delete the Agent row (cascades child rows). Typed as a
 * structural shape rather than `Pick<PrismaClient, ...>` so tests can inject a
 * tiny in-memory double without pulling in the generated client.
 */
interface DeleteAgentPrisma {
  agent: {
    findUnique(args: {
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
    }): Promise<
      | ({
          id: string;
          name: string;
          /** Owning account; picks the stored Slack config token row. */
          accountId?: string | null;
          /** Slack workspace the app lives in; null when unknown. */
          slackTeamId?: string | null;
        } & LeftoverIdentity)
      | null
    >;
    delete(args: { where: { id: string } }): Promise<unknown>;
  };
  agentEnv: {
    findMany(args: {
      where: { agentId: string; enabled: true };
      select: { key: true; value: true; secret: true };
    }): Promise<{ key: string; value: string; secret: boolean }[]>;
  };
  /**
   * The runtime credential record (names only). Optional: a double without it
   * contributes no record names to the checklist.
   */
  agentRuntimeCredential?: {
    findMany(args: {
      where: { agentId: string };
      select: { name: true };
    }): Promise<{ name: string }[]>;
  };
  /**
   * The agent's own secret-store secrets (names only). Optional: a double
   * without it contributes no names to the checklist.
   */
  agentSecret?: {
    findMany(args: {
      where: { agentId: string };
      select: { name: true };
    }): Promise<{ name: string }[]>;
  };
  /**
   * The agent's Slack app details (the app id only). Optional: a double without
   * it falls back to an old SLACK_APP_ID env row.
   */
  agentSlackApp?: {
    findUnique(args: {
      where: { agentId: string };
      select: { appId: true };
    }): Promise<{ appId: string | null } | null>;
  };
}

export interface DeleteAgentFullyDeps {
  prisma: DeleteAgentPrisma;
  provisioner: Pick<
    AgentProvisioner,
    "deprovision" | "removeAnthropicIdentity"
  >;
  /**
   * Optional service integrations (e.g. task-store, registered by the coding
   * extension), each cleaned up as its own `${name}-tokens` step, in list
   * order, before the built-in chat-service step.
   */
  serviceIntegrations: DeletionServiceIntegration[];
  chatService: Pick<
    ChatServiceProvisioningClient,
    "listTokensForAgent" | "revokeToken" | "deleteThreadsForAgent"
  >;
  slack: Pick<SlackProvisioningClient, "deleteApp">;
  /**
   * Decrypt a stored AgentEnv value. AgentEnv values are AES-256-GCM encrypted
   * at rest; only an old SLACK_APP_ID row not yet moved into the Slack app
   * details is decrypted here (to pass to the Slack delete call). Injected so
   * the orchestration stays free of concrete crypto and is trivially
   * unit-testable.
   */
  decrypt(value: string): string;
  /**
   * Optional stored Slack config token resolver. When present and a token
   * resolves for the agent's account (else the default), the Slack app is
   * deleted with a minted access token if no token was pasted. Absent keeps the
   * paste-only behavior.
   */
  slackConfigTokens?: SlackConfigTokenResolver;
}

interface DeleteAgentFullyOpts {
  /**
   * Slack user token (xoxp-) authorizing the Slack app deletion. Supplied
   * per-request (same UX as the sync-manifest flow) and wins over a stored
   * Slack config token. When omitted and no stored token resolves, a Slack app
   * (if present) is NOT auto-deleted and instead becomes a manual checklist
   * entry. Its absence is never a failure.
   */
  xoxpToken?: string;
}

// ─── Orchestration ──────────────────────────────────────────────────────────────

/**
 * The env rows plus one secret row per runtime credential record name that no
 * secret env row already covers, so a secret stored only in the record (a GitHub PAT
 * set through the runtime-credentials route) still gets a revoke reminder.
 * Names the platform mints itself (the tools token) are left out.
 */
function withRecordSecrets(
  envRows: readonly { key: string; secret: boolean }[],
  recordRows: readonly { name: string }[],
): { key: string; secret: boolean }[] {
  const out = [...envRows];
  const seen = new Set(envRows.filter((r) => r.secret).map((r) => r.key));
  for (const { name } of recordRows) {
    if (seen.has(name)) continue;
    if (PLATFORM_MINTED_RUNTIME_CREDENTIAL_NAMES.includes(name)) continue;
    seen.add(name);
    out.push({ key: name, secret: true });
  }
  return out;
}

/**
 * Fully delete an agent: tear down its workload and external state, then delete
 * the Agent DB row LAST (only if every automatable step succeeded).
 *
 * Idempotent and retryable — see the module header. Throws `NotFoundError` only
 * when the Agent row is genuinely absent at the start of the call: that means
 * either the id was never valid, or a prior call already completed the delete.
 * Treating a missing row as an error (rather than a silent success) keeps retry
 * semantics honest — the caller asked to delete something that isn't there. A
 * caller that races two deletes can catch it; the common retry-after-partial
 * path always still sees the row (it's deleted last) and proceeds normally.
 */
export async function deleteAgentFully(
  agentId: string,
  deps: DeleteAgentFullyDeps,
  opts: DeleteAgentFullyOpts = {},
): Promise<DeleteAgentResult> {
  // ── Step 1: read the Agent row + its AgentEnv rows ──────────────────────────
  const agentSelect = {
    id: true,
    name: true,
    anthropicFederationRuleId: true,
    anthropicServiceAccountId: true,
    k8sServiceAccountName: true,
    accountId: true,
    slackTeamId: true,
  } as const;
  const agent = await deps.prisma.agent.findUnique({
    where: { id: agentId },
    select: agentSelect,
  });
  if (!agent) {
    throw new NotFoundError(`agent ${agentId} not found`);
  }
  const envRows = await deps.prisma.agentEnv.findMany({
    where: { agentId, enabled: true },
    select: { key: true, value: true, secret: true },
  });
  // Read before the Agent row (and its cascaded record rows) can go.
  // The agent's own secret-store names join the record names: the stored
  // values go with the agent row, the external credentials need revoking.
  const recordRows = [
    ...((await deps.prisma.agentRuntimeCredential?.findMany({
      where: { agentId },
      select: { name: true },
    })) ?? []),
    ...((await deps.prisma.agentSecret?.findMany({
      where: { agentId },
      select: { name: true },
    })) ?? []),
  ];

  const completed: DeleteAgentStep[] = [];
  const failed: FailedStep[] = [];

  const runStep = async (
    step: DeleteAgentStep,
    fn: () => Promise<void>,
  ): Promise<void> => {
    try {
      await fn();
      completed.push(step);
    } catch (err) {
      failed.push({ step, error: errorMessage(err) });
    }
  };

  // ── Step 2: K8s deprovision (Deployment + Secret + PVC) ─────────────────────
  await runStep("k8s", async () => {
    await deps.provisioner.deprovision(agentId, { slug: agent.name });
  });

  // ── Step 2b: remove the per-agent Anthropic identity ────────────────────────
  // Runs after k8s so the pods are gone before their identity is pulled. Only
  // present when the agent has a saved identity piece: agents without one (and
  // shared/no-federation mode) get no step and behave exactly as before. The
  // provisioner removes rule → Anthropic service account → K8s ServiceAccount
  // and throws at the first failure.
  const hasIdentity = Boolean(
    agent.anthropicFederationRuleId ||
      agent.anthropicServiceAccountId ||
      agent.k8sServiceAccountName,
  );
  if (hasIdentity) {
    await runStep("anthropic-identity", async () => {
      if (!deps.provisioner.removeAnthropicIdentity) {
        throw new Error(
          "the provisioner cannot remove a per-agent Anthropic identity",
        );
      }
      await deps.provisioner.removeAnthropicIdentity(agentId);
    });
  }

  // ── Step 3: revoke each service integration's token(s) (e.g. task-store) ───
  for (const integration of deps.serviceIntegrations) {
    await runStep(`${integration.name}-tokens`, async () => {
      await revokeAllTokens(integration, agentId);
    });
  }

  // ── Step 4: revoke chat-service token(s) + delete chat threads ──────────────
  await runStep("chat-service-tokens-and-threads", async () => {
    await revokeAllTokens(deps.chatService, agentId);
    await deps.chatService.deleteThreadsForAgent(agentId);
  });

  // ── Step 5: (optional) delete the Slack app ─────────────────────────────────
  // Only present when the agent has a stored Slack app id (its Slack app
  // details, or an old SLACK_APP_ID row). Gated on a supplied user
  // token: with one we auto-delete (a real cleanup step that can fail); without
  // one it's an expected manual gap that adds a checklist entry, not a failure.
  const manualSlackSteps: ManualStep[] = [];
  let storedSlackAppId: string | undefined =
    (
      await deps.prisma.agentSlackApp?.findUnique({
        where: { agentId },
        select: { appId: true },
      })
    )?.appId ?? undefined;
  const slackAppIdRow = storedSlackAppId
    ? undefined
    : envRows.find((r) => r.key === "SLACK_APP_ID");
  if (slackAppIdRow) {
    // A SLACK_APP_ID that cannot be decrypted (strict crypto: plaintext or
    // undecryptable) is recorded as a failed slack-app step instead of throwing
    // after the earlier steps ran: the caller gets the checklist and a failed[]
    // entry, and the Agent row is kept for a retry once the value is fixed.
    try {
      storedSlackAppId = deps.decrypt(slackAppIdRow.value);
    } catch (err) {
      const detail =
        err instanceof SecretDecryptError
          ? `class=${err.failureClass}`
          : errorMessage(err);
      console.error(
        `[shipwright admin] secret decrypt failed: store=AgentEnv agent=${agentId} key=SLACK_APP_ID ${detail}`,
      );
      failed.push({
        step: "slack-app",
        error: `could not read stored SLACK_APP_ID (${detail})`,
      });
    }
  }
  if (storedSlackAppId !== undefined) {
    const slackAppId = storedSlackAppId;
    const pasted = opts.xoxpToken?.trim() || undefined;
    // SWI-18.3: a stored token belongs to one workspace; when the app lives in
    // another, never use it — fall through to the manual step.
    const workspaceMismatch =
      !pasted &&
      (await resolveSlackConfigTokenRequirement(
        deps.slackConfigTokens,
        agent.accountId ?? null,
        agent.slackTeamId ?? null,
      )) === "required";
    if (workspaceMismatch) {
      manualSlackSteps.push({
        key: "SLACK_APP_ID",
        message: `Slack app ${slackAppId} was not deleted automatically — the app is in a different Slack workspace than the stored Slack config token. Delete it manually at api.slack.com/apps or retry with a token for that workspace.`,
      });
    } else if (
      pasted ||
      (await hasStoredSlackConfigToken(
        deps.slackConfigTokens,
        agent.accountId ?? null,
      ))
    ) {
      await runStep("slack-app", async () => {
        await withSlackConfigToken(
          deps.slackConfigTokens,
          { pasted, accountId: agent.accountId ?? null },
          (token) => deps.slack.deleteApp(token, slackAppId),
        );
      });
    } else {
      manualSlackSteps.push({
        key: "SLACK_APP_ID",
        message: `Slack app ${slackAppId} was not deleted automatically — no Slack user token was supplied and no stored Slack config token applies. Delete it manually at api.slack.com/apps or retry with a token.`,
      });
    }
  }

  // ── Step 6: build the secret checklist (always included) ────────────────────
  // When the identity step failed, re-read the IDs so the checklist lists only
  // what is actually still live (the provisioner clears each ID as it goes).
  let leftoverIdentity: LeftoverIdentity | undefined;
  if (failed.some((f) => f.step === "anthropic-identity")) {
    leftoverIdentity =
      (await deps.prisma.agent.findUnique({
        where: { id: agentId },
        select: agentSelect,
      })) ?? agent;
  }
  const manualStepsRequired = [
    ...buildManualStepsChecklist(
      withRecordSecrets(envRows, recordRows),
      leftoverIdentity,
    ),
    ...manualSlackSteps,
  ];

  // ── Steps 7/8: delete the Agent row LAST, only if nothing failed ────────────
  if (failed.length === 0) {
    await deps.prisma.agent.delete({ where: { id: agentId } });
    return { agentDeleted: true, completed, failed, manualStepsRequired };
  }

  return { agentDeleted: false, completed, failed, manualStepsRequired };
}

/**
 * List every token scoped to the agent and revoke each. Revocation is
 * individually idempotent (already-revoked / 404 is a no-op), so one failure
 * mid-loop doesn't abort the rest — we attempt every token, then re-throw the
 * first error so the enclosing step is recorded as failed for retry.
 */
async function revokeAllTokens(
  client: Pick<
    DeletionServiceIntegration,
    "listTokensForAgent" | "revokeToken"
  >,
  agentId: string,
): Promise<void> {
  const tokens = await client.listTokensForAgent(agentId);
  let firstError: unknown;
  for (const token of tokens) {
    try {
      await client.revokeToken(token.id);
    } catch (err) {
      if (firstError === undefined) firstError = err;
    }
  }
  if (firstError !== undefined) throw firstError;
}
