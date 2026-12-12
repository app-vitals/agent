/**
 * admin/src/service-manifests.ts
 *
 * Pure builders for the per-agent service environment: for each normalized
 * compose-style service, a hardened Deployment, a ClusterIP Service, an
 * ingress-only NetworkPolicy admitting just the owning agent pod, and a Secret
 * holding a generated credential. Tenant agents additionally get one
 * Egress-only NetworkPolicy allowing them to reach their own service pods,
 * and their service pods carry the tenant label so the chart's tenant
 * NetworkPolicy sandboxes their egress exactly as it does the agent pod's.
 *
 * No fs, no network, no clock: the only nondeterminism is the injected
 * `ServiceCredentialGenerator`.
 *
 * Naming: resources are named `sanitizeAgentName("<agentId>-<service>")`
 * (agent-scoped) because a plain service name such as "db" is not unique per
 * namespace across agents. The plain service name is carried on the
 * `shipwright.dev/service` label.
 */

import type { NormalizedService } from "@app-vitals/agent-lib/services-validator";
import { sanitizeAgentName, TENANT_LABEL } from "./agent-manifest.ts";
import type {
  KubernetesContainer,
  KubernetesDeployment,
  KubernetesNetworkingObject,
  KubernetesSecret,
} from "./kubernetes-client.ts";

const NAME_LABEL = "app.kubernetes.io/name";
const INSTANCE_LABEL = "app.kubernetes.io/instance";
const MANAGED_BY_LABEL = "app.kubernetes.io/managed-by";
const AGENT_ID_LABEL = "shipwright.dev/agent-id";
const SERVICE_LABEL = "shipwright.dev/service";
const AGENT_APP_NAME = "shipwright-agent";
const SERVICE_APP_NAME = "shipwright-service";

/** Env var and Secret key carrying the generated per-environment credential. */
const CREDENTIAL_KEY = "credential";
const CREDENTIAL_ENV = "SHIPWRIGHT_SERVICE_CREDENTIAL";

/** Maximum attempts to draw a credential that differs from the agent's own. */
const MAX_CREDENTIAL_ATTEMPTS = 5;

/** Non-root uid/gid service containers run as. */
const SERVICE_RUN_AS = 10001;

const TMP_VOLUME = "tmp";

export interface ServiceCredentialGenerator {
  generate(): string;
}

export interface ServiceResourceDefaults {
  cpuRequest: string;
  cpuLimit: string;
  memoryRequest: string;
  memoryLimit: string;
  ephemeralStorage: string;
}

export interface ServiceEnvironmentAgent {
  id: string;
  namespace: string;
  tenant: boolean;
}

export interface RenderServiceEnvironmentOptions {
  agent: ServiceEnvironmentAgent;
  services: readonly NormalizedService[];
  resources: ServiceResourceDefaults;
  credentialGenerator: ServiceCredentialGenerator;
  /** The agent's own credentials; a service credential must never equal one. */
  agentCredentials: readonly string[];
}

export interface RenderedServiceEnvironment {
  deployments: KubernetesDeployment[];
  services: KubernetesNetworkingObject[];
  networkPolicies: KubernetesNetworkingObject[];
  secrets: KubernetesSecret[];
}

/** Deterministic agent-scoped resource name for a service. */
export function serviceResourceName(agentId: string, service: string): string {
  return sanitizeAgentName(`${agentId}-${service}`);
}

function agentSelector(agentId: string): Record<string, string> {
  return {
    [NAME_LABEL]: AGENT_APP_NAME,
    [INSTANCE_LABEL]: sanitizeAgentName(agentId),
  };
}

function serviceLabels(
  agentId: string,
  service: string,
): Record<string, string> {
  return {
    [MANAGED_BY_LABEL]: "shipwright-admin",
    [AGENT_ID_LABEL]: agentId,
    [SERVICE_LABEL]: service,
  };
}

