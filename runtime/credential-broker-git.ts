/**
 * runtime/credential-broker-git.ts
 *
 * The `git` route kind of the credential broker: a smart-HTTP forwarder to
 * the route's upstream (github.com). Only three endpoints are served:
 *
 *   GET  /<owner>/<repo>[.git]/info/refs?service=git-upload-pack|git-receive-pack
 *   POST /<owner>/<repo>[.git]/git-upload-pack
 *   POST /<owner>/<repo>[.git]/git-receive-pack
 *
 * Policy is repo scope and nothing else: the route's `policy.paths` are repo
 * patterns (`/<owner>/<repo>`, `/<owner>/*`, `/<owner>/**`, matched
 * case-insensitively without the `.git` suffix) and `policy.methods` the
 * allowed HTTP methods. Empty paths allow nothing (fail closed). A repo that
 * is fetch-only carries a rule on `/<owner>/<repo>/git-upload-pack`, which
 * upload-pack requests (and only those) are also matched against. Refs are not
 * inspected: force-push and ref delete pass; branch protection owns the
 * default branch.
 *
 * Also the runtime-side `url.<broker>/<route>/.insteadOf` setup that points
 * git at the broker, which injects the credential, so a routed agent's
 * credential helper never sees a token for those URLs.
 */

import {
  type CredentialRoutePolicy,
  policyAllows,
} from "./credential-broker-policy.ts";

const GIT_SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);

export interface GitRepoRef {
  owner: string;
  repo: string;
}

/**
 * The repo a smart-HTTP request targets, or null when it is not one of the
 * three allowed endpoints. `path` is relative to the route; `search` is the
 * raw query string (with or without the leading `?`).
 */
export function parseGitRequest(
  method: string,
  path: string,
  search: string,
): GitRepoRef | null {
  return parseGitRequestDetail(method, path, search)?.ref ?? null;
}

interface GitRequestDetail {
  ref: GitRepoRef;
  /** True for a fetch (upload-pack) request, false for a push. */
  upload: boolean;
}

function parseGitRequestDetail(
  method: string,
  path: string,
  search: string,
): GitRequestDetail | null {
  const segments = path.split("/");
  if (segments[0] !== "") return null;
  const [, owner, rawRepo, ...rest] = segments;
  if (!owner || !rawRepo) return null;
  const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
  if (!repo) return null;
  const upper = method.toUpperCase();
  const tail = rest.join("/");
  let service: string;
  if (tail === "info/refs") {
    if (upper !== "GET") return null;
    const requested = new URLSearchParams(search).get("service");
    if (requested === null || !GIT_SERVICES.has(requested)) return null;
    service = requested;
  } else if (tail === "git-upload-pack" || tail === "git-receive-pack") {
    if (upper !== "POST") return null;
    service = tail;
  } else {
    return null;
  }
  return { ref: { owner, repo }, upload: service === "git-upload-pack" };
}

/** True when the request is a smart-HTTP call on a repo within the route's scope. */
export function gitRequestAllowed(
  policy: CredentialRoutePolicy,
  method: string,
  path: string,
  search: string,
): boolean {
  const parsed = parseGitRequestDetail(method, path, search);
  if (!parsed) return false;
  const { ref } = parsed;
  const lowered: CredentialRoutePolicy = {
    methods: policy.methods,
    paths: policy.paths.map((p) => p.toLowerCase()),
    ...(policy.rules
      ? {
          rules: policy.rules.map((r) => ({
            method: r.method,
            path: r.path.toLowerCase(),
          })),
        }
      : {}),
  };
  const repoPath = `/${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`;
  if (policyAllows(lowered, method, repoPath)) return true;
  // Fetch-only repos: a rule on the upload-pack path never matches a push.
  return (
    parsed.upload &&
    policyAllows(lowered, method, `${repoPath}/git-upload-pack`)
  );
}

/** `Authorization` value for a git route: HTTP Basic `x-access-token:<credential>`. */
export function gitBasicAuth(credential: string): string {
  return `Basic ${Buffer.from(`x-access-token:${credential}`).toString("base64")}`;
}

// ─── Runtime side: git config ─────────────────────────────────────────────────

/** The git config key that rewrites github.com URLs onto the broker. */
export function gitInsteadOfKey(port: number, routeName: string): string {
  return `url.http://127.0.0.1:${port}/${routeName}/.insteadOf`;
}

/** The git config key for extra headers on requests to the broker route. */
export function gitExtraHeaderKey(port: number, routeName: string): string {
  return `http.http://127.0.0.1:${port}/${routeName}/.extraHeader`;
}

