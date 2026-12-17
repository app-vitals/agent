/**
 * admin/src/default-credential-routes.ts
 * Default `http` credential-route templates for the platform APIs an agent's
 * skills call with curl: the task-store, the admin API and the chat service.
 * Credentials come from the agent env bundle (`agent-env:KEY`), so tokens the
 * platform mints and rotates keep working with nothing re-entered.
 *
 * Rolling deploys: runtimes run per-agent images that can lag admin, and a
 * runtime built before `platform:NAME` support drops a route with that source
 * (no broker route, real token left in child env). So these templates keep
 * emitting `agent-env:KEY` until every runtime understands `platform:NAME`
 * (lib/credential-source.ts); switch them then.
 *
 * Platform routes are generated, not stored (CREDENTIAL-HIDING-10.1):
 * AgentCredentialRouteService.list and listResolved add every group's routes
 * for every agent, built here by `generatePlatformCredentialRoutes` from this
 * one definition with the agent's id and the upstream URLs the agent's pod
 * receives. Nothing per route is stored, so a change to a template reaches
 * every agent on the next read. The `api` group is the three routes below.
 *
 * The broker applies no route policy to these routes: each one allows every
 * method and path (`ALLOW_ALL_POLICY`, like the gh route). The broker hides
 * the credential and routes to the upstream; route limits live upstream: the
 * admin tools-token table (tools-token-policy.ts), the task-store token scope
 * and chat ownership.
 */

import type {
  CreateAgentCredentialRouteInput,
  CredentialRoutePolicy,
} from "./agent-credential-routes.ts";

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

const AGENT_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/** Policy of the generated api routes: every method and path. */
const ALLOW_ALL_POLICY: CredentialRoutePolicy = {
  methods: ["*"],
  paths: ["/**"],
};

// ─── Templates ───────────────────────────────────────────────────────────────

/**
 * The requested default routes for an agent, ready for `create`. Each allows
 * every method and path; the upstream enforces its own limits.
 */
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
      policy: { ...ALLOW_ALL_POLICY },
    }),
    admin: () => ({
      name: "admin",
      kind: "http",
      upstream: opts.adminUrl,
      credentialSource: "agent-env:SHIPWRIGHT_AGENT_TOOLS_API_KEY",
      policy: { ...ALLOW_ALL_POLICY },
    }),
    chat: () => ({
      name: "chat",
      kind: "http",
      upstream: opts.chatUrl,
      credentialSource: "agent-env:SHIPWRIGHT_CHAT_SERVICE_TOKEN",
      policy: { ...ALLOW_ALL_POLICY },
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
