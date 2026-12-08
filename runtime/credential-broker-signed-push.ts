/**
 * runtime/credential-broker-signed-push.ts
 *
 * The broker's signed-push endpoint: `POST /_signed-push` with
 * `{ cwd, args, owner?, maxBytes? }`. The git wrapper (scripts/bin/git) sends
 * it instead of running scripts/signed-push.ts with the org token, so the
 * Git Data API replay runs here with the owner's token from the in-memory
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
import { validateOwner } from "./gh-token-files.ts";

export const SIGNED_PUSH_PATH = "/_signed-push";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_ARGS = 256;
const MAX_ARG_LENGTH = 4096;

export interface SignedPushRequest {
  cwd: string;
  args: string[];
  owner: string | null;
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
  let owner: string | null = null;
  if (b.owner !== undefined && b.owner !== null && b.owner !== "") {
    if (typeof b.owner !== "string") return null;
    try {
      owner = validateOwner(b.owner);
    } catch {
      return null;
    }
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
    owner,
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

export interface SignedPushHandlerOptions {
  appTokens: SignedPushTokens;
  run: SignedPushRunner;
  /** Defaults to isGitRepoDir. */
  isRepo?: (cwd: string) => Promise<boolean>;
  redact: (s: string) => string;
  /** The agent's GitHub App git routes. Defaults to none (every push refused by the worker guard). */
  routes?: readonly SignedPushRoute[];
  /** The broker's origin. Defaults to the request URL's origin. */
  brokerOrigin?: string;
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

  const token = options.appTokens.tokenFor(parsed.owner);
  if (token === null) {
    if (options.appTokens.isEmpty) {
      return reply(200, {
        exitCode: 0,
        stdout: "",
        stderr: "",
        fallback: true,
      });
    }
    return out(
      1,
      "",
      parsed.owner === null
        ? "signed-push: SHIPWRIGHT_GH_OWNER is not set; prefix the command with SHIPWRIGHT_GH_OWNER=<org>."
        : `signed-push: no GitHub App installation token for org '${parsed.owner}' held by the credential broker.`,
    );
  }
  try {
    const { message } = await options.run({
      ...parsed,
      token,
      routes: [...(options.routes ?? [])],
      brokerOrigin: options.brokerOrigin ?? new URL(req.url).origin,
    });
    return out(0, `${message}\n`, "");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return out(1, "", `${message}\n`);
  }
}

/** The real runner: one worker per push (scripts/signed-push-worker.ts). */
export function createWorkerSignedPushRunner(): SignedPushRunner {
  // Resolved at runtime (not a static import): scripts/ ships beside runtime/
  // in the image, and the runtime package must not import it directly.
  const workerPath = join(
    import.meta.dir,
    "..",
    "scripts",
    "signed-push-worker.ts",
  );
  return (request) =>
    new Promise((resolve, reject) => {
      const worker = new Worker(workerPath);
      const done = () => worker.terminate();
      worker.onmessage = (event: MessageEvent) => {
        done();
        const r = event.data as { ok: boolean; message: string };
        if (r.ok) resolve({ message: r.message });
        else reject(new Error(r.message));
      };
      worker.onerror = () => {
        done();
        reject(new Error("signed-push: the broker worker failed"));
      };
      worker.postMessage({
        argv: request.args,
        cwd: request.cwd,
        token: request.token,
        owner: request.owner,
        routes: request.routes,
        brokerOrigin: request.brokerOrigin,
        ...(request.maxBytes !== undefined
          ? { maxBytes: request.maxBytes }
          : {}),
      });
    });
}
