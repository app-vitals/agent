/**
 * admin/src/service-manifests.unit.test.ts
 * Unit tests for the pure per-agent service environment manifest builders.
 */

import { describe, expect, it } from "bun:test";
import type { NormalizedService } from "@app-vitals/agent-lib/services-validator";
import { sanitizeAgentName, TENANT_LABEL } from "./agent-manifest.ts";
import type { KubernetesNetworkingObject } from "./kubernetes-client.ts";
import {
  type RenderServiceEnvironmentOptions,
  renderServiceEnvironment,
  type ServiceCredentialGenerator,
  type ServiceResourceDefaults,
} from "./service-manifests.ts";

const RESOURCES: ServiceResourceDefaults = {
  cpuRequest: "100m",
  cpuLimit: "500m",
  memoryRequest: "128Mi",
  memoryLimit: "512Mi",
  ephemeralStorage: "1Gi",
};

const SERVICES: NormalizedService[] = [
  {
    name: "db",
    image: "postgres:16",
    environment: { POSTGRES_DB: "app" },
    ports: ["5432"],
    volumes: [
      {
        name: "pgdata",
        target: "/var/lib/postgresql/data",
        readOnly: false,
        storage: "ephemeral",
      },
      { target: "/scratch", readOnly: false, storage: "ephemeral" },
    ],
    healthcheck: {
      test: ["CMD-SHELL", "pg_isready"],
      interval: "1m30s",
      timeout: "5s",
      retries: 3,
      startPeriod: "10s",
      disable: false,
    },
  },
  {
    name: "cache",
    image: "redis:7",
    environment: {},
    ports: ["127.0.0.1:6380:6379/tcp"],
    volumes: [],
    healthcheck: { test: ["CMD", "redis-cli", "ping"], disable: false },
  },
];

function seqGenerator(values: string[]): ServiceCredentialGenerator {
  let i = 0;
  return { generate: () => values[i++] ?? `cred-${i}` };
}

function opts(
  over: Partial<RenderServiceEnvironmentOptions> = {},
): RenderServiceEnvironmentOptions {
  return {
    agent: { id: "Agent_One", namespace: "ns", tenant: false },
    services: SERVICES,
    resources: RESOURCES,
    credentialGenerator: seqGenerator(["c1", "c2", "c3"]),
    agentCredentials: ["agent-secret"],
    ...over,
  };
}

const AGENT_POD_LABELS = (tenant: boolean): Record<string, string> => ({
  "app.kubernetes.io/name": "shipwright-agent",
  "app.kubernetes.io/instance": sanitizeAgentName("Agent_One"),
  ...(tenant ? { [TENANT_LABEL]: "true" } : {}),
});

function hasEgress(p: KubernetesNetworkingObject): boolean {
  const types = (p.spec ?? {}).policyTypes as string[];
  return types.includes("Egress");
}

function selects(
  policy: KubernetesNetworkingObject,
  labels: Record<string, string>,
): boolean {
  const sel = (
    (policy.spec ?? {}).podSelector as { matchLabels?: Record<string, string> }
  ).matchLabels;
  return Object.entries(sel ?? {}).every(([k, v]) => labels[k] === v);
}

