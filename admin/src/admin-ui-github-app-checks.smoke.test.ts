/**
 * admin/src/admin-ui-github-app-checks.smoke.test.ts
 * Smoke tests (app.request()) for the GitHub card's App checks: the card's
 * placeholder and the fragment route that re-runs the check. GitHub is a
 * recorded fake; no DB, no network.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import {
  generateAppPrivateKey,
  type RecordedGithubOptions,
  recordedGithub,
} from "./github-app-checks.fixtures.ts";

const PEM = generateAppPrivateKey();
const CARD_APPS = [
  { id: "row-a", appId: "111", slug: "app-a", priority: 0 },
  { id: "row-b", appId: "222", slug: "app-b", priority: 1 },
];
const CHECKS = `/admin/agents/${AGENT_ID}/github-apps/row-a/checks`;

/** Installed on the agent's repo, with every permission: no gaps. */
const CLEAN: RecordedGithubOptions = {
  installations: [
    { id: 11, account: "example-org", repositories: ["example-org/api"] },
  ],
};

const credentials = (id: string, appId: string, priority: number) => ({
  id,
  appId,
  slug: `app-${priority}`,
  clientId: "recorded-client-id",
  installationId: null,
  priority,
  privateKey: PEM,
  clientSecret: "recorded-client-secret",
});

interface SetupOptions {
  github?: RecordedGithubOptions;
  apps?: number;
  cardApps?: typeof CARD_APPS;
  listCredentials?: "absent" | "throws";
}

function setup(opts: SetupOptions = {}) {
  const base = makeMockDeps();
  const github = recordedGithub(opts.github ?? CLEAN);
  const listed: string[] = [];
  const rows = [
    credentials("row-a", "111", 0),
    credentials("row-b", "222", 1),
  ].slice(0, opts.apps ?? 1);
  const listCredentials = async (agentId: string) => {
    listed.push(agentId);
    if (opts.listCredentials === "throws") {
      throw new Error("recorded decrypt failure");
    }
    return rows;
  };
  // Not a literal at the call site: the exported dep type omits listCredentials.
  const agentGitHubAppService = {
    ...base.agentGitHubAppService,
    ...(opts.listCredentials === "absent" ? {} : { listCredentials }),
  };
  const deps = makeMockDeps({
    agentGitHubAppService,
    agentService: {
      ...base.agentService,
      getDetail: async () => ({
        id: AGENT_ID,
        name: "Test Agent",
        slackId: "U123456",
        selfHosted: false,
        specialty: "coding",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        repos: ["example-org/api"],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: [],
      }),
    },
    githubFetchFn: github.fetchFn,
    githubAppsState: async () => "lookup_only",
    agentsApi: (path: string) =>
      Response.json(
        path.endsWith("/github-apps") ? { apps: opts.cardApps ?? [] } : {},
      ),
  });
  return { app: createAdminUIApp(deps), github, listed };
}

