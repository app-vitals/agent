/**
 * runtime/credential-broker-protocol.ts
 *
 * The broker's stdin handoff. Child events (`locked`, `ready`, `refreshed`)
 * and the `refresh` command are the same line protocol as the MCP proxy
 * (mcp-proxy-protocol.ts); only the handoff differs: it also carries the
 * port to bind (non-secret, but kept off argv so argv stays fixed).
 */

import type { AppTokenSnapshot } from "./credential-broker-app-tokens.ts";

/**
 * Env var names the runtime may hand the broker. In-cluster agents hold these
 * two only in the pod env, not in the agent env bundle, so an `agent-env:`
 * route naming one resolves to no value in admin. Nothing else (in
 * particular not the runtime agent key) may travel this way.
 */
export const BROKER_RUNTIME_ENV_NAMES: readonly string[] = [
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_CHAT_SERVICE_TOKEN",
];

/** The allowlisted, non-empty entries of `env`. */
export function pickBrokerRuntimeEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of BROKER_RUNTIME_ENV_NAMES) {
    const v = env[name];
    if (typeof v === "string" && v !== "") out[name] = v;
  }
  return out;
}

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
  /** Allowlisted runtime env values (secrets); see BROKER_RUNTIME_ENV_NAMES. */
  runtimeEnv?: Record<string, string>;
  /**
   * Absolute path of the unix socket the real `gh` sends requests to
   * (credential-broker-gh-socket.ts); absent: no socket is served.
   */
  ghSocketPath?: string;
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

function hasKeys(o: object): boolean {
  return Object.keys(o).length > 0;
}

export function encodeBrokerHandoff(handoff: BrokerHandoff): string {
  const runtimeEnv = pickBrokerRuntimeEnv(handoff.runtimeEnv ?? {});
  return `${JSON.stringify({
    apiUrl: handoff.apiUrl,
    agentId: handoff.agentId,
    apiKey: handoff.apiKey,
    port: handoff.port,
    ...(handoff.appTokens ? { appTokens: handoff.appTokens } : {}),
    ...(handoff.workspaceDir ? { workspaceDir: handoff.workspaceDir } : {}),
    ...(hasKeys(runtimeEnv) ? { runtimeEnv } : {}),
    ...(handoff.ghSocketPath ? { ghSocketPath: handoff.ghSocketPath } : {}),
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
  if (
    v.ghSocketPath !== undefined &&
    (typeof v.ghSocketPath !== "string" || !v.ghSocketPath.startsWith("/"))
  ) {
    throw new Error(
      "credential-broker: handoff.ghSocketPath must be an absolute path",
    );
  }
  let runtimeEnv: Record<string, string> = {};
  if (v.runtimeEnv !== undefined) {
    const e = v.runtimeEnv;
    if (
      typeof e !== "object" ||
      e === null ||
      Array.isArray(e) ||
      !Object.values(e).every((x) => typeof x === "string")
    ) {
      throw new Error("credential-broker: handoff.runtimeEnv is malformed");
    }
    // Only allowlisted names are kept, whatever the sender put in.
    runtimeEnv = pickBrokerRuntimeEnv(e as Record<string, string>);
  }
  return {
    apiUrl: v.apiUrl as string,
    agentId: v.agentId as string,
    apiKey: v.apiKey as string,
    port,
    ...(v.appTokens ? { appTokens: v.appTokens as AppTokenSnapshot } : {}),
    ...(v.workspaceDir ? { workspaceDir: v.workspaceDir as string } : {}),
    ...(hasKeys(runtimeEnv) ? { runtimeEnv } : {}),
    ...(v.ghSocketPath ? { ghSocketPath: v.ghSocketPath as string } : {}),
  };
}
