/**
 * admin/src/service-manifests.unit.test.ts
 * Unit tests for the pure per-agent service environment manifest builders.
 */

import { describe, expect, it } from "bun:test";
import type { NormalizedService } from "@app-vitals/agent-lib/services-validator";
import { sanitizeAgentName, TENANT_LABEL } from "./agent-manifest.ts";
import type { KubernetesNetworkingObject } from "./kubernetes-client.ts";
import {
  buildServiceConnectionEnv,
  normalizeStoredServices,
  RandomServiceCredentialGenerator,
  type RenderServiceEnvironmentOptions,
  renderServiceEnvironment,
  SERVICE_ENV_HASH_ENV,
  type ServiceCredentialGenerator,
  type ServiceResourceDefaults,
  serviceConnectionSecretName,
  serviceCredentialSecretName,
  serviceEnvPrefix,
  serviceKind,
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
      [
        "/scratch",
        "/tmp",
        "/var/lib/postgresql/data",
        "/var/run/postgresql",
      ].sort(),
    );
    expect(pod?.volumes?.length).toBe(4);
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

describe("renderServiceEnvironment credentials", () => {
  it("reuses an existing credential for a service instead of generating one", () => {
    let calls = 0;
    const out = renderServiceEnvironment(
      opts({
        existingCredentials: { db: "kept" },
        credentialGenerator: { generate: () => `gen-${++calls}` },
      }),
    );
    const decoded = out.secrets.map((s) =>
      Buffer.from(s.data.credential ?? "", "base64").toString(),
    );
    expect(decoded).toEqual(["kept", "gen-1"]);
    expect(calls).toBe(1);
  });

  it("does not reuse an existing credential equal to an agent credential", () => {
    const out = renderServiceEnvironment(
      opts({
        services: [SERVICES[0] as NormalizedService],
        existingCredentials: { db: "agent-secret" },
        credentialGenerator: seqGenerator(["fresh"]),
      }),
    );
    expect(
      Buffer.from(out.secrets[0]?.data.credential ?? "", "base64").toString(),
    ).toBe("fresh");
  });

  it("feeds a postgres container its password from the credential Secret", () => {
    const out = renderServiceEnvironment(opts());
    const env = out.deployments[0]?.spec.template.spec.containers[0]?.env;
    expect(env?.find((e) => e.name === "POSTGRES_PASSWORD")).toEqual({
      name: "POSTGRES_PASSWORD",
      valueFrom: {
        secretKeyRef: {
          name: out.secrets[0]?.metadata.name ?? "",
          key: "credential",
        },
      },
    });
    expect(out.secrets[0]?.metadata.name).toBe(
      serviceCredentialSecretName("Agent_One", "db"),
    );
  });

  it("keeps a postgres password the service sets itself", () => {
    const base = SERVICES[0] as NormalizedService;
    const out = renderServiceEnvironment(
      opts({
        services: [
          { ...base, environment: { POSTGRES_PASSWORD: "configured" } },
        ],
      }),
    );
    const env = out.deployments[0]?.spec.template.spec.containers[0]?.env;
    expect(env?.filter((e) => e.name === "POSTGRES_PASSWORD")).toEqual([
      { name: "POSTGRES_PASSWORD", value: "configured" },
    ]);
  });
});

describe("postgres PGDATA default", () => {
  const envOf = (services: NormalizedService[]) =>
    renderServiceEnvironment(opts({ services })).deployments[0]?.spec.template
      .spec.containers[0]?.env;

  it("defaults PGDATA to a subdirectory of the data mount", () => {
    const env = envOf([SERVICES[0] as NormalizedService]);
    expect(env?.filter((e) => e.name === "PGDATA")).toEqual([
      { name: "PGDATA", value: "/var/lib/postgresql/data/pgdata" },
    ]);
  });

  it("keeps a PGDATA the service sets itself", () => {
    const base = SERVICES[0] as NormalizedService;
    const env = envOf([{ ...base, environment: { PGDATA: "/custom" } }]);
    expect(env?.filter((e) => e.name === "PGDATA")).toEqual([
      { name: "PGDATA", value: "/custom" },
    ]);
  });

  it("does not set PGDATA on other services", () => {
    const redis = SERVICES.find((s) => serviceKind(s.image) === "redis");
    if (!redis) throw new Error("fixture has no redis service");
    expect(envOf([redis])?.some((e) => e.name === "PGDATA")).toBe(false);
  });
});

