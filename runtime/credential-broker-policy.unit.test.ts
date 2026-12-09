import { describe, expect, it } from "bun:test";
import {
  isSafeRoutePath,
  policyAllows,
  policyRules,
} from "./credential-broker-policy.ts";

describe("policyRules", () => {
  it("maps '*' to one segment and a trailing '**' to subpaths", () => {
    expect(
      policyRules({ methods: ["GET"], paths: ["/tasks/*/runs", "/v1/**"] }),
    ).toEqual([
      { method: "GET", path: "/tasks/{seg}/runs", subpaths: false },
      { method: "GET", path: "/v1", subpaths: true },
    ]);
  });

  it("drops patterns with template braces (fail closed)", () => {
    expect(policyRules({ methods: ["GET"], paths: ["/a/{x}"] })).toEqual([]);
  });
});

describe("policyAllows", () => {
  const policy = { methods: ["GET", "POST"], paths: ["/tasks", "/tasks/*"] };

  it("allows a listed method on a matching path", () => {
    expect(policyAllows(policy, "GET", "/tasks")).toBe(true);
    expect(policyAllows(policy, "post", "/tasks/t-1")).toBe(true);
    expect(policyAllows(policy, "GET", "/tasks/")).toBe(true);
  });

  it("denies an unlisted method", () => {
    expect(policyAllows(policy, "DELETE", "/tasks/t-1")).toBe(false);
  });

  it("denies a path outside the allowlist", () => {
    expect(policyAllows(policy, "GET", "/tasks/t-1/deps")).toBe(false);
    expect(policyAllows(policy, "GET", "/admin")).toBe(false);
    expect(policyAllows(policy, "GET", "/")).toBe(false);
  });

  it("'*' as a method allows every method", () => {
    const any = { methods: ["*"], paths: ["/x"] };
    expect(policyAllows(any, "PATCH", "/x")).toBe(true);
    expect(policyAllows(any, "PATCH", "/y")).toBe(false);
  });

  it("'**' matches the prefix and anything below it", () => {
    const deep = { methods: ["GET"], paths: ["/v1/**"] };
    expect(policyAllows(deep, "GET", "/v1")).toBe(true);
    expect(policyAllows(deep, "GET", "/v1/a/b/c")).toBe(true);
    expect(policyAllows(deep, "GET", "/v10")).toBe(false);
    const all = { methods: ["GET"], paths: ["/**"] };
    expect(policyAllows(all, "GET", "/")).toBe(true);
    expect(policyAllows(all, "GET", "/anything/at/all")).toBe(true);
  });

  it("an empty policy allows nothing", () => {
    expect(policyAllows({ methods: [], paths: [] }, "GET", "/")).toBe(false);
  });
});

describe("isSafeRoutePath", () => {
  it("accepts ordinary paths", () => {
    expect(isSafeRoutePath("/")).toBe(true);
    expect(isSafeRoutePath("/tasks/t-1")).toBe(true);
    expect(isSafeRoutePath("/a%20b")).toBe(true);
  });

  it("rejects encoded slashes, backslashes, dot segments and empty segments", () => {
    expect(isSafeRoutePath("/tasks%2F..%2Fadmin")).toBe(false);
    expect(isSafeRoutePath("/tasks/%2e%2e/admin")).toBe(false);
    expect(isSafeRoutePath("/tasks/../admin")).toBe(false);
    expect(isSafeRoutePath("/tasks/./x")).toBe(false);
    expect(isSafeRoutePath("/a%5Cb")).toBe(false);
    expect(isSafeRoutePath("/a\\b")).toBe(false);
    expect(isSafeRoutePath("/a//b")).toBe(false);
    expect(isSafeRoutePath("/%")).toBe(false);
    expect(isSafeRoutePath("relative")).toBe(false);
  });
});

describe("policy rules (additive pairs)", () => {
  const policy = {
    methods: ["GET"],
    paths: ["/a"],
    rules: [{ method: "post", path: "/b/*" }],
  };
  it("allows the grid and the pairs, nothing else", () => {
    expect(policyAllows(policy, "GET", "/a")).toBe(true);
    expect(policyAllows(policy, "POST", "/b/x")).toBe(true);
    expect(policyAllows(policy, "GET", "/b/x")).toBe(false);
    expect(policyAllows(policy, "POST", "/a")).toBe(false);
  });
  it("works with an empty grid", () => {
    expect(
      policyAllows(
        { methods: [], paths: [], rules: policy.rules },
        "POST",
        "/b/x",
      ),
    ).toBe(true);
  });
});
