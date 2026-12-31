/**
 * runtime/credential-broker.ts
 *
 * The credential broker's HTTP forwarder. It listens on loopback only and
 * serves `http://127.0.0.1:<port>/<route>/<path>`: for a known route whose
 * method/path policy allows the call, it forwards to `<upstream><path>` with
 * the route's credential in `Authorization: Bearer ...` (HTTP Basic for `git`
 * routes; any client-supplied Authorization is replaced), so the caller never
 * holds the value. An `npm` route has a second, public upstream that gets no
 * credential (credential-broker-npm.ts).
 *
 * - Policy: credential-broker-policy.ts. A disallowed call gets 403 and never
 *   reaches the upstream.
 * - Redaction: every route credential is removed from response bodies and
 *   headers (credential-broker-redact.ts); upstream errors become a generic
 *   502 whose text never includes the error.
 * - Audit: one JSON line per call (route, method, path without query,
 *   decision, status, duration, and on an upstream failure the error's code
 *   or name). Never a header, query, body, credential or error message.
 *
 * Runs inside the non-dumpable broker child (credential-broker-child.ts).
 */

import {
  type AppTokenStore,
  ownerFromRequest,
} from "./credential-broker-app-tokens.ts";
import { safeErrorCode } from "./credential-broker-error-code.ts";
import { gitBasicAuth, gitRequestAllowed } from "./credential-broker-git.ts";
import {
  type NpmTarget,
  npmRequestHeaders,
  resolveNpmTarget,
} from "./credential-broker-npm.ts";
import {
  type CredentialRoutePolicy,
  isSafeRoutePath,
  policyAllows,
} from "./credential-broker-policy.ts";
import { createRedactor } from "./credential-broker-redact.ts";
import {
  handleSignedPush,
  SIGNED_PUSH_PATH,
  type SignedPushAudit,
  type SignedPushFailureReason,
  type SignedPushRunner,
} from "./credential-broker-signed-push.ts";
import { assertLoopbackHost, loopbackHostHeaders } from "./hardened-child.ts";

/** Default broker port; distinct from the health server (3459). */
export const CREDENTIAL_BROKER_DEFAULT_PORT: number = 3462;
const CREDENTIAL_BROKER_DEFAULT_HOST: string = "127.0.0.1";

/** What an `npm` route holds beyond its private registry (`upstream`). */
export interface BrokerNpmSettings {
  /** Package scopes (`@name`) served by the private registry. */
  scopes: readonly string[];
  /** Registry for everything else; never sent a credential. */
  publicUpstream: string;
}

/** A route the broker serves. `credential` is a secret: never log it. */
export interface BrokerRoute {
  name: string;
  /**
   * `http` (default): any method/path the policy allows, bearer credential.
   * `git`: smart-HTTP forwarder (credential-broker-git.ts), Basic credential,
   * policy paths are repo scope, response bodies are passed through
   * unredacted (packfiles are binary; headers are still redacted).
   * `gh`: served on the broker's gh unix socket
   * (credential-broker-gh-socket.ts), never over this HTTP listener.
   * `npm`: read-only package registry (credential-broker-npm.ts).
   */
  kind?: "http" | "git" | "gh" | "npm";
  /** Base URL; the request path below the route name is appended to it. */
  upstream: string;
  policy: CredentialRoutePolicy;
  /** The value sent as the bearer token; null when it is not available. */
  credential: string | null;
  /**
   * `github-app`: the credential is the GitHub App installation token of the
   * request's owner, taken from the broker's in-memory token store
   * (credential-broker-app-tokens.ts) instead of `credential`.
   */
  credentialSource?: "github-app";
  /** `npm` routes only. */
  npm?: BrokerNpmSettings;
}

type CredentialBrokerDecision =
  | "allowed"
  | "denied"
  | "unknown-route"
  | "unavailable"
  | "error";

/** One audit line. Holds no header, query, body or credential. */
interface CredentialBrokerAuditLine {
  ts: string;
  event: "credential-broker.request";
  route: string | null;
  /** Present only when the request matched a `git` route. */
  kind?: "git";
  method: string;
  path: string;
  decision: CredentialBrokerDecision;
  status: number;
  durationMs: number;
  /** Failed upstream calls only: the error's code, or its name. */
  errorCode?: string;
  /** Caller run id from `X-Agent-Run-Id`; present only when valid. */
  agent_run?: string;
  /** First `User-Agent` product token, lowercased; present only when valid. */
  ua?: string;
  /** Signed pushes only: the target `owner/repo` (never a secret). */
  target?: string;
  /** Signed pushes only: whether the push succeeded. */
  outcome?: "pushed" | "failed";
  /** Failed signed pushes only: a fixed enum, never message text. */
  reason?: SignedPushFailureReason;
}