function servicePodSelector(
  agentId: string,
  service: string,
): Record<string, string> {
  return { [AGENT_ID_LABEL]: agentId, [SERVICE_LABEL]: service };
}

interface ParsedPort {
  port: number;
  protocol: "TCP" | "UDP";
}

/** Container port of a compose entry: "80", "8080:80", "127.0.0.1:8080:80/udp". */
function parsePort(raw: string, service: string): ParsedPort {
  const [spec = "", proto] = raw.split("/");
  const container = spec.split(":").pop() ?? "";
  const port = Number(container);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`service "${service}": unsupported port "${raw}"`);
  }
  const protocol = proto?.toLowerCase() === "udp" ? "UDP" : "TCP";
  return { port, protocol };
}

function parsePorts(svc: NormalizedService): ParsedPort[] {
  const seen = new Set<string>();
  const out: ParsedPort[] = [];
  for (const raw of svc.ports) {
    const p = parsePort(raw, svc.name);
    const key = `${p.port}/${p.protocol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/** "1h30m", "90s", "500ms" -> whole seconds (rounded up); undefined if unparsable. */
function durationSeconds(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let total = 0;
  let consumed = 0;
  for (const m of raw.matchAll(re)) {
    const n = Number(m[1]);
    const unit = m[2];
    total +=
      unit === "ms"
        ? n / 1000
        : unit === "s"
          ? n
          : unit === "m"
            ? n * 60
            : n * 3600;
    consumed += m[0].length;
  }
  if (consumed === 0 || consumed !== raw.length) return undefined;
  return Math.max(1, Math.ceil(total));
}

function buildReadinessProbe(
  svc: NormalizedService,
): Record<string, unknown> | undefined {
  const hc = svc.healthcheck;
  if (!hc || hc.disable || !hc.test || hc.test.length === 0) return undefined;
  const [kind, ...rest] = hc.test;
  let command: string[];
  if (kind === "CMD" && rest.length > 0) command = rest;
  else if (kind === "CMD-SHELL" && rest.length > 0)
    command = ["/bin/sh", "-c", rest.join(" ")];
  else return undefined;
  const period = durationSeconds(hc.interval);
  const timeout = durationSeconds(hc.timeout);
  const startPeriod = durationSeconds(hc.startPeriod);
  return {
    exec: { command },
    ...(period !== undefined ? { periodSeconds: period } : {}),
    ...(timeout !== undefined ? { timeoutSeconds: timeout } : {}),
    ...(hc.retries !== undefined ? { failureThreshold: hc.retries } : {}),
    ...(startPeriod !== undefined ? { initialDelaySeconds: startPeriod } : {}),
  };
}

function drawCredential(opts: RenderServiceEnvironmentOptions): string {
  for (let i = 0; i < MAX_CREDENTIAL_ATTEMPTS; i++) {
    const value = opts.credentialGenerator.generate();
    if (!opts.agentCredentials.includes(value)) return value;
  }
  throw new Error(
    `could not generate a service credential distinct from the agent's credentials after ${MAX_CREDENTIAL_ATTEMPTS} attempts`,
  );
}

function buildSecret(
  agent: ServiceEnvironmentAgent,
  svc: NormalizedService,
  credential: string,
): KubernetesSecret {
  return {
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: {
      name: sanitizeAgentName(`${agent.id}-${svc.name}-credentials`),
      namespace: agent.namespace,
      labels: serviceLabels(agent.id, svc.name),
    },
    data: { [CREDENTIAL_KEY]: Buffer.from(credential).toString("base64") },
  };
}