describe("postgres-compatible images", () => {
  const TS = "timescale/timescaledb-ha:pg17";
  const render1 = (image: string, environment: Record<string, string> = {}) =>
    renderServiceEnvironment(
      opts({
        services: [{ name: "db", image, environment, ports: [], volumes: [] }],
      }),
    );
  const container = (image: string, environment?: Record<string, string>) =>
    render1(image, environment).deployments[0]?.spec.template.spec
      .containers[0];

  it("recognises well-known Postgres-compatible images", () => {
    for (const image of [
      TS,
      "timescale/timescaledb:latest-pg16",
      "pgvector/pgvector:pg17",
      "postgis/postgis:16-3.4",
    ])
      expect(serviceKind(image)).toBe("postgres");
    expect(serviceKind("example/timescaledb-exporter:1")).toBeUndefined();
    expect(serviceKind("constructor")).toBeUndefined();
  });

  it("gives timescaledb-ha its own data paths, password and port", () => {
    const c = container(TS);
    expect(c?.volumeMounts?.map((m) => m.mountPath)).toEqual([
      "/tmp",
      "/home/postgres/pgdata",
      "/var/run/postgresql",
    ]);
    const env = Object.fromEntries(
      (c?.env ?? []).map((e) => [e.name, e.value ?? "secret"]),
    );
    expect(env.PGDATA).toBe("/home/postgres/pgdata/data");
    expect(env.HOME).toBe("/home/postgres/pgdata");
    expect(c?.env?.some((e) => e.name === "POSTGRES_PASSWORD")).toBe(true);
    expect(c?.ports).toEqual([{ containerPort: 5432, protocol: "TCP" }]);
  });

  it("keeps hardening for timescaledb-ha", () => {
    expect(container(TS)?.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 10001,
      privileged: false,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
  });

  it("lets the service override PGDATA and HOME", () => {
    const c = container(TS, { PGDATA: "/x", HOME: "/h" });
    expect(c?.env?.filter((e) => e.name === "PGDATA")).toEqual([
      { name: "PGDATA", value: "/x" },
    ]);
    expect(c?.env?.filter((e) => e.name === "HOME")).toEqual([
      { name: "HOME", value: "/h" },
    ]);
  });

  it("official-layout variants keep the postgres layout and no HOME", () => {
    const c = container("pgvector/pgvector:pg17");
    expect(c?.volumeMounts?.map((m) => m.mountPath)).toContain(
      "/var/lib/postgresql/data",
    );
    expect(c?.env?.some((e) => e.name === "HOME")).toBe(false);
  });

  it("sets DATABASE_URL for a timescaledb-ha service", () => {
    const out = buildServiceConnectionEnv({
      agentId: "a",
      namespace: "ns",
      services: [
        { name: "db", image: TS, environment: {}, ports: [], volumes: [] },
      ],
      credentials: { db: "pw" },
      secretName: "s",
    });
    expect(out.secretData.DATABASE_URL).toBe(
      "postgresql://postgres:pw@a-db.ns.svc:5432/postgres",
    );
  });
});

describe("serviceKind / serviceEnvPrefix", () => {
  it("recognises postgres and redis images by repository name", () => {
    expect(serviceKind("postgres:16")).toBe("postgres");
    expect(serviceKind("docker.io/library/postgres@sha256:abc")).toBe(
      "postgres",
    );
    expect(serviceKind("registry.example:5000/redis:7@sha256:abc")).toBe(
      "redis",
    );
    expect(serviceKind("mysql:8")).toBeUndefined();
    expect(serviceKind("example/postgres-exporter:1")).toBeUndefined();
  });

  it("upper-cases a service name into an env var prefix", () => {
    expect(serviceEnvPrefix("db")).toBe("DB");
    expect(serviceEnvPrefix("my-cache.v2")).toBe("MY_CACHE_V2");
    expect(serviceEnvPrefix("1st")).toBe("_1ST");
  });
});

describe("buildServiceConnectionEnv", () => {
  const SECRET = "agent-one-service-env";
  const build = (
    services: readonly NormalizedService[],
    credentials: Record<string, string> = { db: "pw/1", cache: "c2" },
  ) =>
    buildServiceConnectionEnv({
      agentId: "Agent_One",
      namespace: "ns",
      services,
      credentials,
      secretName: SECRET,
    });

  it("emits HOST and PORT per service plus DATABASE_URL and REDIS_URL", () => {
    const { secretData } = build(SERVICES);
    const dbHost = `${sanitizeAgentName("Agent_One-db")}.ns.svc`;
    const cacheHost = `${sanitizeAgentName("Agent_One-cache")}.ns.svc`;
    expect(secretData).toEqual({
      DB_HOST: dbHost,
      DB_PORT: "5432",
      CACHE_HOST: cacheHost,
      CACHE_PORT: "6379",
      DATABASE_URL: `postgresql://postgres:pw%2F1@${dbHost}:5432/app`,
      REDIS_URL: `redis://${cacheHost}:6379`,
    });
  });

  it("references every value from the per-agent Secret, never inline", () => {
    const { env, secretData } = build(SERVICES);
    const refs = env.filter((e) => e.name !== SERVICE_ENV_HASH_ENV);
    expect(refs.map((e) => e.name)).toEqual(Object.keys(secretData));
    for (const e of refs) {
      expect(e.value).toBeUndefined();
      expect(e.valueFrom).toEqual({
        secretKeyRef: { name: SECRET, key: e.name },
      });
    }
    expect(JSON.stringify(env)).not.toContain("pw");
  });

  it("ends with a content hash that changes only when a value changes", () => {
    const a = build(SERVICES).env;
    const hash = a[a.length - 1];
    expect(hash?.name).toBe(SERVICE_ENV_HASH_ENV);
    expect(hash?.value).toMatch(/^[0-9a-f]{16}$/);
    expect(build(SERVICES).env).toEqual(a);
    const healthEdit = SERVICES.map((s) => ({ ...s, healthcheck: undefined }));
    expect(build(healthEdit).env).toEqual(a);
    const moved = build(SERVICES, { db: "other", cache: "c2" }).env;
    expect(moved[moved.length - 1]?.value).not.toBe(hash?.value);
  });

  it("uses the configured postgres user, database and password", () => {
    const base = SERVICES[0] as NormalizedService;
    const { secretData } = build([
      {
        ...base,
        environment: {
          POSTGRES_USER: "app user",
          POSTGRES_PASSWORD: "set",
          POSTGRES_DB: "main",
        },
      },
    ]);
    expect(secretData.DATABASE_URL).toBe(
      `postgresql://app%20user:set@${sanitizeAgentName("Agent_One-db")}.ns.svc:5432/main`,
    );
  });

  it("defaults the database to the user and the port to the image's", () => {
    const base = SERVICES[0] as NormalizedService;
    const { secretData } = build([
      { ...base, environment: { POSTGRES_USER: "u" }, ports: [] },
    ]);
    expect(secretData.DB_PORT).toBe("5432");
    expect(secretData.DATABASE_URL).toEndWith(":5432/u");
  });

  it("gives DATABASE_URL and REDIS_URL to the first service of each kind", () => {
    const [db, cache] = SERVICES as [NormalizedService, NormalizedService];
    const { secretData } = build(
      [db, cache, { ...db, name: "db2" }, { ...cache, name: "cache2" }],
      { db: "a", cache: "b", db2: "c", cache2: "d" },
    );
    expect(secretData.DATABASE_URL).toContain(":a@");
    expect(secretData.REDIS_URL).toContain(
      sanitizeAgentName("Agent_One-cache"),
    );
    expect(secretData.DB2_HOST).toBeDefined();
    expect(secretData.CACHE2_PORT).toBe("6379");
  });

  it("omits PORT for a portless service of an unknown kind", () => {
    const { secretData } = build([
      {
        name: "worker",
        image: "example/worker:1",
        environment: {},
        ports: [],
        volumes: [],
      },
    ]);
    expect(secretData).toEqual({
      WORKER_HOST: `${sanitizeAgentName("Agent_One-worker")}.ns.svc`,
    });
  });

  it("is empty for no services", () => {
    expect(build([])).toEqual({ secretData: {}, env: [] });
  });

  it("names the per-agent Secret after the agent", () => {
    expect(serviceConnectionSecretName("Agent_One")).toBe(
      sanitizeAgentName("Agent_One-service-env"),
    );
  });
});

describe("RandomServiceCredentialGenerator", () => {
  it("draws distinct URL-safe credentials with at least 256 bits of entropy", () => {
    const gen = new RandomServiceCredentialGenerator();
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const value = gen.generate();
      expect(value).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      expect(encodeURIComponent(value)).toBe(value);
      seen.add(value);
    }
    expect(seen.size).toBe(50);
  });
});

