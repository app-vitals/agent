/**
 * runtime/hardened-child-sentry.ts
 *
 * Sentry for the hardened children (credential broker, MCP proxy). The DSN and
 * environment name arrive through the child env allowlist (an ingest-only key,
 * not a credential). Events are minimal: the service and agent id tags, an
 * error, and nothing else: no request data, no env, no breadcrumbs. The agent
 * id is only known after the handoff, so it is tagged then.
 */

import { buildSentryInitOptions } from "@app-vitals/agent-lib/sentry";
import type { BunOptions } from "@sentry/bun";
import * as Sentry from "@sentry/bun";

export interface ChildSentryClient {
  init: (options: Record<string, unknown>) => void;
  setTag: (key: string, value: string) => void;
  captureException: (err: unknown) => void;
  flush: (timeoutMs?: number) => Promise<unknown>;
}

export type ChildService = "credential-broker" | "mcp-proxy";

const FLUSH_TIMEOUT_MS = 2_000;

/** Drops everything but the error: no request, env, user, breadcrumbs or extras. */
export function stripChildEvent<T extends Record<string, unknown>>(
  event: T,
): T {
  const {
    request: _request,
    user: _user,
    breadcrumbs: _breadcrumbs,
    extra: _extra,
    contexts: _contexts,
    ...rest
  } = event;
  return rest as unknown as T;
}

/**
 * Everything off: a hardened child sends only the error and its tags. v11 collects everything when
 * `dataCollection` is unset, so the baseline is explicit (the pre-v11 `sendDefaultPii: false` set).
 */
const CHILD_DATA_COLLECTION: NonNullable<BunOptions["dataCollection"]> = {
  userInfo: false,
  cookies: false,
  urlQueryParams: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [],
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  graphQL: { document: false, variables: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 7,
};

/**
 * Initializes Sentry; returns false (and never calls init) when no DSN is set.
 * Console capture, logs, default integrations (HTTP server request capture)
 * and PII are all off.
 */
export function initChildSentry(
  service: ChildService,
  client: ChildSentryClient = Sentry as unknown as ChildSentryClient,
): boolean {
  const base = buildSentryInitOptions({ service });
  if (!base) return false;
  client.init({
    dsn: base.dsn,
    environment: base.environment,
    initialScope: base.initialScope,
    defaultIntegrations: false,
    integrations: [],
    traceLifecycle: "static",
    dataCollection: CHILD_DATA_COLLECTION,
    maxBreadcrumbs: 0,
    beforeSend: (event: Record<string, unknown>) => stripChildEvent(event),
  });
  return true;
}

/** The handoff field tagChildAgent reads; the other fields are secrets. */
export interface ChildAgentHandoff {
  agentId: string;
}

/**
 * Tags later events with the agent id, once the handoff has delivered it.
 * Takes the whole handoff so the field read is fixed here, not by each main.
 */
export function tagChildAgent(
  handoff: ChildAgentHandoff,
  client: ChildSentryClient = Sentry as unknown as ChildSentryClient,
): void {
  client.setTag("agent_id", handoff.agentId);
}

/** Captures a fatal error and waits briefly for it to be sent. */
export async function captureChildFatal(
  err: unknown,
  client: ChildSentryClient = Sentry as unknown as ChildSentryClient,
): Promise<void> {
  try {
    client.captureException(err);
    await client.flush(FLUSH_TIMEOUT_MS);
  } catch {
    // Reporting must never mask the original exit.
  }
}

/** Captures uncaught errors and unhandled rejections, then exits non-zero. */
export function installChildFatalHandlers(
  client: ChildSentryClient = Sentry as unknown as ChildSentryClient,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  const onFatal = (err: unknown) => {
    void captureChildFatal(err, client).then(() => exit(1));
  };
  process.on("uncaughtException", onFatal);
  process.on("unhandledRejection", onFatal);
}
