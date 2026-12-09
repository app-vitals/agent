/**
 * Routed-agent repo limit end to end through the real @octokit/auth-app and
 * GitHubInstallationsManager, against recorded access_tokens responses
 * (fixtures/github-installations/access-tokens.json). The token endpoint is
 * served by a stubbed global fetch; nothing touches the network.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createAppAuth } from "@octokit/auth-app";
import fixtures from "./fixtures/github-installations/access-tokens.json" with {
  type: "json",
};
import { GitHubInstallationsManager } from "./github-installations.ts";
import {
  buildRepoLimits,
  MAX_RESTRICTED_REPOS,
  type RepoLimits,
} from "./github-token-repo-limits.ts";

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

function makeManager(getRepoLimits?: () => RepoLimits | null) {
  const appAuth = createAppAuth({ appId: "123", privateKey });
  const auth = (async (params) =>
    appAuth(params as Parameters<typeof appAuth>[0])) as ConstructorParameters<
    typeof GitHubInstallationsManager
  >[0]["auth"];
  const installs = [
    { id: 11, account: { login: "acme" }, suspended_at: null },
    { id: 22, account: { login: "vendor" }, suspended_at: null },
  ];
  return new GitHubInstallationsManager({
    auth,
    fetchFn: (async () =>
      new Response(JSON.stringify(installs))) as unknown as typeof fetch,
    getRepoLimits,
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
