/**
 * admin/src/agent-tokens.fixtures.ts
 * In-memory AgentTokenService for smoke tests. Runs the real service over a
 * minimal Prisma stand-in (agent lookup, token create/findUnique/update), so
 * revoke-ownership semantics are the production code path, not a re-stub.
 */

import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentTokenService } from "./agent-tokens.ts";

interface TokenRow {
  id: string;
  agentId: string;
  token: string;
  label: string | null;
  kind: string;
  createdAt: Date;
  revokedAt: Date | null;
}

export function makeInMemoryAgentTokenService(): AgentTokenService {
  const rows: TokenRow[] = [];
  const prisma = {
    agent: { findUnique: async () => ({ id: "any" }) },
    agentToken: {
      create: async ({
        data,
      }: {
        data: { agentId: string; token: string; label?: string; kind?: string };
      }) => {
        const row: TokenRow = {
          id: `tok-${rows.length + 1}`,
          agentId: data.agentId,
          token: data.token,
          label: data.label ?? null,
          kind: data.kind ?? "runtime",
          createdAt: new Date(),
          revokedAt: null,
        };
        rows.push(row);
        return row;
      },
      findUnique: async ({
        where,
      }: {
        where: { id?: string; token?: string };
      }) =>
        rows.find((r) =>
          where.token !== undefined
            ? r.token === where.token
            : r.id === where.id,
        ) ?? null,
      update: async ({
        where,
        data,
      }: {
        where: { id: string; agentId: string };
        data: { revokedAt: Date };
      }) => {
        const row = rows.find(
          (r) => r.id === where.id && r.agentId === where.agentId,
        );
        if (!row)
          throw Object.assign(new Error("not found"), { code: "P2025" });
        row.revokedAt = data.revokedAt;
        return row;
      },
    },
  } as unknown as PrismaClient;
  return new AgentTokenService(prisma);
}
