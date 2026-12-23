/**
 * admin/src/agent-services-assignment.ts
 * CFGUX-8.6: writes template services to an agent for Sync. It saves through
 * the same preparer.save and reconciles the workload with the same "services
 * updated" reason as the agent API (PATCH /agents/{id} services, see
 * agents-api.ts), so both produce the same stored value and workload update.
 */

import type { ServicesMap } from "./account-service-allowlist.ts";
import { reconcileAgentAfterWorkloadChange } from "./agent-account-assignment.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import type { AgentServicesPreparer } from "./agent-services-preparer.ts";
import type { AgentService } from "./agents.ts";

/** The workload-change reason a services update reports. */
export const SERVICES_UPDATED_REASON: string = "services updated";

export interface AgentServicesAssignmentDeps {
  agentService: Pick<AgentService, "getDetail">;
  servicesPreparer: Pick<AgentServicesPreparer, "save">;
  provisioner: Pick<AgentProvisioner, "reconcile">;
}

/** A function that stores a pinned services map and returns the workload warning, if any. */
export type AgentServicesApplier = (
  agentId: string,
  services: ServicesMap,
) => Promise<string | undefined>;

/** The applier template Sync uses: save the pinned map, then reconcile the workload once. */
export function agentServicesApplier(
  deps: AgentServicesAssignmentDeps,
): AgentServicesApplier {
  return async (agentId, services) => {
    const saved = await deps.servicesPreparer.save(agentId, services);
    const agent = await deps.agentService.getDetail(agentId);
    if (!agent) return undefined;
    return reconcileAgentAfterWorkloadChange(
      deps.provisioner,
      { ...agent, services: saved },
      [SERVICES_UPDATED_REASON],
    );
  };
}
