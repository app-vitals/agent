import { describe, expect, test } from "bun:test";
import {
  hasStoredSlackConfigToken,
  resolveSlackConfigTokenRequirement,
  type SlackConfigTokenResolver,
  slackConfigTokenRequirement,
  withSlackConfigToken,
} from "./slack-config-token.ts";

interface Row {
  accountId: string;
  slackTeamId?: string | null;
}

/**
 * Fake resolver: rows by account; records which account minted tokens. Like
 * the real service (account-consistency-6.3) there is no deployment-wide
 * default: an account sees only its own row, no account sees nothing.
 */
function fake(rows: Row[]) {
  const used: Array<string | null> = [];
  const resolver = {
    get: async (accountId: string | null) =>
      rows.find((r) => r.accountId === accountId) ?? null,
    resolveForAccount: async (accountId: string) =>
      rows.find((r) => r.accountId === accountId) ?? null,
    withSlackConfigAccessToken: async <T>(
      accountId: string | null,
      fn: (t: string) => Promise<T>,
    ) => {
      used.push(accountId);
      return fn(`minted-${accountId ?? "default"}`);
    },
  } as unknown as SlackConfigTokenResolver;
  return { resolver, used };
}

describe("hasStoredSlackConfigToken", () => {
  test("false without a resolver or rows", async () => {
    expect(await hasStoredSlackConfigToken(undefined, "a1")).toBe(false);
    expect(await hasStoredSlackConfigToken(fake([]).resolver, "a1")).toBe(
      false,
    );
  });
  test("true only for the account's own row (no inheritance)", async () => {
    const { resolver } = fake([{ accountId: "a1" }]);
    expect(await hasStoredSlackConfigToken(resolver, "a1")).toBe(true);
    expect(await hasStoredSlackConfigToken(resolver, "a2")).toBe(false);
    expect(await hasStoredSlackConfigToken(resolver, null)).toBe(false);
    expect(await hasStoredSlackConfigToken(resolver, undefined)).toBe(false);
  });
});

describe("withSlackConfigToken", () => {
  test("a pasted token wins and never touches the resolver", async () => {
    const { resolver, used } = fake([{ accountId: "a1" }]);
    const got = await withSlackConfigToken(
      resolver,
      { pasted: " xoxe.xoxp-paste ", accountId: "a1" },
      async (t) => t,
    );
    expect(got).toBe("xoxe.xoxp-paste");
    expect(used).toEqual([]);
  });
  test("mints from the account's own row", async () => {
    const { resolver, used } = fake([{ accountId: "a2" }, { accountId: "a1" }]);
    const got = await withSlackConfigToken(
      resolver,
      { accountId: "a1" },
      async (t) => t,
    );
    expect(got).toBe("minted-a1");
    expect(used).toEqual(["a1"]);
  });
  test("never falls back to another account's row", async () => {
    const { resolver, used } = fake([{ accountId: "a1" }]);
    await expect(
      withSlackConfigToken(resolver, { accountId: "a9" }, async (t) => t),
    ).rejects.toThrow(/No .*Slack config token/);
    await expect(
      withSlackConfigToken(resolver, { accountId: null }, async (t) => t),
    ).rejects.toThrow(/No .*Slack config token/);
    expect(used).toEqual([]);
  });
  test("throws when nothing resolves", async () => {
    await expect(
      withSlackConfigToken(
        fake([]).resolver,
        { accountId: "a1" },
        async (t) => t,
      ),
    ).rejects.toThrow(/No .*Slack config token/);
    await expect(
      withSlackConfigToken(undefined, {}, async (t) => t),
    ).rejects.toThrow(/No .*Slack config token/);
  });
});

describe("slackConfigTokenRequirement", () => {
  test("match -> optional", () => {
    expect(slackConfigTokenRequirement("T1", "T1")).toBe("optional");
  });
  test("mismatch -> required", () => {
    expect(slackConfigTokenRequirement("T1", "T2")).toBe("required");
  });
  test("either side null/undefined -> optional (legacy)", () => {
    expect(slackConfigTokenRequirement(null, "T2")).toBe("optional");
    expect(slackConfigTokenRequirement("T1", null)).toBe("optional");
    expect(slackConfigTokenRequirement(null, null)).toBe("optional");
    expect(slackConfigTokenRequirement(undefined, "T2")).toBe("optional");
  });
});

describe("resolveSlackConfigTokenRequirement", () => {
  test("compares against the account's own row, not another account's", async () => {
    const { resolver } = fake([
      { accountId: "a2", slackTeamId: "T-other-acct" },
      { accountId: "a1", slackTeamId: "T-acct" },
    ]);
    expect(
      await resolveSlackConfigTokenRequirement(resolver, "a1", "T-acct"),
    ).toBe("optional");
    expect(
      await resolveSlackConfigTokenRequirement(resolver, "a1", "T-other-acct"),
    ).toBe("required");
  });
  test("another account's row never applies (no inheritance)", async () => {
    const { resolver } = fake([{ accountId: "a2", slackTeamId: "T-2" }]);
    expect(
      await resolveSlackConfigTokenRequirement(resolver, "a1", "T-other"),
    ).toBe("optional");
    expect(
      await resolveSlackConfigTokenRequirement(resolver, null, "T-other"),
    ).toBe("optional");
  });
  test("no resolver, no row, or null team ids -> optional", async () => {
    expect(
      await resolveSlackConfigTokenRequirement(undefined, "a1", "T1"),
    ).toBe("optional");
    expect(
      await resolveSlackConfigTokenRequirement(fake([]).resolver, "a1", "T1"),
    ).toBe("optional");
    expect(
      await resolveSlackConfigTokenRequirement(
        fake([{ accountId: "a1" }]).resolver,
        "a1",
        "T1",
      ),
    ).toBe("optional");
  });
});
