/**
 * runtime/credential-broker-routes.ts
 *
 * Where the broker's routes come from: the admin API's runtime-only
 * `GET /agents/{id}/credential-routes/resolved` (enabled routes with
 * decrypted credentials; admin/src/agent-credential-routes.ts). Runs inside
 * the broker child, which holds the runtime key.
 *
 * This phase serves `http`, `git` and `gh` routes whose credential is an
 * agent env value or a stored literal, `npm` routes with a literal, plus `git`
 * and `gh` routes with the `github-app` source (token chosen per owner from
 * broker memory); `http` routes with `github-app` are skipped.
 *
 * Also the runtime-side opt-in probe (hasEnabledCredentialRoutes), which reads
 * the masked list and never sees a credential.
 *
 * Log lines carry a status code at most, never a URL query, key or value.
 */

import type { components } from "@app-vitals/agent-lib/admin-types";
import type {
  ChildEnvBrokerRouting,
  ChildEnvNpmRoute,
} from "@app-vitals/agent-lib/child-env";
import {
  CREDENTIAL_ROUTES_NOT_CONFIGURED_MESSAGE,
  NPM_PUBLIC_REGISTRY_URL,
  credentialSourceTokenVar,
  PLATFORM_SOURCE_PREFIX,
  platformCredentialSource,
} from "@app-vitals/agent-lib/credential-source";
import type { BrokerRoute } from "./credential-broker.ts";

export type ResolvedCredentialRoute =
  components["schemas"]["AgentCredentialRouteResolved"];

/** The retired source; a not yet migrated route may still carry it. */
const LEGACY_AGENT_ENV_PREFIX = "agent-env:";

function isServedSource(source: string): boolean {
  return source === "literal" || source.startsWith(PLATFORM_SOURCE_PREFIX);
}

function isServed(r: ResolvedCredentialRoute): boolean {
  if (r.credential.source === "github-app") {
    return r.kind === "git" || r.kind === "gh";
  }
  if (r.kind === "npm") {
    // Without scopes there is nothing to tell private from public. A registry
    // token is the route's own, never a runtime-held one.
    return (
      r.credential.source === "literal" &&
      isStringArray(r.scopes) &&
      r.scopes.length > 0
    );
  }
  return (
    (r.kind === "http" || r.kind === "git" || r.kind === "gh") &&
    isServedSource(r.credential.source)
  );
}

/**
 * The credential for a route: the admin-resolved value when set, else (for a
 * `platform:NAME` source whose runtime fallback is on) the runtime's own value.
 */
function credentialFor(
  r: ResolvedCredentialRoute,
  runtimeEnv: Readonly<Record<string, string>> | undefined,
): string | null {
  if (r.credential.value) return r.credential.value;
  const source = r.credential.source;
  if (!runtimeEnv) return null;
  if (!source.startsWith(PLATFORM_SOURCE_PREFIX)) return null;
  const platform = platformCredentialSource(
    source.slice(PLATFORM_SOURCE_PREFIX.length),
  );
  if (!platform?.runtimeFallback) return null;
  const name = platform.tokenVar;
  return Object.hasOwn(runtimeEnv, name) ? runtimeEnv[name] || null : null;
}

/**
 * The resolved routes this broker serves, as BrokerRoutes. `runtimeEnv`
 * (allowlisted names only) backs `platform:` routes the admin resolved empty.
 */
export function toBrokerRoutes(
  routes: readonly ResolvedCredentialRoute[],
  runtimeEnv?: Readonly<Record<string, string>>,
): BrokerRoute[] {
  return routes.filter(isServed).map((r) => ({
    name: r.name,
    ...(r.kind === "git" || r.kind === "gh" || r.kind === "npm"
      ? { kind: r.kind }
      : {}),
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
    ...(r.kind === "npm"
      ? {
          npm: {
            scopes: [...(r.scopes ?? [])],
            publicUpstream: r.publicUpstream || NPM_PUBLIC_REGISTRY_URL,
          },
        }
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

interface AdminCredentialRouteRegistryOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key. Held in memory only. */
  apiKey: string;
  /** Runtime env values for `platform:` names admin resolved empty. */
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
  private readonly droppedLogged = new Set<string>();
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
    this.logDroppedLegacy(routes);
    return toBrokerRoutes(routes, this.runtimeEnv);
  }

  /**
   * One line per not yet migrated `agent-env:` route, once per registry, so an
   * unmigrated environment is visible. Route names only, never a key or value.
   */
  private logDroppedLegacy(routes: readonly ResolvedCredentialRoute[]): void {
    for (const r of routes) {
      if (!r.credential.source.startsWith(LEGACY_AGENT_ENV_PREFIX)) continue;
      if (this.droppedLogged.has(r.name)) continue;
      this.droppedLogged.add(r.name);
      this.log(
        `credential-broker: route "${r.name}" uses the removed agent-env credential source and is not served; recreate it as a literal or platform route`,
      );
    }
  }
}

// ─── Opt-in probe (runtime side) ──────────────────────────────────────────────

interface HasEnabledCredentialRoutesOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key; the masked list holds no credential. */
  apiKey: string;
  fetch?: typeof fetch;
}

/** An enabled route from the masked list (no credential). */
interface EnabledCredentialRoute {
  name: string;
  kind: string;
  /** `platform:NAME`, `github-app` or `literal`, when the list reports it. */
  credentialSource?: string;
}

/** The variables a route asks the runtime to set (lib/child-env). */
interface RouteEnvVars {
  urlEnvVar?: string;
  tokenEnvVar?: string;
}

interface EnabledHttpRoute extends RouteEnvVars {
  name: string;
  upstream: string;
  credentialSource: string;
}

interface MaskedEnabledRoute extends EnabledCredentialRoute, RouteEnvVars {
  upstream: string;
  credentialSource: string;
  /** npm routes only. */
  scopes?: string[];
}

/** The route's variable names, absent when unset (older admins send none). */
function routeEnvVars(r: {
  urlEnvVar?: unknown;
  tokenEnvVar?: unknown;
}): RouteEnvVars {
  return {
    ...(typeof r.urlEnvVar === "string" && r.urlEnvVar
      ? { urlEnvVar: r.urlEnvVar }
      : {}),
    ...(typeof r.tokenEnvVar === "string" && r.tokenEnvVar
      ? { tokenEnvVar: r.tokenEnvVar }
      : {}),
  };
}

/** Whether a 503 is the admin's own "routes not configured" answer. */
async function isRoutesNotConfigured(response: Response): Promise<boolean> {
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  return body?.error === CREDENTIAL_ROUTES_NOT_CONFIGURED_MESSAGE;
}

/**
 * The agent's enabled routes (any kind) from the masked
 * `GET /agents/{id}/credential-routes`: empty on 404 (older admin), null on
 * any other error (network, non-2xx, non-JSON or malformed body), so callers
 * can tell a failed fetch from a successful empty list.
 */
async function fetchEnabledCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
  notConfiguredIsEmpty = false,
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
    if (notConfiguredIsEmpty && response.status === 503) {
      return (await isRoutesNotConfigured(response)) ? [] : null;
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
          ...routeEnvVars(o),
          ...(isStringArray(o.scopes) ? { scopes: o.scopes } : {}),
        });
      }
    }
    return out;
  } catch {
    return null;
  }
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
 * The agent's enabled routes (any kind): empty on 404 (older admin) or the
 * admin's "routes not configured" 503, null on any other error (any other 503
 * included), so a caller can tell an agent known to have no route from a
 * failed lookup.
 */