describe("renderServiceEnvironment", () => {
  it("renders one deployment, service, policy and secret per service", () => {
    const out = renderServiceEnvironment(opts());
    expect(out.deployments).toHaveLength(2);
    expect(out.services).toHaveLength(2);
    expect(out.secrets).toHaveLength(2);
    expect(out.networkPolicies).toHaveLength(2);
  });

  it("hardens pods: non-root, no privilege, no host access, no hostPath", () => {
    const { deployments } = renderServiceEnvironment(opts());
    for (const d of deployments) {
      const pod = d.spec.template.spec;
      expect(pod.hostNetwork).toBe(false);
      expect(pod.hostPID).toBe(false);
      expect(pod.hostIPC).toBe(false);
      expect(pod.automountServiceAccountToken).toBe(false);
      expect(pod.securityContext).toMatchObject({
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
      });
      expect((pod.securityContext?.runAsUser as number) > 0).toBe(true);
      expect((pod.securityContext?.runAsGroup as number) > 0).toBe(true);
      const c = pod.containers[0];
      expect(c?.securityContext).toMatchObject({
        runAsNonRoot: true,
        privileged: false,
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
        capabilities: { drop: ["ALL"] },
        seccompProfile: { type: "RuntimeDefault" },
      });
      expect(d.spec.replicas).toBe(1);
      expect(JSON.stringify(d)).not.toContain("hostPath");
      expect(c?.resources).toEqual({
        requests: { cpu: "100m", memory: "128Mi", "ephemeral-storage": "1Gi" },
        limits: { cpu: "500m", memory: "512Mi", "ephemeral-storage": "1Gi" },
      });
    }
  });

  it("backs every volume with an emptyDir and mounts /tmp", () => {
    const db = renderServiceEnvironment(opts()).deployments[0];
    const pod = db?.spec.template.spec;
    const mounts = pod?.containers[0]?.volumeMounts ?? [];
    expect(mounts.map((m) => m.mountPath).sort()).toEqual(
      ["/scratch", "/tmp", "/var/lib/postgresql/data"].sort(),
    );
    expect(pod?.volumes?.length).toBe(3);
    for (const v of pod?.volumes ?? []) expect(v.emptyDir).toBeDefined();
    for (const m of mounts)
      expect(pod?.volumes?.some((v) => v.name === m.name)).toBe(true);
  });

  it("derives readiness probes from healthchecks", () => {
    const [db, cache] = renderServiceEnvironment(opts()).deployments;
    expect(db?.spec.template.spec.containers[0]?.readinessProbe).toMatchObject({
      exec: { command: ["/bin/sh", "-c", "pg_isready"] },
      periodSeconds: 90,
      timeoutSeconds: 5,
      failureThreshold: 3,
      initialDelaySeconds: 10,
    });
    expect(
      cache?.spec.template.spec.containers[0]?.readinessProbe,
    ).toMatchObject({
      exec: { command: ["redis-cli", "ping"] },
    });
  });

  it("omits readiness probe when absent, disabled or NONE", () => {
    const base = {
      name: "x",
      image: "i",
      environment: {},
      ports: [],
      volumes: [],
    };
    const out = renderServiceEnvironment(
      opts({
        services: [
          { ...base, name: "a" },
          {
            ...base,
            name: "b",
            healthcheck: { disable: true, test: ["CMD", "x"] },
          },
          {
            ...base,
            name: "c",
            healthcheck: { disable: false, test: ["NONE"] },
          },
        ],
      }),
    );
    for (const d of out.deployments)
      expect(
        d.spec.template.spec.containers[0]?.readinessProbe,
      ).toBeUndefined();
  });

  it("exposes container ports on a ClusterIP Service", () => {
    const [, cache] = renderServiceEnvironment(opts()).services;
    expect(cache?.spec?.type).toBe("ClusterIP");
    expect(cache?.spec?.ports).toEqual([
      { name: "p6379", port: 6379, targetPort: 6379, protocol: "TCP" },
    ]);
  });

  it("ingress policy admits only the owning agent pod and has no egress", () => {
    const { networkPolicies } = renderServiceEnvironment(opts());
    for (const p of networkPolicies) {
      expect(p.spec?.policyTypes).toEqual(["Ingress"]);
      expect(p.spec).not.toHaveProperty("egress");
      const ingress = p.spec?.ingress as Array<{
        from: Array<Record<string, unknown>>;
      }>;
      expect(ingress).toHaveLength(1);
      expect(ingress[0]?.from).toEqual([
        {
          podSelector: {
            matchLabels: {
              "app.kubernetes.io/name": "shipwright-agent",
              "app.kubernetes.io/instance": sanitizeAgentName("Agent_One"),
            },
          },
        },
      ]);
      expect(JSON.stringify(p)).not.toContain("namespaceSelector");
    }
    const dbPod = renderServiceEnvironment(opts()).deployments[0]?.spec.template
      .metadata.labels as Record<string, string>;
    expect(
      selects(networkPolicies[0] as KubernetesNetworkingObject, dbPod),
    ).toBe(true);
    expect(
      selects(networkPolicies[1] as KubernetesNetworkingObject, dbPod),
    ).toBe(false);
  });

  it("tenant agents get one extra Egress policy; non-tenants get none", () => {
    const tenant = renderServiceEnvironment(
      opts({ agent: { id: "Agent_One", namespace: "ns", tenant: true } }),
    );
    const egress = tenant.networkPolicies.filter((p) => hasEgress(p));
    expect(egress).toHaveLength(1);
    expect(egress[0]?.spec?.policyTypes).toEqual(["Egress"]);
    expect(
      selects(egress[0] as KubernetesNetworkingObject, AGENT_POD_LABELS(true)),
    ).toBe(true);
    expect(tenant.networkPolicies).toHaveLength(3);
    const rules = egress[0]?.spec?.egress as Array<{
      to: Array<{ podSelector: { matchLabels: Record<string, string> } }>;
      ports: Array<{ port: number }>;
    }>;
    expect(rules.map((r) => r.ports[0]?.port)).toEqual([5432, 6379]);
    for (const r of rules)
      expect(r.to[0]?.podSelector.matchLabels["shipwright.dev/agent-id"]).toBe(
        "Agent_One",
      );

    const plain = renderServiceEnvironment(opts());
    const agentPod = AGENT_POD_LABELS(false);
    const offenders = plain.networkPolicies.filter(
      (p) => hasEgress(p) && selects(p, agentPod),
    );
    expect(offenders).toEqual([]);
    expect(plain.networkPolicies.some((p) => hasEgress(p))).toBe(false);
  });

  it("tenant service pods carry the tenant label; non-tenant pods do not", () => {
    const tenant = renderServiceEnvironment(
      opts({ agent: { id: "Agent_One", namespace: "ns", tenant: true } }),
    );
    for (const d of tenant.deployments) {
      const podLabels = d.spec.template.metadata.labels as Record<
        string,
        string
      >;
      expect(podLabels[TENANT_LABEL]).toBe("true");
      // The selector stays agent/service scoped; the label is pod-only.
      expect(d.spec.selector.matchLabels).not.toHaveProperty(TENANT_LABEL);
    }
    const plain = renderServiceEnvironment(opts());
    for (const d of plain.deployments) {
      const podLabels = d.spec.template.metadata.labels as Record<
        string,
        string
      >;
      expect(podLabels).not.toHaveProperty(TENANT_LABEL);
    }
  });

  it("labels every resource and keeps names RFC1123 within 63 chars", () => {
    const out = renderServiceEnvironment(
      opts({ agent: { id: "A".repeat(80), namespace: "ns", tenant: true } }),
    );
    const all = [
      ...out.deployments,
      ...out.services,
      ...out.networkPolicies,
      ...out.secrets,
    ];
    for (const r of all) {
      const labels = r.metadata.labels as Record<string, string>;
      expect(labels["shipwright.dev/agent-id"]).toBe("A".repeat(80));
      expect(labels["shipwright.dev/service"]).toBeDefined();
      expect(labels["app.kubernetes.io/managed-by"]).toBe("shipwright-admin");
      expect(r.metadata.name).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
    }
  });

  it("generates credentials through a Secret + secretKeyRef, not plaintext", () => {
    const out = renderServiceEnvironment(opts());
    const secret = out.secrets[0];
    expect(
      Buffer.from(secret?.data.credential ?? "", "base64").toString(),
    ).toBe("c1");
    const env = out.deployments[0]?.spec.template.spec.containers[0]?.env ?? [];
    const ref = env.find((e) => e.valueFrom);
    expect(ref?.valueFrom).toEqual({
      secretKeyRef: { name: secret?.metadata.name ?? "", key: "credential" },
    });
    expect(JSON.stringify(out.deployments)).not.toContain("c1");
  });

  it("maps service environment entries to container env before the credential", () => {
    const db = renderServiceEnvironment(opts()).deployments[0];
    const env = db?.spec.template.spec.containers[0]?.env ?? [];
    expect(env[0]).toEqual({ name: "POSTGRES_DB", value: "app" });
    expect(env[env.length - 1]?.name).toBe("SHIPWRIGHT_SERVICE_CREDENTIAL");
    expect(env[env.length - 1]?.valueFrom).toBeDefined();
  });

  it("regenerates a credential that collides with an agent credential", () => {
    const out = renderServiceEnvironment(
      opts({ credentialGenerator: seqGenerator(["agent-secret", "fresh"]) }),
    );
    expect(
      Buffer.from(out.secrets[0]?.data.credential ?? "", "base64").toString(),
    ).toBe("fresh");
  });

  it("rejects a collision with any agent credential, not just one", () => {
    const out = renderServiceEnvironment(
      opts({
        agentCredentials: ["a1", "a2"],
        credentialGenerator: seqGenerator(["a2", "fresh"]),
      }),
    );
    expect(
      Buffer.from(out.secrets[0]?.data.credential ?? "", "base64").toString(),
    ).toBe("fresh");
    const first = renderServiceEnvironment(
      opts({
        agentCredentials: ["a1", "a2"],
        credentialGenerator: seqGenerator(["a1", "fresh"]),
      }),
    );
    expect(
      Buffer.from(first.secrets[0]?.data.credential ?? "", "base64").toString(),
    ).toBe("fresh");
  });

  it("throws when the generator always collides", () => {
    expect(() =>
      renderServiceEnvironment(
        opts({ credentialGenerator: { generate: () => "agent-secret" } }),
      ),
    ).toThrow(Error);
  });

  it("accepts a fresh credential on the 5th attempt after 4 collisions", () => {
    let calls = 0;
    const out = renderServiceEnvironment(
      opts({
        services: [SERVICES[0] as NormalizedService],
        credentialGenerator: {
          generate: () => (++calls <= 4 ? "agent-secret" : "fresh"),
        },
      }),
    );
    expect(calls).toBe(5);
    expect(
      Buffer.from(out.secrets[0]?.data.credential ?? "", "base64").toString(),
    ).toBe("fresh");
  });

  it("gives up after exactly 5 colliding attempts", () => {
    let calls = 0;
    expect(() =>
      renderServiceEnvironment(
        opts({
          services: [SERVICES[0] as NormalizedService],
          credentialGenerator: {
            generate: () => (++calls <= 5 ? "agent-secret" : "fresh"),
          },
        }),
      ),
    ).toThrow("after 5 attempts");
    expect(calls).toBe(5);
  });

  it("wraps a string command in /bin/sh -c and passes a list command as args", () => {
    const base = SERVICES[1] as NormalizedService;
    const { deployments } = renderServiceEnvironment(
      opts({
        services: [
          { ...base, name: "shell", command: 'redis-server --save ""' },
          { ...base, name: "exec", command: ["run", "--flag"] },
          { ...base, name: "plain" },
        ],
      }),
    );
    const containers = deployments.map(
      (d) => d.spec.template.spec.containers[0],
    );
    expect(containers[0]?.args).toEqual([
      "/bin/sh",
      "-c",
      'redis-server --save ""',
    ]);
    expect(containers[1]?.args).toEqual(["run", "--flag"]);
    expect(containers[2]?.args).toBeUndefined();
    for (const c of containers) {
      expect((c as Record<string, unknown>).command).toBeUndefined();
    }
  });

  it("is deterministic for the same generator sequence", () => {
    const a = renderServiceEnvironment(
      opts({ credentialGenerator: seqGenerator(["x", "y"]) }),
    );
    const b = renderServiceEnvironment(
      opts({ credentialGenerator: seqGenerator(["x", "y"]) }),
    );
    expect(a).toEqual(b);
  });
});
