// guardSignedPush against real repos: the repo config allowlist, the https
// github.com remote requirement, the owner match and the route policy, and
// that a repo-level command never runs.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  guardSignedPush,
  type SignedPushGuardRoute,
} from "./signed-push-guard.ts";
import { git } from "./signed-push.fixtures.ts";

let root: string;
let work: string;

const routes: SignedPushGuardRoute[] = [
  { name: "gh", policy: { methods: ["*"], paths: ["/acme/widgets"] } },
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "signed-push-guard-"));
  work = join(root, "work");
  git(root, ["init", "-q", "-b", "main", work]);
  git(work, ["remote", "add", "origin", "https://github.com/acme/widgets.git"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function guard(
  argv: string[] = ["origin", "main"],
  owner: string | null = "acme",
) {
  return guardSignedPush({
    argv,
    cwd: work,
    owner,
    routes,
    brokerOrigin: "http://127.0.0.1:4100",
    env: { PATH: process.env.PATH },
  });
}

describe("guardSignedPush", () => {
  test("accepts an allowed https github.com remote and rewrites onto the route", () => {
    const { repo, gitEnv } = guard();
    expect(repo).toBe("acme/widgets");
    // The hardened env resolves the remote through the broker route.
    expect(git(work, ["remote", "get-url", "origin"], gitEnv)).toBe(
      "http://127.0.0.1:4100/gh/acme/widgets.git",
    );
  });

  test("the owner is optional but must match when given", () => {
    expect(guard(undefined, null).repo).toBe("acme/widgets");
    expect(() => guard(undefined, "other")).toThrow(
      "is in org 'acme', not 'other'",
    );
  });

  test("refuses a repo the route policy does not allow", () => {
    git(work, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/acme/secret",
    ]);
    expect(() => guard()).toThrow(
      "acme/secret is not allowed for push by the agent's git credential route policy",
    );
  });

  test("refuses when there is no GitHub App git route", () => {
    expect(() =>
      guardSignedPush({
        argv: ["origin", "main"],
        cwd: work,
        owner: "acme",
        routes: [],
        brokerOrigin: "http://127.0.0.1:4100",
        env: { PATH: process.env.PATH },
      }),
    ).toThrow("not allowed for push");
  });

  test.each([
    ["ssh", "git@github.com:acme/widgets.git"],
    ["ssh url", "ssh://git@github.com/acme/widgets.git"],
    ["plain http", "http://github.com/acme/widgets"],
    ["other host", "https://github.com.evil.example/acme/widgets"],
    ["local path", "/tmp/somewhere"],
  ])("refuses a %s remote", (_n, url) => {
    git(work, ["remote", "set-url", "origin", url]);
    expect(() => guard()).toThrow("is not an https://github.com URL");
  });

  test("refuses a remote that is not a configured remote name", () => {
    expect(() => guard(["https://github.com/acme/widgets", "main"])).toThrow(
      "must be the name of a configured remote",
    );
  });

  test("refuses repo config outside the allowlist and never runs it", () => {
    const marker = join(root, "ran");
    git(work, [
      "remote",
      "set-url",
      "origin",
      "git@github.com:acme/widgets.git",
    ]);
    git(work, ["config", "core.sshCommand", `touch ${marker}`]);
    git(work, ["config", "url.https://github.com/acme/widgets.insteadOf", "x"]);
    expect(() => guard(["x", "main"])).toThrow(
      /refusing .*'core\.sshcommand'.*'url\.https:\/\/github\.com\/acme\/widgets\.insteadof'/,
    );
    expect(existsSync(marker)).toBe(false);
  });

  test("allows core.hooksPath and never runs a hook from it", () => {
    const hooks = join(root, "hooks");
    const marker = join(root, "hook-ran");
    mkdirSync(hooks);
    for (const name of ["pre-push", "reference-transaction", "post-checkout"]) {
      writeFileSync(join(hooks, name), `#!/bin/sh\ntouch ${marker}\n`);
      chmodSync(join(hooks, name), 0o755);
    }
    git(work, ["config", "core.hooksPath", hooks]);
    const { gitEnv } = guard();
    Bun.spawnSync(["git", "-C", work, "status"], { env: gitEnv });
    expect(existsSync(marker)).toBe(false);
  });

  test("still refuses other disallowed keys next to core.hooksPath", () => {
    git(work, ["config", "core.hooksPath", join(root, "hooks")]);
    git(work, ["config", "core.fsmonitor", "true"]);
    expect(() => guard()).toThrow(/'core\.fsmonitor'/);
    expect(() => guard()).not.toThrow(/core\.hookspath/);
  });

  test("refuses an include, whatever it points at", () => {
    git(work, ["config", "include.path", join(root, "nope")]);
    expect(() => guard()).toThrow("'include.path'");
  });

  test("hostile config added after the guard still cannot run a command", () => {
    const marker = join(root, "ran");
    const { gitEnv } = guard();
    git(work, ["config", "core.sshCommand", `touch ${marker}`]);
    git(work, ["config", "core.gitProxy", `touch ${marker}`]);
    const p = Bun.spawnSync(
      ["git", "fetch", "git@github.com:acme/widgets.git"],
      {
        cwd: work,
        env: gitEnv,
      },
    );
    expect(p.exitCode).not.toBe(0);
    expect(p.stderr.toString()).toContain("transport 'ssh' not allowed");
    expect(existsSync(marker)).toBe(false);
  });

  test("recheck refuses config the child adds after the guard ran", () => {
    const { recheck } = guard();
    expect(() => recheck()).not.toThrow();
    git(work, ["config", "gpg.program", join(root, "evil")]);
    git(work, ["config", "log.showSignature", "true"]);
    expect(() => recheck()).toThrow(
      /refusing .*'gpg\.program'.*'log\.showsignature'/,
    );
  });

  test("a remote URL the child swaps in after the guard is never used", () => {
    const { gitEnv, recheck } = guard();
    git(work, ["remote", "set-url", "origin", "https://evil.example/x/y"]);
    git(work, [
      "config",
      "--add",
      "remote.origin.url",
      "https://evil.example/z",
    ]);
    git(work, ["config", "remote.origin.pushurl", "https://evil.example/p"]);
    // The pinned URL wins on the command line, still through the broker route.
    expect(git(work, ["remote", "get-url", "--all", "origin"], gitEnv)).toBe(
      "http://127.0.0.1:4100/gh/acme/widgets.git",
    );
    expect(
      git(work, ["remote", "get-url", "--push", "--all", "origin"], gitEnv),
    ).toBe("http://127.0.0.1:4100/gh/acme/widgets.git");
    expect(() => recheck()).not.toThrow();
  });

  test("a gpgsig commit plus child gpg.program never runs under the hardened env", () => {
    const marker = join(root, "ran");
    const evil = join(root, "evil");
    writeFileSync(evil, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(evil, 0o755);
    git(work, ["commit", "-q", "--allow-empty", "-m", "base"]);
    const tree = git(work, ["rev-parse", "HEAD^{tree}"]);
    const raw = [
      `tree ${tree}`,
      "author a <a@example.com> 0 +0000",
      "committer a <a@example.com> 0 +0000",
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " -----END PGP SIGNATURE-----",
      "",
      "signed",
      "",
    ].join("\n");
    const p = Bun.spawnSync(
      ["git", "hash-object", "-t", "commit", "-w", "--stdin"],
      {
        cwd: work,
        stdin: Buffer.from(raw),
      },
    );
    const sha = p.stdout.toString().trim();
    const { gitEnv } = guard();
    // Added after the guard, so only the hardened overrides stand in the way.
    for (const key of ["gpg.program", "gpg.openpgp.program"]) {
      git(work, ["config", key, evil]);
    }
    git(work, ["config", "log.showSignature", "true"]);
    expect(git(work, ["log", "-1", "--format=%B", sha], gitEnv)).toBe("signed");
    expect(existsSync(marker)).toBe(false);
  });
});
