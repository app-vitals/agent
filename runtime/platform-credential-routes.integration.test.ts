/**
 * runtime/platform-credential-routes.integration.test.ts
 * Generated platform routes (CREDENTIAL-HIDING-10.1) start from how a real
 * agent is provisioned: the admin env goes through buildProvisioner, the
 * provisioner writes the agent Deployment (in-memory Kubernetes client, real
 * AgentTokenService on the test DB), and the pod env is read back from that
 * manifest. The routes the admin generates for the agent (real
 * AgentCredentialRouteService, `api` group on, upstreams from
 * platformCredentialRouteUrls over the same env) are fed through the
 * runtime's own child-env mapping (toChildEnvRouting + buildChildEnv): every
 * platform URL var the pod received must be redirected to the broker.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  BROKER_PLACEHOLDER_TOKEN,
  BROKER_ROUTABLE_URL_VARS,
  buildChildEnv,
  setChildEnvBrokerRouting,
} from "@app-vitals/agent-lib/child-env";
import {
  buildProvisioner,
  platformCredentialRouteUrls,
} from "../admin/src/admin-boot-config.ts";
import {
  AgentCredentialRouteService,
  serializeAgentCredentialRoute,
} from "../admin/src/agent-credential-routes.ts";
import { sanitizeAgentName } from "../admin/src/agent-manifest.ts";
import {
  KubernetesAgentProvisioner,
  type KubernetesAgentProvisionerConfig,
} from "../admin/src/agent-provisioner.ts";
import { AgentTokenService } from "../admin/src/agent-tokens.ts";
import { RecordedKubernetesClient } from "../admin/src/kubernetes-client.ts";
import { createAdminPrismaClient } from "../admin/src/prisma-client.ts";
import type { ServiceIntegration } from "../admin/src/service-integration.ts";
import { defaultAccountId } from "../admin/src/test-support/fixture-account.ts";
import { makeTokenCrypto } from "../admin/src/token-crypto.ts";
import { toChildEnvRouting } from "./credential-broker-routes.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const NAMESPACE = "agents";
const PORT = 3462;
const ADMIN_ENV: Record<string, string> = {
  SHIPWRIGHT_K8S_PROVISIONING: "enabled",
  SHIPWRIGHT_K8S_NAMESPACE: NAMESPACE,
  SHIPWRIGHT_AGENT_IMAGE: "registry.example.com/agent",
  SHIPWRIGHT_AGENT_IMAGE_TAG: "1.2.3",
  // Deliberately not URL-normalized forms: the generated upstream must equal
  // the pod value as configured.
  SHIPWRIGHT_API_URL: "http://Admin.agents.svc.cluster.local:3001",
  SHIPWRIGHT_CHAT_SERVICE_URL: "http://chat.agents.svc.cluster.local:80/",
  SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN: "chat-admin-token",
};
const TASK_STORE_URL = "http://task-store.agents.svc.cluster.local:4000";

function taskStoreIntegration(): ServiceIntegration {
  return {
    name: "task-store",
    tokenEnv: "SHIPWRIGHT_TASK_STORE_TOKEN",
    urlEnv: "SHIPWRIGHT_TASK_STORE_URL",
    secretKey: "task-store-token",
    url: TASK_STORE_URL,
    mintToken: async () => ({ id: "ts-1", rawToken: "ts-minted" }),
    revokeToken: async () => {},
    listTokensForAgent: async () => [],
  };
}

describeOrSkip("generated platform routes vs the provisioned pod env", () => {
  const prisma = TEST_DB ? createAdminPrismaClient(TEST_DB) : (null as never);
  let agentId: string;

  beforeEach(async () => {
    agentId = (
      await prisma.agent.create({
        data: {
          name: "Pod Env Agent",
          accountId: await defaultAccountId(prisma),
        },
      })
    ).id;
  });

  afterEach(async () => {
    setChildEnvBrokerRouting(null);
    await prisma.agent.deleteMany({ where: { id: agentId } });
  });

  /** The pod env of the Deployment the real provisioner writes. */
  async function provisionedPodEnv(
    integrations: ServiceIntegration[],
  ): Promise<Record<string, string>> {
    const tokens = new AgentTokenService(prisma);
    const { config } = buildProvisioner(
      ADMIN_ENV,
      tokens,
      prisma,
      integrations,
    ) as unknown as { config: KubernetesAgentProvisionerConfig };
    const k8s = new RecordedKubernetesClient({
      deployments: {},
      secrets: {},
      pvcs: {},
    });
    const provisioner = new KubernetesAgentProvisioner(k8s, tokens, {
      ...config,
      // No live chat service: mint locally, same env wiring.
      chatService: {
        mintToken: async () => ({ id: "c-1", rawToken: "chat-minted" }),
        revokeToken: async () => {},
        listTokensForAgent: async () => [],
        deleteThreadsForAgent: async () => ({ deleted: 0 }),
      },
    });
    await provisioner.provision(agentId);
    const deployment = await k8s.getDeployment(
      NAMESPACE,
      sanitizeAgentName(agentId),
    );
    const env: Record<string, string> = {};
    for (const e of deployment.spec.template.spec.containers[0]?.env ?? []) {
      // Secret-backed entries carry a stand-in; only presence matters here.
      env[e.name] = e.value ?? `from-secret:${e.name}`;
    }
    return env;
  }

  async function generatedChildEnv(
    podEnv: Record<string, string>,
    integrations: ServiceIntegration[],
  ) {
    const service = new AgentCredentialRouteService(
      prisma,
      makeTokenCrypto(KEY),
      undefined,
      undefined,
      { urls: platformCredentialRouteUrls(ADMIN_ENV, integrations) },
    );
    // The masked list exactly as the runtime reads it over HTTP.
    const wire = JSON.parse(
      JSON.stringify(
        (await service.list(agentId)).map(serializeAgentCredentialRoute),
      ),
    ) as Array<{
      name: string;
      kind: string;
      upstream: string;
      credentialSource: string;
    }>;
    // gh/git are generated too (no repos here: gh only); env routing is http-only.
    expect(wire.filter((r) => r.kind !== "http").map((r) => r.name)).toEqual([
      "gh",
    ]);
    const routing = toChildEnvRouting(
      wire
        .filter((r) => r.kind === "http")
        .map((r) => ({
          name: r.name,
          upstream: r.upstream,
          credentialSource: r.credentialSource,
        })),
      PORT,
    );
    setChildEnvBrokerRouting(routing);
    return {
      wire: wire.filter((r) => r.kind === "http"),
      child: buildChildEnv({
        ...podEnv,
        // The tools key reaches the runtime's env from the runtime
        // credential record (or the env bundle fallback).
        SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-from-record",
      }),
    };
  }

  it("redirects every platform URL var the pod receives to the broker", async () => {
    const integrations = [taskStoreIntegration()];
    const podEnv = await provisionedPodEnv(integrations);
    for (const v of BROKER_ROUTABLE_URL_VARS) {
      expect(podEnv[v]).toEqual(expect.any(String));
    }
    const { wire, child } = await generatedChildEnv(podEnv, integrations);

    // Generated upstreams are the pod's values, byte for byte.
    expect(Object.fromEntries(wire.map((r) => [r.name, r.upstream]))).toEqual({
      admin: podEnv.SHIPWRIGHT_API_URL,
      chat: podEnv.SHIPWRIGHT_CHAT_SERVICE_URL,
      "task-store": podEnv.SHIPWRIGHT_TASK_STORE_URL,
    });
    const broker = `http://127.0.0.1:${PORT}`;
    expect(child.SHIPWRIGHT_TASK_STORE_URL).toBe(`${broker}/task-store`);
    expect(child.SHIPWRIGHT_API_URL).toBe(`${broker}/admin`);
    expect(child.SHIPWRIGHT_CHAT_SERVICE_URL).toBe(`${broker}/chat`);
    expect(child.SHIPWRIGHT_TASK_STORE_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(child.SHIPWRIGHT_CHAT_SERVICE_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(child.SHIPWRIGHT_AGENT_API_KEY).toBe(BROKER_PLACEHOLDER_TOKEN);
  });

  it("generates no task-store route when the pod gets no task-store URL", async () => {
    const integrations = [{ ...taskStoreIntegration(), url: undefined }];
    const podEnv = await provisionedPodEnv(integrations);
    expect(podEnv.SHIPWRIGHT_TASK_STORE_URL).toBeUndefined();
    const { wire, child } = await generatedChildEnv(podEnv, integrations);
    expect(wire.map((r) => r.name)).toEqual(["admin", "chat"]);
    expect(child.SHIPWRIGHT_API_URL).toBe(`http://127.0.0.1:${PORT}/admin`);
  });
});
