/**
 * admin/src/test-support/member-id-test-support.ts
 * Shared seed helpers for the ACM-4.1 per-table memberId integration tests.
 * Wipes the four per-user tables plus accounts, then seeds one account with
 * two members and one agent.
 */

import type { PrismaClient } from "../../prisma/client/client.ts";
import { defaultAccountId } from "./fixture-account.ts";

export async function resetMemberIdFixture(prisma: PrismaClient) {
  await prisma.userPrefs.deleteMany();
  await prisma.chatThreadWatch.deleteMany();
  await prisma.pushSubscription.deleteMany();
  await prisma.agentMember.deleteMany();
  await prisma.accountMember.deleteMany();
  await prisma.agent.deleteMany();
  await prisma.account.deleteMany();
  const account = await prisma.account.create({ data: { name: "Acme" } });
  const alice = await prisma.accountMember.create({
    data: { accountId: account.id, email: "alice@acme.com", role: "owner" },
  });
  const bob = await prisma.accountMember.create({
    data: { accountId: account.id, email: "bob@acme.com", role: "member" },
  });
  const agent = await prisma.agent.create({
    data: {
      accountId: await defaultAccountId(prisma),
      id: "acm41-agent",
      name: "acm41-agent",
    },
  });
  return { alice, bob, agent };
}
