/**
 * runtime/credential-broker-routes.ts
 *
 * Where the broker's routes come from: the admin API's runtime-only
 * `GET /agents/{id}/credential-routes/resolved` (enabled routes with
 * decrypted credentials; admin/src/agent-credential-routes.ts). Runs inside
 * the broker child, which holds the runtime key.
 *
 * This phase serves `http`, `git` and `gh` routes whose credential is an
 * agent env value or a stored literal, plus `git` and `gh` routes with the
 * `github-app` source (token chosen per owner from broker memory); `http`
 * routes with `github-app` are skipped.
 *
 * Also the runtime-side opt-in probe (hasEnabledCredentialRoutes), which reads
 * the masked list and never sees a credential.
 *
 * Log lines carry a status code at most, never a URL query, key or value.
 */

import type { components } from "@app-vitals/agent-lib/admin-types";
import type { ChildEnvBrokerRouting } from "@app-vitals/agent-lib/child-env";
import { BROKER_STATUS_PATH, type BrokerRoute } from "./credential-broker.ts";
import { BROKER_RUNTIME_ENV_NAMES } from "./credential-broker-protocol.ts";

export type ResolvedCredentialRoute =
  components["schemas"]["AgentCredentialRouteResolved"];

function isServedSource(source: string): boolean {
  return source === "literal" || source.startsWith("agent-env:");
}

function isServed(r: ResolvedCredentialRoute): boolean {
  if (r.credential.source === "github-app") {
    return r.kind === "git" || r.kind === "gh";
  }
  return (
    (r.kind === "http" || r.kind === "git" || r.kind === "gh") &&
    isServedSource(r.credential.source)
  );
}

const AGENT_ENV_PREFIX = "agent-env:";

/**
 * The credential for a route: the admin-resolved value when set, else (for an
 * `agent-env:NAME` source with an allowlisted NAME) the runtime's own value.
 */
function credentialFor(
  r: ResolvedCredentialRoute,
  runtimeEnv: Readonly<Record<string, string>> | undefined,
): string | null {
  if (r.credential.value) return r.credential.value;
  const source = r.credential.source;
  if (!runtimeEnv || !source.startsWith(AGENT_ENV_PREFIX)) return null;
  const name = source.slice(AGENT_ENV_PREFIX.length);
  if (!BROKER_RUNTIME_ENV_NAMES.includes(name)) return null;
  return Object.hasOwn(runtimeEnv, name) ? runtimeEnv[name] || null : null;
}

/**
 * The resolved routes this broker serves, as BrokerRoutes. `runtimeEnv`
 * (allowlisted names only) backs `agent-env:` routes the admin resolved empty.
 */
export function toBrokerRoutes(
  routes: readonly ResolvedCredentialRoute[],
  runtimeEnv?: Readonly<Record<string, string>>,
): BrokerRoute[] {
  return routes.filter(isServed).map((r) => ({
    name: r.name,
    ...(r.kind === "git" || r.kind === "gh" ? { kind: r.kind } : {}),
    upstream: r.upstream,
    policy: {
      methods: [...r.policy.methods],
      paths: [...r.policy.paths],
      ...(r.policy.rules
        ? { rules: r.policy.rules.map((x) => ({ ...x })) }
        : {}),
    },
    credential: credentialFor(r, runtimeEnv),
    ...(r.credential.source === "github-app"
      ? { credentialSource: "github-app" as const }
      : {}),
  }));
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function isRuleArray(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.every(
      (x) =>
        typeof x === "object" &&
        x !== null &&
        typeof (x as Record<string, unknown>).method === "string" &&
        typeof (x as Record<string, unknown>).path === "string",
    )
  );
}

function isResolvedRoute(v: unknown): v is ResolvedCredentialRoute {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  const policy = r.policy as Record<string, unknown> | null | undefined;
  const cred = r.credential as Record<string, unknown> | null | undefined;
  return (
    typeof r.name === "string" &&
    typeof r.kind === "string" &&
    typeof r.upstream === "string" &&
    typeof policy === "object" &&
    policy !== null &&
    isStringArray(policy.methods) &&
    isStringArray(policy.paths) &&
    (policy.rules === undefined || isRuleArray(policy.rules)) &&
    typeof cred === "object" &&
    cred !== null &&
    typeof cred.source === "string" &&
    (cred.value === null || typeof cred.value === "string")
  );
}

function agentUrl(apiUrl: string, agentId: string, suffix: string): string {
  return `${apiUrl.replace(/\/+$/, "")}/agents/${encodeURIComponent(agentId)}/${suffix}`;
}

export interface AdminCredentialRouteRegistryOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key. Held in memory only. */
  apiKey: string;
  /** Runtime env values for allowlisted `agent-env:` names admin resolved empty. */
  runtimeEnv?: Readonly<Record<string, string>>;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

export class AdminCredentialRouteRegistry {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly runtimeEnv?: Readonly<Record<string, string>>;
  private readonly fetchFn: typeof fetch;
  private readonly log: (message: string) => void;
  private current: BrokerRoute[] = [];
  private key = JSON.stringify([]);

  constructor(options: AdminCredentialRouteRegistryOptions) {
    this.url = agentUrl(
      options.apiUrl,
      options.agentId,
      "credential-routes/resolved",
    );
    this.apiKey = options.apiKey;
    this.runtimeEnv = options.runtimeEnv;
    this.fetchFn = options.fetch ?? fetch;
    this.log = options.log ?? ((m) => console.warn(m));
  }

  /** The routes currently served. */
  routes(): readonly BrokerRoute[] {
    return this.current;
  }

  /** Every credential value currently held (for redaction). */
  secrets(): string[] {
    return this.current
      .map((r) => r.credential)
      .filter((v): v is string => v !== null);
  }

  /** Fetches the routes; true when they changed. Never throws. */
  async refresh(): Promise<boolean> {
    const next = await this.fetchRoutes();
    if (next === null) return false;
    const key = JSON.stringify(next);
    if (key === this.key) return false;
    this.current = next;
    this.key = key;
    return true;
  }

  private async fetchRoutes(): Promise<BrokerRoute[] | null> {
    let response: Response;
    try {
      response = await this.fetchFn(this.url, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        },
      });
    } catch {
      // The error text may echo request details; log nothing more.
      this.log("credential-broker: route fetch failed; keeping current routes");
      return null;
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return [];
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      this.log(
        `credential-broker: route fetch returned ${response.status}; keeping current routes`,
      );
      return null;
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      this.log(
        "credential-broker: route response is not JSON; keeping current",
      );
      return null;
    }
    const routes = (body as { routes?: unknown } | null)?.routes;
    if (!Array.isArray(routes) || !routes.every(isResolvedRoute)) {
      this.log(
        "credential-broker: route response is malformed; keeping current",
      );
      return null;
    }
    return toBrokerRoutes(routes, this.runtimeEnv);
  }
}

// ─── Opt-in probe (runtime side) ──────────────────────────────────────────────

export interface HasEnabledCredentialRoutesOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key; the masked list holds no credential. */
  apiKey: string;
  fetch?: typeof fetch;
}

/** An enabled route from the masked list (no credential). */
export interface EnabledCredentialRoute {
  name: string;
  kind: string;
  /** `agent-env:KEY`, `github-app` or `literal`, when the list reports it. */
  credentialSource?: string;
}

export interface EnabledHttpRoute {
  name: string;
  upstream: string;
  credentialSource: string;
}

interface MaskedEnabledRoute extends EnabledCredentialRoute {
  upstream: string;
  credentialSource: string;
}

/**
 * The agent's enabled routes (any kind) from the masked
 * `GET /agents/{id}/credential-routes`: empty on 404 (older admin), null on
 * any other error (network, non-2xx, non-JSON or malformed body), so callers
 * can tell a failed fetch from a successful empty list.
 */
