// A PAT agent's token reaches the broker as the default token of its token
// store (no per-owner tokens). gh (the socket), git (the loopback route) and a
// signed push are all served with that PAT for every repo it covers, with no
// org selection or override, against fake upstreams. The PAT comes from the
// runtime credential record (held outside the env by GitHubPatHolder) or a
// GH_TOKEN the deployment sets itself, never the env bundle; sessions get the
// placeholder unless the agent is known to have no brokered gh or git route,
// also when the broker fails.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  BROKER_PLACEHOLDER_TOKEN,
  buildChildEnv,
  buildRuntimeGhEnv,
  setChildEnvGhRouting,
  setChildEnvPatHidden,
  setRuntimeGhPat,
} from "@app-vitals/agent-lib/child-env";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGitHub, git } from "../scripts/signed-push.fixtures.ts";
import { signedPush } from "../scripts/signed-push.ts";
import { brokerPush } from "../scripts/signed-push-client.ts";
import {
  type BrokerRoute,
  serveCredentialBroker,
} from "./credential-broker.ts";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import {
  appTokenGhCredentialSource,
  type GhSocketServer,
  serveGhSocket,
} from "./credential-broker-gh-socket.ts";
import { gitBasicAuth } from "./credential-broker-git.ts";
import type { SignedPushRunner } from "./credential-broker-signed-push.ts";
import {
  type BrokerRoutePlan,
  createPatBrokerPublisher,
  patHiddenFor,
  syncBrokerPatHiding,
} from "./github-auth-deps.ts";
import { GitHubPatHolder } from "./github-pat.ts";
import { withRuntimeCredentials } from "./runtime-credentials.ts";
import { makeCloneRepo } from "./sync-config-clone.ts";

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

const RECORD_PAT = "it-fake-record-pat-91c3";
const RECORD_PAT_2 = "it-fake-record-pat-rotated-55e0";
const BUNDLE_PAT = "it-fake-bundle-pat-a7d4";
const DEPLOY_PAT = "it-fake-deploy-pat-3b18";

/**
 * The runtime's PAT path as boot.ts wires it, against a real token store and
 * broker: the holder, the publisher, the per-tick hiding and the broker sync.
 */
function patRuntime(initialEnv: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = { ...initialEnv };
  const holder = new GitHubPatHolder({ processEnv: env });
  const store = new AppTokenStore();
  const publish = createPatBrokerPublisher({
    sink: { publish: (u) => store.apply(u) },
    env,
    isAppActive: () => false,
    getPat: () => holder.pat(),
  });
  setRuntimeGhPat(() => holder.pat());
  let published = false;
  const state: { plan: BrokerRoutePlan | null; fail: boolean } = {
    plan: null,
    fail: false,
  };
  /** One config-sync tick: env apply, publish, then broker sync. */
  const tick = async (
    bundleEnv: Record<string, string>,
    record: Record<string, string>,
  ) => {
    holder.applyEnv(record, () =>
      Object.assign(env, withRuntimeCredentials(bundleEnv, record)),
    );
    published = publish();
    setChildEnvPatHidden(patHiddenFor(published, holder.routeState()));
    await syncBrokerPatHiding({
      refresh: async () => {
        if (state.fail) throw new Error("broker down");
        return state.plan;
      },
      applyGhRouting: () => false,
      applyGitRouting: (name) => name !== null,
      isPatPublished: () => published,
      setPatHidden: setChildEnvPatHidden,
      onError: () => {},
      setRouteState: (s) => holder.setRouteState(s),
    });
  };
  const sessionEnv = () => buildChildEnv({ ...env });
  return { env, holder, store, state, tick, sessionEnv };
}

/** The env the runtime's own repo clone hands `gh`, captured from the spawn. */
async function cloneEnv(): Promise<Record<string, string | undefined>> {
  let captured: Record<string, string | undefined> = {};
  const spawn = ((_cmd: string[], opts: { env: Record<string, string> }) => {
    captured = opts.env;
    return { exited: Promise.resolve(0) };
  }) as unknown as typeof Bun.spawn;
  await makeCloneRepo(spawn)("acme/app", join(root, "dest"));
  return captured;
}

const gitOnlyPlan: BrokerRoutePlan = {
  ghRouteEnabled: false,
  ghRouteName: null,
  gitRouteName: "git",
};
const noRoutePlan: BrokerRoutePlan = {
  ghRouteEnabled: false,
  ghRouteName: null,
  gitRouteName: null,
};