describe("admin UI: GitHub App checks on the GitHub card", () => {
  let admin: string;
  let member: string;
  beforeAll(async () => {
    admin = await makeSessionCookie();
    member = await makeSessionCookie(
      undefined,
      "sub-2",
      "other@example.com",
      false,
    );
  });
  const get = (
    app: ReturnType<typeof setup>["app"],
    path: string,
    cookie = admin,
  ) => app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });
  const fragment = async (opts: SetupOptions = {}) => {
    const res = await get(setup(opts).app, CHECKS);
    expect(res.status).toBe(200);
    return res.text();
  };

  describe("card", () => {
    const connections = `/admin/agents/${AGENT_ID}/connections`;

    it("has a placeholder per App and the loader, without calling GitHub", async () => {
      const { app, github, listed } = setup({ cardApps: CARD_APPS });
      const html = await (await get(app, connections)).text();
      expect(html).toContain(`data-url="${CHECKS}"`);
      expect(html).toContain("/github-apps/row-b/checks");
      expect(html).toContain("querySelectorAll('[data-github-app-checks]')");
      expect(github.requests).toEqual([]);
      expect(listed).toEqual([]);
    });

    it("has a placeholder for a single App", async () => {
      const { app } = setup({ cardApps: CARD_APPS.slice(0, 1) });
      const html = await (await get(app, connections)).text();
      expect(html).toContain(`data-url="${CHECKS}"`);
      expect(html).toContain("querySelectorAll('[data-github-app-checks]')");
    });

    it("has no placeholder with no Apps", async () => {
      const { app } = setup({ cardApps: [] });
      const html = await (await get(app, connections)).text();
      expect(html).not.toContain("data-github-app-checks");
    });
  });

  describe("clean App", () => {
    it("shows no warning", async () => {
      expect(await fragment()).toBe("");
    });
  });

  describe("gaps", () => {
    it("shows a rejected key", async () => {
      const html = await fragment({ github: { appStatus: 401 } });
      expect(html).toContain('data-gap="bad_key"');
      expect(html).toContain("generate a new private key");
    });

    it("shows a missing permission", async () => {
      const html = await fragment({
        github: {
          ...CLEAN,
          permissions: {
            metadata: "read",
            contents: "read",
            pull_requests: "write",
            actions: "read",
          },
        },
      });
      expect(html).toContain('data-gap="missing_permission"');
      expect(html).toContain("Contents to Read and write");
      expect(html).not.toContain('data-gap="uncovered_repo"');
    });

    it("shows an uncovered repo", async () => {
      const github: RecordedGithubOptions = {
        installations: [{ id: 11, account: "example-org", repositories: [] }],
      };
      const html = await fragment({ github });
      expect(html).toContain('data-gap="uncovered_repo"');
      expect(html).toContain("add example-org/api under Repository access");
      expect(html).not.toContain("another App on this agent");
      expect(await fragment({ github, apps: 2 })).toContain(
        "another App on this agent",
      );
    });

    it("shows an App that is not installed", async () => {
      const html = await fragment({ github: { installations: [] } });
      expect(html).toContain('data-gap="not_installed"');
      expect(html).toContain("Install the App on GitHub, or unsuspend it");
    });
  });

  describe("could not check", () => {
    const cases: [string, SetupOptions][] = [
      ["GitHub cannot be reached", { github: { outage: true } }],
      ["GitHub errors", { github: { appStatus: 502 } }],
      ["credentials cannot be read", { listCredentials: "throws" }],
      ["credentials are not available", { listCredentials: "absent" }],
    ];
    for (const [name, opts] of cases) {
      it(`says so when ${name}`, async () => {
        const html = await fragment(opts);
        expect(html).toContain('data-gap="could_not_check"');
        expect(html).toContain("Could not check");
        expect(html).not.toContain("recorded");
      });
    }
  });

  it("puts no key material or GitHub error text in the response", async () => {
    const keyLine = PEM.split("\n")[1] as string;
    for (const github of [
      CLEAN,
      { appStatus: 401 },
      { installationsStatus: 500 },
      { installations: [{ id: 11, account: "example-org", repositories: [] }] },
    ]) {
      const html = await fragment({ github });
      expect(html).not.toContain(keyLine);
      expect(html).not.toContain("PRIVATE KEY");
      expect(html).not.toContain("recorded");
    }
  });

  it("answers 404 for a row the agent does not have", async () => {
    const { app, github } = setup();
    const res = await get(
      app,
      `/admin/agents/${AGENT_ID}/github-apps/row-b/checks`,
    );
    expect(res.status).toBe(404);
    expect(github.requests).toEqual([]);
  });

  it("is forbidden for a non-admin and reads nothing", async () => {
    const { app, github, listed } = setup();
    const res = await get(app, CHECKS, member);
    expect(res.status).toBe(403);
    expect(listed).toEqual([]);
    expect(github.requests).toEqual([]);
  });

  it("answers 401 without a session", async () => {
    const { app, listed } = setup();
    const res = await app.request(CHECKS, {
      headers: { Accept: "*/*", "Sec-Fetch-Mode": "cors" },
    });
    expect(res.status).toBe(401);
    expect(listed).toEqual([]);
  });
});
