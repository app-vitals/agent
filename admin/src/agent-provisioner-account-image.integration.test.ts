/**
 * AENV-1.4: provision, reassign, reconcile and delete an agent running an
 * account image, against the in-memory Kubernetes client double (no database).
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type {
  AccountImageSource,
  AssignedAccountImage,
} from "./agent-image-map.ts";
import { KubernetesAgentProvisioner } from "./agent-provisioner.ts";
import type { AgentTokenService } from "./agent-tokens.ts";
import { NotFoundError } from "./errors.ts";
import { RecordedKubernetesClient } from "./kubernetes-client.ts";

const NS = "ns";
const PASSWORD = "pull-credential-value";

const tokens = {
  create: async (agentId: string) => ({ id: "t", rawToken: `raw-${agentId}` }),
} as unknown as AgentTokenService;

function assignment(
  digest: string,
  withCredential = true,
): AssignedAccountImage {
  return {
    repository: "registry.example/team/agent",
    digest,
    ...(withCredential
      ? {
          pullCredential: {
            registry: "registry.example",
            username: "puller",
            password: PASSWORD,
          },
        }
      : {}),
  };
}

describe("account image provisioning", () => {
  let k8s: RecordedKubernetesClient;
  let assigned: Map<string, AssignedAccountImage>;
  let provisioner: KubernetesAgentProvisioner;
  let logged: string[];
  const restore: Array<() => void> = [];

  beforeEach(() => {
    k8s = new RecordedKubernetesClient({
      deployments: {},
      secrets: {},
      pvcs: {},
    });
    assigned = new Map();
    logged = [];
    for (const m of ["log", "warn", "error", "info"] as const) {
      const spy = spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logged.push(a.map(String).join(" "));
      });
      restore.push(() => spy.mockRestore());
    }
    const accountImages: AccountImageSource = {
      get: async (id) => assigned.get(id) ?? null,
    };
    provisioner = new KubernetesAgentProvisioner(k8s, tokens, {
      namespace: NS,
      image: "ghcr.io/x/agent",
      imageTag: "1.0.0",
      apiUrl: "http://api",
      accountImages,
    });
  });

  afterEach(() => {
    while (restore.length) restore.pop()?.();
  });

  const image = async (id: string) =>
    (await k8s.getDeployment(NS, id)).spec.template.spec.containers[0]?.image;

  it("provisions with the pull Secret, drift-corrects only the reassigned agent, and deletes the Secret", async () => {
    assigned.set("agent-a", assignment("sha256:aaa"));
    assigned.set("agent-b", assignment("sha256:bbb"));
    await provisioner.provision("agent-a");
    await provisioner.provision("agent-b");
    await provisioner.provision("agent-c");

    const secret = await k8s.getSecret(NS, "agent-a-pull");
    expect(secret.type).toBe("kubernetes.io/dockerconfigjson");
    const cfg = JSON.parse(
      Buffer.from(
        secret.data[".dockerconfigjson"] as string,
        "base64",
      ).toString(),
    );
    expect(cfg.auths["registry.example"].password).toBe(PASSWORD);
    expect(await image("agent-a")).toBe(
      "registry.example/team/agent@sha256:aaa",
    );
    expect(await image("agent-c")).toBe("ghcr.io/x/agent:1.0.0");
    await expect(k8s.getSecret(NS, "agent-c-pull")).rejects.toBeInstanceOf(
      NotFoundError,
    );

    // Steady state: reconcile changes nothing.
    const agents = [{ id: "agent-a" }, { id: "agent-b" }, { id: "agent-c" }];
    const steady = await provisioner.reconcile(agents);
    expect(steady.updated).toEqual([]);
    expect(steady.failed).toEqual([]);

    // Reassign agent-a only.
    assigned.set("agent-a", assignment("sha256:a2"));
    const dry = await provisioner.reconcile(agents, { dryRun: true });
    expect(dry.updated).toEqual(["agent-a"]);
    expect(await image("agent-a")).toBe(
      "registry.example/team/agent@sha256:aaa",
    );
    const res = await provisioner.reconcile(agents);
    expect(res.updated).toEqual(["agent-a"]);
    expect(await image("agent-a")).toBe(
      "registry.example/team/agent@sha256:a2",
    );
    expect(await image("agent-b")).toBe(
      "registry.example/team/agent@sha256:bbb",
    );
    expect(await image("agent-c")).toBe("ghcr.io/x/agent:1.0.0");

    // Unassign agent-a: back to the default, pull Secret reference and Secret gone.
    assigned.delete("agent-a");
    const back = await provisioner.reconcile(agents);
    expect(back.updated).toEqual(["agent-a"]);
    expect(await image("agent-a")).toBe("ghcr.io/x/agent:1.0.0");
    expect(
      (await k8s.getDeployment(NS, "agent-a")).spec.template.spec
        .imagePullSecrets,
    ).toEqual([]);
    await expect(k8s.getSecret(NS, "agent-a-pull")).rejects.toBeInstanceOf(
      NotFoundError,
    );

    // Delete agent-b: its pull Secret goes with it.
    await provisioner.deprovision("agent-b");
    await expect(k8s.getSecret(NS, "agent-b-pull")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(k8s.getDeployment(NS, "agent-b")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("assigning an image to a running agent adds the pull Secret on reconcile", async () => {
    await provisioner.provision("agent-a");
    assigned.set("agent-a", assignment("sha256:aaa"));
    const res = await provisioner.reconcile([{ id: "agent-a" }]);
    expect(res.updated).toEqual(["agent-a"]);
    const dep = await k8s.getDeployment(NS, "agent-a");
    expect(dep.spec.template.spec.imagePullSecrets).toEqual([
      { name: "agent-a-pull" },
    ]);
    await expect(k8s.getSecret(NS, "agent-a-pull")).resolves.toBeDefined();
  });

  it("an image from a registry without a credential gets no pull Secret", async () => {
    assigned.set("agent-a", assignment("sha256:aaa", false));
    await provisioner.provision("agent-a");
    const dep = await k8s.getDeployment(NS, "agent-a");
    expect(dep.spec.template.spec.imagePullSecrets).toBeUndefined();
    await expect(k8s.getSecret(NS, "agent-a-pull")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("one agent's failed lookup is reported without touching the others", async () => {
    assigned.set("agent-a", assignment("sha256:aaa"));
    await provisioner.provision("agent-a");
    await provisioner.provision("agent-b");
    const failing = new KubernetesAgentProvisioner(k8s, tokens, {
      namespace: NS,
      image: "ghcr.io/x/agent",
      imageTag: "1.0.0",
      apiUrl: "http://api",
      accountImages: {
        get: async (id) => {
          if (id === "agent-a") throw new Error("no resolved digest");
          return null;
        },
      },
    });
    const res = await failing.reconcile([{ id: "agent-a" }, { id: "agent-b" }]);
    expect(res.failed.map((f) => f.agentId)).toEqual(["agent-a"]);
    expect(res.updated).toEqual([]);
    expect(await image("agent-a")).toBe(
      "registry.example/team/agent@sha256:aaa",
    );
  });

  const pullAuths = async (id: string) =>
    JSON.parse(
      Buffer.from(
        (await k8s.getSecret(NS, `${id}-pull`)).data[
          ".dockerconfigjson"
        ] as string,
        "base64",
      ).toString(),
    ).auths;

  it("reassigning across registries replaces the pull Secret on reconcile", async () => {
    assigned.set("agent-a", assignment("sha256:aaa"));
    await provisioner.provision("agent-a");
    expect(Object.keys(await pullAuths("agent-a"))).toEqual([
      "registry.example",
    ]);

    assigned.set("agent-a", {
      repository: "other.example/team/agent",
      digest: "sha256:yyy",
      pullCredential: {
        registry: "other.example",
        username: "other-puller",
        password: "other-credential-value",
      },
    });
    const res = await provisioner.reconcile([{ id: "agent-a" }]);
    expect(res.failed).toEqual([]);
    expect(res.updated).toEqual(["agent-a"]);
    expect(await image("agent-a")).toBe("other.example/team/agent@sha256:yyy");
    const auths = await pullAuths("agent-a");
    expect(Object.keys(auths)).toEqual(["other.example"]);
    expect(auths["other.example"].username).toBe("other-puller");
    expect(
      (await k8s.getDeployment(NS, "agent-a")).spec.template.spec
        .imagePullSecrets,
    ).toEqual([{ name: "agent-a-pull" }]);

    // Steady state again.
    const steady = await provisioner.reconcile([{ id: "agent-a" }]);
    expect(steady.updated).toEqual([]);
  });

  it("a rotated credential on the same image refreshes the pull Secret", async () => {
    assigned.set("agent-a", assignment("sha256:aaa"));
    await provisioner.provision("agent-a");
    assigned.set("agent-a", {
      ...assignment("sha256:aaa"),
      pullCredential: {
        registry: "registry.example",
        username: "puller",
        password: "rotated-credential-value",
      },
    });
    const dry = await provisioner.reconcile([{ id: "agent-a" }], {
      dryRun: true,
    });
    expect(dry.updated).toEqual(["agent-a"]);
    expect((await pullAuths("agent-a"))["registry.example"].password).toBe(
      PASSWORD,
    );
    const res = await provisioner.reconcile([{ id: "agent-a" }]);
    expect(res.updated).toEqual(["agent-a"]);
    expect((await pullAuths("agent-a"))["registry.example"].password).toBe(
      "rotated-credential-value",
    );
    expect(logged.join("\n")).not.toContain("rotated-credential-value");
    const steady = await provisioner.reconcile([{ id: "agent-a" }]);
    expect(steady.updated).toEqual([]);
  });

  it("a cleared registry credential removes the pull Secret on reconcile", async () => {
    assigned.set("agent-a", assignment("sha256:aaa"));
    await provisioner.provision("agent-a");
    assigned.set("agent-a", assignment("sha256:aaa", false));
    const res = await provisioner.reconcile([{ id: "agent-a" }]);
    expect(res.updated).toEqual(["agent-a"]);
    await expect(k8s.getSecret(NS, "agent-a-pull")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const steady = await provisioner.reconcile([{ id: "agent-a" }]);
    expect(steady.updated).toEqual([]);
  });

  it("the pull credential appears only in the pull Secret", async () => {
    assigned.set("agent-a", assignment("sha256:aaa"));
    await provisioner.provision("agent-a");
    await provisioner.reconcile([{ id: "agent-a" }]);
    const dep = await k8s.getDeployment(NS, "agent-a");
    expect(JSON.stringify(dep)).not.toContain(PASSWORD);
    expect(JSON.stringify(dep)).not.toContain(
      Buffer.from(`puller:${PASSWORD}`).toString("base64"),
    );
    expect(logged.join("\n")).not.toContain(PASSWORD);
    const token = await k8s.getSecret(NS, "agent-a-token");
    expect(JSON.stringify(token)).not.toContain(PASSWORD);
  });
});
