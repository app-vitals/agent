/**
 * admin/src/test-support/fixture-account.ts
 * Integration-test helper: Agent.accountId is required, so fixtures that
 * insert agents directly through Prisma need an account to point at.
 */

interface DefaultAccountClient {
  account: {
    upsert(args: {
      where: { id: string };
      create: { id: string; name: string; maxAgents: number };
      update: Record<string, never>;
    }): Promise<{ id: string }>;
  };
}

export const DEFAULT_TEST_ACCOUNT_ID = "acct-test-default";

/** Ensures the shared fixture account exists and returns its id. */
export async function defaultAccountId(
  client: DefaultAccountClient,
): Promise<string> {
  const account = await client.account.upsert({
    where: { id: DEFAULT_TEST_ACCOUNT_ID },
    create: {
      id: DEFAULT_TEST_ACCOUNT_ID,
      name: "Test Default Account",
      maxAgents: 1000,
    },
    update: {},
  });
  return account.id;
}
