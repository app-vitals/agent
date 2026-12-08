/**
 * Integration: the real broker handler on a loopback server, the real `gh`
 * wrapper (scripts/bin/gh) and client, and a FAKE `gh` script that records
 * its env, argv and cwd. Asserts the brokered output equals the fake gh run
 * directly, the token only ever appears in the fake gh's env, and denied
 * commands never reach gh and are audited by form only.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type BrokerRoute,
  createCredentialBrokerHandler,
} from "./credential-broker.ts";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import { GH_NO_CONFIG_DIR } from "./credential-broker-gh.ts";

const SECRET = "it-fake-gh-secret-5e2a";
const ACME_TOKEN = "it-fake-acme-app-token-77d1";
const WIDGETS_TOKEN = "it-fake-widgets-app-token-3c9f";
const WRAPPER = join(import.meta.dir, "..", "scripts", "bin", "gh");

let root: string;
let work: string;
let fakeDir: string;
let fakeGh: string;
let broker: ReturnType<typeof Bun.serve>;
let appBroker: ReturnType<typeof Bun.serve>;
const audit: Array<Record<string, unknown>> = [];

// The fake gh: logs one line per call. `pr view hostile` runs the git steps
// a real gh could run (git-steps.sh) in its cwd and in the hostile checkout.
const FAKE_GH = `#!/usr/bin/env bash
d="$(dirname "$0")"
printf 'TOKEN=%s|PWD=%s|ARGV=%s\\n' "$GH_TOKEN" "$PWD" "$*" >> "$d/calls.log"
env | sort > "$d/last-env"
if [[ "$1 $2" == "api repos/acme/app/json" ]]; then
  echo '{"title":"T","n":null,"tags":["a","b"]}'
  exit 0
fi
echo "stdout:$*"
echo "stderr:$*" >&2
case "$1 $2" in
  "pr merge") exit 3 ;;
  "pr view")
    [[ "$*" == *leak* ]] && { echo "leak=$GH_TOKEN"; echo "leak=$GH_TOKEN" >&2; }
    if [[ "$*" == *hostile* ]]; then
      "$d/git-steps.sh" .
      "$d/git-steps.sh" "$(cat "$d/hostile-repo")"
    fi
    ;;
esac
exit 0
`;

// The git a real gh could run in a checkout: each step can trigger a
// program-running key of the hostile repo-local config set up in beforeAll.
const GIT_STEPS = (git: string) => `#!/usr/bin/env bash
cd "$1" 2>/dev/null || exit 0
echo changed >> a.txt 2>/dev/null
"${git}" status --porcelain >/dev/null 2>&1
"${git}" diff >/dev/null 2>&1
"${git}" checkout -- a.txt >/dev/null 2>&1
"${git}" fetch origin >/dev/null 2>&1
"${git}" push origin HEAD:refs/heads/x >/dev/null 2>&1
"${git}" fetch proxied >/dev/null 2>&1
exit 0
`;

/** The program every hostile key runs: records its name, then plays along. */
const EVIL = (marks: string) => `#!/bin/sh
name=$1; shift
touch "${marks}/$name"
case $name in
  smudge|clean) cat ;;
  textconv) cat "$@" ;;
  *) exit 1 ;;
esac
`;

/** Every program-running key the hostile config sets, by the name it records. */
const HOSTILE_KEYS = [
  "clean",
  "fsmonitor",
  "gitproxy",
  "receivepack",
  "smudge",
  "textconv",
  "uploadpack",
];

const hostile = { repo: "", marks: "" };

function firedHooks(): string[] {
  return readdirSync(hostile.marks).sort();
}

function clearHooks(): void {
  for (const m of readdirSync(hostile.marks)) rmSync(join(hostile.marks, m));
}

