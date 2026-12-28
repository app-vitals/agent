/**
 * admin/src/github-pat-env-copy.ts
 *
 * The GitHub PAT lives in the runtime credential record. The current runtime
 * reads it from there only and ignores an env copy. A copy is still written or
 * kept while either of these holds, for a runtime that reads the env:
 *
 * - it has no enabled brokered `gh` or `git` route, so its tools authenticate
 *   from the runtime's env; or
 * - its runtime may be too old to read the record at all. Admin does not track
 *   the version an agent runs. The platform image is taken as current. An
 *   account image is judged by its platform base version when admin knows it.
 *   A self-hosted agent, and an account image of unknown version, cannot be
 *   judged.
 *
 * Pure: callers gather the facts.
 */

/**
 * The first release whose runtime reads the runtime credential record. Older
 * runtimes never fetch it. From this release on a record PAT is used: up to the
 * release that keeps it out of the process env it is loaded into the env, like
 * an env bundle PAT.
 */
export const RECORD_PAT_MIN_RUNTIME_VERSION: string = "5.32.0";

/** Why an agent still needs the env copy. */
export type PatEnvCopyBlocker =
  | "no_brokered_github_route"
  | "runtime_version_unconfirmed"
  | "runtime_too_old";

/** A credential route, as far as this decision looks at it. */
export interface PatEnvCopyRoute {
  kind: string;
  enabled: boolean;
}

export interface PatEnvCopyFacts {
  selfHosted: boolean;
  /** The assigned account image; null for the platform image. */
  imageId: string | null;
  /** That image's platform base version, when admin knows it. */
  platformBaseVersion: string | null;
  /** The agent's credential routes. */
  routes: readonly PatEnvCopyRoute[];
}

/** Whether the agent has an enabled brokered `gh` or `git` route. */
export function hasBrokeredGithubRoute(
  routes: readonly PatEnvCopyRoute[],
): boolean {
  return routes.some((r) => r.enabled && (r.kind === "gh" || r.kind === "git"));
}

type Version = [number, number, number];

function parseVersion(value: string | null): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isOlder(version: Version, than: Version): boolean {
  for (let i = 0; i < version.length; i++) {
    if (version[i] !== than[i]) return version[i] < than[i];
  }
  return false;
}

function runtimeBlocker(facts: PatEnvCopyFacts): PatEnvCopyBlocker | null {
  if (facts.selfHosted) return "runtime_version_unconfirmed";
  if (!facts.imageId) return null;
  const version = parseVersion(facts.platformBaseVersion);
  if (!version) return "runtime_version_unconfirmed";
  const minimum = parseVersion(RECORD_PAT_MIN_RUNTIME_VERSION) as Version;
  return isOlder(version, minimum) ? "runtime_too_old" : null;
}

/** Every reason the agent still needs the env copy; empty when it does not. */
export function patEnvCopyBlockers(
  facts: PatEnvCopyFacts,
): PatEnvCopyBlocker[] {
  const blockers: PatEnvCopyBlocker[] = [];
  if (!hasBrokeredGithubRoute(facts.routes)) {
    blockers.push("no_brokered_github_route");
  }
  const runtime = runtimeBlocker(facts);
  if (runtime) blockers.push(runtime);
  return blockers;
}
