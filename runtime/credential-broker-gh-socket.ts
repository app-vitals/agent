/**
 * runtime/credential-broker-gh-socket.ts
 *
 * A unix socket the real `gh` sends its HTTP requests to, through its
 * `http_unix_socket` setting (docs/credential-broker-gh-spike.md). `gh` runs
 * in the model's process with a placeholder token; requests arrive as plain
 * HTTP with the real host in `Host`. The broker forwards each one over HTTPS
 * to that host:
 *
 * - Credential: added (as `Authorization: token ...`) only for the GitHub API
 *   hosts (GH_SOCKET_API_HOSTS). Any other host, such as the storage host a
 *   log download redirects to, is forwarded with no credential. The client's
 *   Authorization is always dropped, whatever the host.
 * - No request policy: any method, path or GraphQL document is forwarded;
 *   whatever the token permits is allowed. Repo scope is the token's.
 * - Redirects are not followed here: the 3xx goes back to `gh`, which follows
 *   it through the socket, so the redirect target is its own request (and
 *   gets no credential unless it is an API host).
 * - Redaction: every credential the source holds is removed from response
 *   bodies and headers (credential-broker-redact.ts); upstream errors become
 *   a generic 502.
 * - Audit: one JSON line per request (host, method, path without query,
 *   whether a credential was added, decision, status, duration, and on a
 *   failed lookup or upstream call the error's code or name). Never a header,
 *   query, body, credential or error message.
 * - Socket: created in a directory owned by this uid with no group/other
 *   access, and itself mode 0600, so only the agent's user can connect.
 *
 * Which token a request gets is the injected GhSocketCredentialSource. It sees
 * the method, path and query, the body of a GraphQL request (read here, up to
 * GH_SOCKET_MAX_GRAPHQL_BODY, and forwarded unchanged) and the org of a
 * `GH_TOKEN=broker-managed:<org>` placeholder override; it may refuse with a
 * message for gh (403). appTokenGhCredentialSource picks the org's token over
 * the App tokens (credential-broker-gh-owner.ts).
 * Runs inside the non-dumpable broker child (credential-broker-child.ts).
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {
  BROKER_DROP_REQUEST_HEADERS,
  BROKER_DROP_RESPONSE_HEADERS,
} from "./credential-broker.ts";
import type { AppTokenStore } from "./credential-broker-app-tokens.ts";
import { safeErrorCode } from "./credential-broker-error-code.ts";
import {
  GH_OVERRIDE_HINT,
  GhNodeOwnerResolver,
  type GhNodeOwnerResolverOptions,
  type GhSocketRefusal,
  parseGhPlaceholder,
  selectGhOrgToken,
} from "./credential-broker-gh-owner.ts";
import { createRedactor } from "./credential-broker-redact.ts";
import { GH_NO_TOKEN_MARKER } from "./gh-helpers.ts";

/** The only hosts a credential is ever added for. */
export const GH_SOCKET_API_HOSTS: readonly string[] = [
  "api.github.com",
  "uploads.github.com",
];

/** What a credential source sees of a request to an API host. */
export interface GhSocketCredentialRequest {
  /** Normalised API host (`api.github.com` or `uploads.github.com`). */
  host: string;
  method: string;
  /** Path without the query. */
  path: string;
  /** The query, with its leading `?`, or empty. */
  search: string;
  /** The body of a `POST /graphql` request; absent for any other request. */
  body?: string;
  /**
   * The lowercase org of a `GH_TOKEN=broker-managed:<org>` placeholder;
   * absent without one.
   */
  override?: string;
}

export type { GhSocketRefusal } from "./credential-broker-gh-owner.ts";

/** A source's answer: the token, null (none available, 503) or a refusal (403). */
type GhSocketCredential = string | null | GhSocketRefusal;

/** Supplies the token for each API request. Its values are secrets. */
export interface GhSocketCredentialSource {
  tokenFor(
    request: GhSocketCredentialRequest,
  ): GhSocketCredential | Promise<GhSocketCredential>;
  /** Every token the source may hand out, for redaction. */
  secrets(): readonly string[];
}

