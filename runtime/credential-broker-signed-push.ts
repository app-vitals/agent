/**
 * runtime/credential-broker-signed-push.ts
 *
 * The broker's signed-push endpoint: `POST /_signed-push` with
 * `{ cwd, args, maxBytes? }`. The git wrapper (scripts/bin/git) sends
 * it, so the Git Data API replay runs here with the owner's token from the in-memory
 * AppTokenStore and the child never holds a token. The response is
 * `{ exitCode, stdout, stderr }` with the helper's text verbatim (refusals
 * included), run through the credential redactor.
 *
 * `fallback: true` (exit code 0 is not implied) tells the client the broker
 * holds no App token at all (a PAT agent), so the wrapper should push as
 * usual.
 *
 * Same trust as every broker route: loopback listener plus the Host check.
 * The token is only used once the worker's guard (scripts/signed-push-guard.ts)
 * has checked the repo's git config, that the remote is an https github.com
 * URL in the requested org, and that one of the agent's GitHub App git routes
 * (`routes`) allows push to that repo.
 */

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { CredentialRoutePolicy } from "./credential-broker-policy.ts";
import { ownerFromRemoteUrl, repoSlugFromRemoteUrl } from "./github-remote.ts";

export const SIGNED_PUSH_PATH: string = "/_signed-push";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_ARGS = 256;
const MAX_ARG_LENGTH = 4096;

export interface SignedPushRequest {
  cwd: string;
  args: string[];
  maxBytes?: number;
}

export interface SignedPushResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The broker holds no App token: push without signing. */
  fallback?: boolean;
}

/** A GitHub App git route the push may go through. */
export interface SignedPushRoute {
  name: string;
  policy: CredentialRoutePolicy;
}

/** What a runner gets: the request plus the token and the push scope. */
export interface SignedPushRunRequest extends SignedPushRequest {
  token: string;
  /** The agent's GitHub App git routes; the repo must be allowed by one. */
  routes: SignedPushRoute[];
  /** The broker's own origin (`http://127.0.0.1:<port>`). */
  brokerOrigin: string;
}

/** Runs one push with `token`; resolves the helper's message, rejects with its error. */
export type SignedPushRunner = (
  request: SignedPushRunRequest,
) => Promise<{ message: string }>;

export interface SignedPushTokens {
  tokenFor(owner: string | null): string | null;
  readonly isEmpty: boolean;
  secrets(): string[];
}

/** Parses and validates a request body; null when it is malformed. */
export function parseSignedPushRequest(
  body: unknown,
): SignedPushRequest | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.cwd !== "string" || !isAbsolute(b.cwd)) return null;
  if (b.cwd.includes("\0")) return null;
  if (
    !Array.isArray(b.args) ||
    b.args.length > MAX_ARGS ||
    !b.args.every(
      (a) =>
        typeof a === "string" &&
        a.length <= MAX_ARG_LENGTH &&
        !a.includes("\0"),
    )
  ) {
    return null;
  }
  let maxBytes: number | undefined;
  if (b.maxBytes !== undefined) {
    if (
      typeof b.maxBytes !== "number" ||
      !Number.isInteger(b.maxBytes) ||
      b.maxBytes <= 0
    ) {
      return null;
    }
    maxBytes = b.maxBytes;
  }
  return {
    cwd: b.cwd,
    args: b.args as string[],
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  };
}

