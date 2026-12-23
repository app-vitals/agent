import { describe, expect, it } from "bun:test";
import type { CallerScope } from "./caller-scope.ts";
import { createChatAccess } from "./chat-access.ts";

const ACC = "acct-1";
const scopes: Record<string, CallerScope> = {
  "owner@x.com": { kind: "scoped", accountId: ACC, agentIds: ["a1", "a2"] },
  "member@x.com": { kind: "scoped", accountId: ACC, agentIds: ["a1"] },
  "other-owner@x.com": {
    kind: "scoped",
    accountId: "acct-2",
    agentIds: ["b1"],
  },
  "unknown@x.com": { kind: "scoped", accountId: null, agentIds: [] },
};

function make(status: string | null = "active") {
  return createChatAccess({
    callerScopeResolver: async (email, isAdmin) =>
      isAdmin ? { kind: "all" } : (scopes[email] as CallerScope),
    getThreadAgentId: async (t) => {
      if (t === "boom") throw new Error("down");
      return t === "t-a1" ? "a1" : "b1";
    },
    getAgentAccountId: async (a) => (a === "a1" || a === "a2" ? ACC : null),
    getAccountStatus: async () => status,
  });
}

describe("chat access rule matrix", () => {
  const see = [
    ["admin", "admin@x.com", true, "a1", true],
    ["admin, any agent", "admin@x.com", true, "zz", true],
    ["owner own account", "owner@x.com", false, "a2", true],
    ["owner other account", "owner@x.com", false, "b1", false],
    [
      "owner of other account on this agent",
      "other-owner@x.com",
      false,
      "a1",
      false,
    ],
    ["member with membership", "member@x.com", false, "a1", true],
    ["member without membership", "member@x.com", false, "a2", false],
    ["unknown person", "unknown@x.com", false, "a1", false],
  ] as const;
  for (const [name, email, isAdmin, agentId, want] of see) {
    it(`see: ${name}`, async () => {
      expect(await make().maySee({ email, isAdmin, agentId })).toBe(want);
    });
  }

  for (const [name, email, isAdmin, agentId, canSee] of see) {
    it(`send (suspended): ${name}`, async () => {
      const a = make("suspended");
      const msg = await a.maySend({ isAdmin, agentId });
      // maySend is the account-status gate only; visibility is checked first
      expect(await a.maySee({ email, isAdmin, agentId })).toBe(canSee);
      if (isAdmin || (agentId !== "a1" && agentId !== "a2"))
        expect(msg).toBeNull();
      else expect(msg).toContain("suspended");
    });
  }

  it("blocks trial_expired, allows active", async () => {
    expect(
      await make("trial_expired").maySend({ isAdmin: false, agentId: "a1" }),
    ).toContain("trial has expired");
    expect(
      await make("active").maySend({ isAdmin: false, agentId: "a1" }),
    ).toBeNull();
  });

  it("checks thread ownership for admins too, fail-closed", async () => {
    const a = make();
    expect(
      await a.maySee({
        email: "admin@x.com",
        isAdmin: true,
        agentId: "a1",
        threadId: "t-a1",
      }),
    ).toBe(true);
    expect(
      await a.maySee({
        email: "admin@x.com",
        isAdmin: true,
        agentId: "a1",
        threadId: "t-b1",
      }),
    ).toBe(false);
    expect(
      await a.maySee({
        email: "owner@x.com",
        isAdmin: false,
        agentId: "a1",
        threadId: "boom",
      }),
    ).toBe(false);
  });

  it("skips thread check without a chat client", async () => {
    const a = createChatAccess({
      callerScopeResolver: async () => ({ kind: "all" }),
    });
    expect(
      await a.maySee({
        email: "e",
        isAdmin: true,
        agentId: "a1",
        threadId: "x",
      }),
    ).toBe(true);
    expect(await a.maySend({ isAdmin: false, agentId: "a1" })).toBeNull();
  });
});
