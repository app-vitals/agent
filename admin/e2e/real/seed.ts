/**
 * admin/e2e/real/seed.ts
 *
 * Seeds the admin database for the real-service e2e layer: two accounts (one image each), a
 * platform admin (allowlist only, no row), an owner and a member in account
 * one, an owner in account two, and three agents with different repos. The
 * member is on `alpha` only; `beta` (same account) and `gamma` (other account)
 * are agents the member is not on.
 *
 * Standalone: `ADMIN_E2E_SEED_URL=postgres://... bun admin/e2e/real/seed.ts`.
 */

import { createAdminPrismaClient } from "../../src/prisma-client.ts";
import {
  ACCOUNTS,
  AGENTS,
  AUDIT_EVENTS,
  CHAT_ADMIN_TOKEN,
  EMAILS,
  IMAGES,
  THREADS,
} from "./constants.ts";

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
    // What `gamma` last reported: the overview spec reads its Configured card.
    await prisma.agentConditionsSnapshot.create({
      data: {
        agentId: AGENTS.gamma.id,
        reportedAt: new Date(),
        conditions: [
          {
            type: "github-login-rejected",
            startedAt: new Date().toISOString(),
          },
        ],
      },
    });
    for (const image of Object.values(IMAGES)) {
      await prisma.accountRegistry.create({
        data: {
          id: image.registryId,
          accountId: image.accountId,
          name: `registry-${image.id}`,
          host: image.host,
        },
      });
      await prisma.accountImage.create({
        data: {
          id: image.id,
          accountId: image.accountId,
          registryId: image.registryId,
          repository: image.repository,
          tag: image.tag,
          digest: `sha256:${"a".repeat(64)}`,
        },
      });
    }
    for (const event of Object.values(AUDIT_EVENTS)) {
      await prisma.adminAuditEvent.create({
        data: {
          id: event.id,
          actorKind: "admin",
          actorName: "seed-actor",
          actorScope: "*",
          action: event.action,
          targetType: "account",
          targetId: event.accountId,
          accountId: event.accountId,
          outcome: "success",
          statusCode: 200,
          ip: "127.0.0.1",
          userAgent: "e2e-seed",
          requestId: `req-${event.id}`,
          detail: {},
        },
      });
    }
    await prisma.agentMember.create({
      // AgentMember reads key on memberId (AccountMember.id), not email.
      data: {
        agentId: AGENTS.alpha.id,
        memberId: MEMBER1_ID,
      },
    });
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Seeds one chat thread (with one message) per agent through the real chat
 * service HTTP API, using the seeded admin token. Additive to seedAdminDb.
 */
export async function seedChatService(chatUrl: string): Promise<void> {
  const headers = {
    Authorization: `Bearer ${CHAT_ADMIN_TOKEN}`,
    "Content-Type": "application/json",
  };
  for (const t of Object.values(THREADS)) {
    const created = await fetch(`${chatUrl}/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: AGENTS[t.agent].id, title: t.title }),
    });
    if (!created.ok) {
      throw new Error(`seed thread ${t.title} failed: ${created.status}`);
    }
    const thread = (await created.json()) as { id: string };
    const msg = await fetch(`${chatUrl}/threads/${thread.id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ role: "user", body: t.message }),
    });
    if (!msg.ok) {
      throw new Error(`seed message for ${t.title} failed: ${msg.status}`);
    }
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
