/**
 * runtime/credential-broker-routes.ts
 *
 * Where the broker's routes come from: the admin API's runtime-only
 * `GET /agents/{id}/credential-routes/resolved` (enabled routes with
 * decrypted credentials; admin/src/agent-credential-routes.ts). Runs inside
 * the broker child, which holds the runtime key.
 *
 * This phase serves `http` and `git` routes whose credential is an agent env
 * value or a stored literal; `gh` routes and `github-app` sources are skipped.
 *
 * Also the runtime-side opt-in probe (hasEnabledCredentialRoutes), which reads
 * the masked list and never sees a credential.
 *
 * Log lines carry a status code at most, never a URL query, key or value.
 */

import type { components } from "@app-vitals/agent-lib/admin-types";
import type { BrokerRoute } from "./credential-broker.ts";

export type ResolvedCredentialRoute =
  components["schemas"]["AgentCredentialRouteResolved"];

function isServedSource(source: string): boolean {
  return source === "literal" || source.startsWith("agent-env:");
}

/** The resolved routes this broker serves, as BrokerRoutes. */
export function toBrokerRoutes(
  routes: readonly ResolvedCredentialRoute[],
): BrokerRoute[] {
  return routes
    .filter(
      (r) =>
        (r.kind === "http" || r.kind === "git") &&
        isServedSource(r.credential.source),
    )
    .map((r) => ({
      name: r.name,
      ...(r.kind === "git" ? { kind: "git" as const } : {}),
      upstream: r.upstream,
      policy: { methods: [...r.policy.methods], paths: [...r.policy.paths] },
      credential: r.credential.value || null,
    }));
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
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
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

export class AdminCredentialRouteRegistry {
  private readonly url: string;
  private readonly apiKey: string;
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
    return toBrokerRoutes(routes);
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
}

/**
 * The agent's enabled routes from the masked
 * `GET /agents/{id}/credential-routes`. Empty on any error, 404 (older admin)
 * or 503 (routes not configured).
 */
export async function listEnabledCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<EnabledCredentialRoute[]> {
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
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return [];
    }
    const body = (await response.json()) as { routes?: unknown } | null;
    const routes = body?.routes;
    if (!Array.isArray(routes)) return [];
    return routes.flatMap((r) => {
      if (typeof r !== "object" || r === null) return [];
      const o = r as Record<string, unknown>;
      return o.enabled === true &&
        typeof o.name === "string" &&
        typeof o.kind === "string"
        ? [{ name: o.name, kind: o.kind }]
        : [];
    });
  } catch {
    return [];
  }
}

/**
 * True when the agent has at least one enabled `http` or `git` credential
 * route; false otherwise, so the broker stays off.
 */
export async function hasEnabledCredentialRoutes(
  options: HasEnabledCredentialRoutesOptions,
): Promise<boolean> {
  const routes = await listEnabledCredentialRoutes(options);
  return routes.some((r) => r.kind === "http" || r.kind === "git");
}
