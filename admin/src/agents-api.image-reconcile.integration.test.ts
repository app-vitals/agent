/**
 * admin/src/agents-api.image-reconcile.integration.test.ts
 * PATCH /agents/{id} { imageId } applies the assigned image to the running
 * Deployment: the real Kubernetes provisioner on the recorded client (no
 * cluster), in-memory agent and image stores.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { sign } from "hono/jwt";
import type {
  AccountImageSource,
  AssignedAccountImage,
} from "./agent-image-map.ts";
import {
  type AgentProvisioner,
  KubernetesAgentProvisioner,
} from "./agent-provisioner.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import type { AdminDeps } from "./agents-api.ts";
import { createAdminApp } from "./agents-api.ts";
import { NotFoundError } from "./errors.ts";
import { RecordedKubernetesClient } from "./kubernetes-client.ts";

const NS = "ns";
const AGENT = "agent-a";
const SECRET = "test-admin-session-secret-32-bytes!";
const DIGEST = "sha256:aaa";
const PLATFORM_IMAGE = "ghcr.io/x/agent:1.0.0";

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

const assignment: AssignedAccountImage = {
  repository: "registry.example/team/agent",
  digest: DIGEST,
  pullCredential: {
    registry: "registry.example",
    username: "puller",
    password: "made-up-credential",
  },
};

describe("PATCH /agents/{id} imageId applies the image", () => {
  let k8s: RecordedKubernetesClient;
  let provisioner: KubernetesAgentProvisioner;
  let imageId: string | null;
  let specialty: string;
  let app: ReturnType<typeof createAdminApp>;
  let session: string;
  const restore: Array<() => void> = [];

  function makeApp(p: AgentProvisioner) {
    const detail = () => ({
      id: AGENT,
      name: AGENT,
      selfHosted: false,
      specialty,
      accountId: "acct-1",
      imageId,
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
      provisioner: p,
      agentService: {
        list: async () => [detail()],
        getSummary: async () => detail(),
        getDetail: async () => detail(),
        updateSelfHosted: async (
          _id: string,
          data: { imageId?: string | null; specialty?: string },
        ) => {
          if (data.imageId !== undefined) imageId = data.imageId;
          if (data.specialty !== undefined) specialty = data.specialty;
          return detail();
        },
        exists: async () => true,
      },
      agentMemberService: { list: async () => [] },
      accountImageService: { get: async () => ({ id: "img" }) },
      agentCronJobService: { reconcileSystemCrons: async () => ({}) },
      specialtyRegistry: { tryGetType: () => ({}) },
    } as unknown as AdminDeps);
  }

  const patch = (body: unknown) =>
    app.request(`/agents/${AGENT}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Cookie: `admin_session=${session}`,
      },
    });
  const container = async () =>
    (await k8s.getDeployment(NS, AGENT)).spec.template.spec;

  beforeEach(async () => {
    for (const m of ["log", "warn", "info"] as const) {
      const spy = spyOn(console, m).mockImplementation(() => {});
      restore.push(() => spy.mockRestore());
    }
    session = await cookie();
    imageId = null;
    specialty = "coding";
    k8s = new RecordedKubernetesClient({
      deployments: {},
      secrets: {},
      pvcs: {},
    });
    const accountImages: AccountImageSource = {
      get: async () => (imageId ? assignment : null),
    };
    provisioner = new KubernetesAgentProvisioner(k8s, tokens, {
      namespace: NS,
      image: "ghcr.io/x/agent",
      imageTag: "1.0.0",
      apiUrl: "http://api",
      accountImages,
    });
    await provisioner.provision(AGENT);
    app = makeApp(provisioner);
  });
  afterEach(() => {
    while (restore.length) restore.pop()?.();
  });

  it("saving an image updates the Deployment to the digest and adds the pull Secret", async () => {
    const res = await patch({ imageId: "img" });
    expect(res.status).toBe(200);
    expect((await res.json()).warning).toBeUndefined();
    const spec = await container();
    expect(spec.containers[0]?.image).toBe(
      `registry.example/team/agent@${DIGEST}`,
    );
    expect(spec.imagePullSecrets).toEqual([{ name: `${AGENT}-pull` }]);
    await expect(k8s.getSecret(NS, `${AGENT}-pull`)).resolves.toBeDefined();
  });

  it("clearing the image restores the platform image and drops the pull Secret", async () => {
    await patch({ imageId: "img" });
    const res = await patch({ imageId: null });
    expect(res.status).toBe(200);
    const spec = await container();
    expect(spec.containers[0]?.image).toBe(PLATFORM_IMAGE);
    expect(spec.imagePullSecrets).toEqual([]);
    await expect(k8s.getSecret(NS, `${AGENT}-pull`)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("an unchanged imageId does not reconcile", async () => {
    await patch({ imageId: "img" });
    const spy = spyOn(provisioner, "reconcile");
    const res = await patch({ imageId: "img" });
    expect(res.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
  });

  it("a PATCH changing several workload fields reconciles once", async () => {
    const spy = spyOn(provisioner, "reconcile");
    const res = await patch({ imageId: "img", specialty: "other" });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("a reconcile failure is a warning and keeps the saved image", async () => {
    const failing = {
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
    const res = await patch({ imageId: "img" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.warning).toContain("image updated");
    expect(body.warning).toContain("boom");
    expect(imageId).toBe("img");
  });
});
