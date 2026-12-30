/**
 * runtime/credential-broker-main.ts
 *
 * Entry point of the credential broker child, spawned by the runtime's
 * CredentialBrokerSupervisor (credential-broker-supervisor.ts) as
 * `bun credential-broker-main.ts` with a minimal env. The runtime key arrives
 * on stdin after this process has made itself non-dumpable; see
 * credential-broker-child.ts for the sequence.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import { runBrokerChild, startBroker } from "./credential-broker-child.ts";
import { createBrokerAuditReporter } from "./credential-broker-sentry.ts";
import {
  captureChildFatal,
  initChildSentry,
  installChildFatalHandlers,
  tagChildAgent,
  tagChildIdentity,
} from "./hardened-child-sentry.ts";
import { encodeChildEvent } from "./mcp-proxy-protocol.ts";
import { hardenBrokerProcess } from "./process-hardening.ts";

const sentryOn = initChildSentry("credential-broker");
installChildFatalHandlers();

try {
  await runBrokerChild({
    harden: () => hardenBrokerProcess(),
    stdin: Bun.stdin.stream(),
    emit: (event) => process.stdout.write(encodeChildEvent(event)),
    start: (handoff) => {
      tagChildAgent(handoff);
      return startBroker(handoff, {
        reportAudit: sentryOn ? createBrokerAuditReporter() : undefined,
      });
    },
    onIdentity: (identity) => tagChildIdentity(identity),
  });
  process.exit(0);
} catch (err) {
  // Messages from this path never carry the handoff or a credential.
  console.error(`[credential-broker] exiting: ${errorMessage(err)}`);
  await captureChildFatal(err);
  process.exit(1);
}