type GhSocketDecision =
  | "allowed"
  | "forwarded"
  | "denied"
  | "unavailable"
  | "error";

/** One audit line. Holds no header, query, body or credential. */
interface GhSocketAuditLine {
  ts: string;
  event: "credential-broker.gh-socket";
  /** The normalised Host, or null when it was missing or refused. */
  host: string | null;
  method: string;
  path: string;
  /** Whether the broker added a credential. */
  credentialed: boolean;
  decision: GhSocketDecision;
  status: number;
  durationMs: number;
  /** Failed credential lookups and upstream calls only: code, or name. */
  errorCode?: string;
}

interface CreateGhSocketHandlerOptions {
  credentials: GhSocketCredentialSource;
  /**
   * Base URL a request for `host` is sent to. Defaults to `https://<host>`;
   * tests point it at a fake upstream.
   */
  resolveUpstream?: (host: string) => string;
  fetch?: typeof fetch;
  /** Audit-line sink (one JSON object per request). */
  write?: (line: string) => void;
  now?: () => number;
}

const MAX_AUDIT_PATH = 512;

/** Largest GraphQL body read for org selection (gh's are a few KB). */
export const GH_SOCKET_MAX_GRAPHQL_BODY: number = 1024 * 1024;

/** The body when it fits in `max` bytes; null when it does not. */
async function readCappedBody(
  req: Request,
  max: number,
): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > max) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^(${LABEL}(?:\\.${LABEL})+)(?::(\\d{1,5}))?$`);
const IPV4 = /^\d+(?:\.\d+){3}$/;

/**
 * The normalised `Host` (lowercase, no trailing dot, optional port), or null
 * when it is missing or not a dotted hostname (IP literals, `localhost` and
 * single labels are refused).
 */
export function parseGhSocketHost(raw: string | null): string | null {
  if (!raw) return null;
  let host = raw.trim().toLowerCase();
  const colon = host.lastIndexOf(":");
  const name = colon < 0 ? host : host.slice(0, colon);
  if (name.endsWith(".")) {
    host = `${name.slice(0, -1)}${colon < 0 ? "" : host.slice(colon)}`;
  }
  if (host.length > 260) return null;
  const m = HOSTNAME.exec(host);
  if (!m) return null;
  if (IPV4.test(m[1] as string)) return null;
  if (m[2] !== undefined) {
    const port = Number(m[2]);
    if (port < 1 || port > 65_535) return null;
  }
  return host;
}

/** Whether `host` is a GitHub API host (exact name, no port). */
export function isGhApiHost(host: string): boolean {
  const h = parseGhSocketHost(host);
  return h !== null && GH_SOCKET_API_HOSTS.includes(h);
}

function message(status: number, text: string): Response {
  // `gh` prints the `message` field of an error body.
  return Response.json({ message: text }, { status });
}

/** The socket's request handler. Never throws. */
export function createGhSocketHandler(
  options: CreateGhSocketHandlerOptions,
): (req: Request) => Promise<Response> {
  const fetchFn = options.fetch ?? fetch;
  const resolveUpstream =
    options.resolveUpstream ?? ((host: string) => `https://${host}`);
  const write =
    options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = options.now ?? Date.now;

  return async (req) => {
    const started = now();
    let secrets: readonly string[] = [];
    try {
      secrets = options.credentials.secrets();
    } catch {
      // Redaction then covers nothing extra; the token itself is added below.
    }
    let redactor = createRedactor(secrets);
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const host = parseGhSocketHost(req.headers.get("host"));
    let credentialed = false;
    let errorCode: string | undefined;

    const finish = (decision: GhSocketDecision, status: number) => {
      const line: GhSocketAuditLine = {
        ts: new Date(started).toISOString(),
        event: "credential-broker.gh-socket",
        host: host === null ? null : redactor.text(host).slice(0, 255),
        method: method.slice(0, 16),
        path: redactor.text(url.pathname).slice(0, MAX_AUDIT_PATH),
        credentialed,
        decision,
        status,
        durationMs: Math.max(0, now() - started),
        ...(errorCode ? { errorCode } : {}),
      };
      try {
        write(JSON.stringify(line));
      } catch {
        // Auditing must not break the call.
      }
    };

    if (host === null) {
      finish("denied", 400);
      return message(400, "credential broker: host not allowed");
    }

    const headers = new Headers();
    req.headers.forEach((value, key) => {
      const k = key.toLowerCase();
      // Keep the length: uploads need it, and the body is streamed as is.
      if (k === "content-length" || !BROKER_DROP_REQUEST_HEADERS.has(k)) {
        headers.set(key, value);
      }
    });

    let forwardBody: BodyInit | null | undefined = req.body;
    if (GH_SOCKET_API_HOSTS.includes(host)) {
      const placeholder = parseGhPlaceholder(req.headers.get("authorization"));
      if (placeholder.kind === "invalid") {
        finish("denied", 400);
        return message(
          400,
          `credential broker: the GH_TOKEN override must be a GitHub org name: ${GH_OVERRIDE_HINT}`,
        );
      }
      let body: string | undefined;
      if (method === "POST" && url.pathname === "/graphql") {
        let bytes: Uint8Array | null;
        try {
          bytes = await readCappedBody(req, GH_SOCKET_MAX_GRAPHQL_BODY);
        } catch {
          finish("error", 400);
          return message(400, "credential broker: could not read the request");
        }
        if (bytes === null) {
          finish("denied", 413);
          return message(413, "credential broker: GraphQL request too large");
        }
        // The source reads the text; upstream gets the bytes unchanged.
        body = new TextDecoder().decode(bytes);
        forwardBody = bytes as Uint8Array<ArrayBuffer>;
        headers.delete("content-length");
      }
      let answer: GhSocketCredential;
      try {
        answer = await options.credentials.tokenFor({
          host,
          method,
          path: url.pathname,
          search: url.search,
          ...(body !== undefined ? { body } : {}),
          ...(placeholder.kind === "override"
            ? { override: placeholder.org }
            : {}),
        });
      } catch (err) {
        // The error text may hold a credential.
        errorCode = safeErrorCode(err, (s) => redactor.text(s));
        finish("error", 502);
        return message(502, "credential broker: credential lookup failed");
      }
      if (answer !== null && typeof answer === "object") {
        finish("denied", 403);
        return message(403, redactor.text(String(answer.refused)));
      }
      const token = answer;
      if (!token) {
        finish("unavailable", 503);
        return message(
          503,
          secrets.length === 0
            ? `credential broker: ${GH_NO_TOKEN_MARKER} (GitHub App auth is not active, or every installation is broken); check the Access card in the admin UI`
            : "credential broker: no credential available for this request",
        );
      }
      // The source's list may not hold this token yet.
      redactor = createRedactor([...secrets, token]);
      headers.set("authorization", `token ${token}`);
      credentialed = true;
    }

    let upstream: Response;
    try {
      const base = new URL(resolveUpstream(host));
      const prefix = base.pathname.replace(/\/+$/, "");
      base.pathname = `${prefix}${url.pathname}`;
      base.search = url.search;
      base.hash = "";
      const hasBody = method !== "GET" && method !== "HEAD";
      upstream = await fetchFn(base.toString(), {
        method,
        headers,
        body: hasBody ? forwardBody : undefined,
        redirect: "manual",
        ...(hasBody ? { duplex: "half" } : {}),
      } as RequestInit);
    } catch (err) {
      // The error text may echo the request (and so the credential).
      errorCode = safeErrorCode(err, (s) => redactor.text(s));
      finish("error", 502);
      return message(502, "credential broker: upstream request failed");
    }

    const outHeaders = new Headers();
    upstream.headers.forEach((value, key) => {
      if (!BROKER_DROP_RESPONSE_HEADERS.has(key.toLowerCase())) {
        outHeaders.append(key, redactor.text(value));
      }
    });
    finish(credentialed ? "allowed" : "forwarded", upstream.status);
    const body =
      upstream.body && method !== "HEAD"
        ? upstream.body.pipeThrough(redactor.stream())
        : null;
    return new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  };
}

