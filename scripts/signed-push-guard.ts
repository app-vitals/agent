/**
 * scripts/signed-push-guard.ts
 *
 * Checks the credential broker runs before a signed push touches the owner's
 * token (scripts/signed-push-worker.ts), and the git environment it runs git
 * with. The repo is the child's, so its config is untrusted:
 *
 * - git runs with a scrubbed env, no global or system config
 *   (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`) and command-line
 *   overrides for every command-valued key it could reach (ssh, proxy,
 *   hooks, fsmonitor, credential helpers, extra headers), plus a transport
 *   allowlist (`protocol.allow=never`, https only, and http only for the
 *   loopback broker rewrite);
 * - the repo's own config (local and worktree scope) may only hold keys on
 *   an allowlist of inert settings (remotes, branches, identity, core
 *   layout flags); anything else (filters, includes, url rewrites, ssh or
 *   proxy commands) refuses the push;
 *   The repo stays writable by the child during the replay, so the check is
 *   re-run before every git call of the push (`recheck`), not only once;
 * - the validated remote URL is pinned on the command line
 *   (`remote.<name>.url` / `.pushurl` reset then set, `.proxy` empty), so a
 *   URL the child swaps into the repo config mid-replay is never fetched;
 *   `recheck` also confirms git resolves the remote to the pinned URL only;
 * - the remote must be an `https://github.com/<owner>/<repo>` URL, its owner
 *   must match the requested owner, and `<owner>/<repo>` must be allowed for
 *   push (`POST git-receive-pack`) by one of the agent's GitHub App git
 *   routes. The push's own `git fetch` goes through that route.
 */

import { gitRequestAllowed } from "../runtime/credential-broker-git.ts";
import type { CredentialRoutePolicy } from "../runtime/credential-broker-policy.ts";
import { parseArgs } from "./signed-push.ts";

export interface SignedPushGuardRoute {
  name: string;
  policy: CredentialRoutePolicy;
}

/** Overrides applied on every git call; command-line scope wins over repo config. */
export const HARDENED_GIT_CONFIG: readonly [string, string][] = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["core.pager", "cat"],
  ["core.editor", "true"],
  ["core.askPass", ""],
  ["core.sshCommand", "false"],
  ["core.gitProxy", ""],
  ["core.alternateRefsCommand", ""],
  ["credential.helper", ""],
  ["http.proxy", ""],
  ["http.extraHeader", ""],
  // Abort a transfer stalled below 1 KB/s for 60s instead of hanging.
  ["http.lowSpeedLimit", "1000"],
  ["http.lowSpeedTime", "60"],
  ["fetch.recurseSubmodules", "false"],
  ["submodule.recurse", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["protocol.allow", "never"],
  ["protocol.https.allow", "always"],
  // Signature verification runs a gpg/ssh program; never show or verify.
  ["log.showSignature", "false"],
  ["gpg.program", "false"],
  ["gpg.openpgp.program", "false"],
  ["gpg.x509.program", "false"],
  ["gpg.ssh.program", "false"],
  ["gpg.ssh.defaultKeyCommand", ""],
];

/** Broker env vars git may inherit (no HOME: global config stays unread). */
const ENV_ALLOWLIST = [
  "PATH",
  "LANG",
  "TZ",
  "TMPDIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface HardenedGitRewrite {
  /** The broker's loopback origin (`http://127.0.0.1:<port>`). */
  origin: string;
  /** The git route name. */
  route: string;
}

export interface HardenedGitRemote {
  /** The remote name. */
  name: string;
  /** The guard-validated URL every git call uses for it. */
  url: string;
}

export interface HardenedGitEnvOptions {
  /** The broker env to take the allowlisted vars from. */
  base: Record<string, string | undefined>;
  /**
   * Rewrites `https://github.com/` onto `<origin>/<route>/` (the broker's git
   * route). Ignored unless `origin` is a loopback http origin.
   */
  rewrite?: HardenedGitRewrite;
  /**
   * Pins the remote's fetch and push URL to the validated value (an empty
   * value first resets what the repo config lists) and clears its proxy.
   */
  remote?: HardenedGitRemote;
}

