/**
 * admin/e2e/real/seed.ts
 *
 * Seeds the admin database for the real-service e2e layer: two accounts, a
 * platform admin (allowlist only, no row), an owner and a member in account
 * one, an owner in account two, and three agents with different repos. The
 * member is on `alpha` only; `beta` (same account) and `gamma` (other account)
 * are agents the member is not on.
 *
 * Standalone: `ADMIN_E2E_SEED_URL=postgres://... bun admin/e2e/real/seed.ts`.
 */

import { createAdminPrismaClient } from "../../src/prisma-client.ts";
import { ACCOUNTS, AGENTS, EMAILS } from "./constants.ts";

const MEMBER1_ID = "member-e2e-member1";

export async function seedAdminDb(databaseUrl: string): Promise<void> {
  const prisma = createAdminPrismaClient(databaseUrl);
  try {
    for (const account of Object.values(ACCOUNTS)) {
      await prisma.account.create({
        data: { id: account.id, name: account.name, maxAgents: 5 },
      });
    }
    await prisma.accountMember.createMany({
      data: [
        { accountId: ACCOUNTS.one.id, email: EMAILS.owner1, role: "owner" },
        {
          id: MEMBER1_ID,
          accountId: ACCOUNTS.one.id,
          email: EMAILS.member1,
          role: "member",
        },
        { accountId: ACCOUNTS.two.id, email: EMAILS.owner2, role: "owner" },
      ],
    });
    for (const agent of Object.values(AGENTS)) {
      await prisma.agent.create({
        data: {
          id: agent.id,
          name: agent.name,
          repos: [...agent.repos],
          accountId: agent.accountId,
        },
      });
    }
    await prisma.agentMember.create({
      // AgentMember reads key on memberId (AccountMember.id), not email.
      data: {
        agentId: AGENTS.alpha.id,
        email: EMAILS.member1,
        memberId: MEMBER1_ID,
      },
    });
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.main) {
  const url = process.env.ADMIN_E2E_SEED_URL;
  if (!url) {
    console.error("ADMIN_E2E_SEED_URL is required");
    process.exit(1);
  }
  await seedAdminDb(url);
  console.log("[admin-e2e] seeded");
}