/** True when `cwd` is an existing directory inside a git work tree. */
export async function isGitRepoDir(cwd: string): Promise<boolean> {
  if (!existsSync(join(cwd, "."))) return false;
  try {
    const proc = Bun.spawn(["git", "rev-parse", "--is-inside-work-tree"], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
      env: {
        PATH: process.env.PATH ?? "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 && out.trim() === "true";
  } catch {
    return false;
  }
}

/** The push remote's URL (first positional argument, else `origin`), or null. */
async function pushRemoteUrl(
  cwd: string,
  args: string[],
): Promise<string | null> {
  const remote = args.find((a) => !a.startsWith("-")) ?? "origin";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) return null;
  try {
    const proc = Bun.spawn(["git", "remote", "get-url", remote], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
      env: {
        PATH: process.env.PATH ?? "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * The org of the push's remote (first positional argument, else `origin`), or
 * null when the remote is missing or not an https://github.com URL. The worker's
 * guard re-checks the remote authoritatively.
 */
export async function pushRemoteOwner(
  cwd: string,
  args: string[],
): Promise<string | null> {
  const url = await pushRemoteUrl(cwd, args);
  return url === null ? null : ownerFromRemoteUrl(url);
}

/** The `owner/repo` of the push's remote, or null; for the audit line only. */
export async function pushRemoteTarget(
  cwd: string,
  args: string[],
): Promise<string | null> {
  const url = await pushRemoteUrl(cwd, args);
  return url === null ? null : repoSlugFromRemoteUrl(url);
}

/** Why a signed push failed; a fixed set, never message text. */
export type SignedPushFailureReason =
  | "busy"
  | "timeout"
  | "worker-crash"
  | "rejected"
  | "auth"
  | "other";

/**
 * Classifies a runner failure into the fixed reason enum from its message.
 * Only the enum value leaves this function.
 */
export function classifySignedPushFailure(
  message: string,
): SignedPushFailureReason {
  const m = message.toLowerCase();
  if (m.includes("too many signed pushes in progress")) return "busy";
  if (m.includes("timed out")) return "timeout";
  if (m.includes("the broker worker failed")) return "worker-crash";
  // Rate limits (also 403) and push rejections come before auth so a 403 rate
  // limit stays a warning-level `rejected`.
  if (/rate-limited|rate limit|failed to push some refs/.test(m)) {
    return "rejected";
  }
  // Match the status token only, so a branch like `fix/issue-403` is not auth.
  if (
    /\bhttp 40[13]\b|bad credentials|permission denied|authentication failed|resource not accessible/.test(
      m,
    )
  ) {
    return "auth";
  }
  if (/rejected|non-fast-forward|protected branch|not a fast-forward/.test(m)) {
    return "rejected";
  }
  return "other";
}

/** What a signed push reports to the broker's audit line. */
export interface SignedPushAudit {
  /** `owner/repo` of the push remote; null when it could not be resolved. */
  target: string | null;
  outcome: "pushed" | "failed";
  /** Failed pushes only. */
  reason?: SignedPushFailureReason;
}

export interface SignedPushHandlerOptions {
  appTokens: SignedPushTokens;
  run: SignedPushRunner;
  /** Defaults to isGitRepoDir. */
  isRepo?: (cwd: string) => Promise<boolean>;
  /** Org of the push remote. Defaults to pushRemoteOwner. */
  remoteOwner?: (cwd: string, args: string[]) => Promise<string | null>;
  redact: (s: string) => string;
  /** The agent's GitHub App git routes. Defaults to none (every push refused by the worker guard). */
  routes?: readonly SignedPushRoute[];
  /** The broker's origin. Defaults to the request URL's origin. */
  brokerOrigin?: string;
  /** `owner/repo` of the push remote, for the audit line. Defaults to pushRemoteTarget. */
  remoteTarget?: (cwd: string, args: string[]) => Promise<string | null>;
  /** Called once per push that reached the runner stage or failed for lack of a token. */
  onAudit?: (audit: SignedPushAudit) => void;
}

function reply(status: number, body: SignedPushResponse | { error: string }) {
  return Response.json(body, { status });
}

/** Handles one `POST /_signed-push`. Never throws. */
export async function handleSignedPush(
  req: Request,
  options: SignedPushHandlerOptions,
): Promise<Response> {
  if (req.method.toUpperCase() !== "POST") {
    return reply(405, { error: "method not allowed" });
  }
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    return reply(413, { error: "request too large" });
  }
  let text: string;
  try {
    text = await req.text();
  } catch {
    return reply(400, { error: "invalid request" });
  }
  if (text.length > MAX_BODY_BYTES) {
    return reply(413, { error: "request too large" });
  }
  let parsed: SignedPushRequest | null = null;
  try {
    parsed = parseSignedPushRequest(JSON.parse(text));
  } catch {
    parsed = null;
  }
  if (!parsed) return reply(400, { error: "invalid request" });
  const isRepo = options.isRepo ?? isGitRepoDir;
  if (!(await isRepo(parsed.cwd))) {
    return reply(400, { error: "cwd is not a git repository" });
  }

  const out = (exitCode: number, stdout: string, stderr: string) =>
    reply(200, {
      exitCode,
      stdout: options.redact(stdout),
      stderr: options.redact(stderr),
    });

  if (options.appTokens.isEmpty) {
    return reply(200, { exitCode: 0, stdout: "", stderr: "", fallback: true });
  }
  // The push remote names the org.
  const owner = await (options.remoteOwner ?? pushRemoteOwner)(
    parsed.cwd,
    parsed.args,
  );
  if (owner === null) {
    return out(
      1,
      "",
      "signed-push: the push remote is not an https://github.com URL\n",
    );
  }
  const token = options.appTokens.tokenFor(owner);
  if (token === null) {
    return out(
      1,
      "",
      `signed-push: no GitHub App installation token for org '${owner}' held by the credential broker.`,
    );
  }
  const target = await (options.remoteTarget ?? pushRemoteTarget)(
    parsed.cwd,
    parsed.args,
  ).catch(() => null);
  try {
    const { message } = await options.run({
      ...parsed,
      token,
      routes: [...(options.routes ?? [])],
      brokerOrigin: options.brokerOrigin ?? new URL(req.url).origin,
    });
    options.onAudit?.({ target, outcome: "pushed" });
    return out(0, `${message}\n`, "");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    options.onAudit?.({
      target,
      outcome: "failed",
      reason: classifySignedPushFailure(message),
    });
    return out(1, "", `${message}\n`);
  }
}

/** Default wall-clock limit for one signed push. */
export const SIGNED_PUSH_TIMEOUT_MS = 10 * 60 * 1000;
/** Default cap on signed pushes running at once. */
export const SIGNED_PUSH_MAX_CONCURRENT: number = 4;

export interface WorkerSignedPushRunnerOptions {
  /** Wall-clock limit per push; the worker is terminated after it. */
  timeoutMs?: number;
  /** Pushes running at once; further requests are refused. */
  maxConcurrent?: number;
  /** Worker entry; defaults to scripts/signed-push-worker.ts. */
  workerPath?: string;
}

/**
 * The real runner: one worker per push (scripts/signed-push-worker.ts),
 * bounded by a wall-clock timeout and a concurrency cap so a hung push cannot
 * pin threads in the token-holding broker.
 */
export function createWorkerSignedPushRunner(
  options: WorkerSignedPushRunnerOptions = {},
): SignedPushRunner {
  // Resolved at runtime (not a static import): scripts/ ships beside runtime/
  // in the image, and the runtime package must not import it directly.
  const workerPath =
    options.workerPath ??
    join(import.meta.dir, "..", "scripts", "signed-push-worker.ts");
  const timeoutMs = options.timeoutMs ?? SIGNED_PUSH_TIMEOUT_MS;
  const maxConcurrent = options.maxConcurrent ?? SIGNED_PUSH_MAX_CONCURRENT;
  let running = 0;
  return (request) => {
    if (running >= maxConcurrent) {
      return Promise.reject(
        new Error(
          "signed-push: too many signed pushes in progress in the credential broker; try again shortly.",
        ),
      );
    }
    running++;
    return new Promise<{ message: string }>((resolve, reject) => {
      const worker = new Worker(workerPath);
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        running--;
        worker.terminate();
        fn();
      };
      const timer = setTimeout(
        () =>
          finish(() =>
            reject(
              new Error(
                `signed-push: timed out after ${Math.round(timeoutMs / 1000)}s in the credential broker`,
              ),
            ),
          ),
        timeoutMs,
      );
      worker.onmessage = (event: MessageEvent) => {
        const r = event.data as { ok: boolean; message: string };
        finish(() =>
          r.ok ? resolve({ message: r.message }) : reject(new Error(r.message)),
        );
      };
      worker.onerror = () => {
        finish(() =>
          reject(new Error("signed-push: the broker worker failed")),
        );
      };
      worker.postMessage({
        argv: request.args,
        cwd: request.cwd,
        token: request.token,
        routes: request.routes,
        brokerOrigin: request.brokerOrigin,
        ...(request.maxBytes !== undefined
          ? { maxBytes: request.maxBytes }
          : {}),
      });
    });
  };
}
