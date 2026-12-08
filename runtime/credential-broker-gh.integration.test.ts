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

// The fake gh: logs one line per call, resolves `repo view` from .fake-repo.
const FAKE_GH = `#!/usr/bin/env bash
d="$(dirname "$0")"
if [[ "$1 $2" == "repo view" && "$*" == *nameWithOwner* ]]; then
  [[ -f .fake-repo ]] && { cat .fake-repo; exit 0; }
  echo "no repo" >&2; exit 1
fi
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
  "pr view") [[ "$*" == *leak* ]] && { echo "leak=$GH_TOKEN"; echo "leak=$GH_TOKEN" >&2; } ;;
esac
exit 0
`;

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
  writeFileSync(join(work, ".fake-repo"), "acme/app\n");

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

  it("runs gh with the token as its only secret and the request cwd", async () => {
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
    expect(last).toContain(`PWD=${work}`);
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

  it("resolves a repo-less command from the cwd and allows it in scope", async () => {
    const got = await brokered(broker.port as number, ["pr", "view", "3"]);
    expect(got.status).toBe(0);
    expect(got.out).toContain("stdout:pr view 3");
  });

  it("pins the resolved repo as GH_REPO and neutralises git config", async () => {
    await brokered(broker.port as number, ["pr", "view", "3"]);
    const env = readFileSync(join(fakeDir, "last-env"), "utf8");
    expect(env).toContain("GH_REPO=acme/app\n");
    expect(env).toContain("GIT_CONFIG_NOSYSTEM=1\n");
    expect(env).toContain("GIT_CONFIG_GLOBAL=/dev/null\n");
    expect(env).toContain("GIT_CONFIG_KEY_0=core.fsmonitor\n");
    await brokered(broker.port as number, [
      "pr",
      "view",
      "3",
      "-R",
      "acme/app",
    ]);
    const explicit = readFileSync(join(fakeDir, "last-env"), "utf8");
    expect(explicit).not.toContain("GH_REPO=");
    expect(explicit).toContain("GIT_CONFIG_GLOBAL=/dev/null\n");
  });

  it("denies a cwd outside the agent workspace before gh runs", async () => {
    const outside = mkdtempSync(join(tmpdir(), "gh-broker-outside-"));
    try {
      writeFileSync(join(outside, ".fake-repo"), "acme/app\n");
      const before = calls().length;
      for (const args of [
        ["pr", "view", "3"],
        ["pr", "view", "3", "-R", "acme/app"],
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

  it("denies a repo-less command whose cwd is out of scope or unresolvable", async () => {
    const other = mkdtempSync(join(root, "other-"));
    writeFileSync(join(other, ".fake-repo"), "acme/secret\n");
    const before = calls().length;
    const out = await brokered(
      broker.port as number,
      ["pr", "view", "3"],
      {},
      other,
    );
    expect(out.status).toBe(126);
    expect(out.err).toContain("repo scope");
    const none = mkdtempSync(join(root, "none-"));
    const unresolved = await brokered(
      broker.port as number,
      ["pr", "view", "3"],
      {},
      none,
    );
    expect(unresolved.status).toBe(126);
    expect(unresolved.err).toContain("could not resolve");
    expect(calls().length).toBe(before);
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
    writeFileSync(join(work, ".fake-repo"), "widgets/z\n");
    await brokered(appBroker.port as number, ["pr", "view", "1"], {
      SHIPWRIGHT_GH_OWNER: "widgets",
    });
    expect(calls().at(-1)).toContain(`TOKEN=${WIDGETS_TOKEN}|`);
    writeFileSync(join(work, ".fake-repo"), "acme/app\n");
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
