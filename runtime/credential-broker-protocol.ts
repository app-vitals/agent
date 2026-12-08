/**
 * runtime/credential-broker-protocol.ts
 *
 * The broker's stdin handoff. Child events (`locked`, `ready`, `refreshed`)
 * and the `refresh` command are the same line protocol as the MCP proxy
 * (mcp-proxy-protocol.ts); only the handoff differs: it also carries the
 * port to bind (non-secret, but kept off argv so argv stays fixed).
 */

/** What the broker child needs. `apiKey` is a secret. */
export interface BrokerHandoff {
  apiUrl: string;
  agentId: string;
  apiKey: string;
  /** Loopback port to bind; 0 picks an ephemeral port. */
  port: number;
}

export function encodeBrokerHandoff(handoff: BrokerHandoff): string {
  return `${JSON.stringify({
    apiUrl: handoff.apiUrl,
    agentId: handoff.agentId,
    apiKey: handoff.apiKey,
    port: handoff.port,
  })}\n`;
}

/** Parses the handoff line. Error messages never contain the input. */
export function parseBrokerHandoff(line: string): BrokerHandoff {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error("credential-broker: handoff is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("credential-broker: handoff must be an object");
  }
  const v = value as Record<string, unknown>;
  for (const field of ["apiUrl", "agentId", "apiKey"] as const) {
    if (typeof v[field] !== "string" || v[field] === "") {
      throw new Error(
        `credential-broker: handoff.${field} must be a non-empty string`,
      );
    }
  }
  const port = v.port;
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65_535
  ) {
    throw new Error("credential-broker: handoff.port must be a valid port");
  }
  return {
    apiUrl: v.apiUrl as string,
    agentId: v.agentId as string,
    apiKey: v.apiKey as string,
    port,
  };
}
