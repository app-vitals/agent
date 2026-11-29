/**
 * admin/src/account-agent-create.unit.test.ts
 * Unit tests for self-serve specialty resolution (AEP-1.2).
 */

import { describe, expect, it } from "bun:test";
import {
  canCreateAgent,
  createAccountIdFromScope,
  getSelfServeSpecialty,
} from "./account-agent-create.ts";
import type { CallerScope } from "./caller-scope.ts";

describe("getSelfServeSpecialty", () => {
  it("defaults to specialist", () => {
    expect(getSelfServeSpecialty({})).toBe("specialist");
    expect(
      getSelfServeSpecialty({ SHIPWRIGHT_DEFAULT_AGENT_TYPE: "fixture" }),
    ).toBe("fixture");
    expect(
      getSelfServeSpecialty({
        SHIPWRIGHT_DEFAULT_AGENT_TYPE: "fixture",
        SHIPWRIGHT_SELF_SERVE_AGENT_TYPE: "other",
      }),
    ).toBe("other");
  });

  it("honours SHIPWRIGHT_SELF_SERVE_AGENT_TYPE", () => {
    expect(
      getSelfServeSpecialty({ SHIPWRIGHT_SELF_SERVE_AGENT_TYPE: "base" }),
    ).toBe("base");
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
