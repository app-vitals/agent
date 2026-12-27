import { describe, expect, it } from "bun:test";
import {
  type CallerScope,
  type CallerScopeDeps,
  createCallerScopeResolver,
  resolveAccountActor,
  resolveCallerScope,
  resolveMemberRepoScope,
  resolveViewerRole,
  scopeCanAdministerAgent,
  scopeCanConfigureAccount,
  scopeCanConfigureAgent,
  scopeCanManageAgent,
  scopeIncludesAgent,
  taskStoreViewScope,
} from "./caller-scope.ts";

function makeDeps(opts: {
  account?: Record<string, string>;
  accountAgents?: Record<string, string[]>;
  members?: Record<string, string[]>;
  roles?: Record<string, string>;
}): CallerScopeDeps {
  return {
    getAccountIdByEmail: async (e) => opts.account?.[e] ?? null,
    listAgentIdsByAccount: async (id) => opts.accountAgents?.[id] ?? [],
    listMemberAgentIds: async (e) => opts.members?.[e] ?? [],
    getAccountMembershipByEmail: async (e) => {
      const accountId = opts.account?.[e];
      const role = opts.roles?.[e];
      return accountId && role ? { accountId, role } : null;
    },
  };
}

const deps = makeDeps({
  account: {
    "a@x.com": "acct-a",
    "both@x.com": "acct-a",
    "mem@x.com": "acct-a",
    "memboth@x.com": "acct-a",
  },
  roles: {
    "a@x.com": "owner",
    "both@x.com": "owner",
    "mem@x.com": "member",
    "memboth@x.com": "member",
  },
  accountAgents: { "acct-a": ["ag-1", "ag-2"] },
  members: {
    "m@x.com": ["ag-9"],
    "both@x.com": ["ag-2", "ag-9"],
    "memboth@x.com": ["ag-9"],
  },
});

const run = (email: string, isAdmin = false, flagEnabled = true) =>
  resolveCallerScope({ email, isAdmin, flagEnabled }, deps);

describe("resolveCallerScope", () => {
  it("returns all for admins", async () => {
    expect(await run("a@x.com", true)).toEqual({ kind: "all" });
  });

  it("account owner gets every account agent", async () => {
    expect(await run("a@x.com")).toEqual({
      kind: "scoped",
      accountId: "acct-a",
      agentIds: ["ag-1", "ag-2"],
      role: "owner",
    });
  });

  it("account member (flag on) gets only AgentMember agents, keeps accountId", async () => {
    expect(await run("mem@x.com")).toEqual({
      kind: "scoped",
      accountId: "acct-a",
      agentIds: [],
      role: "member",
    });
    expect(await run("memboth@x.com")).toEqual({
      kind: "scoped",
      accountId: "acct-a",
      agentIds: ["ag-9"],
      role: "member",
    });
  });

  it("deps without the role lookup keep the legacy account-agent behavior", async () => {
    const { getAccountMembershipByEmail: _omit, ...legacy } = deps;
    expect(
      await resolveCallerScope(
        { email: "mem@x.com", isAdmin: false, flagEnabled: true },
        legacy,
      ),
    ).toEqual({
      kind: "scoped",
      accountId: "acct-a",
      agentIds: ["ag-1", "ag-2"],
    });
  });

  it("explicit member gets only AgentMember agents", async () => {
    expect(await run("m@x.com")).toEqual({
      kind: "scoped",
      accountId: null,
      agentIds: ["ag-9"],
    });
  });

  it("account + explicit membership is unioned and deduplicated", async () => {
    const scope = await run("BOTH@x.com");
    expect(scope.kind === "scoped" && scope.agentIds.sort()).toEqual([
      "ag-1",
      "ag-2",
      "ag-9",
    ]);
  });

  it("caller with neither gets an empty scope", async () => {
    expect(await run("none@x.com")).toEqual({
      kind: "scoped",
      accountId: null,
      agentIds: [],
    });
  });

  it("the self-serve flag does not change the scope", async () => {
    for (const email of ["a@x.com", "both@x.com", "mem@x.com", "m@x.com"]) {
      expect(await run(email, false, false)).toEqual(await run(email));
    }
  });

  it("createCallerScopeResolver works without a flag", async () => {
    const resolve = createCallerScopeResolver(deps);
    expect(await resolve("a@x.com", false)).toEqual({
      kind: "scoped",
      accountId: "acct-a",
      agentIds: ["ag-1", "ag-2"],
      role: "owner",
    });
  });
});

