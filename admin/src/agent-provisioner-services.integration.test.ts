/**
 * AENV-3.3: provision, reconcile, edit, remove, delete and reset an agent's
 * service pods, against the in-memory Kubernetes client double (no database).
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { NormalizedService } from "@app-vitals/agent-lib/services-validator";
import { sanitizeAgentName } from "./agent-manifest.ts";
import {
  KubernetesAgentProvisioner,
  type KubernetesAgentProvisionerConfig,
  NoopAgentProvisioner,
  type ReconcileTarget,
} from "./agent-provisioner.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import { NotFoundError } from "./errors.ts";
import {
  type KubernetesEnvVar,
  RecordedKubernetesClient,
} from "./kubernetes-client.ts";
import {
  SERVICE_ENV_HASH_ENV,
  serviceConnectionSecretName,
  serviceCredentialSecretName,
  serviceResourceName,
} from "./service-manifests.ts";

const NS = "ns";
const AGENT = "agent-a";
const ENV_SECRET = serviceConnectionSecretName(AGENT);

const tokens = {
  create: async (agentId: string) => ({ id: "t", rawToken: `raw-${agentId}` }),
} as unknown as AgentTokenService;

const POSTGRES: NormalizedService = {
  name: "postgres",
  image: "docker.io/library/postgres@sha256:aaa",
  environment: { POSTGRES_DB: "app" },
  ports: ["5432"],
  volumes: [],
  healthcheck: { test: ["CMD-SHELL", "pg_isready"], disable: false },
};

const REDIS: NormalizedService = {
  name: "redis",
  image: "docker.io/library/redis@sha256:bbb",
  environment: {},
  ports: ["6379"],
  volumes: [],
};

const BASE: KubernetesAgentProvisionerConfig = {
  namespace: NS,
  image: "ghcr.io/x/agent",
  imageTag: "1.0.0",
  apiUrl: "http://api",
};

/** Records every client call by method name, in order. */
function recordCalls(
  k8s: RecordedKubernetesClient,
): [RecordedKubernetesClient, string[]] {
  const calls: string[] = [];
  const proxy = new Proxy(k8s, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return [proxy, calls];
}

function emptyClient(): RecordedKubernetesClient {
  return new RecordedKubernetesClient({
    deployments: {},
    secrets: {},
    pvcs: {},
  });
}

describe("service pod provisioning", () => {
  let k8s: RecordedKubernetesClient;
  let calls: string[];
  let generated: number;
  let provisioner: KubernetesAgentProvisioner;
  const restore: Array<() => void> = [];

  function build(
    over: Partial<KubernetesAgentProvisionerConfig> = {},
    generate: () => string = () => `cred-${++generated}`,
  ) {
    return new KubernetesAgentProvisioner(k8s, tokens, {
      ...BASE,
      serviceEnvironment: {
        networking: k8s,
        credentialGenerator: { generate },
      },
      ...over,
    });
  }
  /** A generator whose first value collides with the agent's own token. */
  const collidingFirst = () => {
    const values = [`raw-${AGENT}`, "fresh-credential"];
    return () => values.shift() ?? `cred-${++generated}`;
  };

  beforeEach(() => {
    [k8s, calls] = recordCalls(emptyClient());
    generated = 0;
    for (const m of ["log", "warn"] as const) {
      const spy = spyOn(console, m).mockImplementation(() => {});
      restore.push(() => spy.mockRestore());
    }
    provisioner = build();
  });

  afterEach(() => {
    while (restore.length) restore.pop()?.();
  });

  const agentEnv = async (): Promise<KubernetesEnvVar[]> =>
    (await k8s.getDeployment(NS, AGENT)).spec.template.spec.containers[0]
      ?.env ?? [];
  const envNames = async () => (await agentEnv()).map((e) => e.name);
  const envHash = async () =>
    (await agentEnv()).find((e) => e.name === SERVICE_ENV_HASH_ENV)?.value;
  const secretValue = async (name: string, key: string) =>
    Buffer.from(
      (await k8s.getSecret(NS, name)).data[key] ?? "",
      "base64",
    ).toString();
  const target = (services?: NormalizedService[]): ReconcileTarget => ({
    id: AGENT,
    ...(services ? { services } : {}),
  });
  const exists = async (fn: () => Promise<unknown>) =>
    fn().then(
      () => true,
      (err) => {
        if (err instanceof NotFoundError) return false;
        throw err;
      },
    );
  const serviceObjectsExist = async (service: string, agent = AGENT) => {
    const name = serviceResourceName(agent, service);
    return {
      deployment: await exists(() => k8s.getDeployment(NS, name)),
      service: await exists(() => k8s.getService(NS, name)),
      networkPolicy: await exists(() => k8s.getNetworkPolicy(NS, name)),
      credentials: await exists(() =>
        k8s.getSecret(NS, serviceCredentialSecretName(agent, service)),
      ),
    };
  };
  const ALL = {
    deployment: true,
    service: true,
    networkPolicy: true,
    credentials: true,
  };
  const NONE = {
    deployment: false,
    service: false,
    networkPolicy: false,
    credentials: false,
  };

  it("provisions a workload, Service, NetworkPolicy and credential per service and injects env from a Secret", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });

    expect(await serviceObjectsExist("postgres")).toEqual(ALL);
    expect(await serviceObjectsExist("redis")).toEqual(ALL);

    const env = await agentEnv();
    const injected = [
      "POSTGRES_HOST",
      "POSTGRES_PORT",
      "REDIS_HOST",
      "REDIS_PORT",
      "DATABASE_URL",
      "REDIS_URL",
    ];
    for (const name of injected) {
      expect(env.find((e) => e.name === name)).toEqual({
        name,
        valueFrom: { secretKeyRef: { name: ENV_SECRET, key: name } },
      });
    }
    expect(await envHash()).toMatch(/^[0-9a-f]{16}$/);

    const credential = await secretValue(
      serviceCredentialSecretName(AGENT, "postgres"),
      "credential",
    );
    const host = `${serviceResourceName(AGENT, "postgres")}.${NS}.svc`;
    expect(await secretValue(ENV_SECRET, "DATABASE_URL")).toBe(
      `postgresql://postgres:${credential}@${host}:5432/app`,
    );
    expect(await secretValue(ENV_SECRET, "REDIS_URL")).toBe(
      `redis://${serviceResourceName(AGENT, "redis")}.${NS}.svc:6379`,
    );
    expect(JSON.stringify(await k8s.getDeployment(NS, AGENT))).not.toContain(
      credential,
    );

    // The credential Secret and env Secret exist before the Deployment.
    expect(calls.indexOf("createDeploymentManifest")).toBeGreaterThan(
      calls.lastIndexOf("createSecret"),
    );
  });

  it("never gives a service the agent's own token as its credential on provision", async () => {
    provisioner = build({}, collidingFirst());
    await provisioner.provisionWithServices(AGENT, { services: [POSTGRES] });

    expect(
      await secretValue(
        serviceCredentialSecretName(AGENT, "postgres"),
        "credential",
      ),
    ).toBe("fresh-credential");
  });

  it("never gives a service the agent's own token as its credential on reconcile", async () => {
    provisioner = build({}, collidingFirst());
    await provisioner.provision(AGENT);

    const res = await provisioner.reconcile([target([POSTGRES])]);

    expect(res.failed).toEqual([]);
    expect(
      await secretValue(
        serviceCredentialSecretName(AGENT, "postgres"),
        "credential",
      ),
    ).toBe("fresh-credential");
  });

  it("reconciles a steady state without writes and keeps the credentials", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });
    const credential = await secretValue(
      serviceCredentialSecretName(AGENT, "postgres"),
      "credential",
    );
    calls.length = 0;

    const res = await provisioner.reconcile([target([POSTGRES, REDIS])]);

    expect(res.updated).toEqual([]);
    expect(res.failed).toEqual([]);
    const writes = calls.filter((c) => /^(create|delete|patch)/.test(c));
    expect(writes).toEqual([]);
    expect(
      await secretValue(
        serviceCredentialSecretName(AGENT, "postgres"),
        "credential",
      ),
    ).toBe(credential);
  });

  it("drift-corrects an edited service without patching the agent when its env is unchanged", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });
    const hash = await envHash();
    calls.length = 0;

    const edited = { ...REDIS, command: ["redis-server", "--save", ""] };
    const res = await provisioner.reconcile([target([POSTGRES, edited])]);

    expect(res.failed).toEqual([]);
    expect(res.updated).toEqual([]);
    expect(calls).not.toContain("patchDeployment");
    const redis = await k8s.getDeployment(
      NS,
      serviceResourceName(AGENT, "redis"),
    );
    expect(redis.spec.template.spec.containers[0]?.args).toEqual([
      "redis-server",
      "--save",
      "",
    ]);
    expect(await envHash()).toBe(hash);
  });

  it("patches the agent when an edit changes the injected env", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });
    const hash = await envHash();

    const moved = { ...REDIS, ports: ["6380"] };
    const res = await provisioner.reconcile([target([POSTGRES, moved])]);

    expect(res.failed).toEqual([]);
    expect(res.updated).toEqual([AGENT]);
    expect(await envHash()).not.toBe(hash);
    expect(await secretValue(ENV_SECRET, "REDIS_PORT")).toBe("6380");
    const svc = await k8s.getService(NS, serviceResourceName(AGENT, "redis"));
    expect(JSON.stringify(svc.spec)).toContain("6380");
  });

  it("recreates a service object deleted out of band", async () => {
    await provisioner.provisionWithServices(AGENT, { services: [POSTGRES] });
    await k8s.deleteNetworkPolicy(NS, serviceResourceName(AGENT, "postgres"));

    const res = await provisioner.reconcile([target([POSTGRES])]);

    expect(res.failed).toEqual([]);
    expect(await serviceObjectsExist("postgres")).toEqual(ALL);
  });

  it("deletes a removed service's objects and env on the next reconcile", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });

    const res = await provisioner.reconcile([target([POSTGRES])]);

    expect(res.failed).toEqual([]);
    expect(res.updated).toEqual([AGENT]);
    expect(await serviceObjectsExist("redis")).toEqual(NONE);
    expect(await serviceObjectsExist("postgres")).toEqual(ALL);
    const names = await envNames();
    expect(names).not.toContain("REDIS_HOST");
    expect(names).not.toContain("REDIS_URL");
    expect(names).toContain("DATABASE_URL");
  });

  it("removes everything, env Secret included, when the last service goes", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });

    const res = await provisioner.reconcile([target([])]);

    expect(res.failed).toEqual([]);
    expect(await serviceObjectsExist("postgres")).toEqual(NONE);
    expect(await serviceObjectsExist("redis")).toEqual(NONE);
    expect(await exists(() => k8s.getSecret(NS, ENV_SECRET))).toBe(false);
    const names = await envNames();
    expect(names).not.toContain(SERVICE_ENV_HASH_ENV);
    expect(names).not.toContain("POSTGRES_HOST");
    expect(await exists(() => k8s.getDeployment(NS, AGENT))).toBe(true);
  });

  it("leaves service objects alone when the target carries no services", async () => {
    await provisioner.provisionWithServices(AGENT, { services: [POSTGRES] });
    calls.length = 0;

    const res = await provisioner.reconcile([target()]);

    expect(calls).toEqual(["listDeployments", "getDeployment"]);
    expect(res.updated).toEqual([]);
    expect(await serviceObjectsExist("postgres")).toEqual(ALL);
    expect(await envNames()).toContain("DATABASE_URL");
  });

  it("reports but does not apply service changes in a dry run", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });
    calls.length = 0;

    const res = await provisioner.reconcile([target([POSTGRES])], {
      dryRun: true,
    });

    expect(res.updated).toEqual([AGENT]);
    expect(calls.filter((c) => /^(create|delete|patch)/.test(c))).toEqual([]);
    expect(await serviceObjectsExist("redis")).toEqual(ALL);
  });

  it("leaves services untouched on a policyOnly pass", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });
    calls.length = 0;

    await provisioner.reconcile([target([POSTGRES])], { policyOnly: true });

    expect(calls).toEqual(["listDeployments", "getDeployment"]);
    expect(await serviceObjectsExist("redis")).toEqual(ALL);
  });

  it("creates the services when reconcile recreates a missing agent", async () => {
    const res = await provisioner.reconcile([target([POSTGRES])]);

    expect(res.recreated).toEqual([AGENT]);
    expect(await serviceObjectsExist("postgres")).toEqual(ALL);
    expect(await envNames()).toContain("DATABASE_URL");
  });

  it("deletes every service object and the env Secret when the agent is deleted", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });
    await provisioner.provisionWithServices("agent-b", {
      services: [POSTGRES],
    });

    await provisioner.deprovision(AGENT);

    expect(await serviceObjectsExist("postgres")).toEqual(NONE);
    expect(await serviceObjectsExist("redis")).toEqual(NONE);
    expect(await exists(() => k8s.getSecret(NS, ENV_SECRET))).toBe(false);
    expect(await exists(() => k8s.getDeployment(NS, AGENT))).toBe(false);
    // Another agent's services are not touched.
    expect(await serviceObjectsExist("postgres", "agent-b")).toEqual(ALL);
    // Idempotent.
    await provisioner.deprovision(AGENT);
  });

  it("leaves another agent's service objects alone when reconcile removes this agent's services", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });
    await provisioner.provisionWithServices("agent-b", {
      services: [POSTGRES, REDIS],
    });

    const res = await provisioner.reconcile([target([POSTGRES])]);
    expect(res.failed).toEqual([]);
    expect(await serviceObjectsExist("redis")).toEqual(NONE);
    expect(await serviceObjectsExist("postgres", "agent-b")).toEqual(ALL);
    expect(await serviceObjectsExist("redis", "agent-b")).toEqual(ALL);

    await provisioner.reconcile([target([])]);
    expect(await serviceObjectsExist("postgres")).toEqual(NONE);
    expect(await serviceObjectsExist("postgres", "agent-b")).toEqual(ALL);
    expect(await serviceObjectsExist("redis", "agent-b")).toEqual(ALL);
  });

  it("gives a tenant agent an egress policy and removes it with the services", async () => {
    provisioner = build({ tenantPodRestrictions: true });
    await provisioner.provisionWithServices(AGENT, {
      accountId: "acct-1",
      services: [POSTGRES],
    });
    const egress = sanitizeAgentName(`${AGENT}-services-egress`);
    expect(await exists(() => k8s.getNetworkPolicy(NS, egress))).toBe(true);
    const pod = await k8s.getDeployment(
      NS,
      serviceResourceName(AGENT, "postgres"),
    );
    expect(pod.spec.template.metadata.labels["shipwright.dev/tenant"]).toBe(
      "true",
    );

    await provisioner.reconcile([
      { id: AGENT, accountId: "acct-1", services: [] },
    ]);
    expect(await exists(() => k8s.getNetworkPolicy(NS, egress))).toBe(false);
  });

  it("resets a service by restarting its pods, and reconcile keeps the restart", async () => {
    await provisioner.provisionWithServices(AGENT, { services: [POSTGRES] });
    const name = serviceResourceName(AGENT, "postgres");

    await provisioner.resetService(AGENT, "postgres");

    const restartedAt = (await k8s.getDeployment(NS, name)).spec.template
      .metadata.annotations?.["kubectl.kubernetes.io/restartedAt"];
    expect(restartedAt).toBeDefined();
    calls.length = 0;
    await provisioner.reconcile([target([POSTGRES])]);
    expect(calls.filter((c) => /^(create|delete|patch)/.test(c))).toEqual([]);
    expect(
      (await k8s.getDeployment(NS, name)).spec.template.metadata.annotations?.[
        "kubectl.kubernetes.io/restartedAt"
      ],
    ).toBe(restartedAt);
  });

  it("reports each service's readiness: ready, not ready and missing", async () => {
    await provisioner.provisionWithServices(AGENT, {
      services: [POSTGRES, REDIS],
    });
    const markReady = async (service: string, ready: boolean) => {
      const dep = await k8s.getDeployment(
        NS,
        serviceResourceName(AGENT, service),
      );
      (dep as { status?: unknown }).status = ready
        ? { replicas: 1, updatedReplicas: 1, readyReplicas: 1 }
        : { replicas: 1, updatedReplicas: 1 };
    };
    await markReady("postgres", true);
    await markReady("redis", false);

    expect(
      await provisioner.serviceReadiness(AGENT, [
        "postgres",
        "redis",
        "absent",
      ]),
    ).toEqual([
      { service: "postgres", state: "ready" },
      { service: "redis", state: "not_ready" },
      { service: "absent", state: "missing" },
    ]);
    expect(await provisioner.serviceReadiness(AGENT, [])).toEqual([]);
  });

  it("rejects resetting a service the agent does not have", async () => {
    await provisioner.provisionWithServices(AGENT, { services: [POSTGRES] });
    await expect(
      provisioner.resetService(AGENT, "missing"),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("service pods: no-services parity", () => {
  async function run(withServiceEnvironment: boolean, services?: []) {
    const [k8s, calls] = recordCalls(emptyClient());
    const provisioner = new KubernetesAgentProvisioner(k8s, tokens, {
      ...BASE,
      tenantPodRestrictions: true,
      ...(withServiceEnvironment
        ? {
            serviceEnvironment: {
              networking: k8s,
              credentialGenerator: { generate: () => "unused" },
            },
          }
        : {}),
    });
    if (services) {
      await provisioner.provisionWithServices(AGENT, {
        accountId: "acct-1",
        services,
      });
    } else {
      await provisioner.provision(AGENT, { accountId: "acct-1" });
    }
    const created = JSON.stringify(await k8s.getDeployment(NS, AGENT));
    await provisioner.reconcile([
      { id: AGENT, accountId: "acct-1", ...(services ? { services } : {}) },
    ]);
    const reconciled = JSON.stringify(await k8s.getDeployment(NS, AGENT));
    return { calls, created, reconciled };
  }

  it("renders byte-identical manifests with the same Kubernetes calls", async () => {
    const before = await run(false);
    for (const after of [await run(true), await run(true, [])]) {
      expect(after.created).toBe(before.created);
      expect(after.reconciled).toBe(before.reconciled);
      expect(after.calls).toEqual(before.calls);
    }
  });
});

describe("NoopAgentProvisioner.serviceReadiness", () => {
  it("reports every service missing", async () => {
    expect(
      await new NoopAgentProvisioner().serviceReadiness("a", ["db"]),
    ).toEqual([{ service: "db", state: "missing" }]);
  });
});

describe("NoopAgentProvisioner.resetService", () => {
  it("is a no-op", async () => {
    await expect(
      new NoopAgentProvisioner().resetService("a", "db"),
    ).resolves.toBeUndefined();
  });
});
