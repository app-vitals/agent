/**
 * admin/src/test-support/single-account-tx.ts
 * Smoke-test double for the transaction handed to createAgent(): a deployment
 * with exactly one active account with ample quota, so a platform admin who names no
 * account gets it. Agent.accountId is required, so every create needs one.
 */

export const SINGLE_ACCOUNT_ID = "acct-single";

export function singleAccountTx(): never {
  return {
    account: { findMany: async () => [{ id: SINGLE_ACCOUNT_ID }] },
    $queryRaw: async () => [{ status: "active", maxAgents: 1000 }],
    agent: { count: async () => 0 },
    agentEnv: { findMany: async () => [] },
    accountMember: {
      findUnique: async () => null,
      upsert: async (args: { create: Record<string, unknown> }) => ({
        id: "member-single",
        ...args.create,
      }),
    },
  } as never;
}
