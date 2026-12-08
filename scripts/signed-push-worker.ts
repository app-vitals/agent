/**
 * scripts/signed-push-worker.ts
 *
 * Worker entry the credential broker starts for one signed push. The broker
 * hands it the request plus the installation token over postMessage (memory
 * only); it checks the push with guardSignedPush (repo config allowlist,
 * https github.com remote, route policy) before the token is used, replays
 * it with signedPush and posts back the outcome. Every git call runs with the
 * guard's hardened env after re-checking the repo config (the child can edit
 * it while the replay runs), and the push's own `git fetch` goes through the
 * broker's git route. A worker keeps the synchronous git calls in signedPush
 * off the broker's event loop.
 */

import {
  type SignedPushGuardRoute,
  guardSignedPush,
} from "./signed-push-guard.ts";
import { signedPush } from "./signed-push.ts";

export interface SignedPushWorkerRequest {
  argv: string[];
  cwd: string;
  token: string;
  /** The requested owner (lowercased), or null. */
  owner: string | null;
  /** The agent's GitHub App git routes (name and policy). */
  routes: SignedPushGuardRoute[];
  /** The broker's loopback origin, for the fetch rewrite. */
  brokerOrigin: string;
  /** Overrides the payload cap (SHIPWRIGHT_SIGNED_COMMITS_MAX_BYTES). */
  maxBytes?: number;
}

export type SignedPushWorkerResult =
  | { ok: true; message: string }
  | { ok: false; message: string };

declare const self: {
  onmessage: ((event: { data: SignedPushWorkerRequest }) => void) | null;
  postMessage(result: SignedPushWorkerResult): void;
};

self.onmessage = async (event) => {
  const { argv, cwd, token, owner, routes, brokerOrigin, maxBytes } =
    event.data;
  try {
    const { repo, gitEnv, recheck } = guardSignedPush({
      argv,
      cwd,
      owner,
      routes,
      brokerOrigin,
      env: process.env,
    });
    const env: Record<string, string | undefined> =
      maxBytes !== undefined
        ? { SHIPWRIGHT_SIGNED_COMMITS_MAX_BYTES: String(maxBytes) }
        : {};
    const { message } = await signedPush({
      argv,
      cwd,
      env,
      gitEnv,
      beforeGit: recheck,
      fetch,
      repo,
      token,
    });
    self.postMessage({ ok: true, message });
  } catch (err) {
    self.postMessage({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
