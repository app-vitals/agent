// TEMPORARY (credential-hiding 14.3, removed by 11.2 with the route switch).
// A session keeps the env it was spawned with while the gh and git groups are
// switched on or off under it. Each test spawns a long-lived child (a shell
// holding the env), changes the on-disk route state, then runs the gh wrapper
// and the git credential helper from that same child, both directions.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GH_WRAPPER = join(import.meta.dir, "bin", "gh");
const HELPER = join(import.meta.dir, "bin", "git-credential-shipwright.sh");

let root: string;
let home: string;
let stubDir: string;
let counter: string;

function writeExec(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function routeOn(): void {
  const dir = join(home, ".shipwright", "gh-config");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "hosts.yml"), "github.com:\n");
}
function routeOff(): void {
  rmSync(join(home, ".shipwright"), { recursive: true, force: true });
}
function tokensOn(): void {
  writeFileSync(join(home, "gh-token"), "default-token");
  mkdirSync(join(home, "gh-token.d"), { recursive: true });
  writeFileSync(join(home, "gh-token.d", "acme"), "acme-token");
  writeFileSync(join(home, "gh-token.d", "other"), "other-token");
}
function tokensOff(): void {
  rmSync(join(home, "gh-token"), { force: true });
  rmSync(join(home, "gh-token.d"), { recursive: true, force: true });
}

/** Runs `script` in a fresh shell holding exactly `env` (the session's env). */
function inSession(
  env: Record<string, string>,
  script: string,
): { out: string; err: string; status: number | null } {
  const r = spawnSync("bash", ["-c", script], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: `${stubDir}:/usr/bin:/bin`, ...env },
  });
  return { out: r.stdout, err: r.stderr, status: r.status };
}

const runGh = `${GH_WRAPPER} pr list`;
const runHelper = `echo | ${HELPER} get`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mid-session-"));
  home = join(root, "home");
  stubDir = join(root, "stub");
  counter = join(root, "runs");
  mkdirSync(home);
  mkdirSync(stubDir);
  writeExec(
    join(stubDir, "gh"),
    `#!/usr/bin/env bash\necho run >> ${counter}\necho "TOKEN=\${GH_TOKEN:-} CFG=\${GH_CONFIG_DIR:-}"\n`,
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("spawned before the groups are switched on", () => {
  const env = () => ({
    GH_TOKEN_FILE: join(home, "gh-token"),
    SHIPWRIGHT_GH_OWNER: "acme",
  });

  test("gh uses the broker config once the token files are gone", () => {
    tokensOn();
    expect(inSession(env(), runGh).out).toContain("TOKEN=acme-token");
    tokensOff();
    routeOn();
    const r = inSession(env(), runGh);
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      `TOKEN=broker-managed CFG=${join(home, ".shipwright", "gh-config")}`,
    );
  });

  test("git follows the broker rewrite written after the session started", () => {
    const gitconfig = join(root, "gitconfig");
    const e = {
      ...env(),
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const url = "https://github.com/acme/x";
    writeFileSync(gitconfig, "");
    expect(inSession(e, `git ls-remote --get-url ${url}`).out.trim()).toBe(url);
    // Switch the git group on: the runtime asserts the global rewrite.
    writeFileSync(
      gitconfig,
      '[url "http://127.0.0.1:3462/git/"]\n\tinsteadOf = https://github.com/\n',
    );
    expect(inSession(e, `git ls-remote --get-url ${url}`).out.trim()).toBe(
      "http://127.0.0.1:3462/git/acme/x",
    );
  });

  test("runs the command exactly once", () => {
    routeOn();
    inSession(env(), runGh);
    expect(readCount()).toBe(1);
  });

  test("with no broker config either, behaves as before (direct)", () => {
    const r = inSession(env(), runGh);
    expect(r.status).toBe(0);
    expect(r.out).toContain("TOKEN= CFG=");
  });

  test("token files still present: uses them, never the broker config", () => {
    tokensOn();
    routeOn();
    expect(inSession(env(), runGh).out).toContain("TOKEN=acme-token");
  });
});

describe("spawned while routed", () => {
  const env = (token = "broker-managed") => ({
    GH_CONFIG_DIR: join(home, ".shipwright", "gh-config"),
    GH_TOKEN: token,
    SHIPWRIGHT_GH_OWNER: "acme",
  });

  test("gh uses the org's token file after the route is switched off", () => {
    routeOn();
    expect(inSession(env(), runGh).out).toContain("TOKEN=broker-managed");
    routeOff();
    tokensOn();
    const r = inSession(env(), runGh);
    expect(r.status).toBe(0);
    expect(r.out).toContain("TOKEN=acme-token CFG=\n");
  });

  test("org comes from the placeholder when there is no hint", () => {
    routeOff();
    tokensOn();
    const e = env("broker-managed:other") as Record<string, string>;
    delete e.SHIPWRIGHT_GH_OWNER;
    expect(inSession(e, runGh).out).toContain("TOKEN=other-token");
  });

  test("an org with no token file never gets another org's token", () => {
    routeOff();
    tokensOn();
    const r = inSession({ ...env(), SHIPWRIGHT_GH_OWNER: "stranger" }, runGh);
    expect(r.status).toBe(1);
    expect(r.out).not.toContain("token");
    expect(r.err).toContain("stranger");
  });

  test("route still on: unchanged", () => {
    routeOn();
    expect(inSession(env(), runGh).out).toContain("TOKEN=broker-managed");
  });

  test("git credential helper answers from the token files once switched off", () => {
    routeOn();
    expect(inSession(env(), runHelper).out).toBe("");
    routeOff();
    tokensOn();
    const r = inSession(env(), runHelper);
    expect(r.out).toContain("password=acme-token");
    expect(r.out).not.toContain("other-token");
  });

  test("git helper with no token files gives no credentials", () => {
    routeOff();
    const r = inSession(env(), runHelper);
    expect(r.out).toBe("");
  });
});

function readCount(): number {
  const r = spawnSync("bash", ["-c", `wc -l < ${counter}`], {
    encoding: "utf8",
  });
  return Number.parseInt(r.stdout.trim(), 10);
}