describe("scopeIncludesAgent", () => {
  it("all includes anything; scoped only listed ids", () => {
    expect(scopeIncludesAgent({ kind: "all" }, "x")).toBe(true);
    const s: CallerScope = {
      kind: "scoped",
      accountId: null,
      agentIds: ["a"],
    };
    expect(scopeIncludesAgent(s, "a")).toBe(true);
    expect(scopeIncludesAgent(s, "b")).toBe(false);
  });
});

describe("taskStoreViewScope (SSP-6.8)", () => {
  it("platform admins see every account", () => {
    expect(taskStoreViewScope({ kind: "all" })).toEqual({ kind: "all" });
  });

  it("an account user is narrowed to their account, keeping their agent ids", () => {
    expect(
      taskStoreViewScope({
        kind: "scoped",
        accountId: "acct-a",
        agentIds: ["a1"],
      }),
    ).toEqual({ kind: "account", accountId: "acct-a", agentIds: ["a1"] });
  });

  it("a caller with no account (flag off, or no membership) gets no task-store views", () => {
    expect(
      taskStoreViewScope({ kind: "scoped", accountId: null, agentIds: ["a1"] }),
    ).toEqual({ kind: "none" });
  });
});

describe("resolveViewerRole", () => {
  const role = (email: string, isAdmin = false) =>
    resolveViewerRole({ email, isAdmin }, deps);

  it("admin for allowlisted callers, even with a member row", async () => {
    expect(await role("mem@x.com", true)).toBe("admin");
    expect(await role("nobody@x.com", true)).toBe("admin");
  });

  it("owner or member from the account role, case-insensitive", async () => {
    expect(await role("A@x.com")).toBe("owner");
    expect(await role("mem@x.com")).toBe("member");
  });

  it("null for a caller with no account", async () => {
    expect(await role("none@x.com")).toBeNull();
    expect(await role("m@x.com")).toBeNull();
  });

  it("null for an unknown role value or deps without the lookup", async () => {
    expect(
      await resolveViewerRole(
        { email: "x@x.com", isAdmin: false },
        {
          getAccountMembershipByEmail: async () => ({
            accountId: "a",
            role: "weird",
          }),
        },
      ),
    ).toBeNull();
    expect(
      await resolveViewerRole({ email: "x@x.com", isAdmin: false }, {}),
    ).toBeNull();
  });
});

describe("resolveCallerScope matrix: role x flag", () => {
  const cases: Array<[string, boolean, string[], string | null]> = [
    ["a@x.com", true, ["ag-1", "ag-2"], "acct-a"], // owner, flag on
    ["a@x.com", false, ["ag-1", "ag-2"], "acct-a"], // owner, flag off
    ["memboth@x.com", true, ["ag-9"], "acct-a"], // member, flag on
    ["memboth@x.com", false, ["ag-9"], "acct-a"], // member, flag off
    ["none@x.com", true, [], null], // no account
    ["none@x.com", false, [], null],
  ];
  for (const [email, flag, agentIds, accountId] of cases) {
    it(`${email} flag=${flag}`, async () => {
      expect(await run(email, false, flag)).toMatchObject({
        kind: "scoped",
        accountId,
        agentIds,
      });
    });
  }
  it("admin is all regardless of flag", async () => {
    expect(await run("a@x.com", true, false)).toEqual({ kind: "all" });
    expect(await run("a@x.com", true, true)).toEqual({ kind: "all" });
  });
});

describe("resolveMemberRepoScope", () => {
  const scoped = (agentIds: string[]): CallerScope => ({
    kind: "scoped",
    accountId: null,
    agentIds,
  });
  const repoDeps = (byAgent: Record<string, string[]>) => ({
    listAgentRepos: async (ids: string[]) => ids.map((i) => byAgent[i] ?? []),
  });

  it("returns null for admins without a lookup", async () => {
    const deps = {
      listAgentRepos: async () => {
        throw new Error("should not be called");
      },
    };
    expect(await resolveMemberRepoScope({ kind: "all" }, deps)).toBeNull();
  });

  it("unions repos across the caller's agents", async () => {
    const r = await resolveMemberRepoScope(
      scoped(["a1", "a2"]),
      repoDeps({ a1: ["o/x"], a2: ["o/y"] }),
    );
    expect(r?.sort()).toEqual(["o/x", "o/y"]);
  });

  it("dedupes overlapping repos", async () => {
    const r = await resolveMemberRepoScope(
      scoped(["a1", "a2"]),
      repoDeps({ a1: ["o/x", "o/y"], a2: ["o/y", "o/z"] }),
    );
    expect(r?.sort()).toEqual(["o/x", "o/y", "o/z"]);
  });

  it("returns [] for an empty agent set without a lookup", async () => {
    const deps = {
      listAgentRepos: async () => {
        throw new Error("should not be called");
      },
    };
    expect(await resolveMemberRepoScope(scoped([]), deps)).toEqual([]);
  });

  it("returns [] when agents have no repos", async () => {
    expect(await resolveMemberRepoScope(scoped(["a1"]), repoDeps({}))).toEqual(
      [],
    );
  });

  it("fails closed with [] when the lookup throws", async () => {
    const deps = {
      listAgentRepos: async () => {
        throw new Error("db down");
      },
    };
    expect(await resolveMemberRepoScope(scoped(["a1"]), deps)).toEqual([]);
  });
});

