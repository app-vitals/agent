/**
 * admin/src/agent-conditions.ts
 * AgentConditionsService — push/read for an agent's latest reported
 * conditions (lib/agent-condition-types.ts).
 *
 * One row per agent (AgentConditionsSnapshot.agentId is @unique). push()
 * upserts it, replacing the list wholesale — a condition absent from the
 * latest push is over.
 */

import type {
  AgentConditionsSnapshot,
  Prisma,
  PrismaClient,
} from "../prisma/client/client.ts";

export type { AgentConditionsSnapshot };

export interface PushAgentConditionsInput {
  reportedAt: Date;
  conditions: Prisma.InputJsonValue;
}

export class AgentConditionsService {
  constructor(private prisma: PrismaClient) {}

  /** Upsert the single snapshot row for the agent (replace-all). */
  async push(
    agentId: string,
    input: PushAgentConditionsInput,
  ): Promise<AgentConditionsSnapshot> {
    const data = {
      reportedAt: input.reportedAt,
      conditions: input.conditions,
    };
    return this.prisma.agentConditionsSnapshot.upsert({
      where: { agentId },
      create: { agentId, ...data },
      update: data,
    });
  }

  /** Latest snapshot for the agent, or null if never reported. */
  async get(agentId: string): Promise<AgentConditionsSnapshot | null> {
    return this.prisma.agentConditionsSnapshot.findUnique({
      where: { agentId },
    });
  }
}
