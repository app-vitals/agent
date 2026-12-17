/**
 * admin/src/agent-image-assignment.ts
 * CFGUX-8.5: the one way an account image is assigned to an agent, shared by
 * the agent image API (PATCH /agents/{id} imageId) and template Sync, so both
 * produce the same workload update and the same warning.
 */

import { reconcileAgentAfterWorkloadChange } from "./agent-account-assignment.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import type { AgentService } from "./agents.ts";

/** The workload-change reason an image assignment reports. */
export const IMAGE_UPDATED_REASON: string = "image updated";

export interface AgentImageAssignmentDeps {
  agentService: Pick<AgentService, "getDetail" | "updateSelfHosted">;
  provisioner: Pick<AgentProvisioner, "reconcile">;
}

/** A function that assigns an image and returns the workload warning, if any. */
export type AgentImageApplier = (
  agentId: string,
  imageId: string,
) => Promise<string | undefined>;

/**
 * Sets (or clears, with null) the agent's image. When the value changed, the
 * workload is reconciled once ("image updated"); a failure is returned as a
 * warning string, the image stays saved. The caller checks the image belongs
 * to the agent's account.
 */
export async function assignAgentImage(
  deps: AgentImageAssignmentDeps,
  agentId: string,
  imageId: string | null,
): Promise<string | undefined> {
  const previous =
    (await deps.agentService.getDetail(agentId))?.imageId ?? null;
  const agent = await deps.agentService.updateSelfHosted(agentId, { imageId });
  if (imageId === previous) return undefined;
  return reconcileAgentAfterWorkloadChange(deps.provisioner, agent, [
    IMAGE_UPDATED_REASON,
  ]);
}

/** The applier template Sync uses, built on assignAgentImage(). */
export function agentImageApplier(
  deps: AgentImageAssignmentDeps,
): AgentImageApplier {
  return (agentId, imageId) => assignAgentImage(deps, agentId, imageId);
}
