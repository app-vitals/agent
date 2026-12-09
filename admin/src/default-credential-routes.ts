/**
 * admin/src/default-credential-routes.ts
 * Default `http` credential-route templates for the platform APIs an agent's
 * skills call with curl: the task-store, the admin API and the chat service.
 * Credentials come from the agent env bundle (`agent-env:KEY`), so tokens the
 * platform mints and rotates keep working with nothing re-entered.
 *
 * Routes are created per agent on request, never automatically (nothing at
 * boot or provisioning calls this). An operator applies a group with
 * `applyDefaultCredentialRoutes(service, agentId, opts)` from a script or the
 * admin console shell; there is deliberately no HTTP endpoint for it.
 *
 * The admin route's method/path policy is derived from TOOLS_TOKEN_POLICY
 * (tools-token-policy.ts), never copied: every allow rule becomes one broker
 * method/path pair (`policy.rules`) scoped to the agent itself (`{id}`
 * becomes the literal agent id, any other `{x}` becomes `*`, `subpaths`
 * becomes a trailing `/**`). Pairs are additive and exact, so the broker
 * allows no method on a path the table does not list it for. Deny-wins stays
 * intact: an allow is dropped (narrowed) only when an explicit deny rule for
 * the same method overlaps its path. Unlisted routes are denied (allowlist).
 *
 * The task-store and chat services live outside this repo, so their policies
 * are small explicit allowlists, built from the calls the shipped skills make
 * (task-store skill: tasks, prs, sessions, verification-checks,
 * patrol-findings, documents, cron-runs, system-crons reads; chat service
 * OpenAPI: threads and messages). Token routes (`/tokens`) are never listed,
 * so minting is denied. Only methods the skills use are allowed (no DELETE,
 * no PUT).
 */

import { ruleMatches } from "@app-vitals/agent-lib/route-policy";
import type {
  CreateAgentCredentialRouteInput,
  CredentialRoutePolicy,
  CredentialRouteRule,
} from "./agent-credential-routes.ts";
import { ConflictError } from "./errors.ts";
import {
  TOOLS_TOKEN_POLICY,
  type ToolsTokenPolicyRule,
} from "./tools-token-policy.ts";

// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const DEFAULT_CREDENTIAL_ROUTE_NAMES = [
  "task-store",
  "admin",
  "chat",
] as const;
export type DefaultCredentialRouteName =
  (typeof DEFAULT_CREDENTIAL_ROUTE_NAMES)[number];

export interface DefaultCredentialRoutesOptions {
  /** The agent the group is for (scopes the admin route to `/agents/{id}`). */
  agentId: string;
  /** Upstream of the task-store (SHIPWRIGHT_TASK_STORE_URL). */
  taskStoreUrl: string;
  /** Upstream of the admin API (SHIPWRIGHT_API_URL). */
  adminUrl: string;
  /** Upstream of the chat service (SHIPWRIGHT_CHAT_SERVICE_URL). */
  chatUrl: string;
  /** Which routes to build; every default route when omitted. */
  names?: readonly DefaultCredentialRouteName[];
}

// ─── Admin policy derived from the tools-token table ─────────────────────────

const AGENT_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/** One allow rule that the broker policy cannot carry without allowing a denied call. */
export interface NarrowedRule {
  rule: ToolsTokenPolicyRule;
  /** The explicit deny rule it collided with. */
  conflictsWith: ToolsTokenPolicyRule;
}

export interface DerivedAdminPolicy {
  policy: CredentialRoutePolicy;
  /** Allow rules left out of the policy (deny wins). */
  narrowed: NarrowedRule[];
}

function concretize(path: string, agentId: string): string {
  return path
    .split("/")
    .map((seg) =>
      seg === "{id}" ? agentId : /^\{[^}]+\}$/.test(seg) ? "{}" : seg,
    )
    .join("/");
}

