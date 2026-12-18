import { describe, expect, test } from "bun:test";
import { githubLoginListError, isGithubLogin } from "./github-login.ts";

describe("isGithubLogin — valid strings", () => {
  test("returns true for a simple login", () => {
    expect(isGithubLogin("octocat")).toBe(true);
  });

  test("returns true for a login with hyphens and numbers", () => {
    expect(isGithubLogin("my-org-1")).toBe(true);
  });

  test("returns true for a single character login", () => {
    expect(isGithubLogin("a")).toBe(true);
  });

  test("returns true for a login at the max length of 39 characters", () => {
    expect(isGithubLogin("a".repeat(39))).toBe(true);
  });

  test("returns true for app/renovate bot login", () => {
    expect(isGithubLogin("app/renovate")).toBe(true);
  });

  test("returns true for app/dependabot bot login", () => {
    expect(isGithubLogin("app/dependabot")).toBe(true);
  });

  test("returns true for app/<slug> with hyphens", () => {
    expect(isGithubLogin("app/my-bot-name")).toBe(true);
  });
});

describe("isGithubLogin — managed-user suffix", () => {
  test("returns true for a login with an alphanumeric suffix", () => {
    expect(isGithubLogin("dev-user_abc")).toBe(true);
  });

  test("returns true for a managed-user login at exactly 39 characters", () => {
    expect(isGithubLogin(`${"a".repeat(36)}_ab`)).toBe(true);
  });
});

describe("isGithubLogin — invalid strings", () => {
  test("returns false for an empty string", () => {
    expect(isGithubLogin("")).toBe(false);
  });

  test("returns false for a login over 39 characters", () => {
    expect(isGithubLogin("a".repeat(40))).toBe(false);
  });

  test("returns false for a login with a leading hyphen", () => {
    expect(isGithubLogin("-octocat")).toBe(false);
  });

  test("returns false for a login with a trailing hyphen", () => {
    expect(isGithubLogin("octocat-")).toBe(false);
  });

  test("returns false for a login with consecutive hyphens", () => {
    expect(isGithubLogin("octo--cat")).toBe(false);
  });

  test("returns false for a leading underscore", () => {
    expect(isGithubLogin("_octocat")).toBe(false);
  });

  test("returns false for a trailing underscore", () => {
    expect(isGithubLogin("octocat_")).toBe(false);
  });

  test("returns false for a double underscore", () => {
    expect(isGithubLogin("octo__cat")).toBe(false);
  });

  test("returns false for a second underscore segment", () => {
    expect(isGithubLogin("octo_cat_abc")).toBe(false);
  });

  test("returns false for a hyphen inside the suffix", () => {
    expect(isGithubLogin("octo_ca-t")).toBe(false);
  });

  test("returns false for an underscore inside app/<slug>", () => {
    expect(isGithubLogin("app/my_bot")).toBe(false);
  });

  test("returns false for a managed-user login over 39 characters including the suffix", () => {
    expect(isGithubLogin(`${"a".repeat(37)}_ab`)).toBe(false);
  });

  test("returns false for a login containing a space", () => {
    expect(isGithubLogin("octo cat")).toBe(false);
  });

  test("returns false for a login containing a slash", () => {
    expect(isGithubLogin("octo/cat")).toBe(false);
  });

  test("returns false for app/ with no slug", () => {
    expect(isGithubLogin("app/")).toBe(false);
  });

  test("returns false for app/<slug> with leading hyphen in slug", () => {
    expect(isGithubLogin("app/-bad")).toBe(false);
  });

  test("returns false for app/<slug> with double slash", () => {
    expect(isGithubLogin("app//x")).toBe(false);
  });
});

describe("githubLoginListError", () => {
  test("accepts an array of valid logins, including empty", () => {
    expect(githubLoginListError("k", [])).toBeUndefined();
    expect(
      githubLoginListError("k", ["octocat", "app/my-bot", "dev-user_abc"]),
    ).toBeUndefined();
  });

  test("rejects a non-array and any invalid or non-string entry", () => {
    expect(githubLoginListError("k", "octocat")).toContain("must be an array");
    expect(githubLoginListError("k", ["octocat", "-bad"])).toContain('"-bad"');
    expect(githubLoginListError("k", ["a--b"])).toBeDefined();
    expect(githubLoginListError("k", [1])).toBeDefined();
    expect(githubLoginListError("k", [""])).toBeDefined();
  });

  test("agrees with isGithubLogin entry by entry", () => {
    for (const s of ["octocat", "x-", "app/", "a_b_c", "a".repeat(40)]) {
      expect(githubLoginListError("k", [s]) === undefined).toBe(
        isGithubLogin(s),
      );
    }
  });
});
