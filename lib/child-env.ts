/**
 * lib/child-env.ts
 * Env filter for processes the runtime spawns on the model's behalf (the
 * `claude -p` CLI and cron preChecks). The runtime's process.env holds every
 * secret the config sync copied in; the child only needs the ones skills use.
 *
 * Denylist, not allowlist: operators define arbitrary per-agent env vars that
 * skills read directly, and an allowlist would silently break them.
 */

import { RECORD_ONLY_CREDENTIAL_NAMES } from "./credential-source.ts";
import { allSecretEnvVars, type SECRET_ENV_VARS } from "./secret-env-vars.ts";

type SecretEnvVar = (typeof SECRET_ENV_VARS)[number];

/**
 * Vars only the runtime consumes: the Slack, voice and task-store admin token
 * credentials (which now live only in the runtime credential record, so a
 * value here is a leftover bundle copy stripped from a child's env), legacy
 * GitHub App keys, and the Sentry client DSN. Never passed to a child. This
 * denylist stays as the fallback for operator vars. Entries are secret-shaped (and so also in SECRET_ENV_VARS)
 * except SENTRY_DSN, a client DSN that is not secret but must not let a spawned
 * session (or any `bun test` it runs) build a real Sentry client.
 */
export const RUNTIME_ONLY_ENV_VARS: readonly string[] = [
  // Legacy GitHub App env keys: no longer read (Apps come from the config
  // bundle), kept only to strip any leftover value from a child's env.
  "GH_APP_PRIVATE_KEY",
  "GH_APP_CLIENT_SECRET",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_SIGNING_SECRET",
  "SLACK_CLIENT_SECRET",
  "SENTRY_DSN",
  "GROQ_API_KEY",
  "ELEVENLABS_API_KEY",
  // Its minting recipe is operator-only; skills no longer mint tokens.
  "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
] satisfies readonly (SecretEnvVar | "SENTRY_DSN")[];

export interface RuntimeScopedEnvVars {
  claude: readonly string[];
  codex: readonly string[];
}

/**
 * Provider credentials scoped to one runtime. A child gets only its own
 * runtime's vars: the Claude child never sees the Codex key or home, and the
 * Codex child never sees the Anthropic keys.
 */
export const RUNTIME_SCOPED_ENV_VARS: RuntimeScopedEnvVars = {
  claude: [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_TOKEN",
  ],
  codex: ["CODEX_API_KEY", "CODEX_HOME"],
};

/** Mirrors RUNTIME_ENV_KEY in runtime/dispatching-runner.ts (lib cannot import runtime). */
const RUNTIME_SELECTOR_VAR = "SHIPWRIGHT_AGENT_RUNTIME";

/**
 * Secrets that pass through to the child. Some the child uses directly (skills,
 * the claude CLI itself). The rest belong to the admin, chat or task-store
 * services: the platform never writes them onto an agent, so one present on an
 * agent was set there on purpose by an operator and is kept.
 */
export const CHILD_ALLOWED_SECRET_ENV_VARS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  // Service-side secrets, never provisioned onto an agent (operator-set only).
  "SLACK_ADMIN_TOKEN",
  "SHIPWRIGHT_ADMIN_API_KEYS",
  "SHIPWRIGHT_ENCRYPTION_KEY",
  "SHIPWRIGHT_SESSION_SECRET",
  "SHIPWRIGHT_ADMIN_VAPID_PRIVATE_KEY",
  "SHIPWRIGHT_ADMIN_PUSH_WEBHOOK_TOKEN",
  "SHIPWRIGHT_CHAT_PUSH_WEBHOOK_TOKEN",
  "SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN",
  "GOOGLE_CLIENT_SECRET",
] satisfies readonly SecretEnvVar[];