describe("scopeCanManageAgent", () => {
  const scoped = (
    accountId: string | null,
    role?: "owner" | "member",
  ): CallerScope => ({
    kind: "scoped",
    accountId,
    agentIds: ["a1"],
    ...(role ? { role } : {}),
  });

  it("platform admins (kind all) manage any agent, with or without an account", () => {
    expect(scopeCanManageAgent({ kind: "all" }, "acct-1")).toBe(true);
    expect(scopeCanManageAgent({ kind: "all" }, null)).toBe(true);
  });
  it("the owner of the agent's account manages it", () => {
    expect(scopeCanManageAgent(scoped("acct-1", "owner"), "acct-1")).toBe(true);
  });
  it("an owner of another account does not", () => {
    expect(scopeCanManageAgent(scoped("acct-2", "owner"), "acct-1")).toBe(
      false,
    );
  });
  it("a member of the agent's account does not", () => {
    expect(scopeCanManageAgent(scoped("acct-1", "member"), "acct-1")).toBe(
      false,
    );
  });
  it("unknown role, no account on scope (flag off) or no agent account fail closed", () => {
    expect(scopeCanManageAgent(scoped("acct-1"), "acct-1")).toBe(false);
    expect(scopeCanManageAgent(scoped(null, "owner"), "acct-1")).toBe(false);
    expect(scopeCanManageAgent(scoped("acct-1", "owner"), null)).toBe(false);
    expect(scopeCanManageAgent(scoped("acct-1", "owner"), undefined)).toBe(
      false,
    );
  });
});

describe("scopeCanAdministerAgent / scopeCanConfigureAgent", () => {
  const scoped = (
    accountId: string | null,
    role?: "owner" | "member",
    agentIds: string[] = ["a1"],
  ): CallerScope => ({
    kind: "scoped",
    accountId,
    agentIds,
    ...(role ? { role } : {}),
  });

  it("scopeCanManageAgent is the deprecated alias of administer", () => {
    for (const s of [
      { kind: "all" } as CallerScope,
      scoped("acct-1", "owner"),
      scoped("acct-1", "member"),
      scoped(null),
    ]) {
      expect(scopeCanManageAgent(s, "acct-1")).toBe(
        scopeCanAdministerAgent(s, "acct-1"),
      );
    }
  });

  describe("scopeCanAdministerAgent", () => {
    it("admin and owner of the agent's account administer", () => {
      expect(scopeCanAdministerAgent({ kind: "all" }, null)).toBe(true);
      expect(scopeCanAdministerAgent(scoped("acct-1", "owner"), "acct-1")).toBe(
        true,
      );
    });
    it("member (even of the agent), other-account owner, no account, unknown role, no agent account do not", () => {
      expect(
        scopeCanAdministerAgent(scoped("acct-1", "member"), "acct-1"),
      ).toBe(false);
      expect(scopeCanAdministerAgent(scoped("acct-2", "owner"), "acct-1")).toBe(
        false,
      );
      expect(scopeCanAdministerAgent(scoped(null, "owner"), "acct-1")).toBe(
        false,
      );
      expect(scopeCanAdministerAgent(scoped("acct-1"), "acct-1")).toBe(false);
      expect(scopeCanAdministerAgent(scoped("acct-1", "owner"), null)).toBe(
        false,
      );
    });
  });

  describe("scopeCanConfigureAgent", () => {
    it("admin configures any agent", () => {
      expect(scopeCanConfigureAgent({ kind: "all" }, "a1", "acct-1")).toBe(
        true,
      );
      expect(scopeCanConfigureAgent({ kind: "all" }, undefined, null)).toBe(
        true,
      );
    });
    it("owner of the agent's own account configures", () => {
      expect(
        scopeCanConfigureAgent(
          scoped("acct-1", "owner", ["a1", "a2"]),
          "a1",
          "acct-1",
        ),
      ).toBe(true);
    });
    it("a member of the agent configures", () => {
      expect(
        scopeCanConfigureAgent(scoped("acct-1", "member"), "a1", "acct-1"),
      ).toBe(true);
    });
    it("a member whose account differs from the agent's does not", () => {
      expect(
        scopeCanConfigureAgent(scoped("acct-1", "member"), "a1", "acct-2"),
      ).toBe(false);
    });
    it("a member of another agent does not", () => {
      expect(
        scopeCanConfigureAgent(scoped("acct-1", "member"), "a2", "acct-1"),
      ).toBe(false);
    });
    it("an owner of another account does not", () => {
      expect(
        scopeCanConfigureAgent(scoped("acct-2", "owner"), "a1", "acct-1"),
      ).toBe(false);
    });
    it("a caller with no account does not", () => {
      expect(
        scopeCanConfigureAgent(scoped(null, "member"), "a1", "acct-1"),
      ).toBe(false);
      expect(
        scopeCanConfigureAgent(scoped(null, "owner"), "a1", "acct-1"),
      ).toBe(false);
    });
    it("unknown role fails closed", () => {
      expect(scopeCanConfigureAgent(scoped("acct-1"), "a1", "acct-1")).toBe(
        false,
      );
    });
    it("unknown agent (no id) or agent with no account fails closed", () => {
      expect(
        scopeCanConfigureAgent(scoped("acct-1", "member"), undefined, "acct-1"),
      ).toBe(false);
      expect(
        scopeCanConfigureAgent(scoped("acct-1", "member"), null, "acct-1"),
      ).toBe(false);
      expect(
        scopeCanConfigureAgent(scoped("acct-1", "member"), "a1", null),
      ).toBe(false);
      expect(
        scopeCanConfigureAgent(scoped("acct-1", "owner"), "a1", undefined),
      ).toBe(false);
    });
  });
});

