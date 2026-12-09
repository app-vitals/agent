import { describe, expect, it } from "bun:test";
import {
  buildRepoLimits,
  MAX_RESTRICTED_REPOS,
  RepoLimitError,
  repositoryNamesFor,
} from "./github-token-repo-limits.ts";

describe("buildRepoLimits", () => {
  it("groups repos by lowercase owner with lowercase unique names", () => {
    const { byOwner } = buildRepoLimits(
      ["Acme/API", "acme/web", "acme/api", "Other/Tool"],
      [],
    );
    expect(Object.fromEntries(byOwner)).toEqual({
      acme: ["api", "web"],
      other: ["tool"],
    });
  });

  it("adds GitHub marketplace repos in both source forms", () => {
    const { byOwner } = buildRepoLimits(
      ["acme/api"],
      ["acme/plugins", "https://github.com/Vendor/market.git", "acme/api"],
    );
    expect(Object.fromEntries(byOwner)).toEqual({
      acme: ["api", "plugins"],
      vendor: ["market"],
    });
  });

  it("skips malformed repos and non-GitHub marketplace sources", () => {
    const { byOwner } = buildRepoLimits(
      ["noslash", "/x", "a/", "a/b/c", ""],
      ["https://gitlab.com/x/y", "./local/path/dir", "not a source"],
    );
    expect(byOwner.size).toBe(0);
  });
});

describe("repositoryNamesFor", () => {
  const limits = buildRepoLimits(["acme/api", "acme/web"], []);

  it("returns the owner's names, case-insensitively by owner", () => {
    expect(repositoryNamesFor(limits, "ACME")).toEqual(["api", "web"]);
  });

  it("refuses an owner with no listed repos", () => {
    expect(() => repositoryNamesFor(limits, "other")).toThrow(RepoLimitError);
  });

  it("refuses an unknown (null) owner", () => {
    expect(() => repositoryNamesFor(limits, null)).toThrow(RepoLimitError);
  });

  it("allows exactly the maximum and refuses one more, never truncating", () => {
    const repos = (n: number) =>
      Array.from({ length: n }, (_, i) => `acme/r${i}`);
    const ok = buildRepoLimits(repos(MAX_RESTRICTED_REPOS), []);
    expect(repositoryNamesFor(ok, "acme")).toHaveLength(MAX_RESTRICTED_REPOS);
    const over = buildRepoLimits(repos(MAX_RESTRICTED_REPOS + 1), []);
    let err: unknown;
    try {
      repositoryNamesFor(over, "acme");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RepoLimitError);
    expect((err as RepoLimitError).reason).toBe("too_many_repos");
  });

  it("counts marketplace repos toward the maximum", () => {
    const repos = Array.from(
      { length: MAX_RESTRICTED_REPOS },
      (_, i) => `acme/r${i}`,
    );
    const limits = buildRepoLimits(repos, ["acme/market"]);
    expect(() => repositoryNamesFor(limits, "acme")).toThrow(RepoLimitError);
  });
});
