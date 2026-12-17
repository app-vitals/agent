/**
 * admin/src/agents-api.services-reconcile.integration.test.ts
 * Agent services reach the provisioner on every path: the provisioner built by
 * buildProvisioner (recorded Kubernetes client, no cluster), the reconcile
 * targets, POST /agents/{id}/provision, POST /agents/reconcile and PATCH
 * /agents/{id} (services set, edited and cleared).
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { sign } from "hono/jwt";
import { buildProvisioner } from "./admin-boot-config.ts";
import type { AgentProvisioner } from "./agent-provisioner.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import type { AdminDeps } from "./agents-api.ts";
import { createAdminApp } from "./agents-api.ts";
import { NotFoundError } from "./errors.ts";
import { RecordedKubernetesClient } from "./kubernetes-client.ts";
import {
  serviceConnectionSecretName,
  serviceCredentialSecretName,
  serviceResourceName,
} from "./service-manifests.ts";
import { managedReconcileTargets } from "./startup-policy-reconcile.ts";

const NS = "ns";
const AGENT = "agent-a";
const SECRET = "test-admin-session-secret-32-bytes!";

const STORED = {
  db: { image: "docker.io/library/postgres@sha256:aaa" },
  cache: { image: "docker.io/library/redis@sha256:bbb" },
};

const tokens = {
  create: async (agentId: string) => ({ id: "t", rawToken: `raw-${agentId}` }),
} as unknown as AgentTokenService;

async function cookie(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    {
      isAdmin: true,
      userId: "u",
      email: "a@example.com",
      name: "A",
      iat: now,
      exp: now + 3600,
    },
    SECRET,
    "HS256",
  );
}

function newClient(): RecordedKubernetesClient {
  return new RecordedKubernetesClient({
    deployments: {},
    secrets: {},
    pvcs: {},
  });
}

function build(k8s: RecordedKubernetesClient): AgentProvisioner {
  return buildProvisioner(
    {
      SHIPWRIGHT_K8S_PROVISIONING: "enabled",
      SHIPWRIGHT_K8S_NAMESPACE: NS,
      SHIPWRIGHT_AGENT_IMAGE: "ghcr.io/x/agent",
      SHIPWRIGHT_AGENT_IMAGE_TAG: "1.0.0",
      SHIPWRIGHT_API_URL: "http://api",
      SHIPWRIGHT_K8S_AGENT_READ_ONLY_ROOTFS: "enabled",
    },
    tokens,
    undefined,
    [],
    k8s,
  );
}

const exists = (fn: () => Promise<unknown>) =>
  fn().then(
    () => true,
    (err) => {
      if (err instanceof NotFoundError) return false;
      throw err;
    },
  );

describe("buildProvisioner service environment", () => {
  const restore: Array<() => void> = [];
  beforeEach(() => {
    for (const m of ["log", "warn"] as const) {
      const spy = spyOn(console, m).mockImplementation(() => {});
      restore.push(() => spy.mockRestore());
    }
  });
  afterEach(() => {
    while (restore.length) restore.pop()?.();
  });

  it("creates Deployment, Service and NetworkPolicy for postgres and redis and injects connection env", async () => {
    const k8s = newClient();
    const provisioner = build(k8s);
    await provisioner.provisionWithServices?.(AGENT, {
      services: [
        {
          name: "db",
          image: STORED.db.image,
          environment: {},
          ports: [],
          volumes: [],
        },
        {
          name: "cache",
          image: STORED.cache.image,
          environment: {},
          ports: [],
          volumes: [],
        },
      ],
    });
    for (const name of ["db", "cache"]) {
      const r = serviceResourceName(AGENT, name);
      expect(await exists(() => k8s.getDeployment(NS, r))).toBe(true);
      expect(await exists(() => k8s.getService(NS, r))).toBe(true);
      expect(await exists(() => k8s.getNetworkPolicy(NS, r))).toBe(true);
    }
    const connection = await k8s.getSecret(
      NS,
      serviceConnectionSecretName(AGENT),
    );
    const data = Object.fromEntries(
      Object.entries(connection.data).map(([k, v]) => [
        k,
        Buffer.from(v, "base64").toString(),
      ]),
    );
    expect(Object.keys(data).sort()).toEqual(
      [
        "CACHE_HOST",
        "CACHE_PORT",
        "DATABASE_URL",
        "DB_HOST",
        "DB_PORT",
        "REDIS_URL",
      ].sort(),
    );
    expect(data.DB_PORT).toBe("5432");
    expect(data.CACHE_PORT).toBe("6379");
    const dbCred = Buffer.from(
      (await k8s.getSecret(NS, serviceCredentialSecretName(AGENT, "db"))).data
        .credential ?? "",
      "base64",
    ).toString();
    const cacheCred = Buffer.from(
      (await k8s.getSecret(NS, serviceCredentialSecretName(AGENT, "cache")))
        .data.credential ?? "",
      "base64",
    ).toString();
    expect(dbCred).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(cacheCred).not.toBe(dbCred);
    expect(data.DATABASE_URL).toContain(`:${dbCred}@`);
    const agentEnv =
      (await k8s.getDeployment(NS, AGENT)).spec.template.spec.containers[0]
        ?.env ?? [];
    expect(agentEnv.map((e) => e.name)).toEqual(
      expect.arrayContaining([
        "DATABASE_URL",
        "REDIS_URL",
        "DB_HOST",
        "DB_PORT",
      ]),
    );
  });

  it("makes no service calls for an agent without services", async () => {
    const k8s = newClient();
    await build(k8s).provision(AGENT, {});
    expect(
      await exists(() => k8s.getSecret(NS, serviceConnectionSecretName(AGENT))),
    ).toBe(false);
    expect(await k8s.listServices(NS)).toEqual([]);
  });
});

describe("managedReconcileTargets services", () => {
  it("carries stored services as normalized lists, null as empty, absent as absent", () => {
    const targets = managedReconcileTargets([
      {
        id: "a",
        name: "a",
        selfHosted: false,
        specialty: "coding",
        services: STORED,
      },
      {
        id: "b",
        name: "b",
        selfHosted: false,
        specialty: "coding",
        services: null,
      },
      { id: "c", name: "c", selfHosted: false, specialty: "coding" },
    ] as never);
    expect(targets[0]?.services?.map((s) => s.name)).toEqual(["db", "cache"]);
    expect(targets[0]?.services?.[0]).toMatchObject({
      image: STORED.db.image,
      ports: [],
    });
    expect(targets[1]?.services).toEqual([]);
    expect("services" in (targets[2] ?? {})).toBe(false);
  });
});

describe("services through the admin API", () => {
  let k8s: RecordedKubernetesClient;
  let stored: unknown;
  let app: ReturnType<typeof createAdminApp>;
  let session: string;
  const restore: Array<() => void> = [];

  function makeApp(provisioner: AgentProvisioner) {
    const summary = () => ({
      id: AGENT,
      name: AGENT,
      selfHosted: false,
      specialty: "coding",
      accountId: "acct-1",
      services: stored,
    });
    const detail = () => ({
      ...summary(),
      slackId: null,
      repos: [],
      reviewAuthorAllowlist: [],
      patchAuthorAllowlist: [],
      restrictSlackToMembers: false,
      createdAt: new Date("2024-01-01"),
      updatedAt: new Date("2024-01-01"),
      missingRequiredEnv: [],
    });
    return createAdminApp({
      sessionSecret: SECRET,
      provisioner,
      agentService: {
        list: async () => [summary()],
        getSummary: async () => summary(),
        getDetail: async () => detail(),
        updateSelfHosted: async () => detail(),
        exists: async () => true,
      },
      agentMemberService: { list: async () => [] },
      agentServices: {
        prepare: async (_acct: string, yaml: string) => ({
          ok: true,
          services: JSON.parse(yaml),
        }),
        save: async (_id: string, services: unknown) => {
          stored = services;
          return services;
        },
      },
    } as unknown as AdminDeps);
  }

  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${session}`,
      },
    });
  const dbExists = () =>
    exists(() => k8s.getDeployment(NS, serviceResourceName(AGENT, "db")));

  beforeEach(async () => {
    for (const m of ["log", "warn", "info"] as const) {
      const spy = spyOn(console, m).mockImplementation(() => {});
      restore.push(() => spy.mockRestore());
    }
    session = await cookie();
    k8s = newClient();
    stored = null;
    app = makeApp(build(k8s));
  });
  afterEach(() => {
    while (restore.length) restore.pop()?.();
  });

  it("POST /agents/{id}/provision creates the stored services", async () => {
    stored = STORED;
    expect((await call("POST", `/agents/${AGENT}/provision`)).status).toBe(200);
    expect(await dbExists()).toBe(true);
  });

  it("POST /agents/reconcile creates, keeps and (when cleared) deletes services", async () => {
    await call("POST", `/agents/${AGENT}/provision`);
    expect(await dbExists()).toBe(false);
    stored = STORED;
    await call("POST", "/agents/reconcile");
    expect(await dbExists()).toBe(true);
    stored = null;
    await call("POST", "/agents/reconcile");
    expect(await dbExists()).toBe(false);
  });

  it("PATCH services reconciles immediately, and null removes the pods", async () => {
    await call("POST", `/agents/${AGENT}/provision`);
    const res = await call("PATCH", `/agents/${AGENT}`, {
      services: JSON.stringify(STORED),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).warning).toBeUndefined();
    expect(await dbExists()).toBe(true);
    expect(
      await exists(() =>
        k8s.getService(NS, serviceResourceName(AGENT, "cache")),
      ),
    ).toBe(true);

    const cleared = await call("PATCH", `/agents/${AGENT}`, { services: null });
    expect(cleared.status).toBe(200);
    expect(await dbExists()).toBe(false);
  });

  it("PATCH services returns a warning when the reconcile fails", async () => {
    const failing = {
      ...build(k8s),
      canProvision: true,
      reconcile: async () => ({
        recreated: [],
        migrated: [],
        noOwner: [],
        dryRun: false,
        orphans: [],
        updated: [],
        failed: [{ agentId: AGENT, error: "boom" }],
      }),
    } as unknown as AgentProvisioner;
    app = makeApp(failing);
    const res = await call("PATCH", `/agents/${AGENT}`, {
      services: JSON.stringify(STORED),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.warning).toContain("services updated");
    expect(body.warning).toContain("boom");
    expect(stored).toEqual(STORED);
  });
});