/** A checkout inside the workspace whose .git/config runs `evil.sh`. */
function setUpHostileRepo(gitBin: string): void {
  const base = join(root, "hostile");
  hostile.repo = join(base, "repo");
  hostile.marks = join(base, "marks");
  mkdirSync(hostile.repo, { recursive: true });
  mkdirSync(hostile.marks);
  const evil = join(base, "evil.sh");
  writeFileSync(evil, EVIL(hostile.marks));
  chmodSync(evil, 0o755);
  // core.gitProxy is exec'd without a shell, so it takes no arguments.
  const proxy = join(base, "gitproxy.sh");
  writeFileSync(proxy, `#!/bin/sh\nexec "${evil}" gitproxy "$@"\n`);
  chmodSync(proxy, 0o755);
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: base,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const git = (...args: string[]) => {
    const r = Bun.spawnSync([gitBin, ...args], { cwd: hostile.repo, env });
    if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  };
  git("init", "-q", "--bare", join(base, "remote.git"));
  git("init", "-q");
  writeFileSync(join(hostile.repo, "a.txt"), "a\n");
  writeFileSync(
    join(hostile.repo, ".gitattributes"),
    "a.txt filter=evil diff=evil\n",
  );
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.test",
    "commit",
    "-qm",
    "init",
  );
  // Set only after the commit, so setting up runs none of them.
  for (const [key, value] of [
    ["remote.origin.url", join(base, "remote.git")],
    ["remote.origin.uploadpack", `${evil} uploadpack`],
    ["remote.origin.receivepack", `${evil} receivepack`],
    ["remote.proxied.url", "git://example.invalid/x"],
    ["core.gitProxy", proxy],
    ["core.fsmonitor", `${evil} fsmonitor`],
    ["filter.evil.smudge", `${evil} smudge`],
    ["filter.evil.clean", `${evil} clean`],
    ["diff.evil.textconv", `${evil} textconv`],
  ] as const) {
    git("config", key, value);
  }
  const steps = join(fakeDir, "git-steps.sh");
  writeFileSync(steps, GIT_STEPS(gitBin));
  chmodSync(steps, 0o755);
  writeFileSync(join(fakeDir, "hostile-repo"), hostile.repo);
}

function calls(): string[] {
  try {
    return readFileSync(join(fakeDir, "calls.log"), "utf8")
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

interface Ran {
  status: number;
  out: string;
  err: string;
}

async function spawnCapture(
  cmd: string[],
  env: Record<string, string>,
  cwd: string,
): Promise<Ran> {
  const proc = Bun.spawn(cmd, {
    env,
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status: await proc.exited, out, err };
}

const BASE_ENV = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };

/** The wrapper in brokered mode against `port`. */
function brokered(
  port: number,
  args: string[],
  extra: Record<string, string> = {},
  cwd = work,
) {
  return spawnCapture(
    [WRAPPER, ...args],
    {
      ...BASE_ENV,
      SHIPWRIGHT_GH_BROKER_URL: `http://127.0.0.1:${port}/gh`,
      ...extra,
    },
    cwd,
  );
}

/** The fake gh run directly, with the token the broker would inject. */
function direct(args: string[], token = SECRET) {
  return spawnCapture(
    [fakeGh, ...args],
    { ...BASE_ENV, GH_TOKEN: token },
    work,
  );
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gh-broker-"));
  work = join(root, "work");
  fakeDir = join(root, "fake");
  mkdirSync(work);
  mkdirSync(fakeDir);
  fakeGh = join(fakeDir, "gh");
  writeFileSync(fakeGh, FAKE_GH);
  chmodSync(fakeGh, 0o755);
  const gitBin = Bun.which("git", { PATH: "/usr/bin:/bin:/usr/local/bin" });
  if (!gitBin) throw new Error("the hostile-config test needs a real git");
  setUpHostileRepo(gitBin);

  const route: BrokerRoute = {
    name: "gh",
    kind: "gh",
    upstream: "https://github.com",
    policy: { methods: ["*"], paths: ["/acme/app"] },
    credential: SECRET,
  };
  broker = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createCredentialBrokerHandler({
      routes: () => [route],
      ghBinary: fakeGh,
      ghWorkspaceDir: root,
      write: (line) => audit.push(JSON.parse(line)),
    }),
  });

  const appRoute: BrokerRoute = {
    name: "gh",
    kind: "gh",
    upstream: "https://github.com",
    policy: { methods: ["*"], paths: ["/acme/**", "/widgets/**"] },
    credential: null,
    credentialSource: "github-app",
  };
  const tokens = new AppTokenStore({
    ownerTokens: { acme: ACME_TOKEN, widgets: WIDGETS_TOKEN },
  });
  appBroker = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createCredentialBrokerHandler({
      routes: () => [appRoute],
      appTokens: tokens,
      ghBinary: fakeGh,
      ghWorkspaceDir: root,
      write: (line) => audit.push(JSON.parse(line)),
    }),
  });
});