/**
 * Credentials a broker route serves. Not passed through: a routed child gets
 * the placeholder (applyBrokerRouting, applyGhRouting, setChildEnvPatHidden),
 * so `-z $TOKEN` checks pass without the real value. A credential whose route
 * is not enabled keeps today's direct access.
 */
export const BROKER_PLACEHOLDER_ENV_VARS: readonly string[] = [
  "GH_TOKEN",
  "SHIPWRIGHT_AGENT_API_KEY",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_CHAT_SERVICE_TOKEN",
] satisfies readonly SecretEnvVar[];

/**
 * Secrets the child receives under a different name. The tools-kind token is
 * handed to the child as SHIPWRIGHT_AGENT_API_KEY (the name skills read), and
 * the tools variable itself is not passed on. The runtime keeps the pod's own
 * SHIPWRIGHT_AGENT_API_KEY for its admin calls. The runtime's env carries the
 * runtime credential record value of the tools token when there is one, else
 * the env bundle value (runtime/runtime-credentials.ts), so the mapping reads
 * the record first.
 */
export const MAPPED_ENV_VARS: readonly string[] = [
  "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
] satisfies readonly SecretEnvVar[];

const TOOLS_KEY = "SHIPWRIGHT_AGENT_TOOLS_API_KEY";
const AGENT_KEY = "SHIPWRIGHT_AGENT_API_KEY";

let warnedMissingToolsKey = false;

/** Upstream URL vars a broker route can replace in the child env. */
export const BROKER_ROUTABLE_URL_VARS: readonly string[] = [
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_API_URL",
  "SHIPWRIGHT_CHAT_SERVICE_URL",
];

/** Stands in for a brokered token so `-z $TOKEN` checks still pass. */
export const BROKER_PLACEHOLDER_TOKEN: string = "broker-managed";

export interface ChildEnvBrokerRoute {
  /** Route name: the first path segment on the broker. */
  name: string;
  /** Route upstream; matched against the URL vars. */
  upstream: string;
  /** Env var named by the route's `platform:NAME` credential source. */
  tokenVar: string | null;
  /** The route's own variable to set to its broker address. */
  urlEnvVar?: string;
  /** The route's own variable to set to the placeholder token. */
  tokenEnvVar?: string;
}

/** The agent's `npm` route, as far as it configures npm. */
export interface ChildEnvNpmRoute {
  /** Route name: the first path segment on the broker. */
  name: string;
  /** The private registry. */
  upstream: string;
  /** Package scopes (`@name`) served by the private registry. */
  scopes: readonly string[];
  /** `secret:NAME` or `literal`; NAME is the variable a repo's .npmrc reads. */
  credentialSource: string;
}

export interface ChildEnvBrokerRouting {
  /** Broker base URL, e.g. `http://127.0.0.1:3462`. */
  baseUrl: string;
  routes: readonly ChildEnvBrokerRoute[];
  /** Set while the agent has a served `npm` route. */
  npm?: ChildEnvNpmRoute;
}

let brokerRouting: ChildEnvBrokerRouting | null = null;

/**
 * Set by the runtime while the credential broker is running with enabled http
 * or npm routes; null (the default) leaves every child env untouched.
 */
export function setChildEnvBrokerRouting(
  routing: ChildEnvBrokerRouting | null,
): void {
  brokerRouting = routing;
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Longest env var name a route may ask for. */
const ROUTE_ENV_VAR_MAX: number = 128;

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Name families owned by the platform or able to change what a process runs,
 * loads or connects through. Upper-case; names are compared upper-cased.
 */
const RESERVED_ROUTE_ENV_PREFIXES: readonly string[] = [
  "SHIPWRIGHT_",
  "ANTHROPIC_",
  "CLAUDE_",
  "CODEX_",
  "GH_",
  "GITHUB_",
  "GIT_",
  "LD_",
  "DYLD_",
  "NODE_",
  "BUN_",
  "NPM_CONFIG_",
  "XDG_",
  "SSL_",
];

/** Shell, interpreter, proxy and certificate vars outside those families. */
const RESERVED_ROUTE_ENV_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "PWD",
  "TMPDIR",
  "IFS",
  "ENV",
  "BASH_ENV",
  "ZDOTDIR",
  "CDPATH",
  "SHELLOPTS",
  "BASHOPTS",
  "PROMPT_COMMAND",
  "PS4",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "SSH_ASKPASS",
  "SSH_AUTH_SOCK",
  "PYTHONHOME",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5LIB",
  "PERL5OPT",
  "RUBYLIB",
  "RUBYOPT",
  "JAVA_TOOL_OPTIONS",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
];

