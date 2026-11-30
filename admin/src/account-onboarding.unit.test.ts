/**
 * admin/src/account-onboarding.unit.test.ts
 * The unique-violation retry path of AccountOnboardingService.provisionForEmail,
 * driven deterministically with a fake Prisma client (the concurrent-login
 * integration tests only hit it when the race actually happens).
 */

import { describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AccountOnboardingService } from "./account-onboarding.ts";

const p2002 = () => Object.assign(new Error("unique"), { code: "P2002" });

function fakePrisma(opts: {
  txError: () => Error;
  member: { accountId: string } | null;
}) {
  const calls = { tx: 0, lookups: [] as unknown[] };
  const prisma = {
    $transaction: async () => {
      calls.tx++;
      throw opts.txError();
    },
    accountMember: {
      findUnique: async (args: unknown) => {
        calls.lookups.push(args);
        return opts.member;
      },
    },
  } as unknown as PrismaClient;
  return { prisma, calls };
}

describe("AccountOnboardingService.provisionForEmail conflict handling", () => {
  it("returns existing when a concurrent login won the race", async () => {
    const { prisma, calls } = fakePrisma({
      txError: p2002,
      member: { accountId: "acct-1" },
    });
    const result = await new AccountOnboardingService(
      prisma,
      3,
    ).provisionForEmail(" A@X.com ");
    expect(result).toEqual({ kind: "existing", accountId: "acct-1" });
    expect(calls.tx).toBe(1);
    expect(calls.lookups).toEqual([{ where: { email: "a@x.com" } }]);
  });

  it("rethrows the last unique violation after exhausting retries", async () => {
    const { prisma, calls } = fakePrisma({ txError: p2002, member: null });
    const err = await new AccountOnboardingService(prisma, 3)
      .provisionForEmail("a@x.com")
      .catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe("P2002");
    expect(calls.tx).toBe(3);
    expect(calls.lookups).toHaveLength(3);
  });

  it("rethrows a non-unique error immediately without a lookup", async () => {
    const { prisma, calls } = fakePrisma({
      txError: () => new Error("boom"),
      member: null,
    });
    const err = await new AccountOnboardingService(prisma, 3)
      .provisionForEmail("a@x.com")
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe("boom");
    expect(calls.tx).toBe(1);
    expect(calls.lookups).toEqual([]);
  });
});