describe("normalizeStoredServices", () => {
  it("rebuilds named services and fills missing list fields", () => {
    expect(
      normalizeStoredServices({
        db: { image: "postgres:16" },
        cache: { image: "redis:7", ports: ["6379"], environment: { A: "1" } },
      }),
    ).toEqual([
      {
        name: "db",
        image: "postgres:16",
        environment: {},
        ports: [],
        volumes: [],
      },
      {
        name: "cache",
        image: "redis:7",
        environment: { A: "1" },
        ports: ["6379"],
        volumes: [],
      },
    ]);
  });

  it("is empty for null, non-objects and arrays", () => {
    for (const v of [null, undefined, "x", 3, []])
      expect(normalizeStoredServices(v)).toEqual([]);
  });

  it("skips entries without an image", () => {
    expect(
      normalizeStoredServices({ a: {}, b: null, c: { image: "x" } }),
    ).toHaveLength(1);
  });
});

describe("portless services", () => {
  const bare = (name: string, image: string): NormalizedService => ({
    name,
    image,
    environment: {},
    ports: [],
    volumes: [],
  });
  const render = (svc: NormalizedService, tenant = false) =>
    renderServiceEnvironment(
      opts({ services: [svc], agent: { id: "a1", namespace: "ns", tenant } }),
    );

  it("gives postgres 5432 and redis 6379, tag or digest", () => {
    for (const [image, port] of [
      ["postgres:16", 5432],
      ["docker.io/library/postgres@sha256:aaa", 5432],
      ["redis:7", 6379],
      ["docker.io/library/redis@sha256:bbb", 6379],
    ] as const) {
      const out = render(bare("s", image));
      const svc = out.services[0];
      expect(svc?.spec?.clusterIP).toBeUndefined();
      expect(svc?.spec?.ports).toEqual([
        { name: `p${port}`, port, targetPort: port, protocol: "TCP" },
      ]);
      expect(
        out.deployments[0]?.spec.template.spec.containers[0]?.ports,
      ).toEqual([{ containerPort: port, protocol: "TCP" }]);
      expect(
        (
          out.networkPolicies[0]?.spec?.ingress as
            | Array<{ ports: unknown }>
            | undefined
        )?.[0]?.ports,
      ).toEqual([{ protocol: "TCP", port }]);
    }
  });

  it("renders any other portless service as a headless Service", () => {
    const out = render(bare("w", "example/worker:1"));
    expect(out.services[0]?.spec?.clusterIP).toBe("None");
    expect(out.services[0]?.spec?.ports).toBeUndefined();
  });

  it("keeps declared ports over the defaults", () => {
    const out = render({ ...bare("s", "postgres:16"), ports: ["6000"] });
    expect(
      (
        out.services[0]?.spec?.ports as Array<{ port: number }> | undefined
      )?.map((p) => p.port),
    ).toEqual([6000]);
  });

  it("allows the default port in the tenant egress policy", () => {
    const out = render(bare("s", "redis:7"), true);
    const egress = out.networkPolicies[1]?.spec?.egress as Array<{
      ports: unknown;
    }>;
    expect(egress[0]?.ports).toEqual([{ protocol: "TCP", port: 6379 }]);
  });
});