/** Why a credential route may not set a variable name. */
export type RouteEnvVarNameProblem = "syntax" | "reserved";

/**
 * Checks a variable name a credential route asks the runtime to set: null when
 * it may be set. Every name the runtime already manages is reserved.
 */
export function routeEnvVarNameProblem(
  name: string,
): RouteEnvVarNameProblem | null {
  if (name.length > ROUTE_ENV_VAR_MAX || !ENV_VAR_NAME_RE.test(name)) {
    return "syntax";
  }
  const upper = name.toUpperCase();
  const managed = [
    ...allSecretEnvVars(),
    ...RECORD_ONLY_CREDENTIAL_NAMES,
    ...RUNTIME_ONLY_ENV_VARS,
    ...RUNTIME_SCOPED_ENV_VARS.claude,
    ...RUNTIME_SCOPED_ENV_VARS.codex,
    ...BROKER_PLACEHOLDER_ENV_VARS,
    ...MAPPED_ENV_VARS,
    ...BROKER_ROUTABLE_URL_VARS,
    ...RESERVED_ROUTE_ENV_NAMES,
  ];
  return managed.includes(upper) ||
    RESERVED_ROUTE_ENV_PREFIXES.some((p) => upper.startsWith(p))
    ? "reserved"
    : null;
}

let operatorVars: (() => ReadonlySet<string>) | null = null;

/**
 * Set by the runtime to read the names of the variables the operator set for
 * the agent (those the config bundle supplies). Read on every spawn, so it
 * follows config syncs. With it set, a route's own variables replace a value
 * the env only inherited (from the container image or cluster). Null (the
 * default) treats any value already there as the operator's.
 */
export function setChildEnvOperatorVars(
  source: (() => ReadonlySet<string>) | null,
): void {
  operatorVars = source;
}

/**
 * Sets each route's own variables: the URL to the route's broker address, the
 * token to the placeholder. A variable the operator set for the agent wins
 * (setChildEnvOperatorVars), and while the operator's URL is kept no
 * placeholder is added, so it is never sent to that address. A name belongs to
 * the first route that asks for it; a later route asking for it sets nothing.
 * Returns the claimed names.
 */
function applyRouteEnvVars(
  child: Record<string, string | undefined>,
  routing: ChildEnvBrokerRouting,
): Set<string> {
  const base = normalizeUrl(routing.baseUrl);
  const claimed = new Set<string>();
  const handSet = handSetNames(child);
  for (const { name, urlEnvVar, tokenEnvVar } of routing.routes) {
    if (!urlEnvVar) continue;
    const names = tokenEnvVar ? [urlEnvVar, tokenEnvVar] : [urlEnvVar];
    if (
      names.some((n) => routeEnvVarNameProblem(n) !== null || claimed.has(n))
    ) {
      continue;
    }
    for (const n of names) claimed.add(n);
    if (handSet.has(urlEnvVar)) continue;
    child[urlEnvVar] = `${base}/${name}`;
    if (tokenEnvVar && !handSet.has(tokenEnvVar)) {
      child[tokenEnvVar] = BROKER_PLACEHOLDER_TOKEN;
    }
  }
  return claimed;
}