export interface GitRewriteState {
  /** The key this process last set, so it can be removed later. */
  applied: string | null;
  /** The extraHeader key this process last set. */
  appliedHeader?: string | null;
  /** True once rewrites left by an earlier process were swept. */
  swept?: boolean;
}

const STALE_KEY = /^url\.http:\/\/127\.0\.0\.1:\d+\/[^/]+\/\.insteadof$/i;
const STALE_HEADER_KEY =
  /^http\.http:\/\/127\.0\.0\.1:\d+\/[^/]+\/\.extraheader$/i;

/** Unsets loopback-broker rewrites a previous process left in git config. */
function sweepStaleRewrites(
  keep: string | null,
  keepHeader: string | null,
  spawnSync: ApplyGitBrokerRewriteOptions["spawnSync"],
): void {
  const { stdout } = spawnSync("git", [
    "config",
    "--global",
    "--name-only",
    "--get-regexp",
    "\\.(insteadof|extraheader)$",
  ]);
  // git prints keys in canonical form (variable name lowercased), so compare
  // against the canonical form of the keys this process is about to assert.
  const canonical = (k: string | null) =>
    k?.replace(/\.[^.]+$/, (v) => v.toLowerCase()) ?? null;
  keep = canonical(keep);
  keepHeader = canonical(keepHeader);
  for (const key of (stdout ?? "").split("\n")) {
    const stale =
      (STALE_KEY.test(key) && key !== keep) ||
      (STALE_HEADER_KEY.test(key) && key !== keepHeader);
    if (stale) spawnSync("git", ["config", "--global", "--unset-all", key]);
  }
}

export interface ApplyGitBrokerRewriteOptions {
  /** Name of the agent's enabled git route, or null when it has none. */
  routeName: string | null;
  /** Port of the running broker, or null when it is not running. */
  port: number | null;
  state: GitRewriteState;
  /** Id sent as `X-Agent-Run-Id` on broker requests; none when absent/blank. */
  runId?: string | null;
  spawnSync: (
    cmd: string,
    args: string[],
  ) => { status: number | null; stdout?: string };
  log?: (message: string) => void;
}

/**
 * Asserts `url.<broker>/<route>/.insteadOf = https://github.com/` on every
 * call while the agent has an enabled git route and a running broker (so a
 * changed port or a reset config heals on the next sync). Agents without a
 * git route are left alone, except for removing a rewrite this process set
 * earlier. Never throws.
 */
export function applyGitBrokerRewrite(
  options: ApplyGitBrokerRewriteOptions,
): void {
  const { routeName, port, state, spawnSync } = options;
  const log = options.log ?? ((m) => console.warn(m));
  const unset = (key: string) =>
    spawnSync("git", ["config", "--global", "--unset-all", key]);
  try {
    const key =
      routeName !== null && port !== null
        ? gitInsteadOfKey(port, routeName)
        : null;
    const runId = options.runId?.trim();
    const headerKey =
      key !== null && runId && /^[A-Za-z0-9_-]{1,64}$/.test(runId)
        ? gitExtraHeaderKey(port as number, routeName as string)
        : null;
    // A restart loses `state`, so clear what an earlier process left behind
    // (e.g. a route removed while down) once, before the first assertion.
    if (!state.swept) {
      state.swept = true;
      sweepStaleRewrites(key, headerKey, spawnSync);
    }
    if (state.appliedHeader && state.appliedHeader !== headerKey) {
      unset(state.appliedHeader);
      state.appliedHeader = null;
    }
    if (key !== null) {
      if (state.applied !== null && state.applied !== key) {
        unset(state.applied);
        state.applied = null;
      }
      const { status } = spawnSync("git", [
        "config",
        "--global",
        "--replace-all",
        key,
        "https://github.com/",
      ]);
      if (status === 0) state.applied = key;
      else log(`[credential-broker] git config exited with status ${status}`);
      if (headerKey !== null) {
        const header = spawnSync("git", [
          "config",
          "--global",
          "--replace-all",
          headerKey,
          `X-Agent-Run-Id: ${runId}`,
        ]);
        if (header.status === 0) state.appliedHeader = headerKey;
        else
          log(
            `[credential-broker] git config exited with status ${header.status}`,
          );
      }
      return;
    }
    if (state.applied !== null) {
      unset(state.applied);
      state.applied = null;
    }
  } catch {
    log("[credential-broker] git rewrite setup failed (non-fatal)");
  }
}
