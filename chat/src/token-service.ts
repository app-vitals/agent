/**
 * chat/src/token-service.ts
 * ChatTokenService — scoped API tokens for chat service authentication.
 *
 * The raw token (64-char hex) is returned once at creation; only the SHA-256
 * hash is persisted. Validation is O(1) via the unique index on `token`.
 */

import { createHash, randomBytes } from "node:crypto";
import { type Clock, SystemClock } from "./clock.ts";
import { BadRequestError } from "./errors.ts";
import type { PrismaClient, ChatToken } from "./index.ts";

export type { ChatToken };

interface ChatTokenValidated {
  /** The ChatToken row id. */
  id: string;
  /** null = admin token; set = agent token scoped to this agent ID. */
  agentId: string | null;
}

/** The subset of ChatTokenService the auth middleware and routes depend on. */
export interface ChatTokenServiceLike {
  create(
    label?: string,
    agentId?: string,
  ): Promise<{ token: ChatToken; rawToken: string }>;
  validate(raw: string): Promise<ChatTokenValidated | null>;
  revoke(tokenId: string): Promise<ChatToken | null>;
  list(): Promise<ChatToken[]>;
  update(
    tokenId: string,
    data: { label?: string; agentId?: string },
  ): Promise<ChatToken | null>;
  seed(rawToken: string): Promise<number>;
}

/** Label of the bootstrap token rows that seed() owns and revokes. */
const SEED_LABEL = "seed";

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function generateRawToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * A token's agentId is its scope. Omitted means "no value sent": an admin token
 * on create, no change on update. Anything else must name an agent.
 */
export function assertAgentId(agentId: unknown): void {
  if (agentId === undefined) return;
  if (typeof agentId !== "string" || agentId === "") {
    throw new BadRequestError("agentId must be a non-empty string");
  }
}

export class ChatTokenService implements ChatTokenServiceLike {
  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
  ) {}

  /**
   * Create a new token. Returns the persisted record plus the raw token —
   * the only opportunity to read the raw value.
   */
  async create(
    label?: string,
    agentId?: string,
  ): Promise<{ token: ChatToken; rawToken: string }> {
    assertAgentId(agentId);
    const rawToken = generateRawToken();
    const hashed = hashToken(rawToken);
    const token = await this.prisma.chatToken.create({
      data: { token: hashed, label: label ?? null, agentId: agentId ?? null },
    });
    return { token, rawToken };
  }

  /**
   * Validate a raw token. Returns { id, agentId } when valid and not revoked,
   * or null when the token is unknown or revoked.
   */
  async validate(raw: string): Promise<ChatTokenValidated | null> {
    if (!raw) return null;
    const hashed = hashToken(raw);
    const record = await this.prisma.chatToken.findUnique({
      where: { token: hashed },
    });
    if (!record || record.revokedAt !== null) return null;
    return { id: record.id, agentId: record.agentId };
  }

  /**
   * Revoke a token by id. Returns the updated record, or null if not found.
   * Re-throws all errors other than Prisma's "record not found" (P2025).
   */
  async revoke(tokenId: string): Promise<ChatToken | null> {
    try {
      return await this.prisma.chatToken.update({
        where: { id: tokenId },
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
   * Update a token's label and/or agentId; an omitted or undefined field is left
   * unchanged, and an agent scope cannot be removed. Returns the updated record, or null if not found.
   * Throws an error if the token is already revoked.
   * Re-throws all errors other than Prisma's "record not found" (P2025).
   */
  async update(
    tokenId: string,
    data: { label?: string; agentId?: string },
  ): Promise<ChatToken | null> {
    assertAgentId(data.agentId);
    try {
      const existing = await this.prisma.chatToken.findUnique({
        where: { id: tokenId },
      });

      if (!existing) return null;

      if (existing.revokedAt !== null) {
        const err = new Error("token is revoked");
        (err as { code?: string }).code = "REVOKED";
        throw err;
      }

      return await this.prisma.chatToken.update({
        where: { id: tokenId },
        data: {
          ...(data.label !== undefined ? { label: data.label } : {}),
          ...(data.agentId !== undefined ? { agentId: data.agentId } : {}),
        },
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

  /** List all tokens (hash + metadata, never the raw value). */
  async list(): Promise<ChatToken[]> {
    return this.prisma.chatToken.findMany({ orderBy: { createdAt: "asc" } });
  }

  /**
   * Seed the bootstrap admin token; `rawToken` is authoritative. In one
   * transaction: upserts its hash as an admin token labelled "seed" with
   * revokedAt cleared, and revokes every other unrevoked row labelled "seed",
   * so replacing the value invalidates the previous one and switching back
   * revives it. Rows with other labels are untouched. Throws, writing nothing,
   * if the hash already belongs to a row with another label or an agentId.
   * Returns the number of rows revoked. No-ops (returns 0) when `rawToken` is
   * empty.
   */
  async seed(rawToken: string): Promise<number> {
    if (!rawToken) return 0;
    const hashed = hashToken(rawToken);
    return this.prisma.$transaction(async (tx) => {
      // The upsert only clears revokedAt, so a row of another kind with this
      // hash would keep its label and scope. Fail instead.
      const existing = await tx.chatToken.findUnique({
        where: { token: hashed },
        select: { label: true, agentId: true },
      });
      if (
        existing &&
        (existing.label !== SEED_LABEL || existing.agentId !== null)
      ) {
        // The message must never carry the token, its hash or a row id.
        throw new Error(
          "CHAT_SEED_ADMIN_TOKEN matches an existing token that is not an admin seed token; use a distinct value",
        );
      }
      await tx.chatToken.upsert({
        where: { token: hashed },
        update: { revokedAt: null },
        create: { token: hashed, agentId: null, label: SEED_LABEL },
      });
      const { count } = await tx.chatToken.updateMany({
        where: { label: SEED_LABEL, revokedAt: null, NOT: { token: hashed } },
        data: { revokedAt: this.clock.now() },
      });
      return count;
    });
  }
}