/** The names in `child` the operator set (setChildEnvOperatorVars). */
function handSetNames(child: Record<string, string | undefined>): Set<string> {
  const operator = operatorVars?.();
  return new Set(
    Object.keys(child).filter(
      (n) => child[n] !== undefined && (operator?.has(n) ?? true),
    ),
  );
}

/** One variable an `npm` route sets. */
export interface NpmRouteEnvVar {
  name: string;
  value: string;
}

/**
 * The npm config key npm reads from env var `name`, the way npm itself derives
 * it (any case of the prefix, `_` for `-`), or null when it reads none.
 */
function npmConfigKey(name: string): string | null {
  const match = /^npm_config_(.*)$/i.exec(name);
  return match?.[1]?.replace(/(?!^)_/g, "-").toLowerCase() ?? null;
}

const SECRET_SOURCE_PREFIX = "secret:";

/** The conventional npm token variable, in the reserved `NODE_` family. */
const NPM_AUTH_TOKEN_VAR = "NODE_AUTH_TOKEN";

/** An enabled route, as far as choosing the npm one needs. */
export interface ChildEnvNpmRouteCandidate {
  name: string;
  kind: string;
  upstream?: string;
  scopes?: readonly string[];
  credentialSource: string;
}

/**
 * The first of the enabled `routes` that is an `npm` route the broker serves (a
 * literal or secret source and at least one scope), or null. Admin allows one
 * enabled per agent.
 */
export function servedNpmRoute(
  routes: readonly ChildEnvNpmRouteCandidate[],
): ChildEnvNpmRoute | null {
  for (const r of routes) {
    const { name, kind, upstream = "", scopes, credentialSource } = r;
    const served =
      credentialSource === "literal" ||
      credentialSource.startsWith(SECRET_SOURCE_PREFIX);
    if (kind === "npm" && served && scopes?.length) {
      return { name, upstream, scopes, credentialSource };
    }
  }
  return null;
}

/**
 * The variables an `npm` route sets, given the names the operator supplies (an
 * operator's variable wins, in whatever spelling npm reads as the same key):
 *
 * - the default registry and each scope's registry: the broker. A scope with
 *   `_` gets none, as npm reads `_` in an env key as `-`; its packages still
 *   reach the private registry through the default one.
 * - `replace-registry-host`: the private registry's host name, so tarball URLs
 *   in a lockfile go to the default registry. npm matches it without a port.
 * - `allow-remote=all`: a tarball URL on another host (the public registry) is
 *   then fetched directly, which npm 12 refuses by default.
 * - for a `secret:NAME` source, NAME as the placeholder, so a repo .npmrc that
 *   references it resolves. Never the value.
 *
 * With the operator's own default registry kept, the two settings that only
 * make sense with the broker as the default are left alone.
 */
export function npmRouteEnvVars(
  baseUrl: string,
  route: ChildEnvNpmRoute,
  suppliedNames: ReadonlySet<string>,
): NpmRouteEnvVar[] {
  if (!URL.canParse(route.upstream)) return [];
  const broker = `${normalizeUrl(baseUrl)}/${route.name}`;
  const held = new Set([...suppliedNames].map(npmConfigKey));
  const config: NpmRouteEnvVar[] = [
    { name: "npm_config_registry", value: broker },
    ...route.scopes
      .filter((scope) => !scope.includes("_"))
      .map((scope) => ({
        name: `npm_config_${scope}:registry`,
        value: broker,
      })),
    ...(held.has("registry")
      ? []
      : [
          {
            name: "npm_config_replace_registry_host",
            value: new URL(route.upstream).hostname,
          },
          { name: "npm_config_allow_remote", value: "all" },
        ]),
  ];
  const out = config.filter((v) => !held.has(npmConfigKey(v.name)));
  const tokenVar = route.credentialSource.startsWith(SECRET_SOURCE_PREFIX)
    ? route.credentialSource.slice(SECRET_SOURCE_PREFIX.length)
    : null;
  if (
    tokenVar !== null &&
    !suppliedNames.has(tokenVar) &&
    (tokenVar === NPM_AUTH_TOKEN_VAR ||
      routeEnvVarNameProblem(tokenVar) === null)
  ) {
    out.push({ name: tokenVar, value: BROKER_PLACEHOLDER_TOKEN });
  }
  return out;
}

