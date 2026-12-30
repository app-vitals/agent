/**
 * runtime/mcp-proxy-protocol.ts
 *
 * The line protocol between the runtime (mcp-proxy-supervisor.ts) and the MCP
 * proxy child (mcp-proxy-child.ts). Everything travels over the child's stdio
 * pipes, never env or argv:
 *
 * - child → runtime (stdout, one JSON object per line): `locked` once the child
 *   is non-dumpable, `ready` with its loopback port, `refreshed` after each
 *   refresh.
 * - runtime → child (stdin): the first line is the handoff (admin URL, agent id,
 *   the runtime key and, when the agent has one, the Slack bot token), sent only after `locked` has been verified; each
 *   later `refresh` line makes the child re-fetch its registry. Closing stdin
 *   (the runtime is gone) makes the child exit.
 */

import {
  type AgentIdentity,
  readAgentIdentity,
} from "@app-vitals/agent-lib/sentry";

/** What the proxy child needs to fetch its registry. `apiKey` is a secret. */
export interface ProxyHandoff extends AgentIdentity {
  apiUrl: string;
  agentId: string;
  apiKey: string;
  /** The runtime's Slack bot token, when it has one. A secret. */
  slackBotToken?: string;
}

export type ChildEvent =
  | { type: "locked" }
  | { type: "ready"; port: number }
  | { type: "refreshed" };

/** The stdin line asking the child to re-fetch its registry. */
export const REFRESH_COMMAND: string = "refresh";

const IDENTITY_COMMAND_PREFIX = "identity ";

/** The stdin line giving a running child the current agent name and account. */
export function encodeIdentityCommand(identity: AgentIdentity): string {
  return `${IDENTITY_COMMAND_PREFIX}${JSON.stringify(readAgentIdentity(identity))}`;
}

/** The identity on an `identity` line; null for any other or malformed line. */
export function parseIdentityCommand(line: string): AgentIdentity | null {
  if (!line.startsWith(IDENTITY_COMMAND_PREFIX)) return null;
  try {
    const value: unknown = JSON.parse(
      line.slice(IDENTITY_COMMAND_PREFIX.length),
    );
    if (typeof value !== "object" || value === null) return null;
    return readAgentIdentity(value);
  } catch {
    return null;
  }
}

export function encodeHandoff(handoff: ProxyHandoff): string {
  return `${JSON.stringify({
    apiUrl: handoff.apiUrl,
    agentId: handoff.agentId,
    apiKey: handoff.apiKey,
    ...(handoff.slackBotToken ? { slackBotToken: handoff.slackBotToken } : {}),
    ...readAgentIdentity(handoff),
  })}\n`;
}

/** Parses the handoff line. Error messages never contain the input. */
export function parseHandoff(line: string): ProxyHandoff {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error("mcp-proxy: handoff is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("mcp-proxy: handoff must be an object");
  }
  const v = value as Record<string, unknown>;
  for (const field of ["apiUrl", "agentId", "apiKey"] as const) {
    if (typeof v[field] !== "string" || v[field] === "") {
      throw new Error(`mcp-proxy: handoff.${field} must be a non-empty string`);
    }
  }
  if (
    v.slackBotToken !== undefined &&
    (typeof v.slackBotToken !== "string" || v.slackBotToken === "")
  ) {
    throw new Error(
      "mcp-proxy: handoff.slackBotToken must be a non-empty string",
    );
  }
  return {
    apiUrl: v.apiUrl as string,
    agentId: v.agentId as string,
    apiKey: v.apiKey as string,
    ...(v.slackBotToken ? { slackBotToken: v.slackBotToken as string } : {}),
    ...readAgentIdentity(v),
  };
}

export function encodeChildEvent(event: ChildEvent): string {
  return `${JSON.stringify(event)}\n`;
}

/** Parses one stdout line; null for anything that is not a known event. */
export function parseChildEvent(line: string): ChildEvent | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const e = v as Record<string, unknown>;
  if (e.type === "locked") return { type: "locked" };
  if (e.type === "refreshed") return { type: "refreshed" };
  if (
    e.type === "ready" &&
    typeof e.port === "number" &&
    Number.isInteger(e.port) &&
    e.port > 0
  ) {
    return { type: "ready", port: e.port };
  }
  return null;
}

/**
 * Yields each non-blank line of `stream` (without the newline). With
 * `maxLineLength`, an over-long line is dropped whole (and never buffered
 * past the cap), so a child that never sends a newline cannot grow memory.
 */
export async function* readLines(
  stream: ReadableStream<Uint8Array>,
  maxLineLength = Number.POSITIVE_INFINITY,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buf = "";
  let discarding = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (discarding) discarding = false;
        else if (line !== "" && line.length <= maxLineLength) yield line;
        nl = buf.indexOf("\n");
      }
      if (buf.length > maxLineLength) {
        buf = "";
        discarding = true;
      }
    }
    const rest = (buf + decoder.decode()).trim();
    if (rest !== "" && !discarding && rest.length <= maxLineLength) yield rest;
  } finally {
    reader.releaseLock();
  }
}