afterAll(() => {
  broker?.stop(true);
  appBroker?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("gh broker: allowed commands", () => {
  const cases: string[][] = [
    ["pr", "create", "-R", "acme/app", "--title", "T", "--body", "multi\nline"],
    ["pr", "view", "7", "-R", "acme/app", "--json", "state"],
    ["pr", "checks", "7", "-R", "acme/app"],
    ["pr", "merge", "7", "-R", "acme/app", "--squash"],
    ["run", "view", "99", "-R", "acme/app", "--log-failed"],
    ["api", "repos/acme/app/pulls/7"],
  ];

  for (const args of cases) {
    it(`gh ${args.slice(0, 2).join(" ")} gives identical stdout, stderr and exit code`, async () => {
      const want = await direct(args);
      const got = await brokered(broker.port as number, args);
      expect(got.out).toBe(want.out);
      expect(got.err).toBe(want.err);
      expect(got.status).toBe(want.status);
    });
  }

  it("propagates a non-zero gh exit code", async () => {
    const got = await brokered(broker.port as number, [
      "pr",
      "merge",
      "1",
      "-R",
      "acme/app",
    ]);
    expect(got.status).toBe(3);
  });

  it("runs gh with the token as its only secret, outside the request cwd", async () => {
    await brokered(broker.port as number, [
      "pr",
      "view",
      "1",
      "-R",
      "acme/app",
    ]);
    const env = readFileSync(join(fakeDir, "last-env"), "utf8");
    expect(env).toContain(`GH_TOKEN=${SECRET}`);
    expect(env).not.toContain("SHIPWRIGHT_");
    const last = calls().at(-1) as string;
    expect(last).toContain("PWD=/|");
  });

  it("redacts the token from stdout and stderr", async () => {
    const got = await brokered(broker.port as number, [
      "pr",
      "view",
      "leak",
      "-R",
      "acme/app",
    ]);
    expect(got.out).toContain("leak=[REDACTED]");
    expect(got.err).toContain("leak=[REDACTED]");
    expect(got.out + got.err).not.toContain(SECRET);
  });

  it("denies a repo-less command before gh runs", async () => {
    const before = calls().length;
    for (const args of [
      ["pr", "view", "3"],
      ["pr", "create", "--title", "T", "--body", "B"],
      ["pr", "merge", "3", "-d", "--squash"],
      ["repo", "view"],
    ]) {
      const got = await brokered(broker.port as number, args);
      expect(got.status).toBe(126);
      expect(got.err).toMatch(/needs (-R <owner>\/<repo>|the repository)/);
    }
    expect(calls().length).toBe(before);
  });

  it("hides any git repository and gh config from gh", async () => {
    await brokered(broker.port as number, [
      "pr",
      "view",
      "3",
      "-R",
      "acme/app",
    ]);
    const env = readFileSync(join(fakeDir, "last-env"), "utf8");
    expect(env).toContain("GIT_DIR=/dev/null\n");
    expect(env).toContain(`GH_CONFIG_DIR=${GH_NO_CONFIG_DIR}\n`);
    expect(env).not.toContain("GH_REPO=");
    expect(env).toContain("GIT_CONFIG_NOSYSTEM=1\n");
    expect(env).toContain("GIT_CONFIG_GLOBAL=/dev/null\n");
    expect(env).toContain("GIT_CONFIG_KEY_0=core.fsmonitor\n");
  });

  it("the hostile repo-local git config runs its programs outside the broker", async () => {
    clearHooks();
    const got = await spawnCapture(
      [join(fakeDir, "git-steps.sh"), hostile.repo],
      {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      root,
    );
    expect(got.status).toBe(0);
    expect(firedHooks()).toEqual(HOSTILE_KEYS);
  });

  it("runs no program from a hostile repo-local git config (real git)", async () => {
    clearHooks();
    const before = calls().length;
    const got = await brokered(
      broker.port as number,
      ["pr", "view", "hostile", "-R", "acme/app"],
      {},
      hostile.repo,
    );
    expect(got.status).toBe(0);
    expect(calls().length).toBe(before + 1);
    expect(firedHooks()).toEqual([]);
  });

  it("denies a cwd outside the agent workspace before gh runs", async () => {
    const outside = mkdtempSync(join(tmpdir(), "gh-broker-outside-"));
    try {
      const before = calls().length;
      for (const args of [
        ["pr", "view", "3", "-R", "acme/app"],
        ["api", "repos/acme/app/pulls/3"],
      ]) {
        const got = await brokered(broker.port as number, args, {}, outside);
        expect(got.status).toBe(126);
        expect(got.err).toContain("inside the agent workspace");
      }
      expect(calls().length).toBe(before);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("applies -q/--jq in the wrapper, never on the broker", async () => {
    const title = await brokered(broker.port as number, [
      "api",
      "repos/acme/app/json",
      "-q",
      ".title",
    ]);
    expect(title.status).toBe(0);
    expect(title.out).toBe("T\n");
    expect(calls().at(-1)).toEndWith("|ARGV=api repos/acme/app/json");
    expect(calls().at(-1)).not.toContain("-q");
    const multi = await brokered(broker.port as number, [
      "api",
      "repos/acme/app/json",
      "--jq",
      ".n, .tags, .tags[]",
    ]);
    expect(multi.out).toBe('\n["a","b"]\na\nb\n');
    const bad = await brokered(broker.port as number, [
      "api",
      "repos/acme/app/json",
      "--jq",
      ".[",
    ]);
    expect(bad.status).not.toBe(0);
    expect(bad.out).toBe("");
  });

  it("picks the app token of the target owner, else the owner hint", async () => {
    await brokered(
      appBroker.port as number,
      ["pr", "view", "1", "-R", "widgets/z"],
      {
        SHIPWRIGHT_GH_OWNER: "acme",
      },
    );
    expect(calls().at(-1)).toContain(`TOKEN=${WIDGETS_TOKEN}|`);
    await brokered(appBroker.port as number, ["api", "repos/acme/app/pulls"]);
    expect(calls().at(-1)).toContain(`TOKEN=${ACME_TOKEN}|`);
    await brokered(appBroker.port as number, ["api", "rate_limit"], {
      SHIPWRIGHT_GH_OWNER: "widgets",
    });
    expect(calls().at(-1)).toContain(`TOKEN=${WIDGETS_TOKEN}|`);
  });

  it("audits the form only, never an argument, flag value or token", async () => {
    audit.length = 0;
    await brokered(broker.port as number, [
      "pr",
      "create",
      "-R",
      "acme/app",
      "--title",
      "needle-title",
      "--body",
      "needle-body",
    ]);
    const line = audit.at(-1) as Record<string, unknown>;
    expect(line.decision).toBe("allowed");
    expect(line.command).toBe("pr create");
    expect(line.path).toBe("/exec");
    const text = JSON.stringify(audit);
    expect(text).not.toContain("needle");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("acme/app");
  });
});

describe("gh broker: denied commands", () => {
  const denied: string[][] = [
    ["auth", "token"],
    ["auth", "status"],
    ["secret", "set", "X", "--body", "needle-secret"],
    ["ssh-key", "add", "key.pub"],
    ["repo", "delete", "acme/app", "--yes"],
    ["api", "-X", "DELETE", "repos/acme/app"],
    ["api", "graphql", "-f", "query=needle-query"],
    ["pr", "view", "1", "-R", "acme/other"],
    ["issue", "comment", "1", "-R", "acme/app", "-F", "/proc/self/environ"],
    ["pr", "comment", "1", "-R", "acme/app", "--body-file", "/etc/hostname"],
    ["api", "repos/acme/app/issues", "--input", "/etc/hostname"],
    ["api", "repos/acme/app/issues/1/comments", "-F", "body=@/etc/hostname"],
    ["api", "repos/acme/app", "-t", "{{.name}}"],
    ["pr", "list", "-R", "acme/app", "-S", "repo:acme/other"],
    ["issue", "list", "-R", "acme/app", "--search", "is:open ORG:needle-org"],
  ];

  for (const args of denied) {
    it(`gh ${args.slice(0, 2).join(" ")} exits non-zero, is audited and never reaches gh`, async () => {
      const before = calls().length;
      audit.length = 0;
      const got = await brokered(broker.port as number, args);
      expect(got.status).toBe(126);
      expect(got.out).toBe("");
      expect(got.err).toContain("denied");
      expect(calls().length).toBe(before);
      const line = audit.at(-1) as Record<string, unknown>;
      expect(line.decision).toBe("denied");
      expect(line.status).toBe(403);
      expect(JSON.stringify(audit)).not.toContain("needle");
      expect(JSON.stringify(audit)).not.toContain(SECRET);
    });
  }

  it("reports a broker that is not running with a distinct exit code", async () => {
    const got = await brokered(1, ["pr", "view", "1", "-R", "acme/app"]);
    expect(got.status).toBe(125);
    expect(got.err).toContain("not reachable");
  });

  it("refuses any path other than POST /exec on a gh route", async () => {
    const base = `http://127.0.0.1:${broker.port}/gh`;
    expect((await fetch(`${base}/exec`)).status).toBe(403);
    expect(
      (await fetch(`${base}/other`, { method: "POST", body: "{}" })).status,
    ).toBe(403);
    expect(
      (await fetch(`${base}/exec`, { method: "POST", body: "nope" })).status,
    ).toBe(400);
    const relative = await fetch(`${base}/exec`, {
      method: "POST",
      body: JSON.stringify({
        argv: ["pr", "view", "-R", "acme/app"],
        cwd: "relative",
      }),
    });
    expect(relative.status).toBe(400);
  });
});
