/**
 * agent/src/runtime/gh-helpers.ts
 *
 * Generic `gh` CLI helpers (ghJson, ghRun, ghGraphql, getCurrentUser),
 * split out of check-helpers.ts (ARD-4.1). Runtime-side: no coding-domain
 * knowledge. check-helpers.ts re-exports these for existing importers.
 */

import { buildRuntimeGhEnv } from "@app-vitals/agent-lib/child-env";

/**
 * Spawn env for a gh call. The agent process has no ambient org, so every
 * helper requires `owner` (the org of the task or PR being handled) and
 * passes it to the `gh` wrapper via SHIPWRIGHT_GH_OWNER. While gh goes
 * through the broker socket the call names the org in its own placeholder
 * token and needs no token file (buildRuntimeGhEnv).
 */
function ghEnv(owner: string): Record<string, string | undefined> {
  return buildRuntimeGhEnv(process.env, owner);
}

/**
 * The owner (org) half of an `org/repo` slug. Throws when the slug has no
 * org: callers must not guess one.
 */
export function ownerOfRepo(repo: string): string {
  const idx = repo.indexOf("/");
  if (idx < 1) {
    throw new Error(
      `Cannot derive GitHub owner from repo "${repo}" (expected org/repo)`,
    );
  }
  return repo.slice(0, idx);
}

/**
 * The `owner/repo` slug of a GitHub marketplace source, or null for any other
 * host or unparseable source. Accepts `owner/repo` and
 * `https://github.com/owner/repo` (optional `.git` / trailing slash).
 */
export function githubRepoSlugOfSource(source: string): string | null {
  const slug = source
    .trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || slug.startsWith(".")) return null;
  return slug;
}

/** The GitHub owner of a marketplace source, or null (see githubRepoSlugOfSource). */
export function githubOwnerOfSource(source: string): string | null {
  const slug = githubRepoSlugOfSource(source);
  return slug === null ? null : ownerOfRepo(slug);
}

/** stderr patterns that mean the gh token is invalid or expired. */
const GH_AUTH_STDERR = /Bad credentials|HTTP 401/;

/**
 * Thrown by the gh helpers when gh fails with an authentication error
 * (HTTP 401 / "Bad credentials"). Message format matches the plain Error
 * thrown for other failures, so existing consumers are unaffected.
 */
export class GhAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GhAuthError";
  }
}

/** Build the failure error: GhAuthError on 401, plain Error otherwise. */
function ghFailure(message: string, stderr: string): Error {
  return GH_AUTH_STDERR.test(stderr)
    ? new GhAuthError(message)
    : new Error(message);
}

/**
 * Run a gh CLI command and return the parsed JSON output.
 * Throws on non-zero exit.
 */
export async function ghJson<T>(args: string[], owner: string): Promise<T> {
  const proc = Bun.spawn(["gh", ...args], {
    env: ghEnv(owner),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (status !== 0) {
    throw ghFailure(
      `gh ${args.join(" ")} failed (exit ${status}): ${stderr}`,
      stderr,
    );
  }
  return JSON.parse(stdout) as T;
}

/**
 * Run a gh CLI command without parsing output.
 * Throws on non-zero exit.
 */
export async function ghRun(args: string[], owner: string): Promise<void> {
  const proc = Bun.spawn(["gh", ...args], {
    env: ghEnv(owner),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, status] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (status !== 0) {
    throw ghFailure(
      `gh ${args.join(" ")} failed (exit ${status}): ${stderr}`,
      stderr,
    );
  }
}

const GH_GRAPHQL_MAX_ATTEMPTS = 3;
const GH_GRAPHQL_BASE_DELAY_MS = 500;
const GH_TRANSIENT_STDERR = /HTTP 50[234]\b|timed? ?out/i;

export interface GhGraphqlOptions {
  baseDelayMs?: number;
}

/**
 * Run a gh API graphql command and return the raw response.
 *
 * Retries (exponential backoff) when gh fails with a transient gateway error
 * (HTTP 502/503/504 or a timeout). Any other failure — query errors —
 * throws immediately; auth failures (401) throw GhAuthError. After exhausting retries the last error is thrown in
 * the same format as a non-retried failure.
 *
 * `owner` is required and set as SHIPWRIGHT_GH_OWNER in the spawned env for
 * the `gh` wrapper's token routing.
 */
export async function ghGraphql<T>(
  query: string,
  owner: string,
  opts: GhGraphqlOptions = {},
): Promise<T> {
  const baseDelayMs = opts.baseDelayMs ?? GH_GRAPHQL_BASE_DELAY_MS;
  const env = ghEnv(owner);
  for (let attempt = 1; ; attempt++) {
    const proc = Bun.spawn(["gh", "api", "graphql", "-f", `query=${query}`], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (status === 0) {
      return JSON.parse(stdout) as T;
    }
    if (
      attempt >= GH_GRAPHQL_MAX_ATTEMPTS ||
      !GH_TRANSIENT_STDERR.test(stderr)
    ) {
      throw ghFailure(
        `gh api graphql failed (exit ${status}): ${stderr}`,
        stderr,
      );
    }
    await Bun.sleep(baseDelayMs * 2 ** (attempt - 1));
  }
}

/**
 * Get the current authenticated GH user login.
 *
 * Uses GraphQL viewer (not REST /user) because installation tokens issued to
 * GitHub Apps are rejected by /user with 403; the viewer query resolves to the
 * app's bot identity under both PAT and installation-token auth.
 *
 * Normalises the bot identity format: GraphQL returns "name[bot]" but
 * pr.author.login (and gh pr list --author) use "app/name", so we convert
 * here once so every call-site sees a consistent format.
 *
 * `owner` is only the token-routing hint: the viewer identity is the same
 * under any installation token, so the caller passes whichever org it has.
 */
export async function getCurrentUser(owner: string): Promise<string> {
  const result = await ghGraphql<{ data: { viewer: { login: string } } }>(
    "query { viewer { login } }",
    owner,
  );
  const login = result.data.viewer.login;
  return login.endsWith("[bot]") ? `app/${login.slice(0, -5)}` : login;
}