export async function listEnabledCredentialRoutesOrNull(
  options: HasEnabledCredentialRoutesOptions,
): Promise<EnabledCredentialRoute[] | null> {
  const routes = await fetchEnabledCredentialRoutes(options, true);
  return routes === null
    ? null
    : routes.map((r) => ({ name: r.name, kind: r.kind }));
}

/**
 * The agent's enabled `http` routes: empty on 404 (older admin), null on any
 * other error, so callers can tell a failed fetch from a successful empty list.
 */
export async function fetchEnabledHttpCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<EnabledHttpRoute[] | null> {
  const routes = await fetchEnabledCredentialRoutes(options);
  return routes === null ? null : httpRoutes(routes);
}

function httpRoutes(routes: readonly MaskedEnabledRoute[]): EnabledHttpRoute[] {
  return routes
    .filter((r) => r.kind === "http")
    .map((r) => ({
      name: r.name,
      upstream: r.upstream,
      credentialSource: r.credentialSource,
      ...routeEnvVars(r),
    }));
}

/**
 * The npm route the broker serves (isServed): a literal or secret source and at
 * least one scope. Admin allows one enabled per agent.
 */
function childEnvNpmRoute(
  routes: readonly MaskedEnabledRoute[],
): ChildEnvNpmRoute | null {
  for (const r of routes) {
    const { name, upstream, credentialSource, scopes } = r;
    const served =
      credentialSource === "literal" || credentialSource.startsWith("secret:");
    if (r.kind === "npm" && served && scopes?.length) {
      return { name, upstream, scopes, credentialSource };
    }
  }
  return null;
}

/**
 * True when the agent has at least one enabled `http`, `git`, `gh` or `npm`
 * credential route; false otherwise, so the broker stays off.
 */
export async function hasEnabledCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<boolean> {
  const routes = await listEnabledCredentialRoutes(options);
  return routes.some(
    (r) =>
      r.kind === "http" ||
      r.kind === "git" ||
      r.kind === "gh" ||
      r.kind === "npm",
  );
}

/**
 * Maps masked routes to child-env routing (token var from `platform:NAME`).
 * Skips not yet migrated `agent-env:` routes: the broker does not serve them,
 * so redirecting a child's URL var there would break its calls.
 */
export function toChildEnvRouting(
  routes: readonly EnabledHttpRoute[],
  port: number,
): ChildEnvBrokerRouting | null {
  const served = routes.filter(
    (r) => !r.credentialSource.startsWith(LEGACY_AGENT_ENV_PREFIX),
  );
  if (served.length === 0) return null;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    routes: served.map((r) => ({
      name: r.name,
      upstream: r.upstream,
      tokenVar: credentialSourceTokenVar(r.credentialSource),
      ...routeEnvVars(r),
    })),
  };
}

interface RefreshChildEnvRoutingOptions
  extends HasEnabledCredentialRoutesOptions {
  /** The broker's port, or null while it is not serving. */
  port: number | null;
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
  const routes = await fetchEnabledCredentialRoutes(options);
  if (routes === null) return false;
  const routing = toChildEnvRouting(httpRoutes(routes), options.port);
  const npm = childEnvNpmRoute(routes);
  options.apply(
    npm
      ? {
          baseUrl: `http://127.0.0.1:${options.port}`,
          routes: routing?.routes ?? [],
          npm,
        }
      : routing,
  );
  return true;
}
