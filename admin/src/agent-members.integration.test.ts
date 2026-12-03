/**
 * admin/src/agent-members.integration.test.ts (ACM-4.1)
 * AgentMemberService reads and writes by memberId; email is resolved through
 * the AccountMember lookup. Rows with a null memberId are skipped.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentMemberService, NoAccountMemberError } from "./agent-members.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { resetMemberIdFixture } from "./test-support/member-id-test-support.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("AgentMemberService by memberId (integration)", () => {
  let prisma: PrismaClient;
  let service: AgentMemberService;
  let aliceId: string;
  let bobId: string;
  let agentId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const f = await resetMemberIdFixture(prisma);
    aliceId = f.alice.id;
    bobId = f.bob.id;
    agentId = f.agent.id;
    service = new AgentMemberService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("add stamps memberId resolved from the email (case-insensitive)", async () => {
    const row = await service.add(agentId, "alice@acme.com");
    expect(row.memberId).toBe(aliceId);
    const stored = await prisma.agentMember.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(stored.memberId).toBe(aliceId);
  });

  it("add inside a transaction resolves memberId through the tx client", async () => {
    await prisma.$transaction(async (tx) => {
      await service.add(agentId, "bob@acme.com", tx);
    });
    const rows = await prisma.agentMember.findMany();
    expect(rows.map((r) => r.memberId)).toEqual([bobId]);
  });

  it("add for an email with no AccountMember throws and writes nothing", async () => {
    await expect(service.add(agentId, "ghost@nowhere.com")).rejects.toThrow(
      NoAccountMemberError,
    );
    expect(await prisma.agentMember.count()).toBe(0);
  });

  it("listByEmail and listByMemberId return the member's agents", async () => {
    await service.add(agentId, "alice@acme.com");
    expect((await service.listByEmail("Alice@Acme.com")).length).toBe(1);
    expect((await service.listByMemberId(aliceId)).length).toBe(1);
    expect(await service.listByMemberId(bobId)).toEqual([]);
  });

  it("exists keys on memberId", async () => {
    await service.add(agentId, "alice@acme.com");
    expect(await service.exists(agentId, "alice@acme.com")).toBe(true);
    expect(await service.exists(agentId, "bob@acme.com")).toBe(false);
    expect(await service.exists(agentId, "ghost@nowhere.com")).toBe(false);
  });

  it("rows whose member no longer resolves are skipped on every read", async () => {
    await prisma.agentMember.create({
      data: { agentId, memberId: "gone-member" },
    });
    expect(await service.listByEmail("alice@acme.com")).toEqual([]);
    expect(await service.exists(agentId, "alice@acme.com")).toBe(false);
    expect(await service.listByAgentId(agentId)).toEqual([]);
  });

  it("listByAgentId returns rows with the email resolved through the lookup", async () => {
    await service.add(agentId, "alice@acme.com");
    // The member's email changed after the row was written.
    await prisma.accountMember.update({
      where: { id: aliceId },
      data: { email: "alice2@acme.com" },
    });
    const rows = await service.listByAgentId(agentId);
    expect(rows.map((r) => r.email)).toEqual(["alice2@acme.com"]);
  });

  it("remove deletes by row id scoped to the agent", async () => {
    const row = await service.add(agentId, "alice@acme.com");
    await service.remove("other-agent", row.id);
    expect((await service.listByMemberId(aliceId)).length).toBe(1);
    await service.remove(agentId, row.id);
    expect(await service.listByMemberId(aliceId)).toEqual([]);
  });
});
