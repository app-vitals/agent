import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ownerFromRemoteUrl,
  validateOwner,
  writeTokenFiles,
} from "./gh-token-files.ts";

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

describe("writeTokenFiles — single installation", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gh-token-files-unit-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("writes the lowercase owner file (0600) in a 0700 directory", () => {
    writeTokenFiles(home, { defaultToken: "t1", ownerTokens: { Acme: "t1" } });
    expect(readFileSync(join(home, "gh-token"), "utf8")).toBe("t1");
    expect(readFileSync(join(home, "gh-token.d", "acme"), "utf8")).toBe("t1");
    expect(statSync(join(home, "gh-token.d", "acme")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "gh-token.d")).mode & 0o777).toBe(0o700);
  });

  test("the directory is kept when only one installation remains; stale owners are pruned", () => {
    writeTokenFiles(home, {
      defaultToken: "a",
      ownerTokens: { acme: "a", other: "b" },
    });
    writeTokenFiles(home, { defaultToken: "a", ownerTokens: { acme: "a" } });
    expect(existsSync(join(home, "gh-token.d"))).toBe(true);
    expect(readdirSync(join(home, "gh-token.d"))).toEqual(["acme"]);
  });

  test("clearDefault removes gh-token and an empty write prunes every owner", () => {
    writeTokenFiles(home, { defaultToken: "a", ownerTokens: { acme: "a" } });
    writeTokenFiles(home, { ownerTokens: {}, clearDefault: true });
    expect(existsSync(join(home, "gh-token"))).toBe(false);
    expect(readdirSync(join(home, "gh-token.d"))).toEqual([]);
  });

  test("a default-token-only write creates no gh-token.d", () => {
    writeTokenFiles(home, { defaultToken: "t1" });
    expect(readdirSync(home)).toEqual(["gh-token"]);
  });
});
