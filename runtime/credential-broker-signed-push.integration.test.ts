// A signed push through a real broker listener: the client forwards the
// request, the broker replays it with its in-memory token against a fake Git
// Data API, and no token is in the child's env or files.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGitHub, git } from "../scripts/signed-push.fixtures.ts";
import { signedPush } from "../scripts/signed-push.ts";
import { brokerPush } from "../scripts/signed-push-client.ts";
import {
  type BrokerRoute,
  createCredentialBrokerHandler,
  serveCredentialBroker,
} from "./credential-broker.ts";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import {
  createWorkerSignedPushRunner,
  SIGNED_PUSH_PATH,
  type SignedPushRunner,
} from "./credential-broker-signed-push.ts";

let root: string;
let bare: string;
let work: string;
let server: ReturnType<typeof serveCredentialBroker> | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "broker-signed-push-"));
  bare = join(root, "remote.git");
  work = join(root, "work");
  const seed = join(root, "seed");
  git(root, ["init", "--bare", "-b", "main", bare]);
  git(root, ["init", "-b", "main", seed]);
  writeFileSync(join(seed, "README.md"), "hello\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-m", "init"]);
  git(seed, ["push", bare, "main"]);
  git(root, ["clone", bare, work]);
  git(work, ["checkout", "-b", "feat/x"]);
  writeFileSync(join(work, "a.txt"), "one\n");
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "feat: first"]);
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

function start(
  run: SignedPushRunner,
  tokens = { acme: "broker-held-token" },
  routes: BrokerRoute[] = [],
  write: (line: string) => void = () => {},
) {
  server = serveCredentialBroker({
    routes: () => routes,
    appTokens: new AppTokenStore({ ownerTokens: tokens }),
    signedPush: run,
    port: 0,
    write,
  });
  return `http://127.0.0.1:${server.port}`;
}

/** The agent's GitHub App git route, scoped to the fixture repo. */
const appRoute: BrokerRoute = {
  name: "gh",
  kind: "git",
  upstream: "https://github.com",
  policy: { methods: ["*"], paths: ["/acme/widgets"] },
  credential: null,
  credentialSource: "github-app",
};

/** The child's view: no token in env. */
const childEnv = { PATH: process.env.PATH };

/**
 * Points the fixture repo's origin at an org's github.com URL (the broker
 * takes the token's org from it).
 */
function setGithubRemote(url = "https://github.com/acme/widgets") {
  git(work, ["remote", "set-url", "origin", url]);
}

/** git env that serves the github.com fixture URL from the local bare repo. */
function fixtureGitEnv(
  repos: string[] = ["acme/widgets"],
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    GIT_CONFIG_COUNT: String(repos.length),
  };
  repos.forEach((repo, i) => {
    env[`GIT_CONFIG_KEY_${i}`] = `url.${bare}.insteadOf`;
    env[`GIT_CONFIG_VALUE_${i}`] = `https://github.com/${repo}`;
  });
  return env;
}

