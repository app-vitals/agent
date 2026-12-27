/**
 * admin/src/account-move.integration.test.ts
 *
 * multi-account-2.6: the admin account move (accounts, members, agents and
 * settings) against real Postgres: preview writes nothing, apply moves
 * everything in one transaction, a rerun is a no-op, a reverse puts back
 * exactly what moved, and every refusal happens before any write. A moved
 * member keeps its id and every row keyed by it. Since account-consistency-6.3
 * settings are per account with no deployment-wide rows, so a `settings`
 * entry moves nothing and a reverse never moves a setting back to
 * deployment-wide.
 *
 * Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaClient } from "../prisma/client/client.ts";
import {
  type AccountMoveMapping,
  applyMove,
  applyReverse,
  MoveRefusedError,
  parseMapping,
  parseReceipt,
  planMove,
  planReverse,
} from "./account-move.ts";
import { runMoveAccountsCli } from "./move-accounts.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

/** Everything the move touches, in a comparable shape. */
async function snapshot(prisma: PrismaClient) {
  const [accounts, members, agents, apps, slack, templates] = await Promise.all(
    [
      prisma.account.findMany({
        select: { id: true, name: true, maxAgents: true },
        orderBy: { id: "asc" },
      }),
      prisma.accountMember.findMany({
        select: { id: true, accountId: true, email: true, role: true },
        orderBy: { email: "asc" },
      }),
      prisma.agent.findMany({
        select: { id: true, accountId: true },
        orderBy: { id: "asc" },
      }),
      prisma.gitHubEnterpriseApp.findMany({
        select: { id: true, accountId: true, role: true },
        orderBy: { id: "asc" },
      }),
      prisma.slackConfigToken.findMany({
        select: { id: true, accountId: true },
        orderBy: { id: "asc" },
      }),
      prisma.agentTemplate.findMany({
        select: { id: true, accountId: true, specialty: true },
        orderBy: { id: "asc" },
      }),
    ],
  );
  return { accounts, members, agents, apps, slack, templates };
}

