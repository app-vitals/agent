import { describe, expect, it } from "bun:test";
import { normalizePolicyPath, ruleMatches } from "./route-policy.ts";

describe("route-policy", () => {
  it("normalizes decoding, repeated and trailing slashes", () => {
    expect(normalizePolicyPath("/a//b/")).toBe("/a/b");
    expect(normalizePolicyPath("/a%20b")).toBe("/a b");
    expect(normalizePolicyPath("/")).toBe("/");
    expect(normalizePolicyPath("/%")).toBe("/%");
  });

  it("matches {param} as one segment and subpaths below the path", () => {
    const rule = { method: "GET", path: "/a/{id}" };
    expect(ruleMatches(rule, "get", "/a/1")).toBe(true);
    expect(ruleMatches(rule, "GET", "/a/1/b")).toBe(false);
    expect(ruleMatches(rule, "POST", "/a/1")).toBe(false);
    expect(ruleMatches({ ...rule, subpaths: true }, "GET", "/a/1/b")).toBe(
      true,
    );
  });

  it("treats regex characters in the template literally", () => {
    expect(ruleMatches({ method: "GET", path: "/a.b" }, "GET", "/axb")).toBe(
      false,
    );
  });
});