describe("signed push via the broker", () => {
  test("lands signed commits with the broker's token and none in the child", async () => {
    setGithubRemote();
    const gh = fakeGitHub(bare);
    const runner: SignedPushRunner = (r) =>
      signedPush({
        argv: r.args,
        cwd: r.cwd,
        env: {},
        gitEnv: fixtureGitEnv(),
        fetch: gh.fetch,
        repo: "acme/widgets",
        token: r.token,
      });
    const url = start(runner);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnv,
      fetch,
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Pushed 1 signed commit(s) to origin/feat/x");
    expect(git(bare, ["log", "-1", "--format=%an", "feat/x"])).toBe("app[bot]");
    expect(gh.requests.length).toBeGreaterThan(0);
    expect(
      gh.requests.every((q) => q.auth === "Bearer broker-held-token"),
    ).toBe(true);
    expect(JSON.stringify(r)).not.toContain("broker-held-token");
    // Nothing token-shaped was written into the repo or its config.
    expect(readFileSync(join(work, ".git", "config"), "utf8")).not.toContain(
      "broker-held-token",
    );
  });

  test.each([
    ["tag pushes", ["--tags", "origin"]],
    ["deletes", ["--delete", "origin", "feat/x"]],
    ["multiple refspecs", ["origin", "feat/x", "other"]],
    ["force", ["-f", "origin", "feat/x"]],
  ])("refuses %s exactly as the local helper does", async (_n, argv) => {
    setGithubRemote();
    const gh = fakeGitHub(bare);
    const runner: SignedPushRunner = (r) =>
      signedPush({
        argv: r.args,
        cwd: r.cwd,
        env: {},
        gitEnv: fixtureGitEnv(),
        fetch: gh.fetch,
        repo: "acme/widgets",
        token: r.token,
      });
    const url = start(runner);
    const viaBroker = await brokerPush({
      url,
      argv,
      cwd: work,
      env: childEnv,
      fetch,
    });
    let local = "";
    try {
      await signedPush({
        argv,
        cwd: work,
        env: {},
        gitEnv: fixtureGitEnv(),
        fetch: gh.fetch,
        repo: "acme/widgets",
        token: "t",
      });
    } catch (e) {
      local = (e as Error).message;
    }
    expect(viaBroker.exitCode).toBe(1);
    expect(viaBroker.stdout).toBe("");
    expect(viaBroker.stderr).toBe(`${local}\n`);
    expect(local).toContain("refusing");
    expect(gh.requests).toHaveLength(0);
  });

  test("the audit line names the target repo and the outcome, with no secret", async () => {
    git(work, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/Acme/Widgets.git",
    ]);
    const lines: Record<string, unknown>[] = [];
    let fail = false;
    const url = start(
      async () => {
        if (fail) throw new Error("boom");
        return { message: "ok" };
      },
      { acme: "broker-held-token" },
      [],
      (l) => lines.push(JSON.parse(l)),
    );
    const push = () =>
      brokerPush({
        url,
        argv: ["origin", "feat/x"],
        cwd: work,
        env: childEnv,
        fetch,
      });
    await push();
    fail = true;
    await push();
    const audits = lines.filter((l) => l.target !== undefined);
    expect(audits.map((l) => [l.target, l.outcome, l.reason])).toEqual([
      ["acme/widgets", "pushed", undefined],
      ["acme/widgets", "failed", "other"],
    ]);
    expect(JSON.stringify(lines)).not.toContain("boom");
    expect(JSON.stringify(lines)).not.toContain("broker-held-token");
  });

  test("an oversized push is refused with the cap forwarded from the child env", async () => {
    setGithubRemote();
    const gh = fakeGitHub(bare);
    const runner: SignedPushRunner = (r) =>
      signedPush({
        argv: r.args,
        cwd: r.cwd,
        env: r.maxBytes
          ? { SHIPWRIGHT_SIGNED_COMMITS_MAX_BYTES: String(r.maxBytes) }
          : {},
        gitEnv: fixtureGitEnv(),
        fetch: gh.fetch,
        repo: "acme/widgets",
        token: r.token,
      });
    const url = start(runner);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: { ...childEnv, SHIPWRIGHT_SIGNED_COMMITS_MAX_BYTES: "1" },
      fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("refusing");
    expect(gh.requests.some((q) => q.path.includes("/git/commits"))).toBe(
      false,
    );
  });

  test("an org without a token fails; a non-repo cwd is rejected", async () => {
    setGithubRemote("https://github.com/nobody/widgets");
    const url = start(async () => ({ message: "" }));
    const noToken = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnv,
      fetch,
    });
    expect(noToken.exitCode).toBe(1);
    expect(noToken.stderr).toContain("no GitHub App installation token");
    const notRepo = await brokerPush({
      url,
      argv: [],
      cwd: root,
      env: childEnv,
      fetch,
    });
    expect(notRepo.exitCode).toBe(1);
    expect(notRepo.stderr).toContain("not a git repository");
  });

  test("the real worker runner refuses a non-github.com remote before using the token", async () => {
    // The fixture remote is a local path, not github.com.
    const url = start(createWorkerSignedPushRunner(), undefined, [appRoute]);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnv,
      fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("is not an https://github.com URL");
    expect(r.stderr).not.toContain("broker-held-token");
  });

  test("the real worker refuses a repo outside the route policy", async () => {
    git(work, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/acme/secret",
    ]);
    const url = start(createWorkerSignedPushRunner(), undefined, [appRoute]);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnv,
      fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(
      "acme/secret is not allowed for push by the agent's git credential route policy",
    );
  });

  test("the real worker refuses when the agent has no GitHub App git route", async () => {
    git(work, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/acme/widgets",
    ]);
    const url = start(createWorkerSignedPushRunner(), undefined, [
      { ...appRoute, credentialSource: undefined, credential: "pat" },
    ]);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnv,
      fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("not allowed for push");
  });

  test("the real worker never runs a repo-level ssh command", async () => {
    const marker = join(root, "ran");
    setGithubRemote();
    git(work, ["config", "core.sshCommand", `touch ${marker}`]);
    const url = start(createWorkerSignedPushRunner(), undefined, [appRoute]);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnv,
      fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("'core.sshcommand'");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("signed push via the broker — several orgs", () => {
  const twoOwners = { acme: "acme-held-token", beta: "beta-held-token" };
  const childEnvOnly = { PATH: process.env.PATH };

  function runner(gh: ReturnType<typeof fakeGitHub>): SignedPushRunner {
    return (r) =>
      signedPush({
        argv: r.args,
        cwd: r.cwd,
        env: {},
        gitEnv: fixtureGitEnv(["acme/widgets", "beta/widgets"]),
        fetch: ((url: string, init: RequestInit) =>
          gh.fetch(
            url.replace("/repos/beta/widgets", "/repos/acme/widgets"),
            init,
          )) as typeof fetch,
        repo: "acme/widgets",
        token: r.token,
      });
  }

  test("with no hint, a remote in the second org uses that org's token", async () => {
    git(work, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/beta/widgets",
    ]);
    const gh = fakeGitHub(bare);
    const url = start(runner(gh), twoOwners);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnvOnly,
      fetch,
    });
    // The trailing `git fetch` is served by the local bare repo, so no
    // request leaves the test.
    expect(r.stderr).not.toContain("git fetch origin failed");
    expect(
      git(bare, ["rev-parse", "--verify", "refs/heads/feat/x"]),
    ).toBeTruthy();
    expect(gh.requests.length).toBeGreaterThan(0);
    expect(gh.requests.every((q) => q.auth === "Bearer beta-held-token")).toBe(
      true,
    );
  });

  test("a non-GitHub remote refuses clearly", async () => {
    const url = start(async () => ({ message: "" }), twoOwners);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnvOnly,
      fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("not an https://github.com URL");
  });

  test("a remote org with no token refuses clearly", async () => {
    git(work, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/gamma/widgets",
    ]);
    const url = start(async () => ({ message: "" }), twoOwners);
    const r = await brokerPush({
      url,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: childEnvOnly,
      fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(
      "no GitHub App installation token for org 'gamma'",
    );
  });
});

