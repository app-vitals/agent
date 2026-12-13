// A PAT agent's token reaches the broker as the default token of its token
// store (no per-owner tokens). gh (the socket), git (the loopback route) and a
// signed push are all served with that PAT for every repo it covers, with no
// org selection or override, against fake upstreams.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokerPush } from "../scripts/signed-push-client.ts";
import { fakeGitHub, git } from "../scripts/signed-push.fixtures.ts";
import { signedPush } from "../scripts/signed-push.ts";
import {
  type BrokerRoute,
  serveCredentialBroker,
} from "./credential-broker.ts";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import { gitBasicAuth } from "./credential-broker-git.ts";
import {
  appTokenGhCredentialSource,
  type GhSocketServer,
  serveGhSocket,
} from "./credential-broker-gh-socket.ts";
import type { SignedPushRunner } from "./credential-broker-signed-push.ts";

const PAT = "it-fake-pat-only-token-4d2b";

let root: string;
let upstream: ReturnType<typeof Bun.serve>;
let seen: Array<{ path: string; auth: string | null }>;
let broker: ReturnType<typeof serveCredentialBroker> | undefined;
let socket: GhSocketServer | undefined;

/** A store as the runtime fills it for a PAT agent: a default token only. */
const patStore = () =>
  new AppTokenStore({ defaultToken: PAT, ownerTokens: {} });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pat-only-"));
  seen = [];
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      seen.push({
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
      });
      return Response.json({ ok: true });
    },
  });
});

afterEach(async () => {
  await broker?.stop();
  await socket?.stop();
  broker = undefined;
  socket = undefined;
  upstream.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const gitRoute = (): BrokerRoute => ({
  name: "git",
  kind: "git",
  upstream: `http://127.0.0.1:${upstream.port}`,
  policy: { methods: ["*"], paths: ["/acme/**", "/beta/**"] },
  credential: null,
  credentialSource: "github-app",
});

describe("a PAT-only token store", () => {
  test("serves gh over the socket for any org with the PAT", async () => {
    const sockPath = join(root, "run", "gh.sock");
    socket = serveGhSocket({
      path: sockPath,
      credentials: appTokenGhCredentialSource(patStore()),
      resolveUpstream: () => `http://127.0.0.1:${upstream.port}`,
      write: () => {},
    });
    for (const repo of ["acme/app", "beta/lib"]) {
      const res = await fetch(`http://api.github.com/repos/${repo}/issues`, {
        unix: sockPath,
        headers: { authorization: "token broker-managed" },
      } as RequestInit);
      expect(res.status).toBe(200);
    }
    expect(seen.map((s) => s.auth)).toEqual([`token ${PAT}`, `token ${PAT}`]);
  });

  test("serves git for every repo with the PAT", async () => {
    broker = serveCredentialBroker({
      routes: () => [gitRoute()],
      appTokens: patStore(),
      port: 0,
      write: () => {},
    });
    for (const repo of ["acme/app.git", "beta/lib.git"]) {
      const res = await fetch(
        `http://127.0.0.1:${broker.port}/git/${repo}/info/refs?service=git-upload-pack`,
      );
      expect(res.status).toBe(200);
    }
    expect(seen.map((s) => s.auth)).toEqual([
      gitBasicAuth(PAT),
      gitBasicAuth(PAT),
    ]);
  });

  test("lands a signed push with the PAT", async () => {
    const bare = join(root, "remote.git");
    const work = join(root, "work");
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
    // The push remote's org picks the token; the local bare repo serves it.
    git(work, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/acme/widgets",
    ]);

    const gh = fakeGitHub(bare);
    const runner: SignedPushRunner = (r) =>
      signedPush({
        argv: r.args,
        cwd: r.cwd,
        env: {},
        gitEnv: {
          ...process.env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
          GIT_CONFIG_VALUE_0: "https://github.com/acme/widgets",
        },
        fetch: gh.fetch,
        repo: "acme/widgets",
        token: r.token,
      });
    broker = serveCredentialBroker({
      routes: () => [
        {
          ...gitRoute(),
          name: "gh",
          policy: { methods: ["*"], paths: ["/acme/widgets"] },
        },
      ],
      appTokens: patStore(),
      signedPush: runner,
      port: 0,
      write: () => {},
    });
    const r = await brokerPush({
      url: `http://127.0.0.1:${broker.port}`,
      argv: ["origin", "feat/x"],
      cwd: work,
      env: { PATH: process.env.PATH },
      fetch,
    });
    expect(r.exitCode).toBe(0);
    expect(gh.requests.length).toBeGreaterThan(0);
    expect(gh.requests.every((q) => q.auth === `Bearer ${PAT}`)).toBe(true);
    expect(JSON.stringify(r)).not.toContain(PAT);
  });
});