// ─── App-token source ─────────────────────────────────────────────────────────

interface AppTokenGhCredentialOptions extends GhNodeOwnerResolverOptions {
  /** Shared resolver (and its ID cache); built from the options when absent. */
  resolver?: GhNodeOwnerResolver;
}

/**
 * The source over the broker's App tokens:
 * - No per-owner tokens (a pinned installation, or a default-only store such
 *   as a PAT): the default token for every request; nothing is parsed.
 * - One org: that org's token for every request (GitHub enforces the token's
 *   scope); an override naming another org is refused.
 * - Several orgs: the org the request names, else the org owning its node
 *   IDs, else the override; refused otherwise, and when it names two orgs
 *   (selectGhOrgToken). Never the default token, never another org's.
 */
export function appTokenGhCredentialSource(
  store: Pick<AppTokenStore, "tokenFor" | "secrets" | "snapshot">,
  options: AppTokenGhCredentialOptions = {},
): GhSocketCredentialSource {
  const resolver = options.resolver ?? new GhNodeOwnerResolver(options);
  return {
    async tokenFor(request) {
      const snapshot = store.snapshot();
      const owners = new Map(Object.entries(snapshot.ownerTokens));
      if (owners.size === 0) return store.tokenFor(null);
      const override = request.override ?? null;
      if (owners.size === 1) {
        const [org, token] = [...owners][0] as [string, string];
        if (override !== null && override !== org) {
          return {
            refused: `credential broker: no GitHub token for org '${override}' (held: ${org})`,
          };
        }
        return token;
      }
      return selectGhOrgToken({
        request,
        override,
        held: { owners, defaultToken: snapshot.defaultToken ?? null },
        resolver,
      });
    },
    secrets: () => store.secrets(),
  };
}

