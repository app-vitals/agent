import { describe, expect, it } from "bun:test";
import {
  canCreateAccountMember,
  chooseAccountForNewMember,
  creatorFromScope,
} from "./ensure-account-member.ts";

describe("chooseAccountForNewMember", () => {
  it("uses the agent's own account, whatever else exists", () => {
    expect(chooseAccountForNewMember("a1", ["a1", "a2"])).toEqual({
      ok: true,
      accountId: "a1",
    });
  });

  it("uses the only Account when the agent has none", () => {
    expect(chooseAccountForNewMember(null, ["only"])).toEqual({
      ok: true,
      accountId: "only",
    });
  });

  it("fails when the agent has none and no account exists", () => {
    expect(chooseAccountForNewMember(null, [])).toEqual({
      ok: false,
      code: "no_account",
    });
  });

  it("fails when the agent has none and several accounts exist", () => {
    expect(chooseAccountForNewMember(null, ["a", "b"])).toEqual({
      ok: false,
      code: "ambiguous_account",
    });
  });
});

describe("canCreateAccountMember", () => {
  it("allows a platform admin for any account", () => {
    expect(
      canCreateAccountMember(
        { platformAdmin: true, ownerOfAccountId: null },
        "a1",
      ),
    ).toBe(true);
  });

  it("allows the owner of the target account only", () => {
    const owner = { platformAdmin: false, ownerOfAccountId: "a1" };
    expect(canCreateAccountMember(owner, "a1")).toBe(true);
    expect(canCreateAccountMember(owner, "a2")).toBe(false);
  });

  it("denies a member-role caller and an unknown caller", () => {
    expect(
      canCreateAccountMember(
        { platformAdmin: false, ownerOfAccountId: null },
        "a1",
      ),
    ).toBe(false);
    expect(canCreateAccountMember(undefined, "a1")).toBe(false);
  });
});

describe("creatorFromScope", () => {
  it("maps scopes to creators", () => {
    expect(creatorFromScope({ kind: "all" })).toEqual({
      platformAdmin: true,
      ownerOfAccountId: null,
    });
    const scoped = (role?: "owner" | "member" | null) =>
      creatorFromScope({ kind: "scoped", accountId: "a1", agentIds: [], role });
    expect(scoped("owner").ownerOfAccountId).toBe("a1");
    expect(scoped("member").ownerOfAccountId).toBeNull();
    expect(scoped(undefined).ownerOfAccountId).toBeNull();
    expect(scoped("owner").platformAdmin).toBe(false);
  });
});
