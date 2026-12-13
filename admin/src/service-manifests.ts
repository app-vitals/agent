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

import { createHash, randomBytes } from "node:crypto";
import type { NormalizedService } from "@app-vitals/agent-lib/services-validator";
import { sanitizeAgentName, TENANT_LABEL } from "./agent-manifest.ts";
import type {
  KubernetesContainer,
  KubernetesDeployment,
  KubernetesEnvVar,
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

/** Non-root uid/gid service containers run as unless a service sets `user`. */
const SERVICE_RUN_AS = 10001;

/** The uid and gid of a service's `user` ("uid" or "uid:gid"), validated non-root. */
function runAs(svc: NormalizedService): { uid: number; gid: number } {
  if (svc.user === undefined) {
    return { uid: SERVICE_RUN_AS, gid: SERVICE_RUN_AS };
  }
  const [uid, gid = uid] = svc.user.split(":").map(Number) as [number, number?];
  return { uid, gid: gid ?? uid };
}

const TMP_VOLUME = "tmp";

/**
 * Directories a well-known image writes to at runtime. The root filesystem is
 * read-only, so each gets an emptyDir (writable by fsGroup) unless the service
 * already mounts it: postgres initialises its data directory and creates its
 * unix socket and lock file; redis writes its RDB snapshots to /data.
 */
const WRITABLE_DIRS: Record<ServiceKind, ReadonlyArray<[string, string]>> = {
  postgres: [
    ["data", "/var/lib/postgresql/data"],
    ["run", "/var/run/postgresql"],
  ],
  redis: [["data", "/data"]],
};

/** Image-specific layout of a Postgres-compatible image. */
interface PostgresProfile {
  /** Writable (name, path) emptyDirs; the first path is the data mount. */
  dirs: ReadonlyArray<[string, string]>;
  /** Default PGDATA: a subdirectory of the data mount. */
  pgdata: string;
  /** Extra env defaults (a service's own value wins). */
  env: Readonly<Record<string, string>>;
}

const DEFAULT_POSTGRES_PROFILE: PostgresProfile = {
  dirs: WRITABLE_DIRS.postgres,
  pgdata: "/var/lib/postgresql/data/pgdata",
  env: {},
};

/**
 * TimescaleDB HA (also bundles pgvector and pgvectorscale) keeps its cluster
 * under /home/postgres/pgdata/data and runs as the "postgres" user with HOME
 * /home/postgres. Under uid 10001 we mount only pgdata (not all of
 * /home/postgres, which would hide the image's own files) and point HOME at it.
 */
const TIMESCALEDB_HA_PROFILE: PostgresProfile = {
  dirs: [
    ["data", "/home/postgres/pgdata"],
    ["run", "/var/run/postgresql"],
  ],
  pgdata: "/home/postgres/pgdata/data",
  env: { HOME: "/home/postgres/pgdata" },
};

/** Repository names (last path segment) of Postgres-compatible images. */
const POSTGRES_PROFILES: Readonly<Record<string, PostgresProfile>> = {
  postgres: DEFAULT_POSTGRES_PROFILE,
  // Derived from the official image: same layout.
  timescaledb: DEFAULT_POSTGRES_PROFILE,
  pgvector: DEFAULT_POSTGRES_PROFILE,
  postgis: DEFAULT_POSTGRES_PROFILE,
  "timescaledb-ha": TIMESCALEDB_HA_PROFILE,
};

function imageName(image: string): string | undefined {
  const repository = image.split("@")[0] ?? "";
  const last = repository.split("/").pop() ?? "";
  return last.split(":")[0];
}

function postgresProfile(image: string): PostgresProfile {
  const name = imageName(image);
  return (name && POSTGRES_PROFILES[name]) || DEFAULT_POSTGRES_PROFILE;
}

export interface ServiceCredentialGenerator {
  generate(): string;
}

/**
 * Production generator: 32 random bytes (256 bits) from the OS CSPRNG,
 * base64url-encoded, so the value is safe in a URL userinfo without escaping.
 */
export class RandomServiceCredentialGenerator
  implements ServiceCredentialGenerator
{
  generate(): string {
    return randomBytes(32).toString("base64url");
  }
}

/**
 * Stored `Agent.services` (a map of name to the normalized service minus its
 * name, see prepareServicesForSave) as the ordered list the renderer takes.
 * Null, a non-object or an array is no services; entries without an image are
 * skipped; missing list fields default to empty.
 */
export function normalizeStoredServices(value: unknown): NormalizedService[] {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return [];
  const out: NormalizedService[] = [];
  for (const [name, def] of Object.entries(value)) {
    if (typeof def !== "object" || def === null) continue;
    const d = def as Partial<NormalizedService>;
    if (typeof d.image !== "string" || d.image === "") continue;
    out.push({
      ...d,
      name,
      image: d.image,
      environment: d.environment ?? {},
      ports: d.ports ?? [],
      volumes: d.volumes ?? [],
    });
  }
  return out;
}

export interface ServiceResourceDefaults {
  cpuRequest: string;
  cpuLimit: string;
  memoryRequest: string;
  memoryLimit: string;
  ephemeralStorage: string;
}

/** Resource requests/limits service containers get when none are configured. */
export const DEFAULT_SERVICE_RESOURCES: ServiceResourceDefaults = {
  cpuRequest: "100m",
  cpuLimit: "1",
  memoryRequest: "256Mi",
  memoryLimit: "1Gi",
  ephemeralStorage: "2Gi",
};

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
  /**
   * Credentials already generated for services (service name -> credential),
   * reused instead of drawing new ones so a re-render keeps a running
   * service's password. One equal to an agent credential is not reused.
   */
  existingCredentials?: Readonly<Record<string, string>>;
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

/** Name of the Secret holding a service's generated credential. */
export function serviceCredentialSecretName(
  agentId: string,
  service: string,
): string {
  return sanitizeAgentName(`${agentId}-${service}-credentials`);
}

/** Name of the per-agent Secret holding the agent's service connection env. */
export function serviceConnectionSecretName(agentId: string): string {
  return sanitizeAgentName(`${agentId}-service-env`);
}

/** Well-known service images that get a connection URL. */
export type ServiceKind = "postgres" | "redis";

const DEFAULT_PORTS: Record<ServiceKind, number> = {
  postgres: 5432,
  redis: 6379,
};

/**
 * The kind of a service image, from the last path segment of its repository
 * (tag and digest ignored): "postgres:16", "docker.io/library/postgres@sha256:…".
 * Postgres-compatible images such as "timescale/timescaledb-ha:pg17" are
 * "postgres" too.
 */
export function serviceKind(image: string): ServiceKind | undefined {
  const name = imageName(image);
  if (name === "redis") return "redis";
  return name !== undefined && Object.hasOwn(POSTGRES_PROFILES, name)
    ? "postgres"
    : undefined;
}

/** Env var prefix for a service: upper-cased, non-alphanumerics as "_". */
export function serviceEnvPrefix(service: string): string {
  const upper = service.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return /^[0-9]/.test(upper) ? `_${upper}` : upper;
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

/** Container ports: the declared ones, else the well-known image's default. */
function parsePorts(svc: NormalizedService): ParsedPort[] {
  const declared = parseDeclaredPorts(svc);
  if (declared.length > 0) return declared;
  const kind = serviceKind(svc.image);
  return kind ? [{ port: DEFAULT_PORTS[kind], protocol: "TCP" }] : [];
}

function parseDeclaredPorts(svc: NormalizedService): ParsedPort[] {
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

function drawCredential(
  opts: RenderServiceEnvironmentOptions,
  service: string,
): string {
  const existing = opts.existingCredentials?.[service];
  if (existing !== undefined && !opts.agentCredentials.includes(existing)) {
    return existing;
  }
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
      name: serviceCredentialSecretName(agent.id, svc.name),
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

  const { uid, gid } = runAs(svc);
  const kind = serviceKind(svc.image);
  const pg = kind === "postgres" ? postgresProfile(svc.image) : undefined;
  for (const [volName, path] of pg
    ? pg.dirs
    : kind
      ? WRITABLE_DIRS[kind]
      : []) {
    if (mounts.some((m) => m.mountPath === path)) continue;
    const unique = volumes.some((x) => x.name === volName)
      ? `${volName}-default`
      : volName;
    volumes.push({ name: unique, emptyDir: {} });
    mounts.push({ name: unique, mountPath: path });
  }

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
      // The official postgres image refuses to start without a password; the
      // generated credential is the one the agent's DATABASE_URL carries.
      ...(serviceKind(svc.image) === "postgres" &&
      svc.environment.POSTGRES_PASSWORD === undefined
        ? [
            {
              name: "POSTGRES_PASSWORD",
              valueFrom: {
                secretKeyRef: { name: secretName, key: CREDENTIAL_KEY },
              },
            },
          ]
        : []),
      // initdb cannot chmod the root of the emptyDir mount, so postgres
      // crash-loops unless its data directory is a subdirectory of it.
      ...(serviceKind(svc.image) === "postgres" &&
      svc.environment.PGDATA === undefined
        ? [{ name: "PGDATA", value: pg?.pgdata ?? "" }]
        : []),
      ...Object.entries(pg?.env ?? {})
        .filter(([k]) => svc.environment[k] === undefined)
        .map(([k, v]) => ({ name: k, value: v })),
      // Variables the image reads its password from (a service's own value wins).
      ...(svc.credentialEnv ?? [])
        .filter((k) => svc.environment[k] === undefined)
        .map((k) => ({
          name: k,
          valueFrom: {
            secretKeyRef: { name: secretName, key: CREDENTIAL_KEY },
          },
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
      runAsUser: uid,
      runAsGroup: gid,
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
            runAsUser: uid,
            runAsGroup: gid,
            fsGroup: gid,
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
  const ports = parsePorts(svc);
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: serviceResourceName(agent.id, svc.name),
      namespace: agent.namespace,
      labels: serviceLabels(agent.id, svc.name),
    },
    // Kubernetes rejects a ClusterIP Service with no ports, so a portless
    // service of an unknown kind is headless (DNS only, no virtual IP).
    spec: {
      type: "ClusterIP",
      ...(ports.length === 0 ? { clusterIP: "None" } : {}),
      selector: servicePodSelector(agent.id, svc.name),
      ...(ports.length > 0
        ? {
            ports: ports.map((p) => ({
              name: `p${p.port}${p.protocol === "UDP" ? "-udp" : ""}`,
              port: p.port,
              targetPort: p.port,
              protocol: p.protocol,
            })),
          }
        : {}),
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
      egress: services.map((svc) => {
        const ports = parsePorts(svc);
        return {
          to: [
            {
              podSelector: {
                matchLabels: servicePodSelector(agent.id, svc.name),
              },
            },
          ],
          ...(ports.length > 0
            ? {
                ports: ports.map((p) => ({
                  protocol: p.protocol,
                  port: p.port,
                })),
              }
            : {}),
        };
      }),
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
    const secret = buildSecret(opts.agent, svc, drawCredential(opts, svc.name));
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

// ─── Agent connection env ───────────────────────────────────────────────────

/**
 * Plain-value env entry carrying a hash of the connection Secret's content.
 * The other entries are secretKeyRefs whose text does not change when a value
 * does, so this entry is what makes a value change a Deployment change (and a
 * restart), while a service edit that changes no value leaves it alone.
 */
export const SERVICE_ENV_HASH_ENV: string = "SHIPWRIGHT_SERVICES_ENV_HASH";

export interface ServiceConnectionEnvOptions {
  agentId: string;
  namespace: string;
  services: readonly NormalizedService[];
  /** The generated credential per service name. */
  credentials: Readonly<Record<string, string>>;
  /** The per-agent Secret the env entries reference. */
  secretName: string;
}

export interface ServiceConnectionEnv {
  /** Plain values for the per-agent connection Secret, keyed by env name. */
  secretData: Record<string, string>;
  /** Agent container env: one secretKeyRef per key, then the content hash. */
  env: KubernetesEnvVar[];
}

function primaryPort(svc: NormalizedService): number | undefined {
  return parsePorts(svc)[0]?.port;
}

function postgresUrl(
  svc: NormalizedService,
  host: string,
  port: number,
  credential: string,
): string {
  const user = svc.environment.POSTGRES_USER || "postgres";
  const password = svc.environment.POSTGRES_PASSWORD ?? credential;
  const db = svc.environment.POSTGRES_DB || user;
  const enc = encodeURIComponent;
  return `postgresql://${enc(user)}:${enc(password)}@${host}:${port}/${enc(db)}`;
}

/**
 * Fill a connection url template: `{host}`, `{port}`, `{credential}` and
 * `{env.NAME[:-default]}` (from the service's environment), URL-encoded.
 */
function connectionUrl(
  svc: NormalizedService,
  template: string,
  host: string,
  port: number,
  credential: string,
): string {
  return template.replace(/\{([^{}]*)\}/g, (_, name: string) => {
    if (name === "host") return host;
    if (name === "port") return String(port);
    if (name === "credential") return encodeURIComponent(credential);
    const [key = "", fallback = ""] = name.slice("env.".length).split(":-");
    return encodeURIComponent(svc.environment[key] || fallback);
  });
}

/**
 * The agent's service connection env: `<SERVICE>_HOST` (the Service's
 * in-cluster DNS name) and `<SERVICE>_PORT` for every service, `DATABASE_URL`
 * for the first postgres service and `REDIS_URL` for the first redis one. All
 * values live in the per-agent Secret; the container env only references them.
 * A service whose prefix repeats an earlier one's is skipped. Empty for no
 * services (no Secret keys, no env, no hash).
 */
export function buildServiceConnectionEnv(
  opts: ServiceConnectionEnvOptions,
): ServiceConnectionEnv {
  const data: Record<string, string> = {};
  let databaseUrl: string | undefined;
  let redisUrl: string | undefined;
  const custom: Array<[string, string]> = [];
  for (const svc of opts.services) {
    const prefix = serviceEnvPrefix(svc.name);
    if (`${prefix}_HOST` in data) continue;
    const host = `${serviceResourceName(opts.agentId, svc.name)}.${opts.namespace}.svc`;
    const port = primaryPort(svc);
    data[`${prefix}_HOST`] = host;
    if (port !== undefined) data[`${prefix}_PORT`] = String(port);
    const kind = serviceKind(svc.image);
    if (port === undefined) continue;
    if (svc.connection) {
      custom.push([
        svc.connection.env,
        connectionUrl(
          svc,
          svc.connection.url,
          host,
          port,
          opts.credentials[svc.name] ?? "",
        ),
      ]);
    } else if (kind === "postgres" && databaseUrl === undefined) {
      databaseUrl = postgresUrl(
        svc,
        host,
        port,
        opts.credentials[svc.name] ?? "",
      );
    } else if (kind === "redis" && redisUrl === undefined) {
      redisUrl = `redis://${host}:${port}`;
    }
  }
  if (databaseUrl !== undefined) data.DATABASE_URL = databaseUrl;
  if (redisUrl !== undefined) data.REDIS_URL = redisUrl;
  // A service's own connection wins over a built-in default; the first service
  // providing a given variable keeps it.
  const claimed = new Set<string>();
  for (const [env, url] of custom) {
    if (claimed.has(env)) continue;
    // Never replace a <SERVICE>_HOST/_PORT entry; only a built-in URL default.
    if (env in data && !(env === "DATABASE_URL" || env === "REDIS_URL"))
      continue;
    claimed.add(env);
    data[env] = url;
  }

  const keys = Object.keys(data);
  if (keys.length === 0) return { secretData: {}, env: [] };
  const hash = createHash("sha256")
    .update(JSON.stringify(keys.map((k) => [k, data[k]])))
    .digest("hex")
    .slice(0, 16);
  return {
    secretData: data,
    env: [
      ...keys.map((name) => ({
        name,
        valueFrom: { secretKeyRef: { name: opts.secretName, key: name } },
      })),
      { name: SERVICE_ENV_HASH_ENV, value: hash },
    ],
  };
}