describe("scopeCanConfigureAccount", () => {
  const owner: CallerScope = {
    kind: "scoped",
    accountId: "acct-a",
    agentIds: [],
    role: "owner",
  };
  it("admits admin and the owner of that account", () => {
    expect(scopeCanConfigureAccount({ kind: "all" }, "acct-a")).toBe(true);
    expect(scopeCanConfigureAccount(owner, "acct-a")).toBe(true);
  });
  it("refuses member, other-account owner, no account, unknown role, unknown account", () => {
    expect(
      scopeCanConfigureAccount({ ...owner, role: "member" }, "acct-a"),
    ).toBe(false);
    expect(scopeCanConfigureAccount(owner, "acct-b")).toBe(false);
    expect(
      scopeCanConfigureAccount({ ...owner, accountId: null }, "acct-a"),
    ).toBe(false);
    expect(
      scopeCanConfigureAccount({ ...owner, role: undefined }, "acct-a"),
    ).toBe(false);
    expect(scopeCanConfigureAccount({ ...owner, role: null }, "acct-a")).toBe(
      false,
    );
    expect(scopeCanConfigureAccount(owner, undefined)).toBe(false);
    expect(scopeCanConfigureAccount(owner, "")).toBe(false);
  });
});

describe("resolveAccountActor", () => {
  const owner: CallerScope = {
    kind: "scoped",
    accountId: "acct-a",
    agentIds: [],
    role: "owner",
  };
  it("admin may select any account or none", () => {
    expect(resolveAccountActor({ kind: "all" }, { account: "acct-b" })).toEqual(
      {
        kind: "admin",
        accountId: "acct-b",
      },
    );
    expect(resolveAccountActor({ kind: "all" }, { cookie: "" })).toEqual({
      kind: "admin",
      accountId: undefined,
    });
  });
  it("owner defaults to and may name their own account", () => {
    expect(resolveAccountActor(owner)).toEqual({
      kind: "owner",
      accountId: "acct-a",
    });
    expect(
      resolveAccountActor(owner, {
        accountId: "acct-a",
        account: "acct-a",
        cookie: "acct-a",
      }),
    ).toEqual({ kind: "owner", accountId: "acct-a" });
  });
  it("owner is denied any selector naming another account", () => {
    for (const req of [
      { accountId: "acct-b" },
      { account: "acct-b" },
      { accountIdQuery: "acct-b" },
      { cookie: "acct-b" },
      { account: "acct-a", cookie: "acct-b" },
    ]) {
      expect(resolveAccountActor(owner, req)).toEqual({ kind: "denied" });
    }
  });
  it("owner: an empty all-accounts value is not honored", () => {
    expect(resolveAccountActor(owner, { account: "", cookie: "" })).toEqual({
      kind: "owner",
      accountId: "acct-a",
    });
  });
  it("denies member, no account and unknown role", () => {
    expect(resolveAccountActor({ ...owner, role: "member" })).toEqual({
      kind: "denied",
    });
    expect(resolveAccountActor({ ...owner, accountId: null })).toEqual({
      kind: "denied",
    });
    expect(resolveAccountActor({ ...owner, role: undefined })).toEqual({
      kind: "denied",
    });
  });
});