describe("writable data directories under a read-only root", () => {
  const bare = (image: string, volumes: NormalizedService["volumes"] = []) =>
    renderServiceEnvironment(
      opts({
        services: [{ name: "s", image, environment: {}, ports: [], volumes }],
      }),
    ).deployments[0];
  const mounts = (d: ReturnType<typeof bare>) =>
    d?.spec.template.spec.containers[0]?.volumeMounts?.map((m) => m.mountPath);

  it("mounts emptyDirs for postgres data and socket directories", () => {
    const d = bare("docker.io/library/postgres@sha256:aaa");
    expect(mounts(d)).toEqual([
      "/tmp",
      "/var/lib/postgresql/data",
      "/var/run/postgresql",
    ]);
    const container = d?.spec.template.spec.containers[0];
    for (const m of container?.volumeMounts ?? []) {
      const vol = d?.spec.template.spec.volumes?.find((v) => v.name === m.name);
      expect(vol?.emptyDir).toEqual({});
    }
    expect(container?.securityContext).toMatchObject({
      runAsNonRoot: true,
      readOnlyRootFilesystem: true,
    });
  });

  it("mounts an emptyDir for redis /data", () => {
    expect(mounts(bare("redis:7"))).toEqual(["/tmp", "/data"]);
  });

  it("does not duplicate a directory the service already mounts", () => {
    const d = bare("redis:7", [
      { name: "r", target: "/data", readOnly: false, storage: "ephemeral" },
    ]);
    expect(mounts(d)).toEqual(["/tmp", "/data"]);
  });

  it("adds no extra mounts for other images", () => {
    expect(mounts(bare("example/app:1"))).toEqual(["/tmp"]);
  });
});

