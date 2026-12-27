/**
 * Routed-agent repo limit end to end through the real @octokit/auth-app and
 * GitHubInstallationsManager, against recorded access_tokens responses
 * (fixtures/github-installations/access-tokens.json). The token endpoint is
 * served by a stubbed global fetch; nothing touches the network.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createAppAuth } from "@octokit/auth-app";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import fixtures from "./fixtures/github-installations/access-tokens.json" with {
  type: "json",
};
import { createGitHubTokenManager } from "./github-app-auth.ts";
import {
  createGitHubInstallationsManagerRef,
  reconcileGitHubInstallations,
} from "./github-auth-startup.ts";
import { GitHubInstallationsManager } from "./github-installations.ts";
import {
  buildRepoLimits,
  MAX_RESTRICTED_REPOS,
  type RepoLimits,
} from "./github-token-repo-limits.ts";
import { type GitHubAuthDeps, setupGitHubAuth } from "./setup-github-auth.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
});

type Fixture = { status: number; body: unknown };
interface TokenRequest {
  installationId: number;
  body: { repositories?: string[] } | null;
}

const realFetch = globalThis.fetch;
let requests: TokenRequest[] = [];

beforeEach(() => {
  requests = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const m = /\/app\/installations\/(\d+)\/access_tokens/.exec(url);
    if (!m) throw new Error(`unexpected request ${url}`);
    const raw =
      init?.body ?? (input instanceof Request ? await input.text() : "");
    const body = raw ? JSON.parse(String(raw)) : null;
    requests.push({ installationId: Number(m[1]), body });
    const repos: string[] | undefined = body?.repositories;
    const fixture: Fixture =
      repos === undefined
        ? fixtures.created_unrestricted
        : repos.length > MAX_RESTRICTED_REPOS
          ? fixtures.too_many_repositories
          : fixtures.created_restricted;
    return new Response(JSON.stringify(fixture.body), {
      status: fixture.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function makeManager(
  getRepoLimits?: () => RepoLimits | null,
  onTokensChanged?: () => void,
  owners: string[] = ["acme", "vendor"],
) {
  const appAuth = createAppAuth({ appId: "123", privateKey });
  const auth = (async (params) =>
    appAuth(params as Parameters<typeof appAuth>[0])) as ConstructorParameters<
    typeof GitHubInstallationsManager
  >[0]["auth"];
  const installs = [
    { id: 11, account: { login: "acme" }, suspended_at: null },
    { id: 22, account: { login: "vendor" }, suspended_at: null },
  ].filter((i) => owners.includes(i.account.login));
  return new GitHubInstallationsManager({
    auth,
    fetchFn: (async () =>
      new Response(JSON.stringify(installs))) as unknown as typeof fetch,
    getRepoLimits,
    // Same publish triggers as github-auth-deps.ts's production manager.
    onEvent: (event) => {
      if (
        event.type === "minted" ||
        (event.type === "mint_failed" && event.revoked === true)
      ) {
        onTokensChanged?.();
      }
    },
    onChange: () => onTokensChanged?.(),
  });
}

describe("routed repo limit against the token endpoint", () => {
  it("names only the owner's agent and marketplace repos", async () => {
    let limits = buildRepoLimits(["acme/api", "acme/web", "vendor/lib"], []);
    const manager = makeManager(() => limits);
    await manager.reconcile(["acme", "vendor"]);

    expect(await manager.getToken(11)).toBe("ghs_FIXTURE_RESTRICTED_TOKEN");
    await manager.getToken(22);
    expect(requests).toEqual([
      { installationId: 11, body: { repositories: ["api", "web"] } },
      { installationId: 22, body: { repositories: ["lib"] } },
    ]);

    // A marketplace add changes the limit: the next refresh re-mints.
    limits = buildRepoLimits(
      ["acme/api", "acme/web", "vendor/lib"],
      ["acme/plugins"],
    );
    await manager.refresh();
    const acme = requests.filter((r) => r.installationId === 11).at(-1);
    expect(acme?.body?.repositories).toEqual(["api", "web", "plugins"]);
  });

  it("does not re-mint while the limit is unchanged", async () => {
    const limits = buildRepoLimits(["acme/api"], []);
    const manager = makeManager(() => limits);
    await manager.reconcile(["acme"]);
    await manager.getToken(11);
    await manager.getToken(11);
    await manager.refresh();
    expect(requests.filter((r) => r.installationId === 11)).toHaveLength(1);
  });

  it("refuses an owner with no listed repos without calling the endpoint", async () => {
    const manager = makeManager(() => buildRepoLimits(["acme/api"], []));
    await manager.reconcile(["acme", "vendor"]);
    await expect(manager.getToken(22)).rejects.toThrow(/repo limit/);
    expect(requests).toEqual([]);
  });

  it("refuses an oversized list rather than widening or truncating", async () => {
    const repos = Array.from(
      { length: MAX_RESTRICTED_REPOS + 1 },
      (_, i) => `acme/r${i}`,
    );
    const manager = makeManager(() => buildRepoLimits(repos, []));
    await manager.reconcile(["acme"]);
    await expect(manager.getToken(11)).rejects.toThrow(/exceed/);
    expect(requests).toEqual([]);
  });

  it("mints unrestricted tokens when the agent is not routed", async () => {
    const manager = makeManager(() => null);
    await manager.reconcile(["acme"]);
    expect(await manager.getToken(11)).toBe("ghs_FIXTURE_UNRESTRICTED_TOKEN");
    expect(requests).toEqual([{ installationId: 11, body: null }]);
  });

  it("mints unrestricted tokens with no limit provider at all", async () => {
    const manager = makeManager();
    await manager.reconcile(["acme"]);
    await manager.getToken(11);
    expect(requests[0]?.body).toBeNull();
  });
});

describe("pinned token manager repo limit against the token endpoint", () => {
  it("mints with the names its provider returns", async () => {
    const manager = createGitHubTokenManager(
      { appId: "123", privateKey, pinnedId: 11 },
      () => ["api"],
    );
    await manager.getToken();
    expect(requests).toEqual([
      { installationId: 11, body: { repositories: ["api"] } },
    ]);
  });
});

/**
 * Boots setupGitHubAuth on a real manager whose tokens go to an AppTokenStore
 * (the broker's store), as a routed agent's do, then runs one refresh tick so
 * the manager has seen every token before the list changes.
 */
