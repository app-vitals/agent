/**
 * runtime/credential-broker-app-tokens.ts
 *
 * GitHub App installation tokens held in memory. The runtime mints and
 * refreshes them (it holds the App key) and hands the result to the broker
 * child over its stdin (credential-broker-protocol.ts); the broker keeps them
 * here, keyed by lowercase owner, and never writes them to disk. For a routed
 * agent this replaces the `gh-token` / `gh-token.d/*` files.
 *
 * `apply` has the same semantics as writeTokenFiles (gh-token-files.ts): the
 * default token is kept when absent (unless `clearDefault`), owners that failed to mint keep their
 * last good token, and owners neither minted nor failed are dropped.
 */

import { parseGitRequest } from "./credential-broker-git.ts";
import { validateOwner } from "./gh-token-files.ts";

/** The full token state: the default installation's token and one per owner. */
export interface AppTokenSnapshot {
  defaultToken?: string;
  /** Lowercase owner to token. */
  ownerTokens: Record<string, string>;
}

/** One mint/refresh result (the shape setupGitHubAuth hands writeTokenFiles). */
export interface AppTokenUpdate {
  defaultToken?: string;
  ownerTokens?: Record<string, string>;
  /** Owners whose mint failed transiently: their last good token is kept. */
  failedOwners?: string[];
  /**
   * Drop the held default token (the repo limit refused the default
   * installation's owner). Ignored when `defaultToken` is set.
   */
  clearDefault?: boolean;
}

export class AppTokenStore {
  private defaultToken: string | undefined;
  private owners = new Map<string, string>();

  constructor(snapshot?: AppTokenSnapshot) {
    if (snapshot) this.replace(snapshot);
  }

  /** Merges a mint/refresh result into the held tokens. */
  apply(update: AppTokenUpdate): void {
    const minted = Object.entries(update.ownerTokens ?? {}).map(
      ([owner, token]) => [validateOwner(owner), token] as const,
    );
    const failed = (update.failedOwners ?? []).map(validateOwner);
    if (update.defaultToken !== undefined) {
      this.defaultToken = update.defaultToken;
    } else if (update.clearDefault === true) {
      this.defaultToken = undefined;
    }
    const keep = new Set([...minted.map(([o]) => o), ...failed]);
    for (const owner of this.owners.keys()) {
      if (!keep.has(owner)) this.owners.delete(owner);
    }
    for (const [owner, token] of minted) this.owners.set(owner, token);
  }

  /** Replaces everything with `snapshot` (what the broker child receives). */
  replace(snapshot: AppTokenSnapshot): void {
    this.defaultToken = snapshot.defaultToken;
    this.owners = new Map(
      Object.entries(snapshot.ownerTokens).map(
        ([owner, token]) => [owner.toLowerCase(), token] as const,
      ),
    );
  }

  snapshot(): AppTokenSnapshot {
    return {
      ...(this.defaultToken !== undefined
        ? { defaultToken: this.defaultToken }
        : {}),
      ownerTokens: Object.fromEntries(this.owners),
    };
  }

  /**
   * The token for `owner`. Without an owner (null) the default installation's
   * token. With no per-owner tokens held at all (the single pinned
   * installation, which only knows its installation id) every owner gets the
   * default token, as the credential helper uses `gh-token` when there is no
   * `gh-token.d/`. Once per-owner tokens are held there is no fallback: an
   * owner with no token gets null, never another owner's or the default token.
   */
  tokenFor(owner: string | null): string | null {
    if (owner === null || this.owners.size === 0) {
      return this.defaultToken ?? null;
    }
    return this.owners.get(owner.toLowerCase()) ?? null;
  }

  get isEmpty(): boolean {
    return this.defaultToken === undefined && this.owners.size === 0;
  }

  /** Every token held (for redaction). */
  secrets(): string[] {
    const all = [...this.owners.values()];
    if (this.defaultToken !== undefined) all.push(this.defaultToken);
    return all;
  }
}

const API_OWNER_PATH = /^\/(?:repos|orgs|users)\/([^/]+)(?:\/|$)/;

/**
 * The GitHub owner a request targets: the repo owner of a git smart-HTTP
 * request, or the owner segment of a REST path (`/repos/<owner>/...`,
 * `/orgs/<owner>/...`, `/users/<owner>/...`). Null when the request names none.
 */
export function ownerFromRequest(
  kind: "http" | "git",
  method: string,
  path: string,
  search: string,
): string | null {
  if (kind === "git")
    return parseGitRequest(method, path, search)?.owner ?? null;
  return API_OWNER_PATH.exec(path)?.[1] ?? null;
}