/** The env every guarded git call runs with. */
export function hardenedGitEnv(
  options: HardenedGitEnvOptions,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const v = options.base[key];
    if (v !== undefined) env[key] = v;
  }
  const config: [string, string][] = [...HARDENED_GIT_CONFIG];
  const remote = options.remote;
  if (remote) {
    const k = `remote.${remote.name}`;
    config.push(
      [`${k}.url`, ""],
      [`${k}.url`, remote.url],
      [`${k}.pushurl`, ""],
      [`${k}.pushurl`, remote.url],
      [`${k}.proxy`, ""],
    );
  }
  const rewrite = options.rewrite;
  if (rewrite && isLoopbackHttpOrigin(rewrite.origin)) {
    config.push(
      ["protocol.http.allow", "always"],
      [
        `url.${rewrite.origin}/${rewrite.route}/.insteadOf`,
        "https://github.com/",
      ],
    );
  }
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_CONFIG_COUNT: String(config.length),
  });
  config.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

function isLoopbackHttpOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

const ALLOWED_EXACT = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "core.autocrlf",
  "core.eol",
  "core.safecrlf",
  "core.checkstat",
  "core.trustctime",
  "core.quotepath",
  "core.untrackedcache",
  "core.sparsecheckout",
  "core.sparsecheckoutcone",
  // Safe to allow: every broker git call overrides it to /dev/null (HARDENED_GIT_CONFIG),
  // so no hook from the repo's path runs inside the broker.
  "core.hookspath",
  "extensions.worktreeconfig",
  "extensions.objectformat",
  "init.defaultbranch",
  "pull.rebase",
  "pull.ff",
  "push.default",
  "push.autosetupremote",
  "fetch.prune",
  "rerere.enabled",
  "commit.gpgsign",
  "tag.gpgsign",
]);

const ALLOWED_PATTERNS = [
  /^user\.[a-z]+$/,
  /^remote\..+\.(url|fetch|pushurl|tagopt|prune)$/,
  /^branch\..+\.(remote|merge|rebase|pushremote|description)$/,
  /^submodule\..+\.(url|active)$/,
  /^maintenance\.[a-z]+$/,
];

/** True when a repo-scope config key (as git lists it) is on the allowlist. */
export function isAllowedRepoConfigKey(key: string): boolean {
  if (ALLOWED_EXACT.has(key)) return true;
  return ALLOWED_PATTERNS.some((re) => re.test(key));
}

/** Keys from `git config --list --show-scope -z` output in local/worktree scope. */
export function repoScopeConfigKeys(listing: string): string[] {
  const parts = listing.split("\0");
  const keys: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i] as string;
    const entry = parts[i + 1] as string;
    if (scope !== "local" && scope !== "worktree") continue;
    const nl = entry.indexOf("\n");
    keys.push(nl < 0 ? entry : entry.slice(0, nl));
  }
  return keys;
}

const GITHUB_HTTPS =
  /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/;
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface GuardSignedPushOptions {
  argv: string[];
  cwd: string;
  /** The requested owner (lowercased), or null. */
  owner: string | null;
  /** The agent's git routes that use GitHub App tokens. */
  routes: readonly SignedPushGuardRoute[];
  /** The broker's own origin, for the fetch rewrite. */
  brokerOrigin: string;
  /** The broker env (the allowlisted vars are kept). */
  env: Record<string, string | undefined>;
}

export interface GuardedSignedPush {
  /** `owner/repo` the push targets. */
  repo: string;
  /** The env for every git call of the push. */
  gitEnv: Record<string, string>;
  /**
   * Re-checks the repo config allowlist and that the remote resolves to the
   * pinned URL only; throws the refusal when the child changed the config
   * since the guard ran. Run before every git call of the push.
   */
  recheck: () => void;
}

