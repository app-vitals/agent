/**
 * admin/src/github-access-preview.ts
 * Result type and port (GHE-2.4) for the live resolver of the repos an agent's
 * bound GitHub user can reach, consumed by the installation-repos service and Sync.
 * The implementation lives in github-enterprise-api.ts (the only module that
 * may read the App keys); agents-api.ts only sees this port.
 */

import type { UserRepoAccessResult } from "./user-repo-access-resolver.ts";

export type GithubAccessPreview =
  /** The lookup App (or its key) is not configured; GitHub was not called. */
  | { status: "unconfigured" }
  /** `access` is the resolver output, unchanged. */
  | { status: "ok" | "user_not_found"; access: UserRepoAccessResult };

export type GithubAccessPreviewFn = (
  username: string,
  /** The agent's account: its App pair, else the deployment-wide pair. */
  accountId?: string | null,
) => Promise<GithubAccessPreview>;
