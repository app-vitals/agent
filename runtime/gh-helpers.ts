/**
 * agent/src/runtime/gh-helpers.ts
 *
 * Generic `gh` CLI helpers (ghJson, ghRun, ghGraphql, getCurrentUser),
 * split out of check-helpers.ts (ARD-4.1). Runtime-side: no coding-domain
 * knowledge. check-helpers.ts re-exports these for existing importers.
 */

import { buildRuntimeGhEnv } from "@app-vitals/agent-lib/child-env";
import { githubRepoSlugOfSource as slugOfSource } from "@app-vitals/agent-lib/org-repo";

/**
 * Spawn env for a gh call. The agent process has no ambient org, so every
 * helper requires `owner` (the org of the task or PR being handled). While gh
 * goes through the broker socket the call names the org in its own
 * placeholder token (buildRuntimeGhEnv).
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

/** The `owner/repo` slug of a GitHub marketplace source (see agent-lib). */
export function githubRepoSlugOfSource(source: string): string | null {
  return slugOfSource(source);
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

/**
 * The phrase that marks the broker gh socket's 503 when it holds no GitHub
 * token at all. `gh` prints that message to stderr. The broker builds its
 * sentence from this constant, so the rest of the sentence can be reworded.
 */
export const GH_NO_TOKEN_MARKER: string = "no GitHub App token is held";

/**
 * Thrown by the gh helpers when the broker holds no GitHub token, so no call
 * can succeed until one is set up. Never retried. Message format matches the
 * plain Error thrown for other failures.
 */
export class GhNoTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GhNoTokenError";
  }
}

/** Build the failure error: typed on no token or 401, plain Error otherwise. */
function ghFailure(message: string, stderr: string): Error {
  if (stderr.includes(GH_NO_TOKEN_MARKER)) return new GhNoTokenError(message);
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
 * throws immediately; auth failures (401) throw GhAuthError, and the broker's
 * "no token held" 503 throws GhNoTokenError. After exhausting retries the last
 * error is thrown in the same format as a non-retried failure.
 *
 * `owner` is required: it names the org in the placeholder token that routes
 * the call to the right broker token.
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
      !GH_TRANSIENT_STDERR.test(stderr) ||
      stderr.includes(GH_NO_TOKEN_MARKER)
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
 * `owner` is only the token-routing org: the viewer identity is the same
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