/**
 * Sets the npm route's variables (npmRouteEnvVars), leaving names an http route
 * `claimed`. An inherited value of a key the route or the operator holds is
 * removed in every spelling, so npm cannot read it instead.
 */
function applyNpmRouteEnv(
  child: Record<string, string | undefined>,
  baseUrl: string,
  route: ChildEnvNpmRoute,
  claimed: ReadonlySet<string>,
): void {
  const supplied = handSetNames(child);
  const vars = npmRouteEnvVars(baseUrl, route, supplied).filter(
    (v) => !claimed.has(v.name),
  );
  const managed = new Set(
    npmRouteEnvVars(baseUrl, route, new Set()).map((v) => npmConfigKey(v.name)),
  );
  const held = new Set(
    [...supplied, ...vars.map((v) => v.name)].map(npmConfigKey),
  );
  for (const name of Object.keys(child)) {
    const key = npmConfigKey(name);
    if (key && !supplied.has(name) && managed.has(key) && held.has(key)) {
      delete child[name];
    }
  }
  for (const v of vars) child[v.name] = v.value;
}

/** Points routed URL vars at the broker and blanks their tokens in place. */
function applyBrokerRouting(
  child: Record<string, string | undefined>,
  routing: ChildEnvBrokerRouting,
): void {
  const base = normalizeUrl(routing.baseUrl);
  for (const route of routing.routes) {
    const upstream = normalizeUrl(route.upstream);
    let matched = false;
    for (const urlVar of BROKER_ROUTABLE_URL_VARS) {
      const value = child[urlVar];
      if (value && normalizeUrl(value) === upstream) {
        child[urlVar] = `${base}/${route.name}`;
        matched = true;
      }
    }
    if (!matched || !route.tokenVar) continue;
    // The tools token reaches the child as the agent key.
    const tokenVar = route.tokenVar === TOOLS_KEY ? AGENT_KEY : route.tokenVar;
    if (child[tokenVar]) child[tokenVar] = BROKER_PLACEHOLDER_TOKEN;
  }
}

/** Where the model's `gh` finds its socket config (see setChildEnvGhRouting). */
export interface ChildEnvGhRouting {
  /** A `GH_CONFIG_DIR` whose config sets `http_unix_socket` to the broker. */
  configDir: string;
}

let ghRouting: ChildEnvGhRouting | null = null;

/**
 * Set by the runtime while the agent's `gh` goes through the credential
 * broker's socket; null (the default) leaves the gh vars of every child env
 * untouched.
 */
export function setChildEnvGhRouting(routing: ChildEnvGhRouting | null): void {
  ghRouting = routing;
}

let patHidden = false;

/**
 * Set by the runtime while a PAT agent's token is held by the credential
 * broker: a child env then carries the placeholder as GH_TOKEN, whether or not
 * gh itself is routed and whether or not the runtime's env holds the PAT (it
 * does not when the PAT comes from the runtime credential record), so skills'
 * `-z $GH_TOKEN` checks still pass. False (the default) leaves GH_TOKEN
 * untouched.
 */
export function setChildEnvPatHidden(hidden: boolean): void {
  patHidden = hidden;
}

let runtimeGhPat: (() => string | undefined) | null = null;

/**
 * Set by the runtime to read the agent's PAT wherever it is held (the runtime
 * credential record first, else the env). Only the runtime's own gh calls
 * (buildRuntimeGhEnv) use it, and only while gh is not routed through the
 * broker; model sessions and cron preChecks (buildChildEnv) never read it.
 * Null (the default) leaves GH_TOKEN as the env has it.
 */