async function fetchEnabledCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<MaskedEnabledRoute[] | null> {
  try {
    const response = await (options.fetch ?? fetch)(
      agentUrl(options.apiUrl, options.agentId, "credential-routes"),
      {
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          Accept: "application/json",
        },
      },
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return [];
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const body = (await response.json()) as { routes?: unknown } | null;
    if (!Array.isArray(body?.routes)) return null;
    const out: MaskedEnabledRoute[] = [];
    for (const r of body.routes as unknown[]) {
      const o = r as Record<string, unknown> | null;
      if (
        o &&
        typeof o === "object" &&
        o.enabled === true &&
        typeof o.name === "string" &&
        typeof o.kind === "string"
      ) {
        out.push({
          name: o.name,
          kind: o.kind,
          upstream: typeof o.upstream === "string" ? o.upstream : "",
          credentialSource:
            typeof o.credentialSource === "string" ? o.credentialSource : "",
        });
      }
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * The agent's enabled routes with their credential source, or null when the
 * answer is unknown (network error, other failure, malformed body), so a
 * caller can keep its last state.
 */
export async function probeEnabledCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<EnabledCredentialRoute[] | null> {
  const routes = await fetchEnabledCredentialRoutes(options);
  if (routes === null) return null;
  return routes.map((r) => ({
    name: r.name,
    kind: r.kind,
    credentialSource: r.credentialSource,
  }));
}

/**
 * True when the agent has an enabled `git` or `gh` route that uses the
 * `github-app` credential: its App tokens then live in broker memory, not in
 * token files.
 */
export function hasGitHubAppRoute(
  routes: readonly EnabledCredentialRoute[],
): boolean {
  return routes.some(
    (r) =>
      (r.kind === "git" || r.kind === "gh") &&
      r.credentialSource === "github-app",
  );
}

/**
 * The agent's enabled routes from the masked
 * `GET /agents/{id}/credential-routes`. Empty on any error, 404 (older admin)
 * or 503 (routes not configured).
 */
export async function listEnabledCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<EnabledCredentialRoute[]> {
  const routes = (await fetchEnabledCredentialRoutes(options)) ?? [];
  return routes.map((r) => ({ name: r.name, kind: r.kind }));
}

/**
 * The agent's enabled `http` routes: empty on 404 (older admin), null on any
 * other error, so callers can tell a failed fetch from a successful empty list.
 */
export async function fetchEnabledHttpCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<EnabledHttpRoute[] | null> {
  const routes = await fetchEnabledCredentialRoutes(options);
  if (routes === null) return null;
  return routes
    .filter((r) => r.kind === "http")
    .map((r) => ({
      name: r.name,
      upstream: r.upstream,
      credentialSource: r.credentialSource,
    }));
}

/**
 * True when the agent has at least one enabled `http`, `git` or `gh`
 * credential route; false otherwise, so the broker stays off.
 */
export async function hasEnabledCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<boolean> {
  const routes = await listEnabledCredentialRoutes(options);
  return routes.some(
    (r) => r.kind === "http" || r.kind === "git" || r.kind === "gh",
  );
}

/** Maps masked routes to child-env routing (token var from `agent-env:KEY`). */
export function toChildEnvRouting(
  routes: readonly EnabledHttpRoute[],
  port: number,
): ChildEnvBrokerRouting | null {
  if (routes.length === 0) return null;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    routes: routes.map((r) => ({
      name: r.name,
      upstream: r.upstream,
      tokenVar: r.credentialSource.startsWith("agent-env:")
        ? r.credentialSource.slice("agent-env:".length)
        : null,
    })),
  };
}

/**
 * The names of the routes the broker at `port` currently holds a credential
 * for, or null when it cannot say (network error, non-2xx, malformed body).
 */
export async function fetchCredentialedRouteNames(
  port: number,
  fetchFn: typeof fetch = fetch,
): Promise<ReadonlySet<string> | null> {
  try {
    const response = await fetchFn(
      `http://127.0.0.1:${port}${BROKER_STATUS_PATH}`,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const body = (await response.json()) as { credentialed?: unknown } | null;
    return isStringArray(body?.credentialed)
      ? new Set(body.credentialed)
      : null;
  } catch {
    return null;
  }
}

/**
 * Keeps the routes the broker can serve; each dropped route stays on direct
 * access and is logged by name (never a URL, token or value).
 * Temporary: removed once the broker is the only path.
 */
export function keepCredentialedRoutes<T extends { name: string }>(
  routes: readonly T[],
  credentialed: ReadonlySet<string>,
  warn: (message: string) => void = (m) => console.warn(m),
): T[] {
  return routes.filter((r) => {
    if (credentialed.has(r.name)) return true;
    warn(
      `[credential-broker] route "${r.name}" has no credential in the broker; leaving direct access`,
    );
    return false;
  });
}

export interface RefreshChildEnvRoutingOptions
  extends HasEnabledCredentialRoutesOptions {
  /** The broker's port, or null while it is not serving. */
  port: number | null;
  /** Names of routes the broker holds a credential for; null when unknown. */
  credentialed?: (port: number) => Promise<ReadonlySet<string> | null>;
  /** Installs the routing (setChildEnvBrokerRouting in the runtime). */
  apply: (routing: ChildEnvBrokerRouting | null) => void;
}

/**
 * Updates child-env routing from the masked route list. Clears it when the
 * broker is not serving or the list is successfully empty; keeps the previous
 * routing when the fetch fails, so a flaky sync never sends children to the
 * real upstream while the broker is up. False when the routing was kept.
 */
export async function refreshChildEnvRouting(
  options: RefreshChildEnvRoutingOptions,
): Promise<boolean> {
  if (options.port === null) {
    options.apply(null);
    return true;
  }
  const routes = await fetchEnabledHttpCredentialRoutes(options);
  if (routes === null) return false;
  const credentialed = await (
    options.credentialed ?? fetchCredentialedRouteNames
  )(options.port);
  if (credentialed === null) return false;
  options.apply(
    toChildEnvRouting(
      keepCredentialedRoutes(routes, credentialed),
      options.port,
    ),
  );
  return true;
}
