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
 * Table-based fixture: the stored installation id lives on the agent's
 * primary AgentGitHubApp row, and App writes go only to the table.
 */
function makeService(
  storedInstallationId?: string,
  opts: { slug?: string } = {},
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
      patch: async (_id: string, env: Record<string, string>) => {
        patchCalls.push(env);
      },
    } as never,
    agentGitHubAppService: {
      getPrimary: async () => primary,
      applyAppPatch: async (_id: string, patch: Record<string, string>) => {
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
    expect(patchCalls).toEqual([]);
    expect(tableCalls).toEqual([{ installationId: "778899" }]);
    expect(reconcileCalls).toEqual([AGENT_ID]);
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
        applyAppPatch: async (_id: string, patch: unknown) => {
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
        appId: "1",
        privateKey: "pem",
        clientId: "cid",
        clientSecret: "secret",
        slug: "my-app",
      },
    ]);
  });
});

describe("GithubProvisioningService App writes", () => {
  it("manual paste writes only the table, never env", async () => {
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
      appId: "42",
      installationId: "7",
      privateKey: pem,
    };
    expect(tableCalls).toEqual([expected]);
    expect(patchCalls).toEqual([]);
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

describe("GithubProvisioningService.startAppAutoConnect workflows setting", () => {
  type Resolver = (scope: {
    accountId: string | null;
    specialty: string;
  }) => Promise<{ githubAppWorkflows?: boolean; githubAppActions?: boolean }>;

  function make(opts: {
    resolver?: Resolver;
    detached?: boolean;
    noResolver?: boolean;
  }) {
    const service = new GithubProvisioningService({
      githubAppClient: {} as never,
      agentService: {
        getDetail: async () => ({
          id: AGENT_ID,
          name: "Agent",
          accountId: "acct-1",
          specialty: "specialist",
          templateDetached: opts.detached === true,
        }),
      } as never,
      agentEnvService: {} as never,
      agentGitHubAppService: {} as never,
      agentCronJobService: {} as never,
      sessionSecret: SESSION_SECRET,
      appBaseUrl: "https://example.com",
      secretEnvVars: new Set(),
      ...(opts.noResolver || !opts.resolver
        ? {}
        : { resolveProvisioningSettings: opts.resolver }),
    });
    return service;
  }
  const urls = { redirectUri: "https://x/cb", setupUrl: "https://x/s" };

  async function permissions(service: GithubProvisioningService) {
    const res = await service.startAppAutoConnect(AGENT_ID, "my-org", urls);
    if (!res.ok) throw new Error("expected ok");
    return res.manifest.default_permissions;
  }

  it("omits workflows by default (no resolver, or setting unset)", async () => {
    expect(await permissions(make({ noResolver: true }))).not.toHaveProperty(
      "workflows",
    );
    expect(
      await permissions(make({ resolver: async () => ({}) })),
    ).not.toHaveProperty("workflows");
  });

  it("requests workflows write when the resolved setting is true, for the agent's scope", async () => {
    const scopes: unknown[] = [];
    const p = await permissions(
      make({
        resolver: async (scope) => {
          scopes.push(scope);
          return { githubAppWorkflows: true };
        },
      }),
    );
    expect(p).toMatchObject({ workflows: "write" });
    expect(scopes).toEqual([{ accountId: "acct-1", specialty: "specialist" }]);
  });

  it("requests actions write only when githubAppActions is true", async () => {
    expect(
      await permissions(
        make({ resolver: async () => ({ githubAppActions: true }) }),
      ),
    ).toMatchObject({ actions: "write" });
    expect(
      await permissions(make({ resolver: async () => ({}) })),
    ).toMatchObject({ actions: "read" });
    expect(await permissions(make({ noResolver: true }))).toMatchObject({
      actions: "read",
    });
  });

  it("keeps actions read for a detached agent and on resolver failure", async () => {
    const orig = console.error;
    console.error = () => {};
    try {
      expect(
        await permissions(
          make({
            detached: true,
            resolver: async () => ({ githubAppActions: true }),
          }),
        ),
      ).toMatchObject({ actions: "read" });
      expect(
        await permissions(
          make({
            resolver: async () => {
              throw new Error("x");
            },
          }),
        ),
      ).toMatchObject({ actions: "read" });
    } finally {
      console.error = orig;
    }
  });

  it("omits workflows for a detached agent without calling the resolver", async () => {
    let called = false;
    const p = await permissions(
      make({
        detached: true,
        resolver: async () => {
          called = true;
          return { githubAppWorkflows: true };
        },
      }),
    );
    expect(p).not.toHaveProperty("workflows");
    expect(called).toBe(false);
  });

  it("falls back to omitted on a resolver error and logs without values", async () => {
    const logged: unknown[][] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => {
      logged.push(a);
    };
    try {
      const p = await permissions(
        make({
          resolver: async () => {
            throw new Error("secret-detail-xyz");
          },
        }),
      );
      expect(p).not.toHaveProperty("workflows");
    } finally {
      console.error = orig;
    }
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).not.toContain("secret-detail-xyz");
  });
});

describe("GithubProvisioningService.startPatConnect", () => {
  function patService(withRecord: boolean) {
    const patchCalls: Array<Record<string, string>> = [];
    const recordCalls: Array<Record<string, string>> = [];
    const service = new GithubProvisioningService({
      githubAppClient: {} as never,
      agentService: { getDetail: async () => ({ id: AGENT_ID }) } as never,
      agentEnvService: {
        patch: async (_id: string, env: Record<string, string>) => {
          patchCalls.push(env);
        },
      } as never,
      ...(withRecord
        ? {
            agentRuntimeCredentialService: {
              set: async (_id: string, values: Record<string, string>) => {
                recordCalls.push(values);
                return [];
              },
              delete: async () => 0,
            },
          }
        : {}),
      agentGitHubAppService: {} as never,
      agentCronJobService: {} as never,
      sessionSecret: SESSION_SECRET,
      appBaseUrl: "https://example.com",
      secretEnvVars: new Set(),
    });
    return { service, patchCalls, recordCalls };
  }

  it("writes the PAT to the bundle and mirrors it into the record", async () => {
    const { service, patchCalls, recordCalls } = patService(true);
    expect((await service.startPatConnect(AGENT_ID, "pat-fake-1")).ok).toBe(
      true,
    );
    expect(patchCalls).toEqual([{ GH_TOKEN: "pat-fake-1" }]);
    // A record copy written earlier must not shadow the new bundle value.
    expect(recordCalls).toEqual([{ GH_TOKEN: "pat-fake-1" }]);
  });

  it("writes the bundle only without a record service", async () => {
    const { service, patchCalls } = patService(false);
    expect((await service.startPatConnect(AGENT_ID, "pat-fake-1")).ok).toBe(
      true,
    );
    expect(patchCalls).toEqual([{ GH_TOKEN: "pat-fake-1" }]);
  });
});
