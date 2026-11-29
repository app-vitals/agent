/**
 * admin/src/caller-scope.integration.test.ts
 * Role resolver + role-aware scope against real Postgres (ACM-7.1).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountMemberService } from "./account-members.ts";
import { AccountService } from "./accounts.ts";
import { AgentMemberService } from "./agent-members.ts";
import {
  callerScopeDepsFromServices,
  resolveCallerScope,
  resolveViewerRole,
} from "./caller-scope.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("caller scope role resolver (integration)", () => {
  let prisma: PrismaClient;
  let deps: ReturnType<typeof callerScopeDepsFromServices>;
  let accountId: string;
  let accountAgentIds: string[];
  let sideAgentId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentMember.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.account.deleteMany();
    const accountService = new AccountService(prisma);
    const agentMemberService = new AgentMemberService(prisma);
    deps = callerScopeDepsFromServices({ accountService, agentMemberService });

    const account = await accountService.create("Acme", "Owner@Acme.com");
    accountId = account.id;
    await new AccountMemberService(prisma).add(
      account.id,
      "member@acme.com",
      "member",
    );
    const a1 = await prisma.agent.create({
      data: { name: "a1", accountId: account.id },
    });
    const a2 = await prisma.agent.create({
      data: { name: "a2", accountId: account.id },
    });
    accountAgentIds = [a1.id, a2.id];
    const side = await prisma.agent.create({ data: { name: "side" } });
    sideAgentId = side.id;
    await prisma.agentMember.create({
      data: { agentId: side.id, email: "member@acme.com" },
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("resolves admin / owner / member / null", async () => {
    const role = (email: string, isAdmin = false) =>
      resolveViewerRole({ email, isAdmin }, deps);
    expect(await role("anyone@x.com", true)).toBe("admin");
    expect(await role("OWNER@acme.com")).toBe("owner");
    expect(await role("member@acme.com")).toBe("member");
    expect(await role("stranger@x.com")).toBeNull();
  });

  it("owner gets account agents; member only AgentMember agents (flag on)", async () => {
    const scope = (email: string, flagEnabled: boolean) =>
      resolveCallerScope({ email, isAdmin: false, flagEnabled }, deps);

    const owner = await scope("owner@acme.com", true);
    expect(owner.kind === "scoped" && owner.accountId).toBe(accountId);
    expect(owner.kind === "scoped" && owner.agentIds.sort()).toEqual(
      [...accountAgentIds].sort(),
    );

    expect(await scope("member@acme.com", true)).toEqual({
      kind: "scoped",
      accountId,
      agentIds: [sideAgentId],
    });
    expect(await scope("owner@acme.com", false)).toEqual({
      kind: "scoped",
      accountId: null,
      agentIds: [],
    });
  });
});
