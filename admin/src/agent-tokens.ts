/**
 * agent/src/agent-tokens.ts
 * AgentTokenService — scoped API tokens for agent authentication.
 *
 * The raw token (64-char hex) is returned once at creation; only the SHA-256
 * hash is stored. Token validation is O(1) via the unique index on `token`.
 */

import { createHash, randomBytes } from "node:crypto";
import type { AgentToken, PrismaClient } from "../prisma/client/client.ts";
import type { AdminApiKey } from "./api-auth.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { UnprocessableEntityError } from "./errors.ts";

export type { AgentToken };

/**
 * What an agent API token is for: `runtime` (the agent process) or `tools`
 * (the model's own process). Stored as a TEXT column (with a DB CHECK), so the
 * allowed values live here and are validated in code.
 */
// biome-ignore lint/plugin: literal type kept on purpose: other types and callers derive from it (typeof/keyof).
export const AGENT_TOKEN_KINDS = ["runtime", "tools"] as const;
export type AgentTokenKind = (typeof AGENT_TOKEN_KINDS)[number];

export function isAgentTokenKind(value: unknown): value is AgentTokenKind {
  return (
    typeof value === "string" &&
    (AGENT_TOKEN_KINDS as readonly string[]).includes(value)
  );
}

/**
 * Narrow a stored kind for display/API output. The DB CHECK constraint makes
 * an unknown value unreachable; if one ever appears it is reported as
 * `runtime` (the column default). Auth never uses this: validate() rejects
 * unknown kinds instead.
 */
export function agentTokenKindOf(value: string): AgentTokenKind {
  return isAgentTokenKind(value) ? value : "runtime";
}

export interface AgentTokenValidated {
  agentId: string;
  /** Optional so exported-type consumers that stub validate() keep compiling. */
  kind?: AgentTokenKind;
}

export function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** Look up an admin API key by the raw bearer token (hashes before reading the map). */
export function lookupAdminApiKey(
  map: Map<string, AdminApiKey> | undefined,
  raw: string,
): AdminApiKey | undefined {
  return map?.get(hashToken(raw));
}

function generateRawToken(): string {
  return randomBytes(32).toString("hex");
}

export class AgentTokenService {
  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
  ) {}

  /**
   * Create a new token for an agent.
   * Returns the token record plus the raw token — only opportunity to read it.
   * Throws UnprocessableEntityError if agentId doesn't reference an existing
   * Agent or kind is not a known AgentTokenKind.
   */
  async create(
    agentId: string,
    label?: string,
    kind: AgentTokenKind = "runtime",
  ): Promise<{ token: AgentToken; rawToken: string }> {
    if (!isAgentTokenKind(kind)) {
      throw new UnprocessableEntityError("kind must be runtime or tools");
    }
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
    });
    if (!agent) {
      throw new UnprocessableEntityError("agentId not found");
    }

    const rawToken = generateRawToken();
    const hashed = hashToken(rawToken);

    const token = await this.prisma.agentToken.create({
      data: { agentId, token: hashed, label, kind },
    });

    return { token, rawToken };
  }

  /**
   * Validate a raw token. Returns { agentId, kind } if valid and not revoked,
   * or null if the token is unknown, revoked, or carries an unrecognized kind
   * (fails closed rather than guessing a capability).
   */
  async validate(raw: string): Promise<AgentTokenValidated | null> {
    const hashed = hashToken(raw);
    const record = await this.prisma.agentToken.findUnique({
      where: { token: hashed },
    });
    if (!record || record.revokedAt !== null) return null;
    if (!isAgentTokenKind(record.kind)) return null;
    return { agentId: record.agentId, kind: record.kind };
  }

  /**
   * Revoke a token by ID, scoped to the agent that owns it. Returns the updated
   * record, or null if no token matches both `tokenId` and `agentId` (P2025).
   * The agentId filter stops a caller managing one agent from revoking another
   * agent's token. Re-throws all other errors so real failures aren't silently
   * swallowed.
   */
  async revoke(tokenId: string, agentId: string): Promise<AgentToken | null> {
    try {
      return await this.prisma.agentToken.update({
        where: { id: tokenId, agentId },
        data: { revokedAt: this.clock.now() },
      });
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string }).code === "P2025"
      ) {
        return null;
      }
      throw err;
    }
  }

  /**
   * List tokens for a given agent (without the hashed token value).
   */
  async listForAgent(agentId: string): Promise<AgentToken[]> {
    return this.prisma.agentToken.findMany({
      where: { agentId },
      orderBy: { createdAt: "asc" },
    });
  }

  /**
   * Get a single token by ID. Used for ownership checks before mutating.
   */
  async getById(tokenId: string): Promise<AgentToken | null> {
    return this.prisma.agentToken.findUnique({ where: { id: tokenId } });
  }
}