interface CreateCredentialBrokerHandlerOptions {
  /** The current routes; read per request so a refresh applies at once. */
  routes: () => readonly BrokerRoute[];
  /** In-memory GitHub App tokens, for routes with source `github-app`. */
  appTokens?: Pick<AppTokenStore, "tokenFor" | "secrets" | "isEmpty">;
  /**
   * Runs signed pushes for `POST /_signed-push` (credential-broker-signed-push.ts).
   * Absent: the endpoint is not served.
   */
  signedPush?: SignedPushRunner;
  /**
   * Host header values to accept (DNS-rebinding protection). An empty list
   * skips the check.
   */
  allowedHosts?: () => readonly string[];
  fetch?: typeof fetch;
  /** Audit-line sink (one JSON object per call). */
  write?: (line: string) => void;
  now?: () => number;
}

/** Request headers never forwarded: hop-by-hop, auth, host and method-override. */
export const BROKER_DROP_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
  // Method-override headers would let a client bypass the method allowlist.
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
]);

/** Response headers dropped: the body is decoded and may change length. */
export const BROKER_DROP_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
]);

const MAX_AUDIT_PATH = 512;

/** Request header the runtime sets so a denial can be traced to a run. */
const AGENT_RUN_HEADER = "x-agent-run-id";
const AGENT_RUN_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UA_PATTERN = /^[a-z0-9._-]{1,32}$/;

/** The run id when it is 1-64 chars of `[A-Za-z0-9_-]`, else undefined. */
export function sanitizeAgentRun(value: string | null): string | undefined {
  return value !== null && AGENT_RUN_PATTERN.test(value) ? value : undefined;
}