// ─── Listener ─────────────────────────────────────────────────────────────────

interface ServeGhSocketOptions extends CreateGhSocketHandlerOptions {
  /** Absolute path of the socket. Its directory is created 0700 if missing. */
  path: string;
}

export interface GhSocketServer {
  readonly path: string;
  stop(): Promise<void>;
}

function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("credential-broker: gh socket needs a POSIX uid");
  }
  return uid;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Checks (creating it if missing) that the socket's directory is a real
 * directory owned by this uid with no group or other access, so no other user
 * can reach or replace the socket.
 */
export function prepareGhSocketDir(path: string): void {
  if (!isAbsolute(path)) {
    throw new Error("credential-broker: gh socket path must be absolute");
  }
  const dir = dirname(path);
  if (!lstatOrNull(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory()) {
    throw new Error(
      `credential-broker: gh socket dir ${dir} is not a directory`,
    );
  }
  if (st.uid !== currentUid()) {
    throw new Error(`credential-broker: gh socket dir ${dir} is not ours`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `credential-broker: gh socket dir ${dir} must have no group or other access`,
    );
  }
  const existing = lstatOrNull(path);
  if (existing) {
    // A stale socket of ours from an earlier run; anything else is refused.
    if (!existing.isSocket() || existing.uid !== currentUid()) {
      throw new Error(
        `credential-broker: gh socket path ${path} exists and is not our socket`,
      );
    }
    unlinkSync(path);
  }
}

/** Serves the gh socket at `options.path` (mode 0600). */
export function serveGhSocket(options: ServeGhSocketOptions): GhSocketServer {
  prepareGhSocketDir(options.path);
  const handler = createGhSocketHandler(options);
  // The directory is 0700 already; the umask closes the gap before chmod.
  const previous = process.umask(0o177);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      // `idleTimeout` is not an option for unix servers (a silent upstream
      // of 11s was checked not to cut the request).
      unix: options.path,
      fetch: handler,
    });
  } finally {
    process.umask(previous);
  }
  chmodSync(options.path, 0o600);
  return {
    path: options.path,
    async stop() {
      // Bun removes the socket file when the server stops.
      await server.stop(true);
    },
  };
}
