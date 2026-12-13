/**
 * AENV-3.4: mapping a service Deployment to its readiness state.
 */

import { describe, expect, it } from "bun:test";
import { deploymentReadiness } from "./service-readiness.ts";

function deployment(
  replicas: number,
  status: Record<string, unknown>,
): { spec: { replicas: number }; status: Record<string, unknown> } {
  return { spec: { replicas }, status };
}

describe("deploymentReadiness", () => {
  it("is missing when there is no Deployment", () => {
    expect(deploymentReadiness(null)).toBe("missing");
  });

  it("is ready when every replica is updated and ready", () => {
    expect(
      deploymentReadiness(
        deployment(1, { readyReplicas: 1, updatedReplicas: 1, replicas: 1 }),
      ),
    ).toBe("ready");
  });

  it("is not ready with no ready replicas or no status yet", () => {
    expect(deploymentReadiness(deployment(1, {}))).toBe("not_ready");
    expect(
      deploymentReadiness(deployment(1, { updatedReplicas: 1, replicas: 1 })),
    ).toBe("not_ready");
  });

  it("is not ready mid-rollout while an old pod is still counted", () => {
    expect(
      deploymentReadiness(
        deployment(1, { readyReplicas: 1, updatedReplicas: 0, replicas: 2 }),
      ),
    ).toBe("not_ready");
  });

  it("is not ready when scaled to zero", () => {
    expect(deploymentReadiness(deployment(0, {}))).toBe("not_ready");
  });
});
