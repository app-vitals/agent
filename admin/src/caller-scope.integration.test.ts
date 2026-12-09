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
  agentRepoDepsFromPrisma,
  callerScopeDepsFromServices,
  resolveCallerScope,
  resolveMemberRepoScope,
  resolveViewerRole,
} from "./caller-scope.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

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
    const side = await prisma.agent.create({
      data: { accountId: await defaultAccountId(prisma), name: "side" },
    });
    sideAgentId = side.id;
    await agentMemberService.add(side.id, "member@acme.com");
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

  it("owner gets account agents; member only AgentMember agents (flag off and on)", async () => {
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
      role: "member",
    });
    // The self-serve flag no longer changes the scope.
    expect(await scope("owner@acme.com", false)).toEqual(
      await scope("owner@acme.com", true),
    );
    expect(await scope("member@acme.com", false)).toEqual(
      await scope("member@acme.com", true),
    );
  });

  it("unions and dedupes Agent.repos across the caller's agents", async () => {
    await prisma.agent.update({
      where: { id: accountAgentIds[0] as string },
      data: { repos: ["o/x", "o/y"] },
    });
    await prisma.agent.update({
      where: { id: accountAgentIds[1] as string },
      data: { repos: ["o/y", "o/z"] },
    });
    await prisma.agent.update({
      where: { id: sideAgentId },
      data: { repos: ["o/side"] },
    });
    const repoDeps = agentRepoDepsFromPrisma(prisma);
    const scope = (email: string) =>
      resolveCallerScope({ email, isAdmin: false, flagEnabled: true }, deps);

    const owner = await resolveMemberRepoScope(
      await scope("owner@acme.com"),
      repoDeps,
    );
    expect(owner?.sort()).toEqual(["o/x", "o/y", "o/z"]);
    const member = await resolveMemberRepoScope(
      await scope("member@acme.com"),
      repoDeps,
    );
    expect(member).toEqual(["o/side"]);
    expect(
      await resolveMemberRepoScope(await scope("stranger@x.com"), repoDeps),
    ).toEqual([]);
  });
});