/** The lowercased first product token of a User-Agent, if it is a safe token. */
export function sanitizeUserAgent(value: string | null): string | undefined {
  if (value === null) return undefined;
  const product = (value.trim().split(/[\s/]/, 1)[0] ?? "").toLowerCase();
  return UA_PATTERN.test(product) ? product : undefined;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function joinUpstream(upstream: string, path: string, search: string): string {
  const base = new URL(upstream);
  const prefix = base.pathname.replace(/\/+$/, "");
  base.pathname = `${prefix}${path}`;
  base.search = search;
  base.hash = "";
  return base.toString();
}

/** The broker's request handler. Never throws. */
export function createCredentialBrokerHandler(
  options: CreateCredentialBrokerHandlerOptions,
): (req: Request) => Promise<Response> {
  const fetchFn = options.fetch ?? fetch;
  const write =
    options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = options.now ?? Date.now;

  return async (req) => {
    const started = now();
    const routes = options.routes();
    const redactor = createRedactor([
      ...routes.map((r) => r.credential),
      ...(options.appTokens?.secrets() ?? []),
    ]);
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const slash = url.pathname.indexOf("/", 1);
    const routeName =
      slash < 0 ? url.pathname.slice(1) : url.pathname.slice(1, slash);
    const path = slash < 0 ? "/" : url.pathname.slice(slash);

    const agentRun = sanitizeAgentRun(req.headers.get(AGENT_RUN_HEADER));
    const ua = sanitizeUserAgent(req.headers.get("user-agent"));

    // Set once a route matches; stays false for host and signed-push lines.
    let isGit = false;
    let errorCode: string | undefined;

    const finish = (
      decision: CredentialBrokerDecision,
      status: number,
      route: string | null,
      push?: SignedPushAudit,
    ) => {
      const line: CredentialBrokerAuditLine = {
        ts: new Date(started).toISOString(),
        event: "credential-broker.request",
        route: route === null ? null : redactor.text(route).slice(0, 64),
        ...(isGit ? { kind: "git" } : {}),
        method: method.slice(0, 16),
        path: redactor.text(path).slice(0, MAX_AUDIT_PATH),
        decision,
        status,
        durationMs: Math.max(0, now() - started),
        ...(errorCode ? { errorCode } : {}),
        ...(agentRun ? { agent_run: agentRun } : {}),
        ...(ua ? { ua } : {}),
        ...(push
          ? {
              ...(push.target
                ? { target: redactor.text(push.target).slice(0, 140) }
                : {}),
              outcome: push.outcome,
              ...(push.outcome === "failed" && push.reason
                ? { reason: push.reason }
                : {}),
            }
          : {}),
      };
      try {
        write(JSON.stringify(line));
      } catch {
        // Auditing must not break the call.
      }
    };

    const allowedHosts = options.allowedHosts?.() ?? [];
    if (
      allowedHosts.length > 0 &&
      !allowedHosts.includes(req.headers.get("host") ?? "")
    ) {
      finish("denied", 403, null);
      return jsonError(403, "host not allowed");
    }

    if (
      options.signedPush &&
      options.appTokens &&
      url.pathname === SIGNED_PUSH_PATH
    ) {
      let pushAudit: SignedPushAudit | undefined;
      const response = await handleSignedPush(req, {
        onAudit: (a) => {
          pushAudit = a;
        },
        appTokens: options.appTokens,
        run: options.signedPush,
        redact: (s) => redactor.text(s),
        routes: routes
          .filter(
            (r) => r.kind === "git" && r.credentialSource === "github-app",
          )
          .map((r) => ({ name: r.name, policy: r.policy })),
        brokerOrigin: url.origin,
      });
      finish("allowed", response.status, null, pushAudit);
      return response;
    }

    const route = routes.find((r) => r.name === routeName && r.kind !== "gh");
    if (!route) {
      finish("unknown-route", 404, routeName || null);
      return jsonError(404, "unknown credential route");
    }
    isGit = route.kind === "git";
    const isNpm = route.kind === "npm";
    // npm paths have their own safety rules (an encoded scope separator) and
    // are read-only whatever the policy says.
    let npmTarget: NpmTarget | null = null;
    if (isNpm && route.npm && (method === "GET" || method === "HEAD")) {
      npmTarget = resolveNpmTarget(path, route.npm.scopes, route.upstream);
    }
    const allowed = isNpm
      ? npmTarget !== null && policyAllows(route.policy, method, npmTarget.path)
      : isSafeRoutePath(path) &&
        (isGit
          ? gitRequestAllowed(route.policy, method, path, url.search)
          : policyAllows(route.policy, method, path));
    if (!allowed) {
      finish("denied", 403, route.name);
      return jsonError(403, "forbidden by credential route policy");
    }
    // The public registry is called with no credential, so needs none.
    const isPublic = npmTarget !== null && !npmTarget.isPrivate;
    const credential =
      route.credentialSource === "github-app"
        ? (options.appTokens?.tokenFor(
            ownerFromRequest(isGit ? "git" : "http", method, path, url.search),
          ) ?? null)
        : route.credential;
    if (!isPublic && !credential) {
      finish("unavailable", 503, route.name);
      return jsonError(
        503,
        `credential not available for route "${route.name}"`,
      );
    }

    const headers = isNpm ? npmRequestHeaders(req.headers) : new Headers();
    if (!isNpm) {
      req.headers.forEach((value, key) => {
        if (!BROKER_DROP_REQUEST_HEADERS.has(key.toLowerCase())) {
          headers.set(key, value);
        }
      });
    }
    // Overwrite, never append: the client's Authorization was dropped above.
    if (!isPublic && credential) {
      headers.set(
        "authorization",
        isGit ? gitBasicAuth(credential) : `Bearer ${credential}`,
      );
    }
    const base =
      isPublic && route.npm ? route.npm.publicUpstream : route.upstream;

    let upstream: Response;
    try {
      const hasBody = method !== "GET" && method !== "HEAD";
      const target = joinUpstream(base, npmTarget?.path ?? path, url.search);
      upstream = await fetchFn(target, {
        method,
        headers,
        body: hasBody ? req.body : undefined,
        redirect: "manual",
        ...(hasBody ? { duplex: "half" } : {}),
      } as RequestInit);
    } catch (err) {
      // The error text may echo the request (and so the credential).
      errorCode = safeErrorCode(err, (s) => redactor.text(s));
      finish("error", 502, route.name);
      return jsonError(502, "upstream request failed");
    }

    const outHeaders = new Headers();
    upstream.headers.forEach((value, key) => {
      if (!BROKER_DROP_RESPONSE_HEADERS.has(key.toLowerCase())) {
        outHeaders.append(key, redactor.text(value));
      }
    });
    finish("allowed", upstream.status, route.name);
    const body =
      upstream.body && method !== "HEAD"
        ? isGit
          ? upstream.body
          : upstream.body.pipeThrough(redactor.stream())
        : null;
    return new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  };
}

// ─── Listener ─────────────────────────────────────────────────────────────────

interface ServeCredentialBrokerOptions {
  routes: CreateCredentialBrokerHandlerOptions["routes"];
  appTokens?: CreateCredentialBrokerHandlerOptions["appTokens"];
  signedPush?: CreateCredentialBrokerHandlerOptions["signedPush"];
  fetch?: CreateCredentialBrokerHandlerOptions["fetch"];
  write?: CreateCredentialBrokerHandlerOptions["write"];
  now?: CreateCredentialBrokerHandlerOptions["now"];
  host?: string;
  /** 0 picks an ephemeral port. Defaults to CREDENTIAL_BROKER_DEFAULT_PORT. */
  port?: number;
}

interface CredentialBrokerServer {
  readonly port: number;
  stop(): Promise<void>;
}

/** Serves the broker on a loopback host; throws for any other host. */
export function serveCredentialBroker(
  options: ServeCredentialBrokerOptions,
): CredentialBrokerServer {
  const host = assertLoopbackHost(
    options.host ?? CREDENTIAL_BROKER_DEFAULT_HOST,
    "credential-broker",
  );
  let allowedHosts: string[] = [];
  const handler = createCredentialBrokerHandler({
    ...options,
    allowedHosts: () => allowedHosts,
  });
  const server = Bun.serve({
    hostname: host,
    port: options.port ?? CREDENTIAL_BROKER_DEFAULT_PORT,
    // Long uploads/downloads must not be cut.
    idleTimeout: 0,
    fetch: handler,
  });
  const port = server.port as number;
  allowedHosts = loopbackHostHeaders(host, port);
  return {
    port,
    async stop() {
      await server.stop(true);
    },
  };
}
