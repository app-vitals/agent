/**
 * admin/src/github-provisioning-service.unit.test.ts
 * Unit tests for GithubProvisioningService.completeInstalled() — the
 * additional-org path (stored installation ID, no provision-state cookie)
 * versus the first-install path (state cookie required).
 */

import { describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import { GithubProvisioningService } from "./github-provisioning-service.ts";

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const AGENT_ID = "agent-test-123";

/**
 * Table-based fixture (multi-github-apps 1.5): the stored installation id
 * lives on the agent's primary AgentGitHubApp row, and App writes go to the
 * table as well as the env mirror. `envOnly` keeps one env-fallback fixture
 * for an agent the backfill has not reached.
 */
function makeService(
  storedInstallationId?: string,
  opts: { envOnly?: boolean; slug?: string } = {},
) {
  const patchCalls: Array<Record<string, string>> = [];
  const tableCalls: Array<Record<string, string>> = [];
  const reconcileCalls: string[] = [];
  const primary =
    storedInstallationId || opts.slug
      ? {
          id: "row-1",
          agentId: AGENT_ID,
          appId: "42",
          slug: opts.slug ?? null,
          clientId: null,
          installationId: storedInstallationId ?? null,
          priority: 0,
        }
      : null;
  const service = new GithubProvisioningService({
    githubAppClient: {} as never,
    agentService: {} as never,
    agentEnvService: {
      getByAgentId: async () => ({
        env:
          opts.envOnly && storedInstallationId
            ? { GH_APP_INSTALLATION_ID: storedInstallationId }
            : {},
        secretKeys: [],
      }),
      patch: async (_id: string, env: Record<string, string>) => {
        patchCalls.push(env);
      },
    } as never,
    agentGitHubAppService: {
      getPrimary: async () => (opts.envOnly ? null : primary),
      applyLegacyEnvPatch: async (
        _id: string,
        patch: Record<string, string>,
      ) => {
        tableCalls.push(patch);
        return null;
      },
    } as never,
    agentCronJobService: {
      reconcileSystemCrons: async (id: string) => {
        reconcileCalls.push(id);
        return { created: 0, updated: 0, deleted: 0 };
      },
    } as never,
    sessionSecret: SESSION_SECRET,
    appBaseUrl: "https://example.com",
    secretEnvVars: new Set(),
  });
  return { service, patchCalls, tableCalls, reconcileCalls };
}

async function stateCookie(agentId = AGENT_ID): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    { agentId, githubOrg: "my-org", iat: now, exp: now + 300 },
    SESSION_SECRET,
    "HS256",
  );
}

describe("GithubProvisioningService.completeInstalled", () => {
  it("stored ID + no cookie + numeric installation_id → success alreadyStored, no write", async () => {
    const { service, patchCalls } = makeService("111");
    const result = await service.completeInstalled(
      undefined,
      "778899",
      AGENT_ID,
    );
    expect(result).toEqual({
      outcome: "success",
      agentId: AGENT_ID,
      alreadyStored: true,
    });
    expect(patchCalls).toHaveLength(0);
  });

  it("stored ID + no cookie + non-numeric installation_id → invalid_installation_id", async () => {
    const { service, patchCalls } = makeService("111");
    const result = await service.completeInstalled(undefined, "abc", AGENT_ID);
    expect(result.outcome).toBe("invalid_installation_id");
    expect(patchCalls).toHaveLength(0);
  });

  it("stored ID + missing installation_id → invalid_installation_id", async () => {
    const { service } = makeService("111");
    const result = await service.completeInstalled(
      undefined,
      undefined,
      AGENT_ID,
    );
    expect(result.outcome).toBe("invalid_installation_id");
  });

  it("no stored ID + no cookie → invalid_state", async () => {
    const { service, patchCalls } = makeService();
    const result = await service.completeInstalled(
      undefined,
      "778899",
      AGENT_ID,
    );
    expect(result.outcome).toBe("invalid_state");
    expect(patchCalls).toHaveLength(0);
  });

  it("no stored ID + valid cookie → stores the installation ID and reconciles crons", async () => {
    const { service, patchCalls, tableCalls, reconcileCalls } = makeService();
    const result = await service.completeInstalled(
      await stateCookie(),
      "778899",
      AGENT_ID,
    );
    expect(result).toEqual({
      outcome: "success",
      agentId: AGENT_ID,
      alreadyStored: false,
    });
    expect(patchCalls).toEqual([{ GH_APP_INSTALLATION_ID: "778899" }]);
    expect(tableCalls).toEqual([{ GH_APP_INSTALLATION_ID: "778899" }]);
    expect(reconcileCalls).toEqual([AGENT_ID]);
  });

  it("env-only agent (no table row): the stored env installation ID is still honoured", async () => {
    const { service, patchCalls, tableCalls } = makeService("111", {
      envOnly: true,
    });
    const result = await service.completeInstalled(
      undefined,
      "778899",
      AGENT_ID,
    );
    expect(result).toEqual({
      outcome: "success",
      agentId: AGENT_ID,
      alreadyStored: true,
    });
    expect(patchCalls).toHaveLength(0);
    expect(tableCalls).toHaveLength(0);
  });

  it("no stored ID + cookie for a different agent → agent_mismatch", async () => {
    const { service } = makeService();
    const result = await service.completeInstalled(
      await stateCookie("other-agent"),
      "778899",
      AGENT_ID,
    );
    expect(result.outcome).toBe("agent_mismatch");
  });
});

