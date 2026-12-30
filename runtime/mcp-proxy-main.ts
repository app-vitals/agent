/**
 * runtime/mcp-proxy-main.ts
 *
 * Entry point of the MCP proxy child, spawned by the runtime's
 * McpProxySupervisor (mcp-proxy-supervisor.ts) as `bun mcp-proxy-main.ts`
 * with a minimal env. The runtime key arrives on stdin after this process has
 * made itself non-dumpable; see mcp-proxy-child.ts for the sequence.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import {
  captureChildFatal,
  initChildSentry,
  installChildFatalHandlers,
  tagChildAgent,
  tagChildIdentity,
} from "./hardened-child-sentry.ts";
import { runProxyChild, startProxy } from "./mcp-proxy-child.ts";
import { encodeChildEvent } from "./mcp-proxy-protocol.ts";
import { makeProcessNonDumpable } from "./process-hardening.ts";

initChildSentry("mcp-proxy");
installChildFatalHandlers();

try {
  await runProxyChild({
    harden: () => makeProcessNonDumpable(),
    stdin: Bun.stdin.stream(),
    emit: (event) => process.stdout.write(encodeChildEvent(event)),
    start: (handoff) => {
      tagChildAgent(handoff);
      return startProxy(handoff);
    },
    onIdentity: (identity) => tagChildIdentity(identity),
  });
  process.exit(0);
} catch (err) {
  // Messages from this path never carry the handoff or a credential.
  console.error(`[mcp-proxy] exiting: ${errorMessage(err)}`);
  await captureChildFatal(err);
  process.exit(1);
}
