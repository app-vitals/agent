/**
 * admin/src/agent-account-assignment.ts
 * Post-assignment side effect for SSP-5.3 (admin assign/reassign an agent to
 * an account). The task-store scope resolver reads Agent.accountId live, so no
 * token re-mint is needed — only the tenant pod label / CPU limit (SSP-7.1)
 * has to be re-applied, by reconciling the single agent's workload.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { AgentAnthropicIdentity } from "./agent-anthropic-identity.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import { normalizeStoredServices } from "./service-manifests.ts";

/**
 * Reconciles the agent's K8s workload after its accountId changed. Self-hosted
 * agents have no workload, so they are skipped. Never throws: the DB change is
 * already committed, so a reconcile failure is returned as a warning string
 * (the next full reconcile pass will converge it) instead of failing the call.
 */
type ReconcilableAgent = Partial<AgentAnthropicIdentity> & {
  id: string;
  name: string;
  selfHosted: boolean;
  accountId?: string | null;
  podServiceAccountName?: string | null;
  specialty?: string;
  /** Stored services map (AENV-2.3); absent leaves the agent's services alone. */
  services?: unknown;
};

export function reconcileAgentAfterAccountChange(
  provisioner: Pick<AgentProvisioner, "reconcile">,
  agent: ReconcilableAgent,
): Promise<string | undefined> {
  return reconcileAgentWorkload(provisioner, agent, "account updated");
}

/**
 * SAL-1.2: reconciles the workload after the agent's specialty changed, so the
 * pod is recreated on the image mapped to the new specialty (the target
 * carries `agent.specialty`, which must be the post-update value).
 */
export function reconcileAgentAfterSpecialtyChange(
  provisioner: Pick<AgentProvisioner, "reconcile">,
  agent: ReconcilableAgent,
): Promise<string | undefined> {
  return reconcileAgentWorkload(provisioner, agent, "specialty updated");
}

/**
 * AENV-3.3: reconciles the workload after the agent's services changed, so the
 * service pods and the injected connection env match the stored services.
 */
export function reconcileAgentAfterServicesChange(
  provisioner: Pick<AgentProvisioner, "reconcile">,
  agent: ReconcilableAgent,
): Promise<string | undefined> {
  return reconcileAgentWorkload(provisioner, agent, "services updated");
}

/**
 * COS-49.1: reconciles the workload after podServiceAccountName changed.
 * `previous` is the column value before the update; the provisioner uses it to
 * clear the live ServiceAccount only when it is still the one it applied.
 */
export function reconcileAgentAfterPodServiceAccountChange(
  provisioner: Pick<AgentProvisioner, "reconcile">,
  agent: ReconcilableAgent,
  previous: string | null,
): Promise<string | undefined> {
  return reconcileAgentWorkload(
    provisioner,
    agent,
    "pod service account updated",
    previous,
  );
}

/**
 * AENV-9.1: reconciles the workload once after one PATCH changed several
 * workload inputs (account, image, services, specialty, pod service account).
 * `reasons` name what changed, e.g. "image updated"; they are joined into the
 * warning. `previousPodServiceAccountName` is passed only when that column
 * changed.
 */
export function reconcileAgentAfterWorkloadChange(
  provisioner: Pick<AgentProvisioner, "reconcile">,
  agent: ReconcilableAgent,
  reasons: readonly string[],
  previousPodServiceAccountName?: string | null,
): Promise<string | undefined> {
  return reconcileAgentWorkload(
    provisioner,
    agent,
    reasons.join(", "),
    previousPodServiceAccountName,
  );
}

async function reconcileAgentWorkload(
  provisioner: Pick<AgentProvisioner, "reconcile">,
  agent: ReconcilableAgent,
  what: string,
  previousPodServiceAccountName?: string | null,
): Promise<string | undefined> {
  if (agent.selfHosted) return undefined;
  try {
    const result = await provisioner.reconcile([
      {
        id: agent.id,
        slug: agent.name,
        ...(agent.specialty !== undefined
          ? { specialty: agent.specialty }
          : {}),
        accountId: agent.accountId ?? null,
        ownerEmail: agent.ownerEmail,
        anthropicIdentityName: agent.anthropicIdentityName,
        anthropicServiceAccountId: agent.anthropicServiceAccountId,
        anthropicFederationRuleId: agent.anthropicFederationRuleId,
        k8sServiceAccountName: agent.k8sServiceAccountName,
        podServiceAccountName: agent.podServiceAccountName,
        ...(agent.services !== undefined
          ? { services: normalizeStoredServices(agent.services) }
          : {}),
        ...(previousPodServiceAccountName !== undefined
          ? { previousPodServiceAccountName }
          : {}),
      },
    ]);
    const failure = result.failed.find((f) => f.agentId === agent.id);
    return failure
      ? `${what}, but reconciling the agent workload failed: ${failure.error}`
      : undefined;
  } catch (err) {
    const message = errorMessage(err);
    return `${what}, but reconciling the agent workload failed: ${message}`;
  }
}
