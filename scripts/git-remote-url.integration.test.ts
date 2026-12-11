// Integration tests for the github.com remote URL reporting in scripts/bin/git
// and scripts/bin/gh. Real git and gh binaries (found by stripping the wrapper
// dir from PATH) against a fake upstream: a loopback server standing in for the
// credential broker that records every request path.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hardenedGitEnv } from "./signed-push-guard.ts";

const BIN_DIR = join(import.meta.dir, "bin");
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
const SYSTEM_PATH = (process.env.PATH ?? "")
  .split(":")
  .filter((p) => p !== "" && real(p) !== real(BIN_DIR))
  .join(":");
const REAL_GH = Bun.which("gh", { PATH: SYSTEM_PATH });

let root: string;
let home: string;
let repo: string;
let server: ReturnType<typeof Bun.serve>;
let requests: string[];
let prefix: string;

function sh(
  cmd: string,
  args: string[],
  env: Record<string, string> = {},
  cwd = repo,
) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: `${BIN_DIR}:${SYSTEM_PATH}`,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
  });
}

const git = (args: string[], env: Record<string, string> = {}) =>
  sh(join(BIN_DIR, "git"), args, env);

/** Async (the fake upstream shares this process's event loop). */
async function gitAsync(args: string[]): Promise<number> {
  const p = Bun.spawn([join(BIN_DIR, "git"), ...args], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: `${BIN_DIR}:${SYSTEM_PATH}`,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  return p.exited;
}

function route(on: boolean): void {
  writeFileSync(
    join(home, ".gitconfig"),
    on ? `[url "${prefix}"]\n\tinsteadOf = https://github.com/\n` : "",
  );
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "git-remote-url-")));
  home = join(root, "home");
  repo = join(root, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  requests = [];
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      requests.push(new URL(req.url).pathname);
      return new Response("not found", { status: 404 });
    },
  });
  prefix = `http://127.0.0.1:${server.port}/git-route/`;
  route(true);
  sh("git", ["init", "-q", "-b", "main"], {});
  sh("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], {});
});

afterEach(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("git wrapper — remote URL reporting", () => {
  test("routed: remote -v shows github.com URLs", () => {
    for (const flag of ["-v", "--verbose"]) {
      const r = git(["remote", flag]);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(
        "origin\thttps://github.com/acme/app.git (fetch)\norigin\thttps://github.com/acme/app.git (push)\n",
      );
    }
  });

  test("routed: remote get-url shows github.com, after -C and -c", () => {
    const r = git(["-C", repo, "-c", "a.b=c", "remote", "get-url", "origin"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("https://github.com/acme/app.git\n");
    expect(git(["remote", "get-url", "--push", "origin"]).stdout).toBe(
      "https://github.com/acme/app.git\n",
    );
  });

  test("routed: the exit code of the real git is preserved", () => {
    const r = git(["remote", "get-url", "nope"]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
  });

  test("routed: ls-remote and fetch still go through the broker", async () => {
    expect(await gitAsync(["ls-remote", "origin"])).not.toBe(0);
    expect(requests.some((p) => p.startsWith("/git-route/acme/app.git"))).toBe(
      true,
    );
    requests.length = 0;
    expect(await gitAsync(["fetch", "origin"])).not.toBe(0);
    expect(requests.some((p) => p.startsWith("/git-route/acme/app.git"))).toBe(
      true,
    );
  });

  test("routed: push still goes through the broker", async () => {
    sh("git", [
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@b.c",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    ]);
    requests.length = 0;
    expect(await gitAsync(["push", "origin", "main"])).not.toBe(0);
    expect(requests.some((p) => p.startsWith("/git-route/acme/app.git"))).toBe(
      true,
    );
  });

  test("unrouted: output is the real git's, unchanged", () => {
    route(false);
    for (const args of [
      ["remote", "-v"],
      ["remote", "get-url", "origin"],
    ]) {
      const w = git(args);
      const real = sh("git", args);
      expect(w.stdout).toBe(real.stdout);
      expect(w.stdout).toContain("https://github.com/acme/app.git");
    }
  });

  test("the signed-push guard's scrubbed env still sees the expanded URL", () => {
    route(false);
    const env = hardenedGitEnv({
      base: { PATH: `${BIN_DIR}:${SYSTEM_PATH}` },
      rewrite: {
        origin: prefix.replace(/\/git-route\/$/, ""),
        route: "git-route",
      },
    });
    const r = git(["remote", "get-url", "origin"], env);
    expect(r.stdout).toBe(`${prefix}acme/app.git\n`);
  });
});

describe.skipIf(!REAL_GH)("gh resolves the repo while git is routed", () => {
  const ghEnv = {
    GH_TOKEN: "test-token",
    GH_PROMPT_DISABLED: "1",
    GH_CONFIG_DIR: "",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "",
  };
  const KNOWN_HOST_ERR = "known GitHub host";

  beforeEach(() => {
    ghEnv.GH_CONFIG_DIR = join(root, "gh-config");
    mkdirSync(ghEnv.GH_CONFIG_DIR);
  });

  test("bare `gh repo view` through the gh wrapper", () => {
    const r = sh(join(BIN_DIR, "gh"), ["repo", "view"], ghEnv);
    expect(r.stderr).not.toContain(KNOWN_HOST_ERR);
  });

  test("bare `gh repo view` with gh run directly and the git wrapper on PATH", () => {
    const r = sh(REAL_GH as string, ["repo", "view"], ghEnv);
    expect(r.stderr).not.toContain(KNOWN_HOST_ERR);
  });

  test("`gh pr create` with no -R or --head resolves the remote", () => {
    sh("git", [
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@b.c",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    ]);
    sh("git", ["checkout", "-q", "-b", "feat"]);
    const r = sh(
      join(BIN_DIR, "gh"),
      ["pr", "create", "--title", "t", "--body", "b"],
      ghEnv,
    );
    expect(r.stderr).not.toContain(KNOWN_HOST_ERR);
  });

  test("bare `gh repo view` through the gh wrapper with the broker placeholder token", () => {
    const r = sh(join(BIN_DIR, "gh"), ["repo", "view"], {
      ...ghEnv,
      GH_TOKEN: "broker-managed",
    });
    expect(r.stderr).not.toContain(KNOWN_HOST_ERR);
  });

  test("without the git wrapper on PATH, gh cannot map the broker URL", () => {
    const r = sh(REAL_GH as string, ["repo", "view"], {
      ...ghEnv,
      PATH: SYSTEM_PATH,
    });
    expect(r.stderr).toContain(KNOWN_HOST_ERR);
  });
});
