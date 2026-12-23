/**
 * admin/src/startup-policy-reconcile.ts
 *
 * One-shot policy-only reconcile run on admin startup (ACP-1.3).
 *
 * The chart passes the Claude policy hash to admin as an env var, so a policy
 * change restarts admin. On boot this pass walks every managed agent through
 * `provisioner.reconcile(..., { policyOnly: true })`, which patches only the
 * policy wiring (volume, mount, hash annotation) — so only agents whose policy
 * actually changed roll. It runs whether or not a policy is configured, so
 * agents lose the mount after the policy is disabled. The same pass applies
 * the Anthropic workload identity federation wiring (ServiceAccount, projected
 * token volume, mount, federation env), so turning federation on or off and
 * restarting admin corrects existing agents. Configured pod labels are also
 * reconciled, preserving selectors and labels owned by other actors; changing
 * a configured label rolls the affected agent through its Recreate strategy.
 *
 * With `mode: "full"` (SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE=full) the pass
 * runs `provisioner.reconcile(..., { policyOnly: false })` instead, which also
 * applies the image, env, resources and probes, like POST /agents/reconcile.
 * An upgrade that changes the agent image restarts admin, so the new admin
 * moves every drifted agent onto the new image; agents already current are not
 * touched. resolveStartupReconcileMode only allows "full" in shared identity
 * mode, because in perAgent mode a full pass also creates identities.
 *
 * The startup pass never moves agents onto their own per-agent identity: that
 * creates Anthropic and Kubernetes resources, which should not happen as a side
 * effect of a boot. Operators run POST /agents/reconcile (with dryRun=true
 * first); this pass only reports how many agents have no owner (noOwner).
 *
 * Never throws: a Kubernetes or database failure is logged and admin keeps
 * serving. Called once from main.ts after Bun.serve.
 */

import type { StartupReconcileMode } from "./admin-boot-config.ts";
import type { AgentProvisioner, ReconcileTarget } from "./agent-provisioner.ts";
import type { AgentService, AgentSummary } from "./agents.ts";
import { normalizeStoredServices } from "./service-manifests.ts";

interface StartupPolicyReconcileDeps {
  agentService: Pick<AgentService, "list">;
  provisioner: Pick<AgentProvisioner, "canProvision" | "reconcile">;
  logger: Pick<Console, "log" | "error">;
  /** Defaults to "policy"; see resolveStartupReconcileMode. */
  mode?: StartupReconcileMode;
}

/**
 * The reconcile targets for a list of agents. Self-hosted agents manage their
 * own workloads, so they are excluded from K8s reconciliation. Shared with
 * POST /agents/reconcile so both paths select agents the same way.
 */
export function managedReconcileTargets(
  agents: AgentSummary[],
): ReconcileTarget[] {
  return agents
    .filter((a) => !a.selfHosted)
    .map((a) => ({
      id: a.id,
      slug: a.name,
      specialty: a.specialty,
      accountId: a.accountId,
      ownerEmail: a.ownerEmail,
      anthropicIdentityName: a.anthropicIdentityName,
      anthropicServiceAccountId: a.anthropicServiceAccountId,
      anthropicFederationRuleId: a.anthropicFederationRuleId,
      k8sServiceAccountName: a.k8sServiceAccountName,
      podServiceAccountName: a.podServiceAccountName,
      ...(a.services !== undefined
        ? { services: normalizeStoredServices(a.services) }
        : {}),
    }));
}

export async function runStartupPolicyReconcile({
  agentService,
  provisioner,
  logger,
  mode = "policy",
}: StartupPolicyReconcileDeps): Promise<void> {
  if (!provisioner.canProvision) return;

  try {
    const targets = managedReconcileTargets(await agentService.list());
    const result = await provisioner.reconcile(targets, {
      policyOnly: mode !== "full",
    });
    logger.log(
      `[startup-policy-reconcile] agents=${targets.length} updated=${result.updated.length} recreated=${result.recreated.length} orphans=${result.orphans.length} failed=${result.failed.length} noOwner=${result.noOwner.length} mode=${mode}`,
    );
    for (const { agentId, error } of result.failed) {
      logger.error(
        `[startup-policy-reconcile] agent ${agentId} failed: ${error}`,
      );
    }
  } catch (err) {
    logger.error("[startup-policy-reconcile] reconcile failed:", err);
  }
}