/** True when some concrete path matches both templates (`{}` is one segment). */
function templatesOverlap(
  a: { path: string; subpaths?: boolean },
  b: { path: string; subpaths?: boolean },
): boolean {
  const as = a.path.split("/");
  const bs = b.path.split("/");
  const common = Math.min(as.length, bs.length);
  for (let i = 0; i < common; i++) {
    if (as[i] !== bs[i] && as[i] !== "{}" && bs[i] !== "{}") return false;
  }
  if (as.length === bs.length) return true;
  // Different depth: the shorter one must cover the longer with subpaths.
  return as.length < bs.length ? !!a.subpaths : !!b.subpaths;
}

function toBrokerPattern(rule: ToolsTokenPolicyRule, agentId: string): string {
  const base = rule.path
    .split("/")
    .map((seg) =>
      seg === "{id}" ? agentId : /^\{[^}]+\}$/.test(seg) ? "*" : seg,
    )
    .join("/");
  return rule.subpaths ? `${base}/**` : base;
}

/**
 * The admin route's broker policy for one agent, derived from
 * TOOLS_TOKEN_POLICY. Throws when the agent id is not a plain path segment.
 */
export function deriveAdminPolicy(
  agentId: string,
  table: readonly ToolsTokenPolicyRule[] = TOOLS_TOKEN_POLICY,
): DerivedAdminPolicy {
  if (!AGENT_ID_RE.test(agentId)) {
    throw new Error("agentId must be a plain path segment");
  }
  const allows = table.filter((r) => r.decision === "allow");
  const denies = table.filter((r) => r.decision === "deny");
  const narrowed: NarrowedRule[] = [];
  const rules: CredentialRouteRule[] = [];
  for (const rule of allows) {
    const method = rule.method.toUpperCase();
    const mine = {
      path: concretize(rule.path, agentId),
      subpaths: rule.subpaths,
    };
    // Pairs are exact, so only a deny on the same method can collide (deny wins).
    const conflict = denies.find(
      (d) =>
        d.method.toUpperCase() === method &&
        templatesOverlap(mine, {
          path: concretize(d.path, agentId),
          subpaths: d.subpaths,
        }),
    );
    if (conflict) {
      narrowed.push({ rule, conflictsWith: conflict });
      continue;
    }
    const path = toBrokerPattern(rule, agentId);
    if (!rules.some((r) => r.method === method && r.path === path)) {
      rules.push({ method, path });
    }
  }
  // Pairs only: the methods x paths grid stays empty so nothing is allowed
  // on a path the table does not list under that method.
  return { policy: { methods: [], paths: [], rules }, narrowed };
}

// ─── Task-store and chat allowlists ──────────────────────────────────────────

/**
 * Task-store calls made by the shipped skills (GET/POST/PATCH only). `*` is one
 * segment. Assumption: the task-store spec is not in this repo, so this is the
 * evidenced set, not the full API; extend it when a skill needs more. Absent
 * on purpose: `/tokens` (minting), `/admin/**`, system-cron fire/patch.
 */
export const TASK_STORE_POLICY: CredentialRoutePolicy = {
  methods: ["GET", "POST", "PATCH"],
  paths: [
    "/tasks",
    "/tasks/bulk",
    "/tasks/*",
    "/tasks/*/claim",
    "/tasks/*/heartbeat",
    "/tasks/*/release",
    "/tasks/*/unblock",
    "/prs",
    "/prs/claim",
    "/prs/*",
    "/prs/*/heartbeat",
    "/prs/*/release",
    "/prs/*/findings",
    "/prs/*/patch",
    "/prs/*/unblock",
    "/prs/*/complete",
    "/sessions",
    "/sessions/*",
    "/sessions/*/plan",
    "/sessions/*/lock",
    "/verification-checks",
    "/patrol-findings",
    "/patrol-findings/batch",
    "/documents",
    "/cron-runs",
    "/system-crons",
    "/system-crons/*/last-trigger",
    "/system-crons/*/triggers",
  ],
};

/**
 * Chat service: every non-token route in chat/openapi.json lives under
 * `/threads`. Token routes (`/tokens`, `/tokens/{id}`) are outside it, and
 * DELETE is not allowed.
 */