async function bootRouted(
  getLimits: () => RepoLimits,
  owners: string[],
): Promise<{ store: AppTokenStore; manager: GitHubInstallationsManager }> {
  const store = new AppTokenStore();
  let built: GitHubInstallationsManager | null = null;
  const deps = {
    env: {},
    getApps: () => [{ appId: "123", priority: 1, privateKey, pinnedId: null }],
    getBotIdentity: async () => ({ slug: "bot", name: "bot", userId: 9 }),
    spawnSync: () => ({ status: 0 }),
    logger: { error: () => {} },
    installations: {
      createManager: (onTokensChanged: () => void) => {
        built = makeManager(getLimits, onTokensChanged, owners);
        return built;
      },
      getScopeOwners: () => owners,
      publishTokens: (input: Parameters<AppTokenStore["apply"]>[0]) =>
        store.apply(input),
    },
  } as unknown as GitHubAuthDeps;
  expect(await setupGitHubAuth(deps)).toBe(true);
  const manager = built as unknown as GitHubInstallationsManager;
  manager.stop();
  await manager.refresh();
  await settle();
  return { store, manager };
}

/** Lets the queued token writes run. */
async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 50));
}

describe("a repo-limit refusal after boot revokes the published token", () => {
  let logs: Array<{ mockRestore: () => void }> = [];
  beforeEach(() => {
    logs = [
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
    ];
  });
  afterEach(() => {
    for (const l of logs) l.mockRestore();
  });

  it("drops an owner's token when its repos leave the list", async () => {
    let repos = ["acme/api", "vendor/lib"];
    const { store, manager } = await bootRouted(
      () => buildRepoLimits(repos, []),
      ["acme", "vendor"],
    );
    expect(store.tokenFor("vendor")).toBe("ghs_FIXTURE_RESTRICTED_TOKEN");

    repos = ["acme/api"];
    await manager.refresh();
    await settle();

    expect(store.tokenFor("vendor")).toBeNull();
    expect(store.tokenFor("acme")).toBe("ghs_FIXTURE_RESTRICTED_TOKEN");
  });

  it("drops every token, default included, when a single owner's list is emptied", async () => {
    let repos = ["acme/api"];
    const { store, manager } = await bootRouted(
      () => buildRepoLimits(repos, []),
      ["acme"],
    );
    expect(store.tokenFor("acme")).toBe("ghs_FIXTURE_RESTRICTED_TOKEN");
    expect(store.tokenFor(null)).toBe("ghs_FIXTURE_RESTRICTED_TOKEN");

    repos = [];
    await manager.refresh();
    await settle();

    expect(store.isEmpty).toBe(true);
    expect(store.tokenFor("acme")).toBeNull();
    expect(store.tokenFor(null)).toBeNull();
  });
});