describeOrSkip("admin account move (integration)", () => {
  let prisma: PrismaClient;
  let ownerId: string;
  let memberId: string;

  const mapping = (): AccountMoveMapping =>
    parseMapping({
      accounts: [
        {
          id: "example-account-a",
          name: "Example Account A",
          maxAgents: 2,
          agents: ["example-agent-one", "agent-two-id"],
          members: [
            { email: "Owner@Example.com", role: "owner" },
            { email: "member@example.com" },
          ],
        },
        {
          id: "example-home",
          maxAgents: 5,
          agents: ["example-agent-three"],
        },
      ],
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.userPrefs.deleteMany();
    await prisma.chatThreadWatch.deleteMany();
    await prisma.pushSubscription.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.slackConfigToken.deleteMany();
    await prisma.gitHubEnterpriseApp.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.account.deleteMany();

    await prisma.account.create({
      data: { id: "example-home", name: "Example Home", maxAgents: 0 },
    });
    ownerId = (
      await prisma.accountMember.create({
        data: {
          accountId: "example-home",
          email: "owner@example.com",
          role: "member",
        },
      })
    ).id;
    memberId = (
      await prisma.accountMember.create({
        data: {
          accountId: "example-home",
          email: "member@example.com",
          role: "member",
        },
      })
    ).id;
    await prisma.accountMember.create({
      data: {
        accountId: "example-home",
        email: "admin@example.com",
        role: "owner",
      },
    });
    await prisma.agent.create({
      data: {
        id: "agent-one-id",
        name: "example-agent-one",
        accountId: "example-home",
      },
    });
    await prisma.agent.create({
      data: {
        accountId: await defaultAccountId(prisma),
        id: "agent-two-id",
        name: "two",
      },
    });
    await prisma.agent.create({
      data: {
        accountId: await defaultAccountId(prisma),
        id: "agent-three-id",
        name: "example-agent-three",
      },
    });
    // Account-owned settings (there are no deployment-wide ones any more).
    await prisma.gitHubEnterpriseApp.create({
      data: {
        id: "lookup-app",
        accountId: "example-home",
        role: "lookup",
        appId: "1",
        slug: "example-lookup",
        privateKeyEncrypted: "x",
      },
    });
    await prisma.slackConfigToken.create({
      data: {
        id: "slack-token",
        accountId: "example-home",
        refreshTokenEncrypted: "x",
      },
    });
    await prisma.agentTemplate.create({
      data: { id: "home-template", accountId: "example-home" },
    });
    // Rows tied to the member id that must survive the move.
    await prisma.agentMember.create({
      data: { agentId: "agent-one-id", memberId: ownerId },
    });
    await prisma.chatThreadWatch.create({
      data: { threadId: "t-1", agentId: "agent-one-id", memberId: ownerId },
    });
    await prisma.pushSubscription.create({
      data: { endpoint: "ep-1", p256dh: "p", auth: "a", memberId: ownerId },
    });
    await prisma.userPrefs.create({ data: { memberId: ownerId } });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("previews by default and writes nothing", async () => {
    const before = await snapshot(prisma);
    const plan = await planMove(prisma, mapping());
    expect(plan.changes.map((c) => c.type)).toEqual([
      "createAccount",
      "updateAccount",
      "moveMember",
      "moveMember",
      "moveAgent",
      "moveAgent",
      "moveAgent",
    ]);
    expect(await snapshot(prisma)).toEqual(before);
  });

  it("applies every change, keeps member ids and their rows, leaves account settings alone", async () => {
    const receipt = await applyMove(prisma, mapping());
    expect(receipt.changes).toHaveLength(7);

    const a = await prisma.account.findUniqueOrThrow({
      where: { id: "example-account-a" },
    });
    expect(a).toMatchObject({ name: "Example Account A", maxAgents: 2 });
    const home = await prisma.account.findUniqueOrThrow({
      where: { id: "example-home" },
    });
    expect(home).toMatchObject({ name: "Example Home", maxAgents: 5 });

    const owner = await prisma.accountMember.findUniqueOrThrow({
      where: { email: "owner@example.com" },
    });
    expect(owner).toMatchObject({
      id: ownerId,
      accountId: "example-account-a",
      role: "owner",
    });
    const member = await prisma.accountMember.findUniqueOrThrow({
      where: { email: "member@example.com" },
    });
    expect(member).toMatchObject({
      id: memberId,
      accountId: "example-account-a",
      role: "member",
    });
    expect(
      await prisma.agentMember.count({ where: { memberId: ownerId } }),
    ).toBe(1);
    expect(
      await prisma.chatThreadWatch.count({ where: { memberId: ownerId } }),
    ).toBe(1);
    expect(
      await prisma.pushSubscription.count({ where: { memberId: ownerId } }),
    ).toBe(1);
    expect(
      await prisma.userPrefs.count({
        where: { memberId: ownerId },
      }),
    ).toBe(1);

    const agents = await prisma.agent.findMany({ orderBy: { id: "asc" } });
    expect(agents.map((x) => [x.id, x.accountId])).toEqual([
      ["agent-one-id", "example-account-a"],
      ["agent-three-id", "example-home"],
      ["agent-two-id", "example-account-a"],
    ]);

    expect(
      (
        await prisma.slackConfigToken.findUniqueOrThrow({
          where: { id: "slack-token" },
        })
      ).accountId,
    ).toBe("example-home");
  });

  it("warns, without refusing, about an account left with no owner, access outside the new account and an agent limit", async () => {
    const plan = await planMove(
      prisma,
      parseMapping({
        accounts: [
          {
            id: "example-account-a",
            name: "A",
            maxAgents: 0,
            agents: ["agent-two-id"],
            members: [
              { email: "admin@example.com", role: "owner" },
              { email: "owner@example.com" },
            ],
          },
        ],
      }),
    );
    const text = plan.warnings.join("\n");
    expect(text).toContain('account "example-home" is left with no owner');
    expect(text).toContain(
      'member "owner@example.com" keeps use (not configure) access to 1 agent(s) outside account "example-account-a"',
    );
    expect(text).toContain(
      'account "example-account-a" will have 1 agents, over its limit of 0',
    );
  });

  it("is safe to rerun: a second preview and apply change nothing", async () => {
    await applyMove(prisma, mapping());
    const after = await snapshot(prisma);
    expect((await planMove(prisma, mapping())).changes).toEqual([]);
    const second = await applyMove(prisma, mapping());
    expect(second.changes).toEqual([]);
    expect(await snapshot(prisma)).toEqual(after);
  });

  it("reverses exactly what it moved", async () => {
    const before = await snapshot(prisma);
    const receipt = parseReceipt(
      JSON.parse(JSON.stringify(await applyMove(prisma, mapping()))),
    );

    const preview = await planReverse(prisma, receipt);
    expect(preview.changes.at(-1)).toEqual({
      type: "deleteAccount",
      accountId: "example-account-a",
    });
    const afterMove = await snapshot(prisma);
    expect(await snapshot(prisma)).toEqual(afterMove);

    await applyReverse(prisma, receipt);
    expect(await snapshot(prisma)).toEqual(before);
    // The member rows still point at the same member.
    expect(
      await prisma.userPrefs.count({
        where: { memberId: ownerId },
      }),
    ).toBe(1);

    // Reversing again finds nothing left to put back.
    const again = await planReverse(prisma, receipt);
    expect(again.changes).toEqual([]);
  });

  it("reverse skips rows changed since the move and keeps a created account that is no longer empty", async () => {
    const receipt = await applyMove(prisma, mapping());
    await prisma.agent.update({
      where: { id: "agent-two-id" },
      data: { accountId: "example-home" },
    });
    await prisma.agent.create({
      data: {
        id: "agent-new-id",
        name: "created-after",
        accountId: "example-account-a",
      },
    });
    const plan = await applyReverse(prisma, receipt);
    expect(plan.skipped.join("\n")).toContain("agent-two-id");
    expect(plan.skipped.join("\n")).toContain("example-account-a");
    expect(
      await prisma.account.count({ where: { id: "example-account-a" } }),
    ).toBe(1);
    expect(
      (await prisma.agent.findUniqueOrThrow({ where: { id: "agent-one-id" } }))
        .accountId,
    ).toBe("example-home");
  });

  describe("settings are per account (no deployment-wide rows)", () => {
    it("a settings entry is a no-op when the account already has its own", async () => {
      const before = await snapshot(prisma);
      const m = parseMapping({
        settings: [
          { setting: "githubLookupApp", toAccountId: "example-home" },
          { setting: "slackConfigToken", toAccountId: "example-home" },
          {
            setting: "agentTemplate",
            specialty: null,
            toAccountId: "example-home",
          },
        ],
      });
      expect((await planMove(prisma, m)).changes).toEqual([]);
      expect((await applyMove(prisma, m)).changes).toEqual([]);
      expect(await snapshot(prisma)).toEqual(before);
    });

    it("a reverse never moves a setting back to deployment-wide", async () => {
      const receipt = parseReceipt({
        kind: "admin-account-move",
        version: 1,
        appliedAt: "2026-11-01T00:00:00.000Z",
        changes: [
          {
            type: "moveSetting",
            setting: "slackConfigToken",
            specialty: null,
            rowId: "slack-token",
            from: null,
            to: "example-home",
          },
        ],
      });
      const before = await snapshot(prisma);
      const plan = await applyReverse(prisma, receipt);
      expect(plan.changes).toEqual([]);
      expect(plan.skipped.join("\n")).toContain(
        "no deployment-wide scope to move it back to",
      );
      expect(await snapshot(prisma)).toEqual(before);
    });
  });

  describe("refusals happen before any write", () => {
    async function expectRefused(raw: unknown, ...reasons: RegExp[]) {
      const before = await snapshot(prisma);
      const m = parseMapping(raw);
      let refused: unknown;
      try {
        await applyMove(prisma, m);
      } catch (e) {
        refused = e;
      }
      expect(refused).toBeInstanceOf(MoveRefusedError);
      const text = (refused as MoveRefusedError).reasons.join("\n");
      for (const r of reasons) expect(text).toMatch(r);
      // The preview refuses the same way.
      await expect(planMove(prisma, m)).rejects.toBeInstanceOf(
        MoveRefusedError,
      );
      expect(await snapshot(prisma)).toEqual(before);
    }

    it("refuses an unknown agent", async () => {
      await expectRefused(
        {
          accounts: [
            { id: "example-account-a", name: "A", agents: ["no-such-agent"] },
          ],
        },
        /unknown agent "no-such-agent"/,
      );
    });

    it("refuses an agent name that matches more than one agent", async () => {
      await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          id: "dup-1",
          name: "same-name",
        },
      });
      await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          id: "dup-2",
          name: "same-name",
        },
      });
      await expectRefused(
        {
          accounts: [
            { id: "example-account-a", name: "A", agents: ["same-name"] },
          ],
        },
        /agent "same-name" matches 2 agents/,
      );
    });

    it("refuses an agent listed in two accounts", async () => {
      await expectRefused(
        {
          accounts: [
            { id: "example-account-a", name: "A", agents: ["agent-two-id"] },
            { id: "example-home", agents: ["two"] },
          ],
        },
        /agent "two" \(agent-two-id\) is listed in 2 accounts/,
      );
    });

    it("refuses an unknown member", async () => {
      await expectRefused(
        {
          accounts: [
            {
              id: "example-account-a",
              name: "A",
              members: [{ email: "nobody@example.com" }],
            },
          ],
        },
        /unknown member "nobody@example.com"/,
      );
    });

    it("refuses a member needed in two accounts", async () => {
      await expectRefused(
        {
          accounts: [
            {
              id: "example-account-a",
              name: "A",
              members: [{ email: "member@example.com" }],
            },
            {
              id: "example-home",
              members: [{ email: "MEMBER@example.com", role: "owner" }],
            },
          ],
        },
        /member "member@example.com" is listed in 2 accounts/,
      );
    });

    it("refuses a setting with no deployment-wide row to move", async () => {
      await expectRefused(
        {
          settings: [
            { setting: "githubInstallerApp", toAccountId: "example-home" },
          ],
        },
        /no deployment-wide GitHub installer app/,
      );
    });

    it("refuses a setting for an account that does not exist", async () => {
      await expectRefused(
        {
          settings: [
            { setting: "slackConfigToken", toAccountId: "no-such-account" },
          ],
        },
        /account "no-such-account" does not exist/,
      );
    });

    it("refuses a new account with no name", async () => {
      await expectRefused(
        { accounts: [{ id: "example-account-a" }] },
        /account "example-account-a" does not exist and has no name/,
      );
    });

    it("lists every reason at once", async () => {
      await expectRefused(
        {
          accounts: [
            {
              id: "example-account-a",
              name: "A",
              agents: ["no-such-agent"],
              members: [{ email: "nobody@example.com" }],
            },
          ],
        },
        /unknown agent/,
        /unknown member/,
      );
    });
  });

  describe("CLI", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "account-move-"));
    });

    function cli(args: string[]) {
      const out: string[] = [];
      const err: string[] = [];
      return runMoveAccountsCli(args, {
        db: prisma,
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      }).then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }));
    }

    it("previews, applies with a receipt, and reverses", async () => {
      const before = await snapshot(prisma);
      const mappingPath = join(dir, "mapping.json");
      const receiptPath = join(dir, "receipt.json");
      writeFileSync(
        mappingPath,
        JSON.stringify({
          accounts: [
            {
              id: "example-account-a",
              name: "A",
              agents: ["example-agent-one"],
            },
          ],
        }),
      );

      const preview = await cli(["--mapping", mappingPath]);
      expect(preview.code).toBe(0);
      expect(preview.out).toContain("PREVIEW");
      expect(preview.out).toContain("example-agent-one");
      expect(await snapshot(prisma)).toEqual(before);

      const applied = await cli([
        "--mapping",
        mappingPath,
        "--apply",
        "--receipt",
        receiptPath,
      ]);
      expect(applied.code).toBe(0);
      expect(existsSync(receiptPath)).toBe(true);
      expect(
        JSON.parse(readFileSync(receiptPath, "utf8")).changes,
      ).toHaveLength(2);

      const rerun = await cli(["--mapping", mappingPath]);
      expect(rerun.out).toContain("nothing to change");

      const reverse = await cli(["--reverse", receiptPath, "--apply"]);
      expect(reverse.code).toBe(0);
      expect(await snapshot(prisma)).toEqual(before);
    });

    it("exits 1 on a refusal and writes no receipt", async () => {
      const mappingPath = join(dir, "mapping.json");
      const receiptPath = join(dir, "receipt.json");
      writeFileSync(
        mappingPath,
        JSON.stringify({
          accounts: [{ id: "example-account-a", name: "A", agents: ["nope"] }],
        }),
      );
      const r = await cli([
        "--mapping",
        mappingPath,
        "--apply",
        "--receipt",
        receiptPath,
      ]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("REFUSED");
      expect(existsSync(receiptPath)).toBe(false);
    });
  });
});
