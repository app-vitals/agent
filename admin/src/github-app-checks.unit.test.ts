/**
 * admin/src/github-app-checks.unit.test.ts
 * The gap calculation, and the fact gathering against a recorded GitHub client.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  generateAppPrivateKey,
  type RecordedGithubOptions,
  recordedGithub,
  recordedInstallationToken,
} from "./github-app-checks.fixtures.ts";
import {
  checkGithubApp,
  computeGithubAppGaps,
  createGithubAppChecker,
  type GithubAppFacts,
  requiredReposForAgent,
} from "./github-app-checks.ts";

const PEM = generateAppPrivateKey();

function facts(overrides: Partial<GithubAppFacts> = {}): GithubAppFacts {
  return {
    permissions: {
      contents: "write",
      pull_requests: "write",
      actions: "read",
    },
    installations: [
      { id: "1", account: "example-org", repositories: ["example-org/api"] },
    ],
    requiredRepos: ["example-org/api"],
    ...overrides,
  };
}

describe("computeGithubAppGaps", () => {
  it("reports nothing for a complete App", () => {
    expect(computeGithubAppGaps(facts())).toEqual([]);
  });

  it("reports a rejected key alone", () => {
    expect(
      computeGithubAppGaps(
        facts({
          keyRejected: true,
          permissions: null,
          installations: null,
          requiredRepos: null,
        }),
      ),
    ).toEqual([{ kind: "bad_key" }]);
  });

  it("reports each missing or too-low permission, and never workflows", () => {
    expect(
      computeGithubAppGaps(
        facts({ permissions: { contents: "read", metadata: "read" } }),
      ),
    ).toEqual([
      { kind: "missing_permission", permission: "contents", required: "write" },
      {
        kind: "missing_permission",
        permission: "pull_requests",
        required: "write",
      },
      { kind: "missing_permission", permission: "actions", required: "read" },
    ]);
  });

  it("lets a higher level satisfy a lower one", () => {
    expect(
      computeGithubAppGaps(
        facts({
          permissions: {
            contents: "admin",
            pull_requests: "write",
            actions: "write",
          },
        }),
      ),
    ).toEqual([]);
  });

  it("reports each uncovered repo once, case-insensitively, including owners with no installation", () => {
    expect(
      computeGithubAppGaps(
        facts({
          requiredRepos: [
            "Example-Org/API",
            "example-org/web",
            "EXAMPLE-ORG/WEB",
            "other-org/tool",
          ],
        }),
      ),
    ).toEqual([
      { kind: "uncovered_repo", repo: "example-org/web" },
      { kind: "uncovered_repo", repo: "other-org/tool" },
    ]);
  });

  it("reports only not_installed when there is no installation", () => {
    expect(computeGithubAppGaps(facts({ installations: [] }))).toEqual([
      { kind: "not_installed" },
    ]);
  });

  it("reports an unknown installation id and still computes coverage", () => {
    expect(
      computeGithubAppGaps(
        facts({
          installationId: "999",
          requiredRepos: ["example-org/api", "example-org/web"],
        }),
      ),
    ).toEqual([
      { kind: "not_installed" },
      { kind: "uncovered_repo", repo: "example-org/web" },
    ]);
  });

  it("accepts a known installation id", () => {
    expect(computeGithubAppGaps(facts({ installationId: "1" }))).toEqual([]);
  });

  it("reports could_not_check when nothing could be read", () => {
    expect(
      computeGithubAppGaps({
        permissions: null,
        installations: null,
        requiredRepos: null,
      }),
    ).toEqual([{ kind: "could_not_check" }]);
  });

  it("keeps the established gaps when a later read failed", () => {
    expect(
      computeGithubAppGaps(
        facts({
          permissions: { contents: "write", pull_requests: "write" },
          installations: null,
        }),
      ),
    ).toEqual([
      { kind: "missing_permission", permission: "actions", required: "read" },
      { kind: "could_not_check" },
    ]);
  });

  it("does not call a repo uncovered when its owner's listing failed", () => {
    expect(
      computeGithubAppGaps(
        facts({
          installations: [
            { id: "1", account: "example-org", repositories: null },
          ],
          requiredRepos: ["example-org/api", "other-org/tool"],
        }),
      ),
    ).toEqual([
      { kind: "uncovered_repo", repo: "other-org/tool" },
      { kind: "could_not_check" },
    ]);
  });

  it("reports could_not_check when the required repos are unknown", () => {
    expect(computeGithubAppGaps(facts({ requiredRepos: null }))).toEqual([
      { kind: "could_not_check" },
    ]);
  });
});

const INSTALLED: RecordedGithubOptions = {
  installations: [
    { id: 11, account: "example-org", repositories: ["example-org/api"] },
  ],
};

async function check(
  github: RecordedGithubOptions,
  extra: {
    repos?: string[];
    installationId?: string;
    privateKey?: string;
  } = {},
) {
  const recorded = recordedGithub(github);
  const gaps = await checkGithubApp({
    appId: "42",
    privateKey: extra.privateKey ?? PEM,
    installationId: extra.installationId,
    requiredRepos: async () => extra.repos ?? ["example-org/api"],
    fetchFn: recorded.fetchFn,
  });
  return { gaps, requests: recorded.requests };
}

describe("checkGithubApp", () => {
  const logged: unknown[][] = [];
  let spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    logged.length = 0;
    spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      }),
    );
  });

  afterEach(() => {
    for (const s of spies) s.mockRestore();
    expect(logged).toEqual([]);
  });

  it("reads the App, its installations and their repos with a metadata-only token", async () => {
    const { gaps, requests } = await check(INSTALLED);
    expect(gaps).toEqual([]);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /app",
      "GET /app/installations",
      "POST /app/installations/11/access_tokens",
      "GET /installation/repositories",
    ]);
    expect(requests[2]?.body).toEqual({ permissions: { metadata: "read" } });
    expect(requests[3]?.authorization).toBe(
      `Bearer ${recordedInstallationToken(11)}`,
    );
  });

  it("mints no token for an account with no required repo", async () => {
    const { gaps, requests } = await check(INSTALLED, { repos: [] });
    expect(gaps).toEqual([]);
    expect(requests.map((r) => r.path)).toEqual(["/app", "/app/installations"]);
  });

  it("covers repos on a user-account installation", async () => {
    const { gaps } = await check(
      {
        installations: [
          {
            id: 12,
            account: "example-user",
            accountType: "User",
            repositories: ["example-user/dotfiles"],
          },
        ],
      },
      { repos: ["example-user/dotfiles"] },
    );
    expect(gaps).toEqual([]);
  });

  it("ignores suspended installations", async () => {
    const { gaps } = await check({
      installations: [
        {
          id: 11,
          account: "example-org",
          suspended: true,
          repositories: ["example-org/api"],
        },
      ],
    });
    expect(gaps).toEqual([{ kind: "not_installed" }]);
  });

  it("reports a missing permission and an uncovered repo together", async () => {
    const { gaps } = await check(
      {
        ...INSTALLED,
        permissions: { contents: "write", actions: "read" },
      },
      { repos: ["example-org/api", "example-org/web"] },
    );
    expect(gaps).toEqual([
      {
        kind: "missing_permission",
        permission: "pull_requests",
        required: "write",
      },
      { kind: "uncovered_repo", repo: "example-org/web" },
    ]);
  });

  it("reports bad_key for a key GitHub rejects, and reads nothing else", async () => {
    for (const appStatus of [401, 404]) {
      const { gaps, requests } = await check({ ...INSTALLED, appStatus });
      expect(gaps).toEqual([{ kind: "bad_key" }]);
      expect(requests).toHaveLength(1);
    }
  });

  it("reports bad_key for a key that cannot sign, without calling GitHub", async () => {
    const { gaps, requests } = await check(INSTALLED, {
      privateKey:
        "-----BEGIN PRIVATE KEY-----\nbm9wZQ==\n-----END PRIVATE KEY-----",
    });
    expect(gaps).toEqual([{ kind: "bad_key" }]);
    expect(requests).toEqual([]);
  });

  it("accepts a key with escaped newlines, as the runtime does", async () => {
    const { gaps } = await check(INSTALLED, {
      privateKey: PEM.replaceAll("\n", "\\n"),
    });
    expect(gaps).toEqual([]);
  });

  it("reports could_not_check for outages, server errors and rate limits", async () => {
    for (const github of [
      { outage: true },
      { appStatus: 500 },
      { appStatus: 403 },
      { appStatus: 429 },
    ]) {
      expect((await check(github)).gaps).toEqual([{ kind: "could_not_check" }]);
    }
  });

  it("keeps permission gaps when the installation listing fails", async () => {
    const { gaps } = await check({
      permissions: { contents: "write", pull_requests: "write" },
      installationsStatus: 502,
    });
    expect(gaps).toEqual([
      { kind: "missing_permission", permission: "actions", required: "read" },
      { kind: "could_not_check" },
    ]);
  });

  it("keeps the coverage it could compute when one repo listing fails", async () => {
    const { gaps } = await check(
      {
        installations: [
          { id: 11, account: "example-org", repositories: [] },
          { id: 12, account: "other-org", repositories: [] },
        ],
        failingRepositoryListings: [11],
      },
      { repos: ["example-org/api", "other-org/tool"] },
    );
    expect(gaps).toEqual([
      { kind: "uncovered_repo", repo: "other-org/tool" },
      { kind: "could_not_check" },
    ]);
  });

  it("reports could_not_check when the repo lookup fails", async () => {
    const recorded = recordedGithub(INSTALLED);
    const gaps = await checkGithubApp({
      appId: "42",
      privateKey: PEM,
      requiredRepos: async () => {
        throw new Error("database is away");
      },
      fetchFn: recorded.fetchFn,
    });
    expect(gaps).toEqual([{ kind: "could_not_check" }]);
  });

  it("gives up at the deadline and aborts the request in flight", async () => {
    let signal: AbortSignal | undefined;
    const gaps = await checkGithubApp({
      appId: "42",
      privateKey: PEM,
      requiredRepos: async () => [],
      fetchFn: ((_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }) as unknown as typeof fetch,
      timeoutMs: 20,
    });
    expect(gaps).toEqual([{ kind: "could_not_check" }]);
    expect(signal?.aborted).toBe(true);
  });
});

describe("agent repo sources", () => {
  const sources = {
    agentService: {
      getDetail: async () => ({ repos: ["example-org/api"] }),
    },
    agentMarketplaceService: {
      list: async () => [
        { source: "example-org/plugins", enabled: true },
        { source: "https://github.com/other-org/market.git", enabled: true },
        { source: "https://example.test/a/b", enabled: true },
        { source: "example-org/removed", enabled: false },
      ],
    },
  } as never;

  it("combines agent repos with enabled GitHub marketplace sources", async () => {
    expect(await requiredReposForAgent(sources, "agent-1")).toEqual([
      "example-org/api",
      "example-org/plugins",
      "other-org/market",
    ]);
  });

  it("uses the agent repos alone without a marketplace service", async () => {
    expect(
      await requiredReposForAgent(
        {
          agentService: {
            getDetail: async () => ({ repos: ["example-org/api"] }),
          } as never,
        },
        "agent-1",
      ),
    ).toEqual(["example-org/api"]);
  });

  it("checks stored credentials against the agent's current sources", async () => {
    const recorded = recordedGithub(INSTALLED);
    const checker = createGithubAppChecker({
      agentService: {
        getDetail: async () => ({ repos: ["example-org/web"] }),
      } as never,
      fetchFn: recorded.fetchFn,
    });
    expect(
      await checker("agent-1", {
        appId: "42",
        privateKey: PEM,
        installationId: null,
      }),
    ).toEqual([{ kind: "uncovered_repo", repo: "example-org/web" }]);
  });
});
