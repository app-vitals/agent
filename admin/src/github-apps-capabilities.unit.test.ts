import { describe, expect, test } from "bun:test";
import {
  GITHUB_CAPABILITIES,
  GITHUB_CAPABILITY_IDS,
  resolveGithubCapabilities,
} from "./github-apps-capabilities";
import { LOOKUP_MISSING_REASON, LOOKUP_ONLY_REASON } from "./github-apps-state";

describe("capability table", () => {
  test("every capability has a valid requirement", () => {
    for (const c of GITHUB_CAPABILITIES) {
      expect(["always", "lookup", "lookup+installer"]).toContain(c.requirement);
    }
  });
  test("ids are unique and cover the constants", () => {
    const ids = GITHUB_CAPABILITIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(
      Object.values(GITHUB_CAPABILITY_IDS).sort(),
    );
  });
});

describe("resolveGithubCapabilities", () => {
  test("both: all available", () => {
    const r = resolveGithubCapabilities("both");
    expect(r).toHaveLength(GITHUB_CAPABILITIES.length);
    expect(r.every((c) => c.status === "available")).toBe(true);
  });

  test("lookup_only: installer ones disabled with reason", () => {
    const r = resolveGithubCapabilities("lookup_only");
    expect(r).toHaveLength(GITHUB_CAPABILITIES.length);
    for (const c of r) {
      if (c.requirement === "lookup+installer") {
        expect(c).toMatchObject({
          status: "disabled",
          reason: LOOKUP_ONLY_REASON,
        });
      } else {
        expect(c.status).toBe("available");
      }
    }
  });

  test("lookup_missing: only always ones available", () => {
    const r = resolveGithubCapabilities("lookup_missing");
    expect(r).toHaveLength(GITHUB_CAPABILITIES.length);
    for (const c of r) {
      if (c.requirement === "always") {
        expect(c.status).toBe("available");
      } else {
        expect(c).toMatchObject({
          status: "disabled",
          reason: LOOKUP_MISSING_REASON,
        });
      }
    }
  });
});
