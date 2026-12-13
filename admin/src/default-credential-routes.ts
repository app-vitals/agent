/**
 * admin/src/default-credential-routes.ts
 * Default `http` credential-route templates for the platform APIs an agent's
 * skills call with curl: the task-store, the admin API and the chat service.
 * Credentials come from the agent env bundle (`agent-env:KEY`), so tokens the
 * platform mints and rotates keep working with nothing re-entered.
 *
 * Platform routes are generated, not stored (CREDENTIAL-HIDING-10.1): while a
 * platform route group is switched on for an agent (an
 * AgentCredentialRouteGroup row), AgentCredentialRouteService.list and
 * listResolved add the group's routes, built here by
 * `generatePlatformCredentialRoutes` from this one definition with the
 * agent's id and the upstream URLs the agent's pod receives. Nothing per
 * route is stored, so a change to a template reaches every agent on the next
 * read. The `api` group is the three routes below.
 *
 * `applyDefaultCredentialRoutes(service, agentId, opts)` still writes the same
 * templates as stored rows for operators who applied them by hand before the
 * switch existed; it is removed with the switch at the end of the migration.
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
 * so minting is denied. Only methods the skills use are allowed (no DELETE;
 * PUT only on the review-id path).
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

/**
 * The pod env var each default route's upstream comes from: the same value
 * the provisioning manifest injects, so child-env redirection (lib/child-env
 * BROKER_ROUTABLE_URL_VARS) matches the generated upstream.
 */
export const DEFAULT_CREDENTIAL_ROUTE_URL_ENV: Readonly<
  Record<DefaultCredentialRouteName, string>