describe("a PAT from the runtime credential record", () => {
  afterEach(() => {
    setChildEnvGhRouting(null);
    setChildEnvPatHidden(false);
    setRuntimeGhPat(null);
  });

  test("serves gh over the socket, and the runtime clone works whether or not gh is routed", async () => {
    const rt = patRuntime();
    rt.state.plan = gitOnlyPlan;
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    // gh not routed: the runtime's own clone carries the PAT itself.
    expect((await cloneEnv()).GH_TOKEN).toBe(RECORD_PAT);

    const sockPath = join(root, "run", "gh.sock");
    socket = serveGhSocket({
      path: sockPath,
      credentials: appTokenGhCredentialSource(rt.store),
      resolveUpstream: () => `http://127.0.0.1:${upstream.port}`,
      write: () => {},
    });
    const res = await fetch("http://api.github.com/repos/acme/app/issues", {
      unix: sockPath,
      headers: { authorization: "token broker-managed" },
    } as RequestInit);
    expect(res.status).toBe(200);
    expect(seen.map((x) => x.auth)).toEqual([`token ${RECORD_PAT}`]);

    // gh routed: the clone goes through the socket with the placeholder.
    setChildEnvGhRouting({ configDir: join(root, "gh-config") });
    const routed = await cloneEnv();
    expect(routed.GH_TOKEN).toBe(`${BROKER_PLACEHOLDER_TOKEN}:acme`);
    expect(JSON.stringify(routed)).not.toContain(RECORD_PAT);
  });

  test("a bundle PAT is ignored: nothing reaches the env, the broker or the clone", async () => {
    const rt = patRuntime();
    rt.state.plan = gitOnlyPlan;
    await rt.tick({ GH_TOKEN: BUNDLE_PAT }, {});
    expect("GH_TOKEN" in rt.env).toBe(false);
    expect(rt.sessionEnv().GH_TOKEN).toBeUndefined();
    expect(rt.store.tokenFor(null)).toBeNull();
    expect(buildRuntimeGhEnv({ ...rt.env }, "acme").GH_TOKEN).toBeUndefined();
  });

  test("reaches the broker, which serves git with it, while the env and sessions never hold it", async () => {
    const rt = patRuntime({ GH_TOKEN: BUNDLE_PAT });
    rt.state.plan = gitOnlyPlan;
    await rt.tick({ GH_TOKEN: BUNDLE_PAT }, { GH_TOKEN: RECORD_PAT });
    expect("GH_TOKEN" in rt.env).toBe(false);
    expect(rt.sessionEnv().GH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    broker = serveCredentialBroker({
      routes: () => [gitRoute()],
      appTokens: rt.store,
      port: 0,
      write: () => {},
    });
    const res = await fetch(
      `http://127.0.0.1:${broker.port}/git/acme/app.git/info/refs?service=git-upload-pack`,
    );
    expect(res.status).toBe(200);
    expect(seen.map((x) => x.auth)).toEqual([gitBasicAuth(RECORD_PAT)]);
  });

  test("a rotated record PAT replaces the broker's token; a removed one does not fall back to the bundle", async () => {
    const rt = patRuntime();
    rt.state.plan = gitOnlyPlan;
    await rt.tick({ GH_TOKEN: BUNDLE_PAT }, { GH_TOKEN: RECORD_PAT });
    expect(rt.store.tokenFor(null)).toBe(RECORD_PAT);
    await rt.tick({ GH_TOKEN: BUNDLE_PAT }, { GH_TOKEN: RECORD_PAT_2 });
    expect(rt.store.tokenFor(null)).toBe(RECORD_PAT_2);
    await rt.tick({ GH_TOKEN: BUNDLE_PAT }, {});
    expect(rt.store.tokenFor(null)).toBeNull();
    expect("GH_TOKEN" in rt.env).toBe(false);
    expect(rt.sessionEnv().GH_TOKEN).toBeUndefined();
  });

  test("is cleared from the broker when neither source has a PAT", async () => {
    const rt = patRuntime();
    rt.state.plan = gitOnlyPlan;
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    await rt.tick({}, {});
    expect(rt.store.tokenFor(null)).toBeNull();
    expect(rt.sessionEnv().GH_TOKEN).toBeUndefined();
  });

  test("broker errors and an unknown route state never put it into a session env", async () => {
    const rt = patRuntime();
    // Boot: the broker's answer is unknown.
    rt.state.plan = null;
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    expect(rt.sessionEnv().GH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect(JSON.stringify(rt.sessionEnv())).not.toContain(RECORD_PAT);
    // A served tick, then the broker fails.
    rt.state.plan = gitOnlyPlan;
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    rt.state.fail = true;
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    expect(rt.sessionEnv().GH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    expect("GH_TOKEN" in rt.env).toBe(false);
    // The runtime's own gh still authenticates (gh is not routed here).
    expect(buildRuntimeGhEnv({ ...rt.env }, "acme").GH_TOKEN).toBe(RECORD_PAT);
  });

  test("a deployment PAT is hidden from sessions on broker error", async () => {
    const rt = patRuntime({ GH_TOKEN: DEPLOY_PAT });
    rt.state.fail = true;
    await rt.tick({}, {});
    expect(rt.env.GH_TOKEN).toBe(DEPLOY_PAT);
    expect(rt.sessionEnv().GH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
  });

  test("an agent known to have no gh or git route keeps today's behaviour, also after a recovered outage", async () => {
    const rt = patRuntime();
    rt.state.fail = true;
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    expect(rt.sessionEnv().GH_TOKEN).toBe(BROKER_PLACEHOLDER_TOKEN);
    // The broker recovers and answers: nothing from the outage sticks.
    rt.state.fail = false;
    rt.state.plan = noRoutePlan;
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    expect(rt.env.GH_TOKEN).toBe(RECORD_PAT);
    expect(rt.sessionEnv().GH_TOKEN).toBe(RECORD_PAT);
    // A later failed lookup keeps the last known answer.
    rt.state.plan = null;
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    expect(rt.sessionEnv().GH_TOKEN).toBe(RECORD_PAT);
  });

  test("a deployment GH_TOKEN keeps working for an unrouted agent and comes back after a record PAT is removed", async () => {
    const rt = patRuntime({ GH_TOKEN: DEPLOY_PAT });
    rt.state.plan = noRoutePlan;
    await rt.tick({ GH_TOKEN: BUNDLE_PAT }, {});
    expect(rt.sessionEnv().GH_TOKEN).toBe(DEPLOY_PAT);
    await rt.tick({}, { GH_TOKEN: RECORD_PAT });
    expect(rt.sessionEnv().GH_TOKEN).toBe(RECORD_PAT);
    await rt.tick({}, {});
    expect(rt.env.GH_TOKEN).toBe(DEPLOY_PAT);
    expect(rt.store.tokenFor(null)).toBe(DEPLOY_PAT);
  });
});
