/**
 * Integration: deployment-wide (accountId null) settings against real Postgres.
 * With more than one account the Slack config token, the enterprise GitHub
 * Apps and agent templates cannot be created or updated without an account;
 * existing deployment-wide rows stay readable and removable. With one account
 * or none nothing changes.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentTemplateService } from "./agent-templates.ts";
import { createAgentTemplatesApp } from "./agent-templates-api.ts";
import { parseAdminApiKeys } from "./api-auth.ts";
import { DeploymentWideSettingBlockedError } from "./deployment-wide-settings.ts";
import { createGithubLookupService } from "./github-enterprise-api.ts";
import { GitHubEnterpriseAppService } from "./github-enterprise-apps.ts";
import { GitHubRepoCacheService } from "./github-repo-cache.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import {
  hasStoredSlackConfigToken,
  SlackConfigTokenService,
} from "./slack-config-token.ts";
import { SpecialtyTypes } from "./specialty-types.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "ab".repeat(32);
const PEM =
  "-----BEGIN RSA PRIVATE KEY-----\nMADEUPPEMBODY0123456789\n-----END RSA PRIVATE KEY-----";
const NOW = new Date("2026-11-20T12:00:00Z");

describeOrSkip("deployment-wide settings (integration)", () => {
  let prisma: PrismaClient;
  const crypto = makeStrictTokenCrypto(KEY);
  if (!crypto) throw new Error("test crypto");

  const addAccount = async (name: string) =>
    (await prisma.account.create({ data: { name } })).id;

  const slack = () => new SlackConfigTokenService(prisma, crypto);
  const apps = () => new GitHubEnterpriseAppService(prisma, crypto);
  const templates = () =>
    new AgentTemplateService(
      prisma,
      crypto,
      new SpecialtyTypes({ defaultTypeName: "specialist" }),
    );
  const lookupApp = (accountId?: string | null) => ({
    accountId,
    role: "lookup" as const,
    appId: "555",
    slug: "example-lookup",
    privateKey: PEM,
  });
  const envItem = {
    kind: "env" as const,
    key: "EXAMPLE_VAR",
    payload: { value: "made-up" },
  };
  const admin = { kind: "admin" as const };

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.slackConfigToken.deleteMany();
    await prisma.gitHubEnterpriseApp.deleteMany();
    await prisma.gitHubCachedRepo.deleteMany();
    await prisma.gitHubRepoSnapshot.deleteMany();
    await prisma.agentTemplateItem.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.accountInvite.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.account.deleteMany();
  });

  afterEach(async () => {
    await prisma.gitHubCachedRepo.deleteMany();
    await prisma.gitHubRepoSnapshot.deleteMany();
    await prisma.slackConfigToken.deleteMany();
    await prisma.gitHubEnterpriseApp.deleteMany();
    await prisma.agentTemplate.deleteMany();
    await prisma.account.deleteMany();
    await prisma.$disconnect();
  });

  describe("Slack config token", () => {
    it("saves a deployment-wide token with no account or one account", async () => {
      await slack().save(null, { refreshToken: "made-up-refresh-1" });
      await addAccount("A");
      await slack().save(null, { refreshToken: "made-up-refresh-2" });
      expect(await slack().get(null)).not.toBeNull();
    });

    it("rejects creating and updating a deployment-wide token with several accounts", async () => {
      const a = await addAccount("A");
      await addAccount("B");
      await expect(
        slack().save(null, { refreshToken: "made-up-refresh" }),
      ).rejects.toBeInstanceOf(DeploymentWideSettingBlockedError);
      expect(await slack().get(null)).toBeNull();
      // An account's own token is still fine.
      await slack().save(a, { refreshToken: "made-up-refresh" });
      expect(await slack().get(a)).not.toBeNull();
    });

    it("keeps an existing deployment-wide token readable and removable, not updatable", async () => {
      const a = await addAccount("A");
      await slack().save(null, { refreshToken: "made-up-refresh" });
      await addAccount("B");
      expect(await slack().get(null)).not.toBeNull();
      // The shared row still backs an account with no token of its own.
      expect((await slack().resolveForAccount(a))?.accountId).toBeNull();
      await expect(
        slack().save(null, { refreshToken: "made-up-refresh-new" }),
      ).rejects.toBeInstanceOf(DeploymentWideSettingBlockedError);
      await slack().clear(null);
      expect(await slack().get(null)).toBeNull();
    });

    it("gives an account without its own token none once no deployment-wide row exists", async () => {
      const a = await addAccount("A");
      await addAccount("B");
      expect(await slack().resolveForAccount(a)).toBeNull();
      expect(await hasStoredSlackConfigToken(slack(), a)).toBe(false);
      // An agent with no account only sees the deployment-wide row.
      expect(await hasStoredSlackConfigToken(slack(), null)).toBe(false);
    });
  });

  describe("GitHub Apps", () => {
    it("saves a deployment-wide App with no account or one account", async () => {
      await apps().save(lookupApp());
      await addAccount("A");
      await apps().save(lookupApp(null));
      expect((await apps().get("lookup"))?.accountId).toBeNull();
    });

    it("rejects creating and updating a deployment-wide App with several accounts", async () => {
      const a = await addAccount("A");
      await addAccount("B");
      await expect(apps().save(lookupApp())).rejects.toBeInstanceOf(
        DeploymentWideSettingBlockedError,
      );
      await expect(apps().save(lookupApp(null))).rejects.toBeInstanceOf(
        DeploymentWideSettingBlockedError,
      );
      expect(await apps().list()).toEqual([]);
      await apps().save(lookupApp(a));
      expect((await apps().get("lookup", a))?.accountId).toBe(a);
    });

    it("keeps an existing deployment-wide App readable and removable, not updatable", async () => {
      const a = await addAccount("A");
      await apps().save(lookupApp());
      await addAccount("B");
      expect((await apps().get("lookup", a))?.accountId).toBeNull();
      expect(await apps().list()).toHaveLength(1);
      await expect(apps().save(lookupApp())).rejects.toBeInstanceOf(
        DeploymentWideSettingBlockedError,
      );
      await apps().delete("lookup");
      expect(await apps().get("lookup", a)).toBeNull();
    });

    describe("repo listings and caches", () => {
      let cache: GitHubRepoCacheService;
      const listing = () =>
        createGithubLookupService({
          appService: apps(),
          cache,
          now: () => NOW,
        });

      async function seedSnapshot(accountId: string, appRef: string) {
        const key = {
          accountId,
          appKind: "lookup" as const,
          appRef,
          org: "example-org",
        };
        const snap = await cache.upsertSnapshot(key, {
          crawlPage: 1,
          crawlStartedAt: NOW,
          totalCount: 1,
        });
        await cache.upsertRepos(snap.id, [
          { githubId: 1, fullName: "example-org/repo-one" },
        ]);
        await cache.upsertSnapshot(key, { completedAt: NOW });
      }

      beforeEach(() => {
        cache = new GitHubRepoCacheService(prisma, { now: () => NOW });
      });

      it("lists nothing for an account or an agent with no account when no deployment-wide App exists", async () => {
        const a = await addAccount("A");
        await addAccount("B");
        // A snapshot left behind by a removed deployment-wide App.
        await seedSnapshot("deployment", "555");
        expect(await listing().listRepositories(a)).toEqual({
          configured: false,
          repos: [],
        });
        expect(await listing().listRepositories(null)).toEqual({
          configured: false,
          repos: [],
        });
      });

      it("serves the deployment-wide listing as the fallback while the row exists", async () => {
        const a = await addAccount("A");
        await apps().save(lookupApp());
        await addAccount("B");
        await seedSnapshot("deployment", "555");
        const r = await listing().listRepositories(a);
        expect(r.configured).toBe(true);
        expect(r.repos).toEqual([
          { fullName: "example-org/repo-one", archived: false },
        ]);
        expect((await listing().listRepositories(null)).configured).toBe(true);
      });

      it("does not mix the deployment-wide cache into an account with its own App", async () => {
        const a = await addAccount("A");
        await addAccount("B");
        await apps().save(lookupApp(a));
        await seedSnapshot("deployment", "555");
        const r = await listing().listRepositories(a);
        expect(r.configured).toBe(true);
        expect(r.repos).toEqual([]);
      });
    });
  });

  describe("agent templates", () => {
    it("saves a deployment-wide template with no account or one account", async () => {
      expect((await templates().replace(admin, {}, [envItem])).created).toBe(
        true,
      );
      await addAccount("A");
      const again = await templates().replace(admin, {}, [envItem]);
      expect(again.created).toBe(false);
      expect(again.template.accountId).toBeNull();
    });

    it("rejects creating and updating a deployment-wide template with several accounts", async () => {
      const a = await addAccount("A");
      await addAccount("B");
      await expect(
        templates().replace(admin, {}, [envItem]),
      ).rejects.toBeInstanceOf(DeploymentWideSettingBlockedError);
      await expect(
        templates().replace(admin, { accountId: null, specialty: null }, []),
      ).rejects.toBeInstanceOf(DeploymentWideSettingBlockedError);
      expect(await prisma.agentTemplate.count()).toBe(0);
      const own = await templates().replace(admin, { accountId: a }, [envItem]);
      expect(own.template.accountId).toBe(a);
    });

    it("keeps an existing deployment-wide template readable and removable, not updatable", async () => {
      const { template } = await templates().replace(admin, {}, [envItem]);
      await addAccount("A");
      await addAccount("B");
      expect(await templates().list(admin, {})).toHaveLength(1);
      await expect(
        templates().replace(admin, {}, [envItem]),
      ).rejects.toBeInstanceOf(DeploymentWideSettingBlockedError);
      await expect(
        templates().putItem(admin, template.id, {
          kind: "env",
          key: "OTHER_VAR",
          payload: { value: "x" },
        }),
      ).rejects.toBeInstanceOf(DeploymentWideSettingBlockedError);
      await templates().deleteItem(admin, template.id, "env", "EXAMPLE_VAR");
      await templates().delete(admin, template.id);
      expect(await prisma.agentTemplate.count()).toBe(0);
    });

    it("answers PUT /templates for a deployment-wide scope with 422 once there are several accounts", async () => {
      const app = createAgentTemplatesApp({
        templateService: templates(),
        callerScopeResolver: async () => ({ kind: "all" }),
        sessionSecret: "test-session-secret-32-chars-long!!",
        adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
        agentTokenService: { validate: async () => null },
      });
      const put = (body: unknown) =>
        app.request("/templates", {
          method: "PUT",
          headers: {
            Authorization: "Bearer tok-admin",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
      const a = await addAccount("A");
      expect((await put({ items: [] })).status).toBe(201);
      await addAccount("B");
      expect((await put({ items: [] })).status).toBe(422);
      expect((await put({ accountId: a, items: [] })).status).toBe(201);
    });
  });
});
