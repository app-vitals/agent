/**
 * runtime/credential-broker-protocol.ts
 *
 * The broker's stdin handoff. Child events (`locked`, `ready`, `refreshed`)
 * and the `refresh` command are the same line protocol as the MCP proxy
 * (mcp-proxy-protocol.ts); only the handoff differs: it also carries the
 * port to bind (non-secret, but kept off argv so argv stays fixed).
 */

import type { AppTokenSnapshot } from "./credential-broker-app-tokens.ts";

/** What the broker child needs. `apiKey` is a secret. */
export interface BrokerHandoff {
  apiUrl: string;
  agentId: string;
  apiKey: string;
  /** Loopback port to bind; 0 picks an ephemeral port. */
  port: number;
  /** GitHub App tokens held so far (secrets); later ones arrive as `tokens` lines. */
  appTokens?: AppTokenSnapshot;
  /** The agent workspace, for the `gh` route kind's cwd check (non-secret). */
  workspaceDir?: string;
}

/** Prefix of the stdin line carrying the full GitHub App token snapshot. */
export const TOKENS_COMMAND_PREFIX: string = "tokens ";

function isSnapshot(v: unknown): v is AppTokenSnapshot {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const s = v as Record<string, unknown>;
  if (s.defaultToken !== undefined && typeof s.defaultToken !== "string") {
    return false;
  }
  const owners = s.ownerTokens;
  return (
    typeof owners === "object" &&
    owners !== null &&
    !Array.isArray(owners) &&
    Object.values(owners).every((t) => typeof t === "string")
  );
}

export function encodeTokensCommand(snapshot: AppTokenSnapshot): string {
  return `${TOKENS_COMMAND_PREFIX}${JSON.stringify(snapshot)}\n`;
}

/** Parses a `tokens` line; null when it is not one or is malformed. */
export function parseTokensCommand(line: string): AppTokenSnapshot | null {
  if (!line.startsWith(TOKENS_COMMAND_PREFIX)) return null;
  try {
    const v: unknown = JSON.parse(line.slice(TOKENS_COMMAND_PREFIX.length));
    return isSnapshot(v) ? v : null;
  } catch {
    return null;
  }
}

export function encodeBrokerHandoff(handoff: BrokerHandoff): string {
  return `${JSON.stringify({
    apiUrl: handoff.apiUrl,
    agentId: handoff.agentId,
    apiKey: handoff.apiKey,
    port: handoff.port,
    ...(handoff.appTokens ? { appTokens: handoff.appTokens } : {}),
    ...(handoff.workspaceDir ? { workspaceDir: handoff.workspaceDir } : {}),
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
  if (v.appTokens !== undefined && !isSnapshot(v.appTokens)) {
    throw new Error("credential-broker: handoff.appTokens is malformed");
  }
  if (
    v.workspaceDir !== undefined &&
    (typeof v.workspaceDir !== "string" || !v.workspaceDir.startsWith("/"))
  ) {
    throw new Error(
      "credential-broker: handoff.workspaceDir must be an absolute path",
    );
  }
  return {
    apiUrl: v.apiUrl as string,
    agentId: v.agentId as string,
    apiKey: v.apiKey as string,
    port,
    ...(v.appTokens ? { appTokens: v.appTokens as AppTokenSnapshot } : {}),
    ...(v.workspaceDir ? { workspaceDir: v.workspaceDir as string } : {}),
  };
}