describe("GithubProvisioningService.completeConnect (SWI-16.1)", () => {
  it("success result exposes githubOrg from the state cookie", async () => {
    const tableWrites: unknown[] = [];
    const service = new GithubProvisioningService({
      githubAppClient: {
        exchangeManifestCode: async () => ({
          appId: "1",
          slug: "my-app",
          pem: "pem",
          clientId: "cid",
          clientSecret: "secret",
        }),
      } as never,
      agentService: {} as never,
      agentEnvService: { patch: async () => {} } as never,
      agentGitHubAppService: {
        getPrimary: async () => null,
        applyLegacyEnvPatch: async (_id: string, patch: unknown) => {
          tableWrites.push(patch);
          return null;
        },
      } as never,
      agentCronJobService: {} as never,
      sessionSecret: SESSION_SECRET,
      appBaseUrl: "https://example.com",
      secretEnvVars: new Set(),
    });
    const result = await service.completeConnect(
      await stateCookie(),
      "code",
      AGENT_ID,
    );
    expect(result).toEqual({
      outcome: "success",
      agentId: AGENT_ID,
      installUrl: "https://github.com/apps/my-app/installations/new",
      githubOrg: "my-org",
      addApp: false,
    });
    expect(tableWrites).toEqual([
      {
        GH_APP_ID: "1",
        GH_APP_PRIVATE_KEY: "pem",
        GH_APP_CLIENT_ID: "cid",
        GH_APP_CLIENT_SECRET: "secret",
        GH_APP_SLUG: "my-app",
      },
    ]);
  });
});

describe("GithubProvisioningService App writes (multi-github-apps 1.5)", () => {
  it("manual paste writes the table and mirrors env with the same fields", async () => {
    const { service, patchCalls, tableCalls } = makeService();
    const svc = service as unknown as {
      deps: { agentService: { getDetail: () => Promise<unknown> } };
    };
    svc.deps.agentService.getDetail = async () => ({ id: AGENT_ID });
    const pem =
      "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----";
    const result = await service.startAppManualConnect(AGENT_ID, {
      ghAppId: "42",
      ghAppInstallationId: "7",
      ghAppPrivateKey: pem,
    });
    expect(result.ok).toBe(true);
    const expected = {
      GH_APP_ID: "42",
      GH_APP_INSTALLATION_ID: "7",
      GH_APP_PRIVATE_KEY: pem,
    };
    expect(tableCalls).toEqual([expected]);
    expect(patchCalls).toEqual([expected]);
  });

  it("getAddOrgUrl reads the slug from the table primary", async () => {
    const { service } = makeService(undefined, { slug: "my-app" });
    expect(await service.getAddOrgUrl(AGENT_ID)).toEqual({
      ok: true,
      url: "https://github.com/apps/my-app/installations/new",
    });
  });

  it("getAddOrgUrl without a slug reports the missing slug", async () => {
    const { service } = makeService();
    const result = await service.getAddOrgUrl(AGENT_ID);
    expect(result.ok).toBe(false);
  });
});
