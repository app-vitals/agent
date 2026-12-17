/**
 * admin/src/service-readiness.ts
 * Readiness of an agent's service pods (AENV-3.4): the state vocabulary and
 * the pure mapping from a service Deployment to it.
 */

/** ready: serving; not_ready: exists but not serving (starting, restarting, crashing); missing: no pod exists. */
export type ServiceReadinessState = "ready" | "not_ready" | "missing";

/** One service's readiness, as returned in the agent status read. */
export interface ServiceReadiness {
  service: string;
  state: ServiceReadinessState;
}

/** The Deployment spec fields the readiness mapping reads. */
export interface ReadinessDeploymentSpec {
  replicas?: number;
}

/** The Deployment status fields the readiness mapping reads. */
export interface ReadinessDeploymentStatus {
  replicas?: number;
  readyReplicas?: number;
  updatedReplicas?: number;
}

/** The slice of a Deployment the readiness mapping reads. */
export interface ReadinessDeployment {
  spec?: ReadinessDeploymentSpec;
  status?: ReadinessDeploymentStatus;
}

/**
 * Maps a service Deployment (null: not found) to its state. Ready means the
 * rollout is complete: every desired replica is updated, no old pod is still
 * counted, and every replica is ready.
 */
export function deploymentReadiness(
  deployment: ReadinessDeployment | null,
): ServiceReadinessState {
  if (!deployment) return "missing";
  const desired = deployment.spec?.replicas ?? 1;
  const status = deployment.status ?? {};
  const ready = status.readyReplicas ?? 0;
  const updated = status.updatedReplicas ?? 0;
  const total = status.replicas ?? 0;
  return desired > 0 &&
    ready >= desired &&
    updated >= desired &&
    total <= desired
    ? "ready"
    : "not_ready";
}