export function setRuntimeGhPat(read: (() => string | undefined) | null): void {
  runtimeGhPat = read;
}

/** Points gh at the socket config and drops every real or file-based token. */
function applyGhRouting(
  child: Record<string, string | undefined>,
  routing: ChildEnvGhRouting,
  token: string,
): void {
  child.GH_CONFIG_DIR = routing.configDir;
  child.GH_TOKEN = token;
}

/**
 * The env for a `gh` call the runtime makes itself for `owner`'s org. While
 * gh is routed the call goes through the broker socket too, because the
 * broker holds the only tokens: the placeholder is built per call and carries
 * the org (`broker-managed:<org>`), so its own process.env is not changed.
 * Otherwise the call carries the agent's PAT (setRuntimeGhPat) when there is
 * one, also when it is held outside the runtime's env.
 */
export function buildRuntimeGhEnv(
  env: Record<string, string | undefined>,
  owner: string,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  if (ghRouting) {
    applyGhRouting(
      out,
      ghRouting,
      `${BROKER_PLACEHOLDER_TOKEN}:${owner.toLowerCase()}`,
    );
  } else {
    const pat = runtimeGhPat?.();
    if (pat) out.GH_TOKEN = pat;
  }
  return out;
}

/** Test hook: re-arm the once-per-process missing-key error. */
export function resetChildEnvWarning(): void {
  warnedMissingToolsKey = false;
}

/**
 * Copy `env`, drop every runtime-only key, map the tools token onto
 * SHIPWRIGHT_AGENT_API_KEY, then layer `extra` last so a per-run override
 * still wins.
 *
 * While broker routing is set, routed upstream URLs become broker URLs and
 * their tokens a placeholder, each route's own variables are set
 * (applyRouteEnvVars) and npm is pointed at the broker for an npm route
 * (applyNpmRouteEnv); with none set the output is unchanged. While gh
 * routing is set, gh gets the socket config dir and a placeholder GH_TOKEN
 * and no token file. While a PAT is hidden (setChildEnvPatHidden) GH_TOKEN is
 * the placeholder, also when the env has none.
 *
 * Fails closed: with no tools token the child gets no SHIPWRIGHT_AGENT_API_KEY
 * at all (the runtime token never reaches the model's process) and one error is
 * logged per process.
 */
export function buildChildEnv(
  env: Record<string, string | undefined>,
  extra?: Record<string, string>,
): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = { ...env };
  for (const key of RUNTIME_ONLY_ENV_VARS) delete child[key];
  const toolsKey = child[TOOLS_KEY];
  delete child[TOOLS_KEY];
  if (toolsKey) {
    child[AGENT_KEY] = toolsKey;
  } else {
    delete child[AGENT_KEY];
    if (!warnedMissingToolsKey) {
      warnedMissingToolsKey = true;
      console.error(
        `[child-env] ${TOOLS_KEY} is not set; the child gets no ${AGENT_KEY}`,
      );
    }
  }
  // Unset or unknown selector runs Claude, matching the dispatching runner.
  const other =
    child[RUNTIME_SELECTOR_VAR]?.trim().toLowerCase() === "codex"
      ? "claude"
      : "codex";
  for (const key of RUNTIME_SCOPED_ENV_VARS[other]) delete child[key];
  if (brokerRouting) {
    applyBrokerRouting(child, brokerRouting);
    const claimed = applyRouteEnvVars(child, brokerRouting);
    const { baseUrl, npm } = brokerRouting;
    if (npm) applyNpmRouteEnv(child, baseUrl, npm, claimed);
  }
  if (patHidden) child.GH_TOKEN = BROKER_PLACEHOLDER_TOKEN;
  if (ghRouting) applyGhRouting(child, ghRouting, BROKER_PLACEHOLDER_TOKEN);
  return { ...child, ...extra };
}
