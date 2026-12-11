/**
 * runtime/credential-broker.ts
 *
 * The credential broker's HTTP forwarder. It listens on loopback only and
 * serves `http://127.0.0.1:<port>/<route>/<path>`: for a known route whose
 * method/path policy allows the call, it forwards to `<upstream><path>` with
 * the route's credential in `Authorization: Bearer ...` (HTTP Basic for `git`
 * routes; any client-supplied Authorization is replaced), so the caller never
 * holds the value.
 *
 * - Policy: credential-broker-policy.ts. A disallowed call gets 403 and never
 *   reaches the upstream.
 * - Redaction: every route credential is removed from response bodies and
 *   headers (credential-broker-redact.ts); upstream errors become a generic
 *   502 whose text never includes the error.
 * - Audit: one JSON line per call (route, method, path without query,
 *   decision, status, duration). Never a header, query, body or credential.
 *
 * Runs inside the non-dumpable broker child (credential-broker-child.ts).
 */

import {
  type AppTokenStore,
  ownerFromRequest,
} from "./credential-broker-app-tokens.ts";
import { handleGhExec } from "./credential-broker-gh.ts";
import { gitBasicAuth, gitRequestAllowed } from "./credential-broker-git.ts";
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
  type SignedPushRunner,
} from "./credential-broker-signed-push.ts";
import { assertLoopbackHost, loopbackHostHeaders } from "./hardened-child.ts";

/** Default broker port; distinct from the health server (3459). */
export const CREDENTIAL_BROKER_DEFAULT_PORT: number = 3462;
export const CREDENTIAL_BROKER_DEFAULT_HOST: string = "127.0.0.1";

/** A route the broker serves. `credential` is a secret: never log it. */
export interface BrokerRoute {
  name: string;
  /**
   * `http` (default): any method/path the policy allows, bearer credential.
   * `git`: smart-HTTP forwarder (credential-broker-git.ts), Basic credential,
   * policy paths are repo scope, response bodies are passed through
   * unredacted (packfiles are binary; headers are still redacted).
   * `gh`: command broker (credential-broker-gh.ts): `POST /<route>/exec`
   * runs the real `gh` with the owner's token and streams framed output.
   */
  kind?: "http" | "git" | "gh";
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
}

export type CredentialBrokerDecision =
  | "allowed"
  | "denied"
  | "unknown-route"
  | "unavailable"
  | "error";

/** One audit line. Holds no header, query, body or credential. */
export interface CredentialBrokerAuditLine {
  ts: string;
  event: "credential-broker.request";
  route: string | null;
  method: string;
  path: string;
  decision: CredentialBrokerDecision;
  status: number;
  durationMs: number;
  /** `gh` routes only: the matched subcommand form (`pr view`); never an argument. */
  command?: string;
  /** Signed pushes only: the target `owner/repo` (never a secret). */
  target?: string;
  /** Signed pushes only: whether the push succeeded. */
  outcome?: "pushed" | "failed";
}

export interface CreateCredentialBrokerHandlerOptions {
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
  /** Path of the real `gh` for `gh` routes; resolved from PATH when absent. */
  ghBinary?: string;
  /** The agent workspace; a `gh` request cwd must be inside it (unset: denied). */
  ghWorkspaceDir?: string;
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

/** `GET` path listing the routes that currently hold a credential. */
export const BROKER_STATUS_PATH: string = "/_status";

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

    const finish = (
      decision: CredentialBrokerDecision,
      status: number,
      route: string | null,
      command?: string | null,
      push?: SignedPushAudit,
    ) => {
      const line: CredentialBrokerAuditLine = {
        ts: new Date(started).toISOString(),
        event: "credential-broker.request",
        route: route === null ? null : redactor.text(route).slice(0, 64),
        method: method.slice(0, 16),
        path: redactor.text(path).slice(0, MAX_AUDIT_PATH),
        decision,
        status,
        durationMs: Math.max(0, now() - started),
        ...(command ? { command: command.slice(0, 64) } : {}),
        ...(push
          ? {
              ...(push.target
                ? { target: redactor.text(push.target).slice(0, 140) }
                : {}),
              outcome: push.outcome,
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

    if (method === "GET" && url.pathname === BROKER_STATUS_PATH) {
      // Route names only, never a credential: lets the runtime redirect a
      // child to a route only when the broker can serve it.
      const tokensHeld = !(options.appTokens?.isEmpty ?? true);
      const names = routes
        .filter((r) =>
          r.credentialSource === "github-app" ? tokensHeld : !!r.credential,
        )
        .map((r) => r.name);
      finish("allowed", 200, null);
      return Response.json({ credentialed: names });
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
      finish("allowed", response.status, null, null, pushAudit);
      return response;
    }

    const route = routes.find((r) => r.name === routeName);
    if (!route) {
      finish("unknown-route", 404, routeName || null);
      return jsonError(404, "unknown credential route");
    }
    if (route.kind === "gh") {
      const out = await handleGhExec({
        route,
        req,
        path,
        appTokens: options.appTokens,
        redactor,
        ghBinary: options.ghBinary,
        workspaceDir: options.ghWorkspaceDir,
      });
      finish(out.decision, out.status, route.name, out.command);
      return out.response;
    }
    const isGit = route.kind === "git";
    const allowed =
      isSafeRoutePath(path) &&
      (isGit
        ? gitRequestAllowed(route.policy, method, path, url.search)
        : policyAllows(route.policy, method, path));
    if (!allowed) {
      finish("denied", 403, route.name);
      return jsonError(403, "forbidden by credential route policy");
    }
    const credential =
      route.credentialSource === "github-app"
        ? (options.appTokens?.tokenFor(
            ownerFromRequest(isGit ? "git" : "http", method, path, url.search),
          ) ?? null)
        : route.credential;
    if (!credential) {
      finish("unavailable", 503, route.name);
      return jsonError(503, "credential not available for this route");
    }

    const headers = new Headers();
    req.headers.forEach((value, key) => {
      if (!BROKER_DROP_REQUEST_HEADERS.has(key.toLowerCase())) {
        headers.set(key, value);
      }
    });
    // Overwrite, never append: the client's Authorization was dropped above.
    headers.set(
      "authorization",
      isGit ? gitBasicAuth(credential) : `Bearer ${credential}`,
    );

    let upstream: Response;
    try {
      const hasBody = method !== "GET" && method !== "HEAD";
      upstream = await fetchFn(joinUpstream(route.upstream, path, url.search), {
        method,
        headers,
        body: hasBody ? req.body : undefined,
        redirect: "manual",
        ...(hasBody ? { duplex: "half" } : {}),
      } as RequestInit);
    } catch {
      // The error text may echo the request (and so the credential).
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

export interface ServeCredentialBrokerOptions {
  routes: CreateCredentialBrokerHandlerOptions["routes"];
  appTokens?: CreateCredentialBrokerHandlerOptions["appTokens"];
  signedPush?: CreateCredentialBrokerHandlerOptions["signedPush"];
  fetch?: CreateCredentialBrokerHandlerOptions["fetch"];
  ghBinary?: CreateCredentialBrokerHandlerOptions["ghBinary"];
  ghWorkspaceDir?: CreateCredentialBrokerHandlerOptions["ghWorkspaceDir"];
  write?: CreateCredentialBrokerHandlerOptions["write"];
  now?: CreateCredentialBrokerHandlerOptions["now"];
  host?: string;
  /** 0 picks an ephemeral port. Defaults to CREDENTIAL_BROKER_DEFAULT_PORT. */
  port?: number;
}

export interface CredentialBrokerServer {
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
