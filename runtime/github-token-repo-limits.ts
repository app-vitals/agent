/**
 * runtime/github-token-repo-limits.ts
 *
 * The repo limit for a routed agent's GitHub App installation tokens: each
 * owner's token is minted with the access_tokens `repositories` parameter set
 * to the agent's repos for that owner plus the repos of its GitHub plugin
 * marketplaces. Both gh and git use these tokens, so the token itself is the
 * limit (no request parsing). Unrouted agents get no limits (null) and mint
 * as before.
 *
 * Fail closed, never widen: an owner with no listed repos, and an owner with
 * more repos than one restricted token can name, get NO token (the mint is
 * refused with a RepoLimitError and logged). Nothing falls back to an
 * unrestricted token and the list is never truncated. GitHub caps the
 * `repositories` parameter at 500 names; MAX_RESTRICTED_REPOS is that cap.
 */

import { githubRepoSlugOfSource } from "./gh-helpers.ts";

/** GitHub's cap on the `repositories` param of POST .../access_tokens. */
export const MAX_RESTRICTED_REPOS: number = 500;

export type RepoLimitReason = "no_repos" | "too_many_repos";

/** A mint refused by the repo limit. The message carries counts, never tokens. */
export class RepoLimitError extends Error {
  readonly owner: string | null;
  readonly reason: RepoLimitReason;
  constructor(owner: string | null, reason: RepoLimitReason, detail: string) {
    super(`repo limit refused the token mint for ${owner ?? "?"}: ${detail}`);
    this.name = "RepoLimitError";
    this.owner = owner;
    this.reason = reason;
  }
}

/** Per-owner repo names (lowercase owner, lowercase unique names, first-seen order). */
export interface RepoLimits {
  byOwner: ReadonlyMap<string, readonly string[]>;
}

function addSlug(map: Map<string, string[]>, slug: string): void {
  const idx = slug.indexOf("/");
  if (idx < 1 || idx === slug.length - 1 || slug.indexOf("/", idx + 1) !== -1) {
    return;
  }
  const owner = slug.slice(0, idx).toLowerCase();
  const name = slug.slice(idx + 1).toLowerCase();
  const names = map.get(owner) ?? [];
  if (!names.includes(name)) names.push(name);
  map.set(owner, names);
}

/**
 * Builds the limits from the agent's `owner/repo` list and its plugin
 * marketplace sources. Malformed repo entries and marketplace sources that are
 * not GitHub repos are skipped, so a limit is never wider than the lists.
 */
export function buildRepoLimits(
  repos: readonly string[],
  marketplaceSources: readonly string[],
): RepoLimits {
  const byOwner = new Map<string, string[]>();
  for (const repo of repos) addSlug(byOwner, repo.trim());
  for (const source of marketplaceSources) {
    const slug = githubRepoSlugOfSource(source);
    if (slug !== null) addSlug(byOwner, slug);
  }
  return { byOwner };
}

/**
 * The `repositoryNames` to mint `owner`'s token with. Throws RepoLimitError
 * when the owner has no listed repos or more than MAX_RESTRICTED_REPOS.
 */
export function repositoryNamesFor(
  limits: RepoLimits,
  owner: string | null,
): string[] {
  const names =
    owner === null ? undefined : limits.byOwner.get(owner.toLowerCase());
  if (!names || names.length === 0) {
    throw new RepoLimitError(
      owner,
      "no_repos",
      "no repos listed for this owner",
    );
  }
  if (names.length > MAX_RESTRICTED_REPOS) {
    throw new RepoLimitError(
      owner,
      "too_many_repos",
      `${names.length} repos exceed the ${MAX_RESTRICTED_REPOS} a restricted token can name`,
    );
  }
  return [...names];
}
