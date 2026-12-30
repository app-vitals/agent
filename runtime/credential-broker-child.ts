/**
 * runtime/credential-broker-child.ts
 *
 * The credential broker child process (entry: credential-broker-main.ts),
 * started by the runtime's CredentialBrokerSupervisor. It runs the shared
 * hardened-child protocol (hardened-child.ts): non-dumpable first, then the
 * handoff (admin URL, agent id, runtime key, port) from stdin, then its
 * routes from the admin resolved endpoint and the loopback forwarder
 * (credential-broker.ts), plus the gh unix socket
 * (credential-broker-gh-socket.ts) when the handoff names one. Each
 * `refresh` re-fetches the routes.
 *
 * stdout carries protocol events only; logs and audit lines go to stderr.
 */

import type { AgentIdentity } from "@app-vitals/agent-lib/sentry";
import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { serveCredentialBroker } from "./credential-broker.ts";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import {
  appTokenGhCredentialSource,
  type GhSocketServer,
  serveGhSocket,
} from "./credential-broker-gh-socket.ts";
import {
  type BrokerHandoff,
  parseBrokerHandoff,
  parseTokensCommand,
} from "./credential-broker-protocol.ts";
import { AdminCredentialRouteRegistry } from "./credential-broker-routes.ts";
import { createWorkerSignedPushRunner } from "./credential-broker-signed-push.ts";
import {
  type RunningHardenedService,
  runHardenedChild,
} from "./hardened-child.ts";
import type { ChildEvent } from "./mcp-proxy-protocol.ts";

interface BrokerChildDeps {
  /** Makes this process non-dumpable; throws when it cannot. */
  harden(): void;
  stdin: ReadableStream<Uint8Array>;
  emit(event: ChildEvent): void;
  start(handoff: BrokerHandoff): Promise<RunningHardenedService>;
  onIdentity?(identity: AgentIdentity): void;
}

/** Runs the broker child protocol; resolves when stdin closes. */
export function runBrokerChild(deps: BrokerChildDeps): Promise<void> {
  return runHardenedChild({
    ...deps,
    parseHandoff: parseBrokerHandoff,
    label: "credential-broker",
  });
}

interface StartBrokerOptions {
  fetch?: typeof fetch;
  log?: (message: string) => void;
  /** Audit-line sink; defaults to stderr (stdout is the protocol channel). */
  write?: (line: string) => void;
  /** Also receives each audit line (Sentry reporting); absent: none. */
  reportAudit?: (line: string) => void;
}

/** Builds the real broker: admin-backed routes and the loopback forwarder. */
export async function startBroker(
  handoff: BrokerHandoff,
  options: StartBrokerOptions = {},
): Promise<RunningHardenedService> {
  const log = options.log ?? ((m: string) => console.error(m));
  const baseWrite =
    options.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const write = options.reportAudit
    ? (line: string) => {
        try {
          baseWrite(line);
        } finally {
          options.reportAudit?.(line);
        }
      }
    : baseWrite;
  const registry = new AdminCredentialRouteRegistry({
    apiUrl: handoff.apiUrl,
    agentId: handoff.agentId,
    apiKey: handoff.apiKey,
    runtimeEnv: handoff.runtimeEnv,
    fetch: options.fetch,
    log,
  });
  await registry.refresh();
  // GitHub App tokens live in this process only; the runtime pushes them.
  const appTokens = new AppTokenStore(handoff.appTokens);
  const server = serveCredentialBroker({
    routes: () => registry.routes(),
    appTokens,
    signedPush: createWorkerSignedPushRunner(),
    port: handoff.port,
    fetch: options.fetch,
    write,
  });
  // The gh socket only when configured; a failure leaves the HTTP broker up.
  let ghSocket: GhSocketServer | null = null;
  if (handoff.ghSocketPath) {
    try {
      ghSocket = serveGhSocket({
        path: handoff.ghSocketPath,
        credentials: appTokenGhCredentialSource(appTokens, {
          fetch: options.fetch,
        }),
        fetch: options.fetch,
        write,
      });
      log(`[credential-broker] gh socket listening at ${ghSocket.path}`);
    } catch (err) {
      log(`[credential-broker] gh socket not started: ${errorMessage(err)}`);
    }
  }
  return {
    port: server.port,
    async refresh() {
      await registry.refresh();
    },
    command(line) {
      const snapshot = parseTokensCommand(line);
      if (snapshot) appTokens.replace(snapshot);
    },
    async close() {
      await ghSocket?.stop();
      await server.stop();
    },
  };
}