function buildDeployment(
  opts: RenderServiceEnvironmentOptions,
  svc: NormalizedService,
  secretName: string,
): KubernetesDeployment {
  const { agent, resources } = opts;
  const name = serviceResourceName(agent.id, svc.name);
  const selector = servicePodSelector(agent.id, svc.name);
  const labels = serviceLabels(agent.id, svc.name);

  // Every volume is an emptyDir; named volumes shared across mounts reuse one.
  const volumes: Array<{ name: string; emptyDir: Record<string, never> }> = [
    { name: TMP_VOLUME, emptyDir: {} },
  ];
  const mounts: Array<{ name: string; mountPath: string; readOnly?: boolean }> =
    [{ name: TMP_VOLUME, mountPath: "/tmp" }];
  svc.volumes.forEach((v, i) => {
    if (v.target === "/tmp") return;
    const volName = sanitizeAgentName(v.name ? `vol-${v.name}` : `anon-${i}`);
    if (!volumes.some((x) => x.name === volName))
      volumes.push({ name: volName, emptyDir: {} });
    mounts.push({
      name: volName,
      mountPath: v.target,
      ...(v.readOnly ? { readOnly: true } : {}),
    });
  });

  const ports = parsePorts(svc);
  const probe = buildReadinessProbe(svc);
  const command =
    svc.command === undefined
      ? undefined
      : typeof svc.command === "string"
        ? ["/bin/sh", "-c", svc.command]
        : svc.command;

  const container: KubernetesContainer = {
    name: "service",
    image: svc.image,
    ...(command ? { args: command } : {}),
    env: [
      ...Object.entries(svc.environment).map(([k, v]) => ({
        name: k,
        value: v,
      })),
      {
        name: CREDENTIAL_ENV,
        valueFrom: { secretKeyRef: { name: secretName, key: CREDENTIAL_KEY } },
      },
    ],
    ...(ports.length > 0
      ? {
          ports: ports.map((p) => ({
            containerPort: p.port,
            protocol: p.protocol,
          })),
        }
      : {}),
    resources: {
      requests: {
        cpu: resources.cpuRequest,
        memory: resources.memoryRequest,
        "ephemeral-storage": resources.ephemeralStorage,
      },
      limits: {
        cpu: resources.cpuLimit,
        memory: resources.memoryLimit,
        "ephemeral-storage": resources.ephemeralStorage,
      },
    },
    volumeMounts: mounts,
    ...(probe ? { readinessProbe: probe } : {}),
    securityContext: {
      runAsNonRoot: true,
      runAsUser: SERVICE_RUN_AS,
      runAsGroup: SERVICE_RUN_AS,
      privileged: false,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    },
  };

  return {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name, namespace: agent.namespace, labels },
    spec: {
      replicas: 1,
      selector: { matchLabels: selector },
      template: {
        metadata: {
          labels: {
            [NAME_LABEL]: SERVICE_APP_NAME,
            [INSTANCE_LABEL]: name,
            ...labels,
            // A tenant's service runs a tenant-chosen image/command, so it gets
            // the same egress sandbox as the tenant agent pod: the chart's
            // tenant NetworkPolicy selects this label and limits egress to DNS,
            // the platform peers and the public internet minus RFC1918 and
            // link-local (no metadata service). Pod template only; the
            // Deployment selector stays agent/service scoped.
            ...(agent.tenant ? { [TENANT_LABEL]: "true" } : {}),
          },
        },
        spec: {
          hostNetwork: false,
          hostPID: false,
          hostIPC: false,
          automountServiceAccountToken: false,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: SERVICE_RUN_AS,
            runAsGroup: SERVICE_RUN_AS,
            fsGroup: SERVICE_RUN_AS,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [container],
          volumes,
        },
      },
    },
  };
}

function buildService(
  agent: ServiceEnvironmentAgent,
  svc: NormalizedService,
): KubernetesNetworkingObject {
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: serviceResourceName(agent.id, svc.name),
      namespace: agent.namespace,
      labels: serviceLabels(agent.id, svc.name),
    },
    spec: {
      type: "ClusterIP",
      selector: servicePodSelector(agent.id, svc.name),
      ports: parsePorts(svc).map((p) => ({
        name: `p${p.port}${p.protocol === "UDP" ? "-udp" : ""}`,
        port: p.port,
        targetPort: p.port,
        protocol: p.protocol,
      })),
    },
  };
}

