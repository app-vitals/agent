/**
 * admin/src/account-agent-create.unit.test.ts
 * Unit tests for self-serve specialty resolution (AEP-1.2).
 */

import { describe, expect, it } from "bun:test";
import {
  canCreateAgent,
  createAccountIdFromScope,
  getOwnerAgentSpecialty,
  getSelfServeSpecialty,
} from "./account-agent-create.ts";
import type { CallerScope } from "./caller-scope.ts";

describe("getOwnerAgentSpecialty", () => {
  it("is the deployment default agent type", () => {
    expect(getOwnerAgentSpecialty({})).toBe("specialist");
    expect(
      getOwnerAgentSpecialty({ SHIPWRIGHT_DEFAULT_AGENT_TYPE: "fixture" }),
    ).toBe("fixture");
  });

  it("ignores the retired self-serve agent type setting", () => {
    const env = {
      SHIPWRIGHT_DEFAULT_AGENT_TYPE: "fixture",
      SHIPWRIGHT_SELF_SERVE_AGENT_TYPE: "other",
    };
    expect(getOwnerAgentSpecialty(env)).toBe("fixture");
    expect(getSelfServeSpecialty(env)).toBe("fixture");
  });
});

describe("canCreateAgent / createAccountIdFromScope", () => {
  const scoped = (
    accountId: string | null,
    role?: "owner" | "member" | null,
  ): CallerScope => ({ kind: "scoped", accountId, agentIds: [], role });

  it("allows platform admins", () => {
    expect(canCreateAgent({ kind: "all" })).toBe(true);
    expect(createAccountIdFromScope({ kind: "all" })).toBeNull();
  });

  it("allows owners and stamps their account", () => {
    expect(canCreateAgent(scoped("a", "owner"))).toBe(true);
    expect(createAccountIdFromScope(scoped("a", "owner"))).toBe("a");
  });

  it("denies members and callers without an account", () => {
    expect(canCreateAgent(scoped("a", "member"))).toBe(false);
    expect(createAccountIdFromScope(scoped("a", "member"))).toBeNull();
    expect(canCreateAgent(scoped(null, "owner"))).toBe(false);
  });
});