function runGit(cwd: string, args: string[], env: Record<string, string>) {
  const p = Bun.spawnSync(["git", ...args], { cwd, env });
  return { code: p.exitCode, text: p.stdout.toString() };
}

/** Throws when the repo's local/worktree config holds a key off the allowlist. */
export function assertRepoConfigAllowed(
  cwd: string,
  env: Record<string, string>,
): void {
  const listing = runGit(
    cwd,
    ["config", "--list", "--show-scope", "-z", "--no-includes"],
    env,
  );
  if (listing.code !== 0) {
    throw new Error("signed-push: could not read the repository's git config");
  }
  const denied = repoScopeConfigKeys(listing.text).filter(
    (k) => !isAllowedRepoConfigKey(k),
  );
  if (denied.length > 0) {
    throw new Error(
      `signed-push: refusing — the repository's git config sets ${denied
        .map((k) => `'${k}'`)
        .join(", ")}, which the credential broker does not run git with. ` +
        "Remove it (git config --unset) and push again.",
    );
  }
}

/** Throws unless git resolves `remote` to exactly `url` (fetch and push). */
export function assertRemotePinned(
  cwd: string,
  env: Record<string, string>,
  remote: string,
  url: string,
): void {
  for (const extra of [[], ["--push"]]) {
    const got = runGit(
      cwd,
      ["remote", "get-url", ...extra, "--all", remote],
      env,
    );
    const urls = got.text.split("\n").filter((l) => l !== "");
    if (got.code !== 0 || urls.length !== 1 || urls[0] !== url) {
      throw new Error(
        `signed-push: refusing — remote '${remote}' no longer resolves to ${url} only.`,
      );
    }
  }
}

/** Throws the refusal message when the push may not run with the owner's token. */
export function guardSignedPush(
  options: GuardSignedPushOptions,
): GuardedSignedPush {
  const { cwd } = options;
  const probeEnv = hardenedGitEnv({ base: options.env });

  assertRepoConfigAllowed(cwd, probeEnv);

  const remote = parseArgs(options.argv).remote ?? "origin";
  if (!REMOTE_NAME.test(remote)) {
    throw new Error(
      `signed-push: remote '${remote}' must be the name of a configured remote`,
    );
  }
  const got = runGit(cwd, ["remote", "get-url", remote], probeEnv);
  const url = got.code === 0 ? got.text.trim() : "";
  const m = url.match(GITHUB_HTTPS);
  if (!m) {
    throw new Error(
      `signed-push: remote '${remote}' is not an https://github.com URL`,
    );
  }
  const owner = m[1] as string;
  const name = m[2] as string;
  if (options.owner !== null && owner.toLowerCase() !== options.owner) {
    throw new Error(
      `signed-push: remote '${remote}' is in org '${owner}', not '${options.owner}' (SHIPWRIGHT_GH_OWNER).`,
    );
  }
  const route = options.routes.find((r) =>
    gitRequestAllowed(
      r.policy,
      "POST",
      `/${owner}/${name}/git-receive-pack`,
      "",
    ),
  );
  if (!route) {
    throw new Error(
      `signed-push: ${owner}/${name} is not allowed for push by the agent's git credential route policy.`,
    );
  }
  const pin = { name: remote, url };
  // Same pin, no rewrite: get-url expands insteadOf.
  const pinnedProbeEnv = hardenedGitEnv({ base: options.env, remote: pin });
  const recheck = () => {
    assertRepoConfigAllowed(cwd, probeEnv);
    assertRemotePinned(cwd, pinnedProbeEnv, remote, url);
  };
  recheck();
  return {
    repo: `${owner}/${name}`,
    gitEnv: hardenedGitEnv({
      base: options.env,
      remote: pin,
      rewrite: { origin: options.brokerOrigin, route: route.name },
    }),
    recheck,
  };
}
