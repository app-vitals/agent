/** Returns true when `s` is a valid "org/repo" string with non-empty org and repo parts. */
export function isOrgRepo(s: string): boolean {
  const parts = s.split("/");
  return (
    parts.length === 2 &&
    parts[0].trim().length > 0 &&
    parts[1].trim().length > 0
  );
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
