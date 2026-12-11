/**
 * agent/src/runtime/gh-token-files.ts
 *
 * Atomic token-file layer. `gh-token` always holds the default installation's
 * token; `gh-token.d/<lowercase-owner>` always holds per-owner tokens for
 * every usable installation, even when only one is usable (App auth only —
 * PAT auth never reaches this module). Two processes (entrypoint-main and
 * index.ts) write the same files, so every write is temp file + rename —
 * readers never observe a torn file.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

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

/** Write via a unique temp file in the same directory, then rename over the target (mode 0600). */
export function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    chmodSync(tmp, 0o600); // mode above is masked by umask and ignored on overwrite
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export interface TokenFilesInput {
  /** Default installation's token, written to `gh-token`. Absent → `gh-token` is left as is. */
  defaultToken?: string;
  /** Per-owner tokens for every usable installation (including the default's owner). */
  ownerTokens?: Record<string, string>;
  /**
   * Owners whose mint failed transiently. Their existing per-owner files are
   * left untouched and are not pruned.
   */
  failedOwners?: string[];
  /**
   * Remove `gh-token` (the repo limit refused the default installation's
   * owner). Ignored when `defaultToken` is set.
   */
  clearDefault?: boolean;
}

/**
 * Write `gh-token` and the per-owner files (dir mode 0700, files 0600), then
 * prune per-owner entries that are neither minted nor failed. The directory is
 * kept even when only one installation remains.
 */
export function writeTokenFiles(
  agentHome: string,
  input: TokenFilesInput,
): void {
  const dir = join(agentHome, "gh-token.d");
  const owners = Object.entries(input.ownerTokens ?? {}).map(
    ([owner, token]) => [validateOwner(owner), token] as const,
  );

  const failed = (input.failedOwners ?? []).map(validateOwner);

  if (input.defaultToken !== undefined) {
    writeFileAtomic(join(agentHome, "gh-token"), input.defaultToken);
  } else if (input.clearDefault === true) {
    rmSync(join(agentHome, "gh-token"), { force: true });
  }

  // Nothing to track (e.g. a default-token-only write): don't create an empty
  // directory, which would make the credential helper deny every owner.
  if (owners.length === 0 && failed.length === 0 && !existsSync(dir)) return;

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const [owner, token] of owners) writeFileAtomic(join(dir, owner), token);

  const keep = new Set([...owners.map(([owner]) => owner), ...failed]);
  for (const name of readdirSync(dir)) {
    if (!keep.has(name) && !name.endsWith(".tmp")) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

/**
 * Removes `gh-token` and `gh-token.d/` (a routed agent's tokens live in the
 * credential broker's memory, so none may remain on disk). Idempotent.
 */
export function removeTokenFiles(agentHome: string): void {
  rmSync(join(agentHome, "gh-token"), { force: true });
  rmSync(join(agentHome, "gh-token.d"), { recursive: true, force: true });
}