export const CHAT_POLICY: CredentialRoutePolicy = {
  methods: ["GET", "POST", "PATCH"],
  paths: ["/threads", "/threads/**"],
};

// ─── Templates ───────────────────────────────────────────────────────────────

/** The requested default routes for an agent, ready for `create`. */
export function buildDefaultCredentialRoutes(
  opts: DefaultCredentialRoutesOptions,
): CreateAgentCredentialRouteInput[] {
  const wanted = new Set<string>(opts.names ?? DEFAULT_CREDENTIAL_ROUTE_NAMES);
  const all: Record<
    DefaultCredentialRouteName,
    () => CreateAgentCredentialRouteInput
  > = {
    "task-store": () => ({
      name: "task-store",
      kind: "http",
      upstream: opts.taskStoreUrl,
      credentialSource: "agent-env:SHIPWRIGHT_TASK_STORE_TOKEN",
      policy: TASK_STORE_POLICY,
    }),
    admin: () => ({
      name: "admin",
      kind: "http",
      upstream: opts.adminUrl,
      credentialSource: "agent-env:SHIPWRIGHT_AGENT_TOOLS_API_KEY",
      policy: deriveAdminPolicy(opts.agentId).policy,
    }),
    chat: () => ({
      name: "chat",
      kind: "http",
      upstream: opts.chatUrl,
      credentialSource: "agent-env:SHIPWRIGHT_CHAT_SERVICE_TOKEN",
      policy: CHAT_POLICY,
    }),
  };
  return DEFAULT_CREDENTIAL_ROUTE_NAMES.filter((n) => wanted.has(n)).map((n) =>
    all[n](),
  );
}

// ─── Policy decisions (used by tests and operators) ──────────────────────────

/** The broker's decision for method+path under a route policy. */
export function brokerDecision(
  policy: CredentialRoutePolicy,
  method: string,
  path: string,
): "allow" | "deny" {
  // Same translation the broker applies (runtime/credential-broker-policy.ts).
  return policyAllowsLocal(policy, method, path) ? "allow" : "deny";
}

function policyAllowsLocal(
  policy: CredentialRoutePolicy,
  method: string,
  path: string,
): boolean {
  const upper = method.toUpperCase();
  const matches = (p: string, m: string): boolean => {
    if (m !== "*" && m.toUpperCase() !== upper) return false;
    const subpaths = p.endsWith("/**");
    const base = subpaths ? p.slice(0, -3) : p;
    const template = base
      .split("/")
      .map((s) => (s === "*" ? "{seg}" : s))
      .join("/");
    return ruleMatches(
      { method: upper, path: template, subpaths },
      upper,
      path,
    );
  };
  return (
    policy.paths.some((p) => policy.methods.some((m) => matches(p, m))) ||
    (policy.rules ?? []).some((r) => matches(r.path, r.method))
  );
}

// ─── Apply ───────────────────────────────────────────────────────────────────

/** The slice of AgentCredentialRouteService the apply step needs. */
export interface DefaultCredentialRouteWriter {
  create(
    agentId: string,
    input: CreateAgentCredentialRouteInput,
  ): Promise<unknown>;
}

export interface ApplyDefaultCredentialRoutesResult {
  created: string[];
  skipped: string[];
}

/**
 * Creates the requested default routes for one agent. A name the agent already
 * has (409) is skipped, never overwritten, so it is safe to re-run.
 */
export async function applyDefaultCredentialRoutes(
  service: DefaultCredentialRouteWriter,
  agentId: string,
  opts: Omit<DefaultCredentialRoutesOptions, "agentId">,
): Promise<ApplyDefaultCredentialRoutesResult> {
  const result: ApplyDefaultCredentialRoutesResult = {
    created: [],
    skipped: [],
  };
  for (const input of buildDefaultCredentialRoutes({ ...opts, agentId })) {
    try {
      await service.create(agentId, input);
      result.created.push(input.name);
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err;
      result.skipped.push(input.name);
    }
  }
  return result;
}