> = {
  "task-store": "SHIPWRIGHT_TASK_STORE_URL",
  admin: "SHIPWRIGHT_API_URL",
  chat: "SHIPWRIGHT_CHAT_SERVICE_URL",
};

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
 * Task-store calls made by the shipped skills (GET/POST/PATCH on the path
 * list, plus one PUT pair). `*` is one segment. Assumption: the task-store
 * spec is not in this repo, so this is the evidenced set, not the full API;
 * extend it when a skill needs more.
 *
 * Absent on purpose:
 * - `/tokens` (minting) and `/admin/**`.
 * - system-cron fire/patch: scheduler-only.
 * - DELETE on every path: the plugin never sends one. The plan lock is taken
 *   with POST on the session lock path and released by the plan POST or by
 *   expiry (plan-session Step 0.5 has no release step).
 * - PUT everywhere except the review-id write below.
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
  // Exact method/path pairs, so each allows one method on one path: the
  // review-pass record, the posted review id (the only PUT), plan document
  // updates and task completion, plus three GET-only calls: the plan scope
  // check, the agent's own record and the health probe.
  //
  // Keeping this list complete: grep the plugin's task-store calls
  // (`$SHIPWRIGHT_TASK_STORE_URL/...` in plugins/shipwright commands, skills and
  // references) and compare each method/path against this table. Paths built
  // from a shell variable are easy to miss (`/sessions/preflight/scope` was),
  // so also search for the variable's assignments. Do not allow a wildcard
  // under `/sessions` or `/agents`; list each pair.
  rules: [
    { method: "GET", path: "/sessions/preflight/scope" },
    { method: "GET", path: "/agents" },
    { method: "GET", path: "/health" },
    { method: "POST", path: "/prs/*/review-passes" },
    { method: "PUT", path: "/prs/*/review-passes/*/github-review-id" },
    { method: "PATCH", path: "/documents/*" },
    { method: "POST", path: "/tasks/*/complete" },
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

// ─── Generated platform routes ───────────────────────────────────────────────

// biome-ignore lint/plugin: literal type kept on purpose: PlatformCredentialRouteGroup derives from it (typeof).
export const PLATFORM_CREDENTIAL_ROUTE_GROUPS = ["api", "git", "gh"] as const;
export type PlatformCredentialRouteGroup =
  (typeof PLATFORM_CREDENTIAL_ROUTE_GROUPS)[number];

/**
 * The default http routes each platform group generates, in order. The `git`
 * group generates one `git` route from the agent's repos instead
 * (`generateGitCredentialRoute`) and the `gh` group one `gh` route
 * (`generateGhCredentialRoute`), so both list none here.
 */
export const PLATFORM_CREDENTIAL_ROUTE_GROUP_ROUTES: Readonly<
  Record<PlatformCredentialRouteGroup, readonly DefaultCredentialRouteName[]>
> = {
  api: DEFAULT_CREDENTIAL_ROUTE_NAMES,
  git: [],
  gh: [],
};

// ─── Generated git route ─────────────────────────────────────────────────────

/** Name of the route the `git` group generates. */
export const GIT_CREDENTIAL_ROUTE_NAME: string = "git";

/** Upstream of the generated git route. */
export const GIT_CREDENTIAL_ROUTE_UPSTREAM: string = "https://github.com";

/**
 * Credential source of the generated git and gh routes: the token the broker
 * holds for the agent, whether it came from a GitHub App or a personal token.
 */
export const GIT_APP_CREDENTIAL_SOURCE: string = "github-app";

/** What the generated git route is built from. */
export interface PlatformGitRouteOptions {
  /** The agent's repo list (`Agent.repos`), as stored. */
  repos: readonly string[];
  /**
   * The agent's plugin marketplace sources (`owner/repo` or a GitHub URL).
   * Fetch-only: a repo here that is not in `repos` can be fetched, never
   * pushed to; a repo in `repos` keeps full access.
   */
  marketplaceSources?: readonly string[];
}

const GIT_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** `owner/repo` from `owner/repo` or a github.com URL; null when malformed. */
function parseRepoEntry(entry: string): string | null {
  let s = entry.trim();
  s = s.replace(/^https:\/\/(www\.)?github\.com\//i, "");
  s = s.replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = s.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!GIT_NAME_RE.test(owner) || !GIT_NAME_RE.test(repo)) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    return null;
  }
  return `/${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

/**
 * The git route's repo patterns (`/<owner>/<repo>`, lowercased, deduped, in
 * list order) for an agent's repo list. Malformed entries are skipped, so the
 * scope is never wider than the list.
 */
export function buildGitRepoScope(repos: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of repos) {
    const path = parseRepoEntry(entry);
    if (path !== null && !out.includes(path)) out.push(path);
  }
  return out;
}

/**
 * Fetch-only repo patterns for the marketplace sources: the same normalized
 * `/<owner>/<repo>` as the repo scope, minus any repo already in `repos`
 * (those keep full access). Malformed sources are skipped.
 */
export function buildMarketplaceReadScope(
  sources: readonly string[],
  repoScope: readonly string[],
): string[] {
  return buildGitRepoScope(sources).filter((p) => !repoScope.includes(p));
}

/**
 * The agent's `git` route, or null with no valid repo or marketplace (fail
 * closed: an empty policy would not validate, and a missing route allows
 * nothing). Marketplace-only repos get `rules` on their upload-pack path, so
 * fetch works and push is denied.
 */
export function generateGitCredentialRoute(
  opts: PlatformGitRouteOptions,
): CreateAgentCredentialRouteInput | null {
  const paths = buildGitRepoScope(opts.repos);
  const readOnly = buildMarketplaceReadScope(
    opts.marketplaceSources ?? [],
    paths,
  );
  if (paths.length === 0 && readOnly.length === 0) return null;
  if (readOnly.length > 0) {
    return {
      name: GIT_CREDENTIAL_ROUTE_NAME,
      kind: "git",
      upstream: GIT_CREDENTIAL_ROUTE_UPSTREAM,
      credentialSource: GIT_APP_CREDENTIAL_SOURCE,
      policy: {
        methods: ["GET", "POST"],
        paths,
        rules: readOnly.flatMap((p) =>
          ["GET", "POST"].map((method) => ({
            method,
            path: `${p}/git-upload-pack`,
          })),
        ),
      },
    };
  }
  return {
    name: GIT_CREDENTIAL_ROUTE_NAME,
    kind: "git",
    upstream: GIT_CREDENTIAL_ROUTE_UPSTREAM,
    credentialSource: GIT_APP_CREDENTIAL_SOURCE,
    policy: { methods: ["GET", "POST"], paths },
  };
}

// ─── Generated gh route ──────────────────────────────────────────────────────

/** Name of the route the `gh` group generates. */
export const GH_CREDENTIAL_ROUTE_NAME: string = "gh";

/** Upstream of the generated gh route: the GitHub API. */
export const GH_CREDENTIAL_ROUTE_UPSTREAM: string = "https://api.github.com";

/**
 * The agent's `gh` route. It has no request policy (whatever the token
 * permits is allowed; the repo limit is the token's), so the policy matches
 * every method and path.
 */
export function generateGhCredentialRoute(): CreateAgentCredentialRouteInput {
  return {
    name: GH_CREDENTIAL_ROUTE_NAME,
    kind: "gh",
    upstream: GH_CREDENTIAL_ROUTE_UPSTREAM,
    credentialSource: GIT_APP_CREDENTIAL_SOURCE,
    policy: { methods: ["*"], paths: ["/**"] },
  };
}

/**
 * Id of a generated route in the masked and resolved views. Generated routes
 * have no stored row, so update and delete answer 404 for these ids.
 */
export const PLATFORM_CREDENTIAL_ROUTE_ID_PREFIX: string = "platform:";

/** Upstream URLs of the platform routes; an absent or blank URL omits the route. */
export interface PlatformCredentialRouteUrls {
  /** The pod's SHIPWRIGHT_TASK_STORE_URL. */
  taskStoreUrl?: string;
  /** The pod's SHIPWRIGHT_API_URL. */
  adminUrl?: string;
  /** The pod's SHIPWRIGHT_CHAT_SERVICE_URL. */
  chatUrl?: string;
}

export interface GeneratePlatformCredentialRoutesOptions {
  agentId: string;
  /** Group names switched on for the agent; unknown names are ignored. */
  groups: readonly string[];
  urls: PlatformCredentialRouteUrls;
  /** Inputs of the `git` group; without them that group generates nothing. */
  git?: PlatformGitRouteOptions;
  /** Inputs of the `gh` group; without them that group generates nothing. */
}

function isPlatformGroup(name: string): name is PlatformCredentialRouteGroup {
  return (PLATFORM_CREDENTIAL_ROUTE_GROUPS as readonly string[]).includes(name);
}

/**
 * The platform routes of the agent's switched-on groups, from the same
 * templates as buildDefaultCredentialRoutes. Upstreams are the configured
 * URLs as-is (trimmed, not URL-normalized), so they equal the values the
 * agent's pod receives. A route with no URL is left out, and so is the admin
 * route when the agent id is not a plain path segment (its policy cannot be
 * scoped). Not validated here: the service validates before serving.
 */
export function generatePlatformCredentialRoutes(
  opts: GeneratePlatformCredentialRoutesOptions,
): CreateAgentCredentialRouteInput[] {
  const urls: Record<DefaultCredentialRouteName, string> = {
    "task-store": opts.urls.taskStoreUrl?.trim() ?? "",
    admin: opts.urls.adminUrl?.trim() ?? "",
    chat: opts.urls.chatUrl?.trim() ?? "",
  };
  const names = new Set<DefaultCredentialRouteName>();
  for (const group of opts.groups) {
    if (!isPlatformGroup(group)) continue;
    for (const name of PLATFORM_CREDENTIAL_ROUTE_GROUP_ROUTES[group]) {
      if (urls[name] === "") continue;
      if (name === "admin" && !AGENT_ID_RE.test(opts.agentId)) continue;
      names.add(name);
    }
  }
  const routes =
    names.size === 0
      ? []
      : buildDefaultCredentialRoutes({
          agentId: opts.agentId,
          taskStoreUrl: urls["task-store"],
          adminUrl: urls.admin,
          chatUrl: urls.chat,
          names: [...names],
        });
  if (opts.groups.includes("git") && opts.git) {
    const git = generateGitCredentialRoute(opts.git);
    if (git) routes.push(git);
  }
  if (opts.groups.includes("gh")) {
    routes.push(generateGhCredentialRoute());
  }
  return routes;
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
