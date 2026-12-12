/**
 * Render parity for AENV-1.4: with no account image assigned, every
 * specialty's Deployment is byte-for-byte what it was before (golden captured
 * from the pre-change code), and an assigned image changes only the image and
 * the pull-secret reference.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  KubernetesAgentProvisioner,
  type KubernetesAgentProvisionerConfig,
} from "./agent-provisioner.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import { RecordedKubernetesClient } from "./kubernetes-client.ts";

const CONFIG: KubernetesAgentProvisionerConfig = {
  namespace: "ns",
  image: "ghcr.io/x/agent",
  imageTag: "1.0.0",
  apiUrl: "http://api",
  images: {
    reviewer: { repository: "ghcr.io/x/reviewer", tag: "2.0.0" },
    default: { repository: "ghcr.io/x/def", tag: "3" },
  },
};

const tokens = {
  create: async (agentId: string) => ({ id: "t", rawToken: `raw-${agentId}` }),
} as unknown as AgentTokenService;

function client(): RecordedKubernetesClient {
  return new RecordedKubernetesClient({
    deployments: {},
    secrets: {},
    pvcs: {},
  });
}

describe("account image render parity", () => {
  const golden = JSON.parse(
    readFileSync(
      new URL("./fixtures/agent-deployment-parity.json", import.meta.url),
      "utf-8",
    ),
  ) as Record<string, unknown>;

  for (const withSource of [false, true]) {
    it(`renders every specialty byte-for-byte as before (accountImages ${withSource ? "set, none assigned" : "unset"})`, async () => {
      const k8s = client();
      const p = new KubernetesAgentProvisioner(k8s, tokens, {
        ...CONFIG,
        ...(withSource ? { accountImages: { get: async () => null } } : {}),
      });
      const out: Record<string, unknown> = {};
      for (const sp of [undefined, "reviewer", "developer", "other"]) {
        const id = `agent-${sp ?? "none"}`;
        await p.provision(id, { specialty: sp, accountId: "a1" });
        out[sp ?? "none"] = await k8s.getDeployment("ns", id);
      }
      expect(JSON.stringify(out)).toBe(JSON.stringify(golden));
    });
  }

  it("an assigned image renders repository@digest and the pull secret reference", async () => {
    const k8s = client();
    const p = new KubernetesAgentProvisioner(k8s, tokens, {
      ...CONFIG,
      accountImages: {
        get: async () => ({
          repository: "registry.example/team/agent",
          digest: "sha256:abc123",
          pullCredential: {
            registry: "registry.example",
            username: "puller",
            password: "s3cret-value",
          },
        }),
      },
    });
    await p.provision("agent-x", { specialty: "reviewer" });
    const dep = await k8s.getDeployment("ns", "agent-x");
    const pod = dep.spec.template.spec;
    expect(pod.containers[0]?.image).toBe(
      "registry.example/team/agent@sha256:abc123",
    );
    expect(pod.imagePullSecrets).toEqual([{ name: "agent-x-pull" }]);
    expect(JSON.stringify(dep)).not.toContain("s3cret-value");
  });
});
