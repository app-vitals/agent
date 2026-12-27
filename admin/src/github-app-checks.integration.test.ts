/**
 * admin/src/github-app-checks.integration.test.ts
 * The GitHub App check on each of the three add paths (addExistingApp,
 * startAppManualConnect, POST /agents/{id}/github-apps) against a real
 * PostgreSQL DB and a recorded GitHub client: gaps are reported and the App
 * is stored either way.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentGitHubAppService } from "./agent-github-apps.ts";
import { AgentMarketplaceService } from "./agent-marketplaces.ts";
import { AgentService } from "./agents.ts";
import {
  type AdminDeps,
  createAdminApp,
  parseAdminApiKeys,
} from "./agents-api.ts";
import {
  generateAppPrivateKey,
  type RecordedGithubOptions,
  recordedGithub,
} from "./github-app-checks.fixtures.ts";
import type { GithubAppGap } from "./github-app-checks.ts";
import { GithubProvisioningService } from "./github-provisioning-service.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const TEST_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN_KEY = "app-check-admin-key";
const PEM = generateAppPrivateKey();

/** Installed on the agent's repo but not on its marketplace source. */
const PARTIAL: RecordedGithubOptions = {
  permissions: { contents: "write", actions: "read" },
  installations: [
    { id: 11, account: "example-org", repositories: ["example-org/api"] },
  ],
};
const PARTIAL_GAPS: GithubAppGap[] = [
  {
    kind: "missing_permission",
    permission: "pull_requests",
    required: "write",
  },
  { kind: "uncovered_repo", repo: "example-org/plugins" },
];

interface AddResult {
  gaps: GithubAppGap[] | undefined;
  /** Everything the caller got back, for the no-secrets assertion. */
  response: string;
}

type AddPath = (
  github: typeof fetch,
  appId: string,
  installationId: string,
) => Promise<AddResult>;

describeOrSkip("GitHub App check on add (integration)", () => {
  let prisma: PrismaClient;
  let apps: AgentGitHubAppService;
  let agents: AgentService;
  let marketplaces: AgentMarketplaceService;
  let agentId: string;
  const logged: unknown[][] = [];
  let spies: Array<{ mockRestore: () => void }> = [];

  const provisioning = (github: typeof fetch) =>
    new GithubProvisioningService({
      githubAppClient: {} as never,
      agentService: agents,
      agentEnvService: {} as never,
      agentGitHubAppService: apps,
      agentMarketplaceService: marketplaces,
      agentCronJobService: {} as never,
      sessionSecret: SESSION_SECRET,
      appBaseUrl: "https://example.com",
      secretEnvVars: new Set(),
      fetchFn: github,
    });

  const postApp = async (github: typeof fetch, body: unknown) => {
    // No marketplace service passed: the API builds its own over prisma.
    const app = createAdminApp({
      agentService: agents,
      agentGitHubAppService: apps,
      agentTokenService: { validate: async () => null },
      agentMemberService: { exists: async () => false },
      prisma,
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(`root:${ADMIN_KEY}:*`),
      githubFetchFn: github,
    } as unknown as AdminDeps);
    return app.request(`/agents/${agentId}/github-apps`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  };

  const paths: Record<string, AddPath> = {
    addExistingApp: async (github, appId, installationId) => {
      const res = await provisioning(github).addExistingApp(agentId, {
        appId,
        slug: "example-app",
        privateKey: PEM,
        installationId,
      });
      expect(res.ok).toBe(true);
      return {
        gaps: res.ok ? res.gaps : undefined,
        response: JSON.stringify(res),
      };
    },
    startAppManualConnect: async (github, appId, installationId) => {
      const res = await provisioning(github).startAppManualConnect(agentId, {
        ghAppId: appId,
        ghAppInstallationId: installationId,
        ghAppPrivateKey: PEM,
      });
      expect(res.ok).toBe(true);
      return {
        gaps: res.ok ? res.gaps : undefined,
        response: JSON.stringify(res),
      };
    },
    "POST /agents/{id}/github-apps": async (github, appId, installationId) => {
      const res = await postApp(github, {
        appId,
        installationId,
        privateKey: PEM,
      });
      expect(res.status).toBe(201);
      const response = await res.text();
      const body = JSON.parse(response) as {
        app: { appId: string };
        gaps?: GithubAppGap[];
      };
      expect(body.app.appId).toBe(appId);
      return { gaps: body.gaps, response };
    },
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentGitHubApp.deleteMany();
    await prisma.agentMarketplace.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agentMember.deleteMany();
    await prisma.agent.deleteMany();

    apps = new AgentGitHubAppService(prisma, makeTokenCrypto(TEST_KEY));
    agents = new AgentService(prisma);
    marketplaces = new AgentMarketplaceService(prisma);
    agentId = (
      await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          name: "Checked Agent",
          repos: ["example-org/api"],
        },
      })
    ).id;
    await marketplaces.upsert(agentId, {
      name: "example-market",
      source: "example-org/plugins",
    });

    logged.length = 0;
    spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      }),
    );
  });

  afterEach(async () => {
    for (const s of spies) s.mockRestore();
    await prisma.$disconnect();
  });

  function expectNoSecrets(text: string) {
    for (const s of [text, logged.map(String).join("\n")]) {
      expect(s).not.toContain("PRIVATE KEY");
      expect(s).not.toContain(PEM.split("\n")[1] as string);
      expect(s).not.toContain("recorded-installation-token");
      expect(s).not.toContain("Bearer ");
    }
  }

  for (const [name, add] of Object.entries(paths)) {
    describe(name, () => {
      it("stores the App and reports its gaps", async () => {
        const github = recordedGithub(PARTIAL);
        const { gaps, response } = await add(github.fetchFn, "5001", "11");
        expect(gaps).toEqual(PARTIAL_GAPS);
        expect((await apps.list(agentId)).map((a) => a.appId)).toEqual([
          "5001",
        ]);
        expectNoSecrets(response);
      });

      it("stores the App when GitHub rejects the key", async () => {
        const github = recordedGithub({ appStatus: 401 });
        const { gaps, response } = await add(github.fetchFn, "5002", "11");
        expect(gaps).toEqual([{ kind: "bad_key" }]);
        expect(await apps.list(agentId)).toHaveLength(1);
        expectNoSecrets(response);
      });

      it("stores the App during a GitHub outage", async () => {
        const github = recordedGithub({ outage: true });
        const { gaps, response } = await add(github.fetchFn, "5003", "11");
        expect(gaps).toEqual([{ kind: "could_not_check" }]);
        expect(await apps.list(agentId)).toHaveLength(1);
        expectNoSecrets(response);
      });
    });
  }

  it("does not call GitHub when the API add is refused", async () => {
    await apps.create(agentId, { appId: "5004", privateKey: PEM });
    const github = recordedGithub(PARTIAL);
    const duplicate = await postApp(github.fetchFn, {
      appId: "5004",
      privateKey: PEM,
    });
    expect(duplicate.status).toBe(409);
    const invalid = await postApp(github.fetchFn, {
      appId: "abc",
      privateKey: PEM,
    });
    expect(invalid.status).toBe(422);
    expect(github.requests).toEqual([]);
  });
});
