/**
 * runtime/github-remote.ts
 *
 * GitHub owner and remote-URL helpers shared by the credential broker, its
 * App token store and the signed-push path.
 */

/** GitHub owner (user/org) login: alphanumerics and single hyphens, max 39, no leading/trailing hyphen. */
const GITHUB_OWNER_PATTERN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

export function validateOwner(owner: string): string {
  if (!GITHUB_OWNER_PATTERN.test(owner)) {
    throw new Error(`Invalid GitHub owner name: ${JSON.stringify(owner)}`);
  }
  return owner.toLowerCase();
}

const GITHUB_HTTPS_REMOTE =
  /^https:\/\/github\.com\/([^/\s]+)\/[^/\s]+?(?:\.git)?\/?$/;

/**
 * The lowercase org of an `https://github.com/<owner>/<repo>[.git]` remote URL,
 * or null for any other URL (ssh, other hosts) or an invalid owner.
 */
export function ownerFromRemoteUrl(url: string): string | null {
  const m = url.trim().match(GITHUB_HTTPS_REMOTE);
  if (!m) return null;
  try {
    return validateOwner(m[1] as string);
  } catch {
    return null;
  }
}

/**
 * The lowercase `owner/repo` of an `https://github.com/<owner>/<repo>[.git]`
 * remote URL, or null for any other URL or an invalid owner.
 */
export function repoSlugFromRemoteUrl(url: string): string | null {
  const m = url.trim().match(GITHUB_HTTPS_REMOTE);
  const owner = ownerFromRemoteUrl(url);
  if (!m || !owner) return null;
  const repo = m[0]
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split("/")
    .pop();
  return repo ? `${owner}/${repo.toLowerCase()}` : null;
}