describe("generic database services", () => {
  const MYSQL: NormalizedService = {
    name: "mysql",
    image: "mysql:8",
    environment: { MYSQL_DATABASE: "app/db" },
    ports: ["3306"],
    volumes: [
      {
        name: "data",
        target: "/var/lib/mysql",
        readOnly: false,
        storage: "ephemeral",
      },
    ],
    user: "999:998",
    credentialEnv: ["MYSQL_ROOT_PASSWORD"],
    connection: {
      env: "DATABASE_URL",
      url: "mysql://root:{credential}@{host}:{port}/{env.MYSQL_DATABASE}",
    },
  };
  const render = (svc: NormalizedService) =>
    renderServiceEnvironment(opts({ services: [svc] })).deployments[0]?.spec
      .template.spec;

  it("runs as the configured non-root user, still hardened", () => {
    const pod = render(MYSQL);
    const sc = pod?.containers[0]?.securityContext;
    expect(sc?.runAsUser).toBe(999);
    expect(sc?.runAsGroup).toBe(998);
    expect(sc?.runAsNonRoot).toBe(true);
    expect(sc?.privileged).toBe(false);
    expect(sc?.readOnlyRootFilesystem).toBe(true);
    expect(pod?.securityContext?.fsGroup).toBe(998);
  });

  it("a single-uid user also sets the group and fsGroup to that uid", () => {
    const pod = render({ ...MYSQL, user: "999" });
    const sc = pod?.containers[0]?.securityContext;
    expect(sc?.runAsUser).toBe(999);
    expect(sc?.runAsGroup).toBe(999);
    expect(pod?.securityContext?.fsGroup).toBe(999);
  });

  it("defaults to uid 10001 with no user", () => {
    const sc = render({ ...MYSQL, user: undefined })?.containers[0]
      ?.securityContext;
    expect(sc?.runAsUser).toBe(10001);
  });

  it("passes the generated credential into the declared variables", () => {
    const env = render(MYSQL)?.containers[0]?.env ?? [];
    const pw = env.find((e) => e.name === "MYSQL_ROOT_PASSWORD");
    expect(pw && "valueFrom" in pw && pw.valueFrom?.secretKeyRef?.key).toBe(
      "credential",
    );
  });

  it("a service's own value for a credential variable wins", () => {
    const env =
      render({ ...MYSQL, environment: { MYSQL_ROOT_PASSWORD: "x" } })
        ?.containers[0]?.env ?? [];
    expect(env.filter((e) => e.name === "MYSQL_ROOT_PASSWORD")).toHaveLength(1);
  });

  it("builds the declared connection url with the encoded credential", () => {
    const out = buildServiceConnectionEnv({
      agentId: "a",
      namespace: "ns",
      services: [MYSQL],
      credentials: { mysql: "p/w" },
      secretName: "s",
    });
    expect(out.secretData.DATABASE_URL).toBe(
      "mysql://root:p%2Fw@a-mysql.ns.svc:3306/app%2Fdb",
    );
  });

  it("fills an unset {env.NAME:-default} with its default", () => {
    const out = buildServiceConnectionEnv({
      agentId: "a",
      namespace: "ns",
      services: [
        {
          ...MYSQL,
          environment: {},
          connection: {
            env: "DATABASE_URL",
            url: "mysql://root:{credential}@{host}:{port}/{env.MYSQL_DATABASE:-app}",
          },
        },
      ],
      credentials: { mysql: "pw" },
      secretName: "s",
    });
    expect(out.secretData.DATABASE_URL).toEndWith("/app");
  });

  it("makes a Postgres image without a profile work from its block alone", () => {
    const svc: NormalizedService = {
      name: "db",
      image: "example/pg-variant:16",
      environment: {},
      ports: ["5432"],
      volumes: [],
      credentialEnv: ["POSTGRES_PASSWORD"],
      connection: {
        env: "DATABASE_URL",
        url: "postgresql://postgres:{credential}@{host}:{port}/postgres",
      },
    };
    expect(serviceKind(svc.image)).toBeUndefined();
    const out = buildServiceConnectionEnv({
      agentId: "a",
      namespace: "ns",
      services: [svc],
      credentials: { db: "pw" },
      secretName: "s",
    });
    expect(out.secretData.DATABASE_URL).toBe(
      "postgresql://postgres:pw@a-db.ns.svc:5432/postgres",
    );
  });

  it("a declared connection replaces the built-in url; the first claim of a variable wins", () => {
    const pg: NormalizedService = {
      name: "pg",
      image: "postgres:16",
      environment: {},
      ports: [],
      volumes: [],
    };
    const build = (services: NormalizedService[]) =>
      buildServiceConnectionEnv({
        agentId: "a",
        namespace: "ns",
        services,
        credentials: { pg: "pw", mysql: "mw" },
        secretName: "s",
      }).secretData;
    expect(build([pg]).DATABASE_URL).toBe(
      "postgresql://postgres:pw@a-pg.ns.svc:5432/postgres",
    );
    expect(build([pg, MYSQL]).DATABASE_URL).toStartWith("mysql://");
    const second = {
      ...MYSQL,
      name: "mysql2",
      connection: { env: "DATABASE_URL", url: "x://{host}" },
    };
    expect(build([MYSQL, second]).DATABASE_URL).toStartWith("mysql://");
  });

  it("never replaces a <SERVICE>_HOST entry", () => {
    const svc = {
      ...MYSQL,
      connection: { env: "MYSQL_HOST", url: "x://{host}" },
    };
    const out = buildServiceConnectionEnv({
      agentId: "a",
      namespace: "ns",
      services: [svc],
      credentials: {},
      secretName: "s",
    });
    expect(out.secretData.MYSQL_HOST).toBe("a-mysql.ns.svc");
  });
});
