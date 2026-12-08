/**
 * scripts/signed-push-worker.ts
 *
 * Worker entry the credential broker starts for one signed push. The broker
 * hands it the request plus the installation token over postMessage (memory
 * only); it replays the push with signedPush and posts back the outcome. A
 * worker keeps the synchronous git calls in signedPush off the broker's event
 * loop (the push's own `git fetch` goes through the broker).
 */

import { signedPush } from "./signed-push.ts";

export interface SignedPushWorkerRequest {
  argv: string[];
  cwd: string;
  token: string;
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

// Never let a prompt or repo-level config hook run code inside the broker.
const HARDENED_CONFIG: [string, string][] = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["core.pager", "cat"],
  ["core.editor", "true"],
  ["credential.helper", ""],
];

function hardenGitEnv(env: Record<string, string | undefined>): void {
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_COUNT = String(HARDENED_CONFIG.length);
  HARDENED_CONFIG.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
}

self.onmessage = async (event) => {
  const { argv, cwd, token, maxBytes } = event.data;
  try {
    const env: Record<string, string | undefined> = { ...process.env };
    hardenGitEnv(process.env);
    hardenGitEnv(env);
    if (maxBytes !== undefined) {
      env.SHIPWRIGHT_SIGNED_COMMITS_MAX_BYTES = String(maxBytes);
    }
    const { message } = await signedPush({ argv, cwd, env, fetch, token });
    self.postMessage({ ok: true, message });
  } catch (err) {
    self.postMessage({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