// The handler wiring cases that run real git.
describe("createCredentialBrokerHandler signed-push wiring", () => {
  const run: SignedPushRunner = async () => ({ message: "ok" });
  const make = (extra: object = {}) =>
    createCredentialBrokerHandler({
      routes: () => [],
      appTokens: new AppTokenStore({ ownerTokens: { acme: "tok-acme" } }),
      signedPush: run,
      allowedHosts: () => ["127.0.0.1:1"],
      write: () => {},
      ...extra,
    });

  test("serves the endpoint when configured", async () => {
    const res = await make()(
      new Request(`http://127.0.0.1:1${SIGNED_PUSH_PATH}`, {
        method: "POST",
        headers: { host: "127.0.0.1:1" },
        body: JSON.stringify({ cwd: "/", args: [] }),
      }),
    );
    // "/" is not a git repo in the sandbox of this test: 400, not 404.
    expect([200, 400]).toContain(res.status);
  });

  test("passes only the GitHub App git routes and the broker origin", async () => {
    const seen: Parameters<SignedPushRunner>[0][] = [];
    const repo = mkdtempSync(join(tmpdir(), "signed-push-wiring-"));
    for (const args of [
      ["init", "-q"],
      ["remote", "add", "origin", "https://github.com/acme/widgets"],
    ]) {
      Bun.spawnSync(["git", ...args], { cwd: repo });
    }
    const policy = { methods: ["*"], paths: ["/acme/**"] };
    const res = await make({
      routes: () => [
        {
          name: "gh",
          kind: "git",
          upstream: "https://github.com",
          policy,
          credential: null,
          credentialSource: "github-app",
        },
        {
          name: "pat",
          kind: "git",
          upstream: "https://github.com",
          policy,
          credential: "pat-secret",
        },
        {
          name: "api",
          upstream: "https://api.example",
          policy,
          credential: "api-secret",
        },
      ],
      signedPush: async (r: Parameters<SignedPushRunner>[0]) => {
        seen.push(r);
        return { message: "ok" };
      },
    })(
      new Request(`http://127.0.0.1:1${SIGNED_PUSH_PATH}`, {
        method: "POST",
        headers: { host: "127.0.0.1:1" },
        body: JSON.stringify({ cwd: repo, args: [] }),
      }),
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.routes).toEqual([{ name: "gh", policy }]);
    expect(seen[0]?.brokerOrigin).toBe("http://127.0.0.1:1");
    rmSync(repo, { recursive: true, force: true });
  });
});
