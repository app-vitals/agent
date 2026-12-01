/**
 * agent/src/agent-members.ts
 * AgentMemberService — authorized human members per agent (access control).
 *
 * Reads and writes key on AgentMember.memberId (AccountMember.id); the
 * [agentId, memberId] unique constraint guards duplicate adds. Callers still
 * pass emails; they are resolved to a member id through the AccountMember
 * lookup, and emails handed back are resolved the same way (ACM-5.1 dropped the
 * email column).
 */

import type { AgentMember, PrismaClient } from "../prisma/client/client.ts";
import { normalizeEmail } from "./account-email.ts";
import { PrincipalLookupService } from "./principal-lookup.ts";
import type { PrismaTransactionClient } from "./prisma-tx.ts";

export type { AgentMember };

/** An AgentMember row plus the member's current email, resolved via the lookup. */
export type AgentMemberWithEmail = AgentMember & { email: string };

/** Thrown when an agent membership is requested for an email with no AccountMember. */
export class NoAccountMemberError extends Error {
  constructor(readonly email: string) {
    super(`No account member exists for ${email}`);
    this.name = "NoAccountMemberError";
  }
}

export class AgentMemberService {
  private readonly lookup: PrincipalLookupService;

  constructor(private prisma: PrismaClient) {
    this.lookup = new PrincipalLookupService(prisma);
  }

  private async memberIdForEmail(email: string): Promise<string | null> {
    return (await this.lookup.findIdByEmail(email))?.id ?? null;
  }

  /**
   * List all memberships for a given agent. Rows whose memberId no longer
   * resolves are skipped; `email` on each returned row is the member's current
   * email from the lookup.
   */
  async listByAgentId(agentId: string): Promise<AgentMemberWithEmail[]> {
    const rows = await this.prisma.agentMember.findMany({ where: { agentId } });
    const { principals } = await this.lookup.resolveMany(
      rows.map((r) => r.memberId),
    );
    const emails = new Map(principals.map((p) => [p.id, p.email]));
    return rows.flatMap((r) => {
      const email = emails.get(r.memberId);
      return email ? [{ ...r, email }] : [];
    });
  }

  /** List all memberships for a given AccountMember id. */
  async listByMemberId(memberId: string): Promise<AgentMember[]> {
    return this.prisma.agentMember.findMany({ where: { memberId } });
  }

  /**
   * List all memberships for the member owning `email` (case-insensitive).
   * Empty when the email has no AccountMember.
   */
  async listByEmail(email: string): Promise<AgentMember[]> {
    const memberId = await this.memberIdForEmail(email);
    return memberId ? this.listByMemberId(memberId) : [];
  }

  /**
   * Returns whether the member owning `email` has a membership row for the agent.
   */
  async exists(agentId: string, email: string): Promise<boolean> {
    const memberId = await this.memberIdForEmail(email);
    if (!memberId) return false;
    const membership = await this.prisma.agentMember.findFirst({
      where: { agentId, memberId },
      select: { id: true },
    });
    return membership !== null;
  }

  /**
   * Create a membership row for the given agentId and email, keyed on the
   * email's AccountMember id. Throws `NoAccountMemberError` when the email has
   * no AccountMember (a row cannot be written without a member id).
   * Throws (unique-constraint violation) if the membership already exists —
   * callers are expected to catch and handle "already a member" as a no-op.
   *
   * @param client - defaults to `this.prisma`; pass the `tx` argument from a
   *   caller's `prisma.$transaction(async (tx) => ...)` to make this write
   *   participate in that transaction (see createAgent() in agents.ts).
   */
  async add(
    agentId: string,
    email: string,
    client: PrismaTransactionClient = this.prisma,
  ): Promise<AgentMember> {
    const normalized = normalizeEmail(email);
    const member = await client.accountMember.findUnique({
      where: { email: normalized },
      select: { id: true },
    });
    if (!member) throw new NoAccountMemberError(normalized);
    return client.agentMember.create({
      data: { agentId, memberId: member.id },
    });
  }

  /**
   * Delete a membership by id, scoped to agentId. No-ops if the id doesn't
   * exist or belongs to a different agent.
   */
  async remove(agentId: string, memberId: string): Promise<void> {
    await this.prisma.agentMember.deleteMany({
      where: { id: memberId, agentId },
    });
  }
}