describe("an owner with no repos is skipped quietly and minted when its repos appear", () => {
  let logged: string[] = [];
  let errored: string[] = [];
  let spies: Array<{ mockRestore: () => void }> = [];
  beforeEach(() => {
    logged = [];
    errored = [];
    spies = [
      spyOn(console, "log").mockImplementation((...a) => {
        logged.push(a.map(String).join(" "));
      }),
      spyOn(console, "error").mockImplementation((...a) => {
        errored.push(a.map(String).join(" "));
      }),
    ];
  });
  afterEach(() => {
    for (const s of spies) s.mockRestore();
  });

  function reposRefOf(get: () => string[]) {
    return { get, hasSynced: () => true };
  }

  it("boots on the other owner, logs the skip as info, then mints on the config-sync tick", async () => {
    let repos = ["acme/api"];
    const { store, manager } = await bootRouted(
      () => buildRepoLimits(repos, []),
      ["acme", "vendor"],
    );
    expect(store.tokenFor("acme")).toBe("ghs_FIXTURE_RESTRICTED_TOKEN");
    expect(store.tokenFor("vendor")).toBeNull();
    expect(logged.some((l) => l.includes("repo limit refused"))).toBe(true);
    expect(errored.filter((l) => l.includes("repo limit"))).toEqual([]);
    expect(requests.map((r) => r.installationId)).toEqual([11]);

    // A repo for the skipped owner is added; the config-sync tick (not the
    // 4-minute timer) mints and publishes its token.
    repos = ["acme/api", "vendor/lib"];
    const ref = createGitHubInstallationsManagerRef();
    ref.set(manager);
    expect(
      await reconcileGitHubInstallations(
        ref,
        reposRefOf(() => repos),
      ),
    ).toBe(true);
    await settle();

    expect(store.tokenFor("vendor")).toBe("ghs_FIXTURE_RESTRICTED_TOKEN");
    expect(
      requests.filter((r) => r.installationId === 22).at(-1)?.body,
    ).toEqual({ repositories: ["lib"] });
    expect(errored.filter((l) => l.includes("repo limit"))).toEqual([]);
  });

  it("a config-sync refresh during an in-flight timer refresh is not dropped", async () => {
    let repos = ["acme/api"];
    const { store, manager } = await bootRouted(
      () => buildRepoLimits(repos, []),
      ["acme", "vendor"],
    );
    // Timer-style refresh starts first, then the list changes and a sync
    // tick calls refresh while it is still running.
    const timerTick = manager.refresh();
    repos = ["acme/api", "vendor/lib"];
    await manager.refresh();
    await timerTick;
    await settle();
    expect(store.tokenFor("vendor")).toBe("ghs_FIXTURE_RESTRICTED_TOKEN");
  });

  it("the manager rethrows the refusal at mint time without an error log", async () => {
    const manager = makeManager(() => buildRepoLimits(["acme/api"], []));
    await manager.reconcile(["acme", "vendor"]);
    await expect(manager.getToken(22)).rejects.toThrow(/repo limit/);
    expect(errored.filter((l) => l.includes("repo limit"))).toEqual([]);
    expect(logged.some((l) => l.includes("repo limit refused"))).toBe(true);
  });
});
