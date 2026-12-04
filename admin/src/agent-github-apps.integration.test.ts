/**
 * admin/src/agent-github-apps.integration.test.ts
 * AgentGitHubAppService and the GH_APP_* env backfill against a real
 * PostgreSQL DB, with real AES-256-GCM crypto.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import {
  AgentGitHubAppService,
  backfillAgentGitHubAppsFromEnv,
} from "./agent-github-apps.ts";
import {
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeTokenCrypto, type TokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

const TEST_KEY =
  "0000000000000000000000000000000000000000000000000000000000000001";

const PEM_A =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIfakeKeyA\n-----END RSA PRIVATE KEY-----";
const PEM_B =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIfakeKeyB\n-----END RSA PRIVATE KEY-----";

const silentLogger = { log: () => {}, warn: () => {} };

// Fixtures mirror the distinct GH_APP_* sets the provisioning paths write.
const FULL_SET = {
  // manifest flow, then installed on one org
  GH_APP_ID: "2001",
  GH_APP_SLUG: "example-agent-app",
  GH_APP_CLIENT_ID: "Iv1.0123abcd",
  GH_APP_CLIENT_SECRET: "example-client-secret",
  GH_APP_PRIVATE_KEY: PEM_A,
  GH_APP_INSTALLATION_ID: "90001",
};
const NO_INSTALLATION_SET = {
  // manifest flow, installations discovered at runtime (no pin)
  GH_APP_ID: "2002",
  GH_APP_SLUG: "example-agent-app-two",
  GH_APP_CLIENT_ID: "Iv1.4567efgh",
  GH_APP_CLIENT_SECRET: "another-client-secret",
  GH_APP_PRIVATE_KEY: PEM_B,
};
const MANUAL_PASTE_SET = {
  // manual paste: no slug, client id or client secret
  GH_APP_ID: "2003",
  GH_APP_INSTALLATION_ID: "90003",
  GH_APP_PRIVATE_KEY: PEM_A,
};
const ID_ONLY_SET = { GH_APP_ID: "2004" };
const ID_SLUG_NO_KEY_SET = {
  GH_APP_ID: "2005",
  GH_APP_SLUG: "example-half-app",
};

describeOrSkip("AgentGitHubAppService (integration)", () => {
  let prisma: PrismaClient;
  let crypto: TokenCrypto;
  let service: AgentGitHubAppService;
  let envService: AgentEnvService;

  async function createAgent(name = "Test Agent"): Promise<string> {
    return (await prisma.agent.create({ data: { name } })).id;
  }

  async function seedEnv(
    agentId: string,
    env: Record<string, string>,
  ): Promise<void> {
    await envService.patch(
      agentId,
      env,
      new Set(["GH_APP_PRIVATE_KEY", "GH_APP_CLIENT_SECRET"]),
    );
  }

  async function envSnapshot(agentId: string) {
    return prisma.agentEnv.findMany({
      where: { agentId },
      orderBy: { key: "asc" },
      select: {
        key: true,
        value: true,
        enabled: true,
        secret: true,
        updatedAt: true,
      },
    });
  }

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    // Child tables cascade with Agent; deleted explicitly for clarity.
    await prisma.agentGitHubApp.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    crypto = makeTokenCrypto(TEST_KEY);
    service = new AgentGitHubAppService(prisma, crypto);
    envService = new AgentEnvService(prisma, crypto);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // ── CRUD ──────────────────────────────────────────────────────────────────

  describe("CRUD", () => {
    it("create() returns a view with key flags and no key material", async () => {
      const agentId = await createAgent();
      const view = await service.create(agentId, {
        appId: "3001",
        slug: "example-app",
        clientId: "Iv1.abc",
        privateKey: PEM_A,
        clientSecret: "secret-1",
        installationId: "123",
      });
      expect(view).toMatchObject({
        agentId,
        appId: "3001",
        slug: "example-app",
        clientId: "Iv1.abc",
        installationId: "123",
        priority: 0,
        hasPrivateKey: true,
        hasClientSecret: true,
      });
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain("MIIfakeKeyA");
      expect(serialized).not.toContain("secret-1");
      expect(view).not.toHaveProperty("privateKeyEncrypted");
      expect(view).not.toHaveProperty("clientSecretEncrypted");
    });

    it("create() defaults priority to one past the current highest", async () => {
      const agentId = await createAgent();
      const a = await service.create(agentId, {
        appId: "3001",
        privateKey: PEM_A,
      });
      const b = await service.create(agentId, {
        appId: "3002",
        privateKey: PEM_B,
      });
      const c = await service.create(agentId, {
        appId: "3003",
        privateKey: PEM_B,
        priority: 10,
      });
      const d = await service.create(agentId, {
        appId: "3004",
        privateKey: PEM_B,
      });
      expect([a.priority, b.priority, c.priority, d.priority]).toEqual([
        0, 1, 10, 11,
      ]);
    });

    it("create() validates input and the agent", async () => {
      const agentId = await createAgent();
      await expect(
        service.create(agentId, { appId: "abc", privateKey: PEM_A }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
      await expect(
        service.create(agentId, { appId: "3001", privateKey: " " }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
      await expect(
        service.create(agentId, {
          appId: "3001",
          privateKey: PEM_A,
          installationId: "x1",
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
      await expect(
        service.create(agentId, {
          appId: "3001",
          privateKey: PEM_A,
          priority: -1,
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
      await expect(
        service.create("missing-agent", { appId: "3001", privateKey: PEM_A }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
      expect(await prisma.agentGitHubApp.count()).toBe(0);
    });

    it("create() rejects a duplicate agentId+appId with ConflictError", async () => {
      const agentId = await createAgent();
      await service.create(agentId, { appId: "3001", privateKey: PEM_A });
      await expect(
        service.create(agentId, { appId: "3001", privateKey: PEM_B }),
      ).rejects.toBeInstanceOf(ConflictError);
      expect(await prisma.agentGitHubApp.count({ where: { agentId } })).toBe(1);
    });

    it("the same appId is allowed on two different agents", async () => {
      const one = await createAgent("one");
      const two = await createAgent("two");
      await service.create(one, { appId: "3001", privateKey: PEM_A });
      await service.create(two, { appId: "3001", privateKey: PEM_A });
      expect(await prisma.agentGitHubApp.count()).toBe(2);
    });

    it("list() returns the agent's apps in priority order only", async () => {
      const agentId = await createAgent();
      const other = await createAgent("other");
      await service.create(agentId, {
        appId: "3002",
        privateKey: PEM_A,
        priority: 5,
      });
      await service.create(agentId, {
        appId: "3001",
        privateKey: PEM_A,
        priority: 1,
      });
      await service.create(other, { appId: "3009", privateKey: PEM_A });
      const list = await service.list(agentId);
      expect(list.map((a) => a.appId)).toEqual(["3001", "3002"]);
    });

    it("get() is scoped to the agent", async () => {
      const agentId = await createAgent();
      const other = await createAgent("other");
      const created = await service.create(agentId, {
        appId: "3001",
        privateKey: PEM_A,
      });
      expect((await service.get(agentId, created.id))?.appId).toBe("3001");
      expect(await service.get(other, created.id)).toBeNull();
      expect(await service.get(agentId, "nope")).toBeNull();
    });

    it("update() patches fields, rotates and clears secrets", async () => {
      const agentId = await createAgent();
      const created = await service.create(agentId, {
        appId: "3001",
        slug: "example-app",
        privateKey: PEM_A,
        clientSecret: "secret-1",
        installationId: "123",
      });
      const updated = await service.update(agentId, created.id, {
        slug: null,
        installationId: "456",
        priority: 3,
        privateKey: PEM_B,
        clientSecret: null,
      });
      expect(updated).toMatchObject({
        appId: "3001",
        slug: null,
        installationId: "456",
        priority: 3,
        hasPrivateKey: true,
        hasClientSecret: false,
      });
      const [creds] = await service.listCredentials(agentId);
      expect(creds?.privateKey).toBe(PEM_B);
      expect(creds?.clientSecret).toBeNull();
    });

    it("update() leaves omitted fields unchanged", async () => {
      const agentId = await createAgent();
      const created = await service.create(agentId, {
        appId: "3001",
        slug: "example-app",
        clientId: "Iv1.abc",
        privateKey: PEM_A,
        clientSecret: "secret-1",
      });
      await service.update(agentId, created.id, { priority: 7 });
      const [creds] = await service.listCredentials(agentId);
      expect(creds).toMatchObject({
        slug: "example-app",
        clientId: "Iv1.abc",
        privateKey: PEM_A,
        clientSecret: "secret-1",
        priority: 7,
      });
    });

    it("update() 404s for another agent's app and validates input", async () => {
      const agentId = await createAgent();
      const other = await createAgent("other");
      const created = await service.create(agentId, {
        appId: "3001",
        privateKey: PEM_A,
      });
      await expect(
        service.update(other, created.id, { priority: 1 }),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        service.update(agentId, created.id, { privateKey: "" }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
      await expect(
        service.update(agentId, created.id, { slug: "bad slug" }),
      ).rejects.toBeInstanceOf(UnprocessableEntityError);
    });

    it("delete() removes only the agent's own app", async () => {
      const agentId = await createAgent();
      const other = await createAgent("other");
      const created = await service.create(agentId, {
        appId: "3001",
        privateKey: PEM_A,
      });
      expect(await service.delete(other, created.id)).toBe(false);
      expect(await service.delete(agentId, created.id)).toBe(true);
      expect(await service.delete(agentId, created.id)).toBe(false);
      expect(await service.list(agentId)).toEqual([]);
    });

    it("rows cascade-delete with their agent", async () => {
      const agentId = await createAgent();
      await service.create(agentId, { appId: "3001", privateKey: PEM_A });
      await prisma.agent.delete({ where: { id: agentId } });
      expect(await prisma.agentGitHubApp.count()).toBe(0);
    });
  });

  // ── Encryption ────────────────────────────────────────────────────────────

  describe("encryption", () => {
    it("stores ciphertext and listCredentials() round-trips the plain values", async () => {
      const agentId = await createAgent();
      await service.create(agentId, {
        appId: "3001",
        privateKey: PEM_A,
        clientSecret: "secret-1",
      });
      const raw = await prisma.agentGitHubApp.findFirstOrThrow({
        where: { agentId },
      });
      expect(raw.privateKeyEncrypted).not.toBe(PEM_A);
      expect(raw.privateKeyEncrypted).not.toContain("MIIfakeKeyA");
      expect(raw.privateKeyEncrypted).toContain(":"); // iv:ciphertext:authTag
      expect(raw.clientSecretEncrypted).not.toBe("secret-1");
      expect(raw.clientSecretEncrypted).toContain(":");

      const [creds] = await service.listCredentials(agentId);
      expect(creds?.privateKey).toBe(PEM_A);
      expect(creds?.clientSecret).toBe("secret-1");
    });
  });

  // ── Backfill ──────────────────────────────────────────────────────────────

  describe("backfillAgentGitHubAppsFromEnv", () => {
    it("creates one row per agent from each distinct GH_APP_* pattern", async () => {
      const full = await createAgent("full");
      const noInstall = await createAgent("no-install");
      const manual = await createAgent("manual");
      const noApp = await createAgent("no-app");
      await seedEnv(full, { ...FULL_SET, OTHER_VAR: "x" });
      await seedEnv(noInstall, NO_INSTALLATION_SET);
      await seedEnv(manual, MANUAL_PASTE_SET);
      await seedEnv(noApp, { OTHER_VAR: "y" });

      const result = await backfillAgentGitHubAppsFromEnv({
        prisma,
        crypto,
        logger: silentLogger,
      });

      expect(result.created.map((c) => [c.agentId, c.appId]).sort()).toEqual(
        [
          [full, "2001"],
          [noInstall, "2002"],
          [manual, "2003"],
        ].sort(),
      );
      expect(result.alreadyPresent).toEqual([]);
      expect(result.skipped).toEqual([]);

      const fullCreds = await service.listCredentials(full);
      expect(fullCreds).toEqual([
        {
          id: expect.any(String),
          appId: "2001",
          slug: "example-agent-app",
          clientId: "Iv1.0123abcd",
          installationId: "90001",
          priority: 0,
          privateKey: PEM_A,
          clientSecret: "example-client-secret",
        },
      ]);
      const [noInstallView] = await service.list(noInstall);
      expect(noInstallView).toMatchObject({
        appId: "2002",
        installationId: null,
        hasClientSecret: true,
      });
      const [manualView] = await service.list(manual);
      expect(manualView).toMatchObject({
        appId: "2003",
        slug: null,
        clientId: null,
        installationId: "90003",
        hasPrivateKey: true,
        hasClientSecret: false,
      });
      expect(await service.list(noApp)).toEqual([]);
    });

    it("copies the env ciphertext verbatim (no re-encryption)", async () => {
      const agentId = await createAgent();
      await seedEnv(agentId, FULL_SET);
      await backfillAgentGitHubAppsFromEnv({
        prisma,
        crypto,
        logger: silentLogger,
      });
      const keyRow = await prisma.agentEnv.findFirstOrThrow({
        where: { agentId, key: "GH_APP_PRIVATE_KEY" },
      });
      const secretRow = await prisma.agentEnv.findFirstOrThrow({
        where: { agentId, key: "GH_APP_CLIENT_SECRET" },
      });
      const app = await prisma.agentGitHubApp.findFirstOrThrow({
        where: { agentId },
      });
      expect(app.privateKeyEncrypted).toBe(keyRow.value);
      expect(app.clientSecretEncrypted).toBe(secretRow.value);
    });

    it("skips and reports partial sets without a private key", async () => {
      const idOnly = await createAgent("id-only");
      const idSlug = await createAgent("id-slug");
      const badId = await createAgent("bad-id");
      await seedEnv(idOnly, ID_ONLY_SET);
      await seedEnv(idSlug, ID_SLUG_NO_KEY_SET);
      await seedEnv(badId, { GH_APP_ID: "abc", GH_APP_PRIVATE_KEY: PEM_A });

      const warned: string[] = [];
      const result = await backfillAgentGitHubAppsFromEnv({
        prisma,
        crypto,
        logger: { log: () => {}, warn: (m: string) => warned.push(m) },
      });

      expect(result.created).toEqual([]);
      expect(
        [...result.skipped].sort((a, b) => a.agentId.localeCompare(b.agentId)),
      ).toEqual(
        [
          {
            agentId: idOnly,
            appId: "2004",
            reason: "GH_APP_PRIVATE_KEY missing",
          },
          {
            agentId: idSlug,
            appId: "2005",
            reason: "GH_APP_PRIVATE_KEY missing",
          },
          {
            agentId: badId,
            appId: null,
            reason: "GH_APP_ID is not a positive integer",
          },
        ].sort((a, b) => a.agentId.localeCompare(b.agentId)),
      );
      expect(await prisma.agentGitHubApp.count()).toBe(0);
      for (const id of [idOnly, idSlug, badId]) {
        expect(warned.some((m) => m.includes(id))).toBe(true);
      }
      // Logs never carry key material.
      expect(warned.join("\n")).not.toContain("MIIfake");
    });

    it("ignores disabled (tombstoned) GH_APP_ID rows", async () => {
      const agentId = await createAgent();
      await seedEnv(agentId, FULL_SET);
      await prisma.agentEnv.updateMany({
        where: { agentId, key: "GH_APP_ID" },
        data: { enabled: false },
      });
      const result = await backfillAgentGitHubAppsFromEnv({
        prisma,
        crypto,
        logger: silentLogger,
      });
      expect(result).toEqual({ created: [], alreadyPresent: [], skipped: [] });
    });

    it("is idempotent: a second run creates nothing and env rows are untouched", async () => {
      const full = await createAgent("full");
      const manual = await createAgent("manual");
      const idOnly = await createAgent("id-only");
      await seedEnv(full, FULL_SET);
      await seedEnv(manual, MANUAL_PASTE_SET);
      await seedEnv(idOnly, ID_ONLY_SET);
      const before = {
        full: await envSnapshot(full),
        manual: await envSnapshot(manual),
        idOnly: await envSnapshot(idOnly),
      };

      const first = await backfillAgentGitHubAppsFromEnv({
        prisma,
        crypto,
        logger: silentLogger,
      });
      expect(first.created).toHaveLength(2);
      const rowsAfterFirst = await prisma.agentGitHubApp.findMany({
        orderBy: { id: "asc" },
      });

      const second = await backfillAgentGitHubAppsFromEnv({
        prisma,
        crypto,
        logger: silentLogger,
      });
      expect(second.created).toEqual([]);
      expect(
        second.alreadyPresent.map((p) => [p.agentId, p.appId]).sort(),
      ).toEqual(
        [
          [full, "2001"],
          [manual, "2003"],
        ].sort(),
      );
      expect(second.skipped).toEqual([
        {
          agentId: idOnly,
          appId: "2004",
          reason: "GH_APP_PRIVATE_KEY missing",
        },
      ]);
      expect(
        await prisma.agentGitHubApp.findMany({ orderBy: { id: "asc" } }),
      ).toEqual(rowsAfterFirst);

      expect(await envSnapshot(full)).toEqual(before.full);
      expect(await envSnapshot(manual)).toEqual(before.manual);
      expect(await envSnapshot(idOnly)).toEqual(before.idOnly);
    });

    it("treats an existing row for the same appId as already present", async () => {
      const agentId = await createAgent();
      await seedEnv(agentId, FULL_SET);
      await service.create(agentId, {
        appId: "2001",
        privateKey: PEM_B,
        priority: 4,
      });
      const result = await backfillAgentGitHubAppsFromEnv({
        prisma,
        crypto,
        logger: silentLogger,
      });
      expect(result.alreadyPresent).toEqual([{ agentId, appId: "2001" }]);
      const [creds] = await service.listCredentials(agentId);
      // The existing row wins; the backfill never overwrites it.
      expect(creds).toMatchObject({ privateKey: PEM_B, priority: 4 });
    });

    it("skips an agent that already has rows for other apps", async () => {
      const agentId = await createAgent();
      await seedEnv(agentId, FULL_SET);
      await service.create(agentId, { appId: "9999", privateKey: PEM_B });
      const result = await backfillAgentGitHubAppsFromEnv({
        prisma,
        crypto,
        logger: silentLogger,
      });
      expect(result.created).toEqual([]);
      expect(result.skipped).toEqual([
        {
          agentId,
          appId: "2001",
          reason: "agent already has other GitHub App rows",
        },
      ]);
      expect((await service.list(agentId)).map((a) => a.appId)).toEqual([
        "9999",
      ]);
    });

    it("two concurrent runs create exactly one row per agent", async () => {
      const agentId = await createAgent();
      await seedEnv(agentId, FULL_SET);
      const [a, b] = await Promise.all([
        backfillAgentGitHubAppsFromEnv({
          prisma,
          crypto,
          logger: silentLogger,
        }),
        backfillAgentGitHubAppsFromEnv({
          prisma,
          crypto,
          logger: silentLogger,
        }),
      ]);
      expect(a.created.length + b.created.length).toBe(1);
      expect(a.alreadyPresent.length + b.alreadyPresent.length).toBe(1);
      expect(await prisma.agentGitHubApp.count({ where: { agentId } })).toBe(1);
    });
  });

  // ── Legacy env mirror (multi-github-apps 1.5) ─────────────────────────────

  describe("applyLegacyEnvPatch / removeLegacyEnvKey", () => {
    it("creates a row from a full patch, ignores an incomplete one", async () => {
      const agentId = await createAgent();
      expect(
        await service.applyLegacyEnvPatch(agentId, { GH_APP_ID: "8001" }),
      ).toBeNull();
      expect(await service.list(agentId)).toHaveLength(0);
      const view = await service.applyLegacyEnvPatch(agentId, {
        GH_APP_ID: "8001",
        GH_APP_PRIVATE_KEY: PEM_A,
        GH_APP_SLUG: "legacy-app",
      });
      expect(view).toMatchObject({
        appId: "8001",
        slug: "legacy-app",
        priority: 0,
      });
      expect((await service.listCredentials(agentId))[0]?.privateKey).toBe(
        PEM_A,
      );
    });

    it("a partial patch updates the primary; a new GH_APP_ID replaces a lone app", async () => {
      const agentId = await createAgent();
      await service.create(agentId, { appId: "8002", privateKey: PEM_A });
      await service.applyLegacyEnvPatch(agentId, {
        GH_APP_INSTALLATION_ID: "5",
      });
      expect((await service.getPrimary(agentId))?.installationId).toBe("5");
      await service.applyLegacyEnvPatch(agentId, {
        GH_APP_ID: "8003",
        GH_APP_PRIVATE_KEY: PEM_B,
      });
      const rows = await service.list(agentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.appId).toBe("8003");
      expect((await service.listCredentials(agentId))[0]?.privateKey).toBe(
        PEM_B,
      );
    });

    it("with several apps a new GH_APP_ID is appended, not replacing", async () => {
      const agentId = await createAgent();
      await service.create(agentId, { appId: "8004", privateKey: PEM_A });
      await service.create(agentId, { appId: "8005", privateKey: PEM_A });
      await service.applyLegacyEnvPatch(agentId, {
        GH_APP_ID: "8006",
        GH_APP_PRIVATE_KEY: PEM_B,
      });
      expect((await service.list(agentId)).map((r) => r.appId)).toEqual([
        "8004",
        "8005",
        "8006",
      ]);
    });

    it("removeLegacyEnvKey clears optional columns and deletes the primary on GH_APP_ID", async () => {
      const agentId = await createAgent();
      await service.create(agentId, {
        appId: "8007",
        privateKey: PEM_A,
        slug: "gone-soon",
        installationId: "9",
      });
      await service.removeLegacyEnvKey(agentId, "GH_APP_SLUG");
      expect((await service.getPrimary(agentId))?.slug).toBeNull();
      await service.removeLegacyEnvKey(agentId, "GH_APP_INSTALLATION_ID");
      expect((await service.getPrimary(agentId))?.installationId).toBeNull();
      await service.removeLegacyEnvKey(agentId, "GH_APP_ID");
      expect(await service.getPrimary(agentId)).toBeNull();
      await service.removeLegacyEnvKey(agentId, "GH_APP_ID"); // no-op
    });

    it("removeLegacyEnvKeys acts on one primary and leaves the other apps untouched", async () => {
      const agentId = await createAgent();
      await service.create(agentId, { appId: "8101", privateKey: PEM_A });
      await service.create(agentId, {
        appId: "8102",
        privateKey: PEM_B,
        slug: "second-app",
        installationId: "22",
      });
      await service.removeLegacyEnvKeys(agentId, [
        "GH_APP_ID",
        "GH_APP_PRIVATE_KEY",
        "GH_APP_SLUG",
        "GH_APP_CLIENT_ID",
        "GH_APP_CLIENT_SECRET",
        "GH_APP_INSTALLATION_ID",
      ]);
      const rows = await service.list(agentId);
      expect(rows.map((r) => r.appId)).toEqual(["8102"]);
      expect(rows[0]).toMatchObject({
        slug: "second-app",
        installationId: "22",
      });

      // Optional keys only: one update on the primary, the row stays.
      await service.removeLegacyEnvKeys(agentId, [
        "GH_APP_SLUG",
        "GH_APP_INSTALLATION_ID",
      ]);
      expect(await service.getPrimary(agentId)).toMatchObject({
        appId: "8102",
        slug: null,
        installationId: null,
      });
    });

    it("removeLegacyEnvKeys with an appId acts on that app, not the primary", async () => {
      const agentId = await createAgent();
      await service.create(agentId, {
        appId: "8201",
        privateKey: PEM_A,
        slug: "app-a",
        clientId: "Iv1.a",
        clientSecret: "secret-a",
        installationId: "31",
      });
      await service.create(agentId, {
        appId: "8202",
        privateKey: PEM_B,
        slug: "app-b",
        clientId: "Iv1.b",
        clientSecret: "secret-b",
        installationId: "32",
      });
      await service.create(agentId, {
        appId: "8203",
        privateKey: PEM_A,
        slug: "app-c",
        installationId: "33",
      });
      await service.removeLegacyEnvKeys(
        agentId,
        [
          "GH_APP_SLUG",
          "GH_APP_CLIENT_ID",
          "GH_APP_CLIENT_SECRET",
          "GH_APP_INSTALLATION_ID",
        ],
        "8202",
      );
      const rows = await service.list(agentId);
      expect(rows.map((r) => r.appId)).toEqual(["8201", "8202", "8203"]);
      expect(rows[0]).toMatchObject({
        slug: "app-a",
        clientId: "Iv1.a",
        installationId: "31",
      });
      expect(rows[1]).toMatchObject({
        slug: null,
        clientId: null,
        installationId: null,
      });
      expect(rows[2]).toMatchObject({ slug: "app-c", installationId: "33" });
      const creds = await service.listCredentials(agentId);
      expect(creds[0]?.clientSecret).toBe("secret-a");
      expect(creds[1]?.clientSecret).toBeNull();

      // An appId matching no row is a no-op; the primary is untouched.
      await service.removeLegacyEnvKeys(agentId, ["GH_APP_ID"], "9999");
      expect(await service.list(agentId)).toHaveLength(3);
    });
  });
});
