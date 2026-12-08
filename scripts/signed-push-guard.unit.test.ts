import { describe, expect, test } from "bun:test";
import {
  hardenedGitEnv,
  isAllowedRepoConfigKey,
  repoScopeConfigKeys,
} from "./signed-push-guard.ts";

function overrides(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) {
    out[env[`GIT_CONFIG_KEY_${i}`] as string] = env[
      `GIT_CONFIG_VALUE_${i}`
    ] as string;
  }
  return out;
}

describe("hardenedGitEnv", () => {
  test("keeps only allowlisted vars and drops global/system config", () => {
    const env = hardenedGitEnv({
      base: {
        PATH: "/bin",
        HOME: "/home/x",
        XDG_CONFIG_HOME: "/x",
        GIT_SSH_COMMAND: "touch /tmp/p",
        GIT_CONFIG_PARAMETERS: "'core.sshcommand=x'",
        SECRET: "s",
      },
    });
    expect(env.PATH).toBe("/bin");
    for (const k of [
      "HOME",
      "XDG_CONFIG_HOME",
      "GIT_SSH_COMMAND",
      "GIT_CONFIG_PARAMETERS",
      "SECRET",
    ]) {
      expect(env[k]).toBeUndefined();
    }
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("overrides command-valued keys and allows https only", () => {
    const o = overrides(hardenedGitEnv({ base: {} }));
    expect(o).toMatchObject({
      "core.sshCommand": "false",
      "core.gitProxy": "",
      "core.fsmonitor": "false",
      "core.hooksPath": "/dev/null",
      "credential.helper": "",
      "http.proxy": "",
      "http.extraHeader": "",
      "protocol.allow": "never",
      "protocol.https.allow": "always",
    });
    expect(o["protocol.http.allow"]).toBeUndefined();
  });

  test("adds the loopback broker rewrite and http for it", () => {
    const o = overrides(
      hardenedGitEnv({
        base: {},
        rewrite: { origin: "http://127.0.0.1:4100", route: "gh" },
      }),
    );
    expect(o["url.http://127.0.0.1:4100/gh/.insteadOf"]).toBe(
      "https://github.com/",
    );
    expect(o["protocol.http.allow"]).toBe("always");
  });

  test("pins the remote URL (reset then set) and clears its proxy", () => {
    const env = hardenedGitEnv({
      base: {},
      remote: { name: "origin", url: "https://github.com/a/b" },
    });
    const pairs: [string, string][] = [];
    for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) {
      pairs.push([
        env[`GIT_CONFIG_KEY_${i}`] as string,
        env[`GIT_CONFIG_VALUE_${i}`] as string,
      ]);
    }
    expect(pairs).toEqual(
      expect.arrayContaining([
        ["remote.origin.url", ""],
        ["remote.origin.url", "https://github.com/a/b"],
        ["remote.origin.pushurl", ""],
        ["remote.origin.pushurl", "https://github.com/a/b"],
        ["remote.origin.proxy", ""],
      ]),
    );
    const urls = pairs.filter(([k]) => k === "remote.origin.url");
    expect(urls.map(([, v]) => v)).toEqual(["", "https://github.com/a/b"]);
  });

  test("bounds stalled transfers", () => {
    expect(overrides(hardenedGitEnv({ base: {} }))).toMatchObject({
      "http.lowSpeedLimit": "1000",
      "http.lowSpeedTime": "60",
    });
  });

  test("ignores a non-loopback rewrite origin", () => {
    const o = overrides(
      hardenedGitEnv({
        base: {},
        rewrite: { origin: "http://evil.example", route: "gh" },
      }),
    );
    expect(Object.keys(o).some((k) => k.startsWith("url."))).toBe(false);
    expect(o["protocol.http.allow"]).toBeUndefined();
  });
});

describe("isAllowedRepoConfigKey", () => {
  test.each([
    "core.repositoryformatversion",
    "core.bare",
    "remote.origin.url",
    "remote.origin.fetch",
    "branch.feat/x.merge",
    "branch.main.remote",
    "user.email",
    "extensions.worktreeconfig",
  ])("allows %s", (key) => {
    expect(isAllowedRepoConfigKey(key)).toBe(true);
  });

  test.each([
    "core.sshcommand",
    "core.gitproxy",
    "core.fsmonitor",
    "core.hookspath",
    "core.worktree",
    "http.proxy",
    "http.extraheader",
    "http.https://github.com/.extraheader",
    "url.https://evil/.insteadof",
    "include.path",
    "includeif.gitdir:/x.path",
    "filter.lfs.clean",
    "diff.external",
    "credential.helper",
    "remote.origin.uploadpack",
    "remote.origin.vcs",
    "remote.origin.proxy",
    "protocol.ext.allow",
    "alias.co",
  ])("refuses %s", (key) => {
    expect(isAllowedRepoConfigKey(key)).toBe(false);
  });
});

describe("repoScopeConfigKeys", () => {
  test("keeps local and worktree keys, drops command scope", () => {
    const listing = [
      "local",
      "core.bare\nfalse",
      "worktree",
      "core.sshcommand\ntouch x",
      "command",
      "core.pager\ncat",
      "local",
      "remote.origin.url\nhttps://github.com/a/b",
      "",
    ].join("\0");
    expect(repoScopeConfigKeys(listing)).toEqual([
      "core.bare",
      "core.sshcommand",
      "remote.origin.url",
    ]);
  });
});