/**
 * Ingress-only: policyTypes is ["Ingress"] and there is no `egress` key. For
 * tenant agents the service pod's egress is restricted by the chart's tenant
 * NetworkPolicy via the tenant pod label (see buildDeployment); its ingress
 * rule (admin pods only) is additive with this one. The sole peer is a podSelector for the
 * owning agent's pods (no namespaceSelector, so same namespace only).
 */
function buildIngressPolicy(
  agent: ServiceEnvironmentAgent,
  svc: NormalizedService,
): KubernetesNetworkingObject {
  const ports = parsePorts(svc);
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: serviceResourceName(agent.id, svc.name),
      namespace: agent.namespace,
      labels: serviceLabels(agent.id, svc.name),
    },
    spec: {
      podSelector: { matchLabels: servicePodSelector(agent.id, svc.name) },
      policyTypes: ["Ingress"],
      ingress: [
        {
          from: [{ podSelector: { matchLabels: agentSelector(agent.id) } }],
          ...(ports.length > 0
            ? {
                ports: ports.map((p) => ({
                  protocol: p.protocol,
                  port: p.port,
                })),
              }
            : {}),
        },
      ],
    },
  };
}

/**
 * Tenant-only Egress policy selecting the agent pod and allowing egress to its
 * own service pods.
 *
 * DNS: deliberately NOT repeated here. NetworkPolicies are additive, and the
 * chart's per-tenant policy (`agent-platform.tenantNetworkPolicy` in
 * charts/agent-platform/templates/_gateway.tpl, selecting every
 * `shipwright.dev/tenant=true` pod) already allows cluster DNS, node-local DNS
 * and the platform peers. This policy only unions the service peers on top of
 * it. It relies on that chart policy being enabled (selfServe.networkPolicy).
 * Never emitted for non-tenant agents: an Egress policy selecting a non-tenant
 * agent pod would cut off all its other egress.
 */
function buildTenantEgressPolicy(
  agent: ServiceEnvironmentAgent,
  services: readonly NormalizedService[],
): KubernetesNetworkingObject {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: sanitizeAgentName(`${agent.id}-services-egress`),
      namespace: agent.namespace,
      labels: {
        [MANAGED_BY_LABEL]: "shipwright-admin",
        [AGENT_ID_LABEL]: agent.id,
        [SERVICE_LABEL]: "all",
      },
    },
    spec: {
      podSelector: {
        matchLabels: { ...agentSelector(agent.id), [TENANT_LABEL]: "true" },
      },
      policyTypes: ["Egress"],
      egress: services.map((svc) => ({
        to: [
          {
            podSelector: {
              matchLabels: servicePodSelector(agent.id, svc.name),
            },
          },
        ],
        ports: parsePorts(svc).map((p) => ({
          protocol: p.protocol,
          port: p.port,
        })),
      })),
    },
  };
}

export function renderServiceEnvironment(
  opts: RenderServiceEnvironmentOptions,
): RenderedServiceEnvironment {
  const out: RenderedServiceEnvironment = {
    deployments: [],
    services: [],
    networkPolicies: [],
    secrets: [],
  };
  for (const svc of opts.services) {
    const secret = buildSecret(opts.agent, svc, drawCredential(opts));
    out.secrets.push(secret);
    out.deployments.push(buildDeployment(opts, svc, secret.metadata.name));
    out.services.push(buildService(opts.agent, svc));
    out.networkPolicies.push(buildIngressPolicy(opts.agent, svc));
  }
  if (opts.agent.tenant && opts.services.length > 0) {
    out.networkPolicies.push(
      buildTenantEgressPolicy(opts.agent, opts.services),
    );
  }
  return out;
}
