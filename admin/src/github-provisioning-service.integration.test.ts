/**
 * admin/src/github-provisioning-service.integration.test.ts
 * GithubProvisioningService against a real PostgreSQL DB with the real
 * AgentGitHubAppService and AgentEnvService (multi-github-apps 1.5): App
 * writes land in the table and the env mirror, reads prefer the table, and
 * single-app behavior (overwrite, installation id kept) is unchanged.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentGitHubAppService } from "./agent-github-apps.ts";
import { GithubProvisioningService } from "./github-provisioning-service.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const TEST_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const PEM =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIfakeKeyProv\n-----END RSA PRIVATE KEY-----";
const SECRETS = new Set(["GH_APP_PRIVATE_KEY", "GH_APP_CLIENT_SECRET"]);

describeOrSkip("GithubProvisioningService (integration)", () => {
  let prisma: PrismaClient;
  let apps: AgentGitHubAppService;
  let envs: AgentEnvService;
  let service: GithubProvisioningService;
  let agentId: string;
  let exchange: { appId: string; slug: string };

  const stateCookie = () => {
    const now = Math.floor(Date.now() / 1000);
    return sign(
      { agentId, githubOrg: "my-org", iat: now, exp: now + 300 },
      SESSION_SECRET,
      "HS256",
    );
  };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentGitHubApp.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    const crypto = makeTokenCrypto(TEST_KEY);
    apps = new AgentGitHubAppService(prisma, crypto);
    envs = new AgentEnvService(prisma, crypto);
    exchange = { appId: "5001", slug: "example-prov-app" };
    service = new GithubProvisioningService({
      githubAppClient: {
        exchangeManifestCode: async () => ({
          ...exchange,
          pem: PEM,
          clientId: "Iv1.provclient",
          clientSecret: "prov-secret",
        }),
      } as never,
      agentService: { getDetail: async (id: string) => ({ id }) } as never,
      agentEnvService: envs,
      agentGitHubAppService: apps,
      agentCronJobService: {
        reconcileSystemCrons: async () => ({
          created: 0,
          updated: 0,
          deleted: 0,
        }),
      } as never,
      sessionSecret: SESSION_SECRET,
      appBaseUrl: "https://example.com",
      secretEnvVars: SECRETS,
    });
    agentId = (await prisma.agent.create({ data: { name: "Prov Agent" } })).id;
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("manifest flow then install: table row complete, env mirrored, installation id kept on a second install", async () => {
    const connect = await service.completeConnect(
      await stateCookie(),
      "code",
      agentId,
    );
    expect(connect.outcome).toBe("success");

    let row = await apps.getPrimary(agentId);
    expect(row).toMatchObject({
      appId: "5001",
      slug: "example-prov-app",
      clientId: "Iv1.provclient",
      installationId: null,
      hasPrivateKey: true,
      hasClientSecret: true,
    });
    const creds = await apps.listCredentials(agentId);
    expect(creds[0]?.privateKey).toBe(PEM);

    const installed = await service.completeInstalled(
      await stateCookie(),
      "90001",
      agentId,
    );
    expect(installed).toMatchObject({
      outcome: "success",
      alreadyStored: false,
    });
    row = await apps.getPrimary(agentId);
    expect(row?.installationId).toBe("90001");

    // Additional-org install: no cookie, stored id wins, nothing rewritten.
    const again = await service.completeInstalled(undefined, "90002", agentId);
    expect(again).toMatchObject({ outcome: "success", alreadyStored: true });
    expect((await apps.getPrimary(agentId))?.installationId).toBe("90001");

    // Env mirror (runtime still reads env until 1.3/1.11).
    const env = (await envs.getByAgentId(agentId))?.env ?? {};
    expect(env).toMatchObject({
      GH_APP_ID: "5001",
      GH_APP_SLUG: "example-prov-app",
      GH_APP_CLIENT_ID: "Iv1.provclient",
      GH_APP_INSTALLATION_ID: "90001",
    });
    expect(await prisma.agentGitHubApp.count({ where: { agentId } })).toBe(1);
  });

  it("manual paste writes table and env; re-pasting a new app replaces the single app", async () => {
    const first = await service.startAppManualConnect(agentId, {
      ghAppId: "6001",
      ghAppInstallationId: "70001",
      ghAppPrivateKey: PEM,
    });
    expect(first.ok).toBe(true);
    expect(await apps.getPrimary(agentId)).toMatchObject({
      appId: "6001",
      installationId: "70001",
      slug: null,
    });

    await service.startAppManualConnect(agentId, {
      ghAppId: "6002",
      ghAppInstallationId: "70002",
      ghAppPrivateKey: PEM,
    });
    const rows = await apps.list(agentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ appId: "6002", installationId: "70002" });
    expect((await envs.getByAgentId(agentId))?.env.GH_APP_ID).toBe("6002");
  });

  it("getAddOrgUrl reads the slug from the table, and falls back to env for an unbackfilled agent", async () => {
    await apps.create(agentId, {
      appId: "6003",
      slug: "table-slug",
      privateKey: PEM,
    });
    expect(await service.getAddOrgUrl(agentId)).toEqual({
      ok: true,
      url: "https://github.com/apps/table-slug/installations/new",
    });

    const other = (await prisma.agent.create({ data: { name: "Env Only" } }))
      .id;
    await envs.patch(other, { GH_APP_ID: "1", GH_APP_SLUG: "env-slug" });
    expect(await service.getAddOrgUrl(other)).toEqual({
      ok: true,
      url: "https://github.com/apps/env-slug/installations/new",
    });
  });

  it("env-only agent: a stored env installation id is honoured (no table row to read)", async () => {
    await envs.patch(agentId, { GH_APP_ID: "1", GH_APP_INSTALLATION_ID: "55" });
    const result = await service.completeInstalled(undefined, "99", agentId);
    expect(result).toMatchObject({ outcome: "success", alreadyStored: true });
    expect((await envs.getByAgentId(agentId))?.env.GH_APP_INSTALLATION_ID).toBe(
      "55",
    );
  });

  it("manifest add flow appends a second table row last and writes no env vars", async () => {
    await apps.create(agentId, { appId: "4001", privateKey: PEM });
    const now = Math.floor(Date.now() / 1000);
    const addState = await sign(
      { agentId, githubOrg: "my-org", addApp: true, iat: now, exp: now + 300 },
      SESSION_SECRET,
      "HS256",
    );
    const res = await service.completeConnect(addState, "code", agentId);
    expect(res).toMatchObject({ outcome: "success", addApp: true });
    const list = await apps.list(agentId);
    expect(list.map((a) => a.appId)).toEqual(["4001", "5001"]);
    expect(list[1]?.priority).toBe(1);
    expect((await envs.getByAgentId(agentId))?.env ?? {}).not.toHaveProperty(
      "GH_APP_ID",
    );
  });
});
