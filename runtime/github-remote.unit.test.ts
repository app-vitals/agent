import { describe, expect, test } from "bun:test";
import { ownerFromRemoteUrl, validateOwner } from "./github-remote.ts";

describe("ownerFromRemoteUrl", () => {
  test.each([
    ["https://github.com/beta/widgets", "beta"],
    ["https://github.com/beta/widgets.git", "beta"],
    ["https://github.com/beta/widgets/", "beta"],
    ["https://github.com/Beta-Org/Widgets.git\n", "beta-org"],
  ])("derives the org from %p", (url, owner) => {
    expect(ownerFromRemoteUrl(url)).toBe(owner);
  });

  test.each([
    "git@github.com:beta/widgets.git",
    "ssh://git@github.com/beta/widgets.git",
    "http://github.com/beta/widgets",
    "https://gitlab.com/beta/widgets",
    "https://github.com.evil.test/beta/widgets",
    "https://github.com/beta",
    "https://github.com/-bad-/widgets",
    "/tmp/remote.git",
    "",
  ])("returns null for %p", (url) => {
    expect(ownerFromRemoteUrl(url)).toBeNull();
  });
});

describe("validateOwner", () => {
  test("lowercases valid owners", () => {
    expect(validateOwner("App-Vitals")).toBe("app-vitals");
    expect(validateOwner("a")).toBe("a");
  });
  test.each([
    "../x",
    "a/b",
    "",
    "-a",
    "a-",
    "a--b",
    "a.b",
    "x".repeat(40),
    "a\0b",
  ])("rejects %p", (bad) => {
    expect(() => validateOwner(bad)).toThrow();
  });
});
