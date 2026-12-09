/**
 * admin/src/mcp-oauth-store.integration.test.ts
 * MCP OAuth migration and store against a real PostgreSQL DB with real
 * AES-256-GCM crypto: authType default and CHECK, connection round trip with
 * tokens and client secret encrypted at rest and absent from reads,
 * single-use expiring sign-in requests, cascade on server delete.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { McpOAuthStore } from "./mcp-oauth-store.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeTokenCrypto } from "./token-crypto.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000002";
const ACCESS = "at-made-up-access-token";
const REFRESH = "rt-made-up-refresh-token";
const CLIENT_SECRET = "cs-made-up-client-secret";
const VERIFIER = "pkce-made-up-verifier-value";

describeOrSkip("MCP OAuth store", () => {
  let prisma: PrismaClient;
  let store: McpOAuthStore;
  let now: Date;
  let agentId: string;
  let serverId: string;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    now = new Date("2026-06-01T00:00:00Z");
    store = new McpOAuthStore(prisma, makeTokenCrypto(KEY), {
      now: () => now,
    });
    agentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "OAuth A" },
      })
    ).id;
    serverId = (
      await prisma.agentMcpServer.create({
        data: {
          agentId,
          name: "docs",
          transport: "http",
          url: "https://mcp.example.test/mcp",
        },
      })
    ).id;
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: agentId } });
    await prisma.$disconnect();
  });

  describe("migration", () => {
    it("defaults authType to 'header' for rows that do not set it", async () => {
      const row = await prisma.agentMcpServer.findUniqueOrThrow({
        where: { id: serverId },
      });
      expect(row.authType).toBe("header");
    });

    it("accepts none/header/oauth and rejects anything else", async () => {
      for (const t of ["none", "header", "oauth"]) {
        await prisma.agentMcpServer.update({
          where: { id: serverId },
          data: { authType: t },
        });
      }
      // PrismaPromise is lazy: wrap it so expect() sees a real promise.
      await expect(
        (async () =>
          prisma.agentMcpServer.update({
            where: { id: serverId },
            data: { authType: "bogus" },
          }))(),
      ).rejects.toThrow();
    });

    it("rejects an unknown connection status", async () => {
      await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        clientId: "client-1",
      });
      await expect(
        (async () =>
          prisma.mcpOAuthConnection.update({
            where: { serverId },
            data: { status: "weird" },
          }))(),
      ).rejects.toThrow();
    });
  });

  describe("connections", () => {
    it("round-trips encrypted secrets and never returns them on a read", async () => {
      const saved = await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        registration: "manual",
        clientId: "client-1",
        clientSecret: CLIENT_SECRET,
        tokenEndpoint: "https://auth.example.test/token",
        tokenEndpointAuthMethods: ["client_secret_post"],
        resource: "https://mcp.example.test/mcp",
        scopes: ["files:read"],
      });
      expect(saved.status).toBe("pending");
      expect(saved.hasClientSecret).toBe(true);
      expect(saved.hasAccessToken).toBe(false);

      const expiresAt = new Date(now.getTime() + 3600_000);
      const view = await store.saveTokens(serverId, {
        accessToken: ACCESS,
        refreshToken: REFRESH,
        expiresAt,
        scopes: ["files:read"],
      });
      expect(view.status).toBe("connected");
      expect(view.hasAccessToken).toBe(true);
      expect(view.hasRefreshToken).toBe(true);
      expect(view.expiresAt?.toISOString()).toBe(expiresAt.toISOString());

      // Encrypted at rest: the raw row never holds a plain value.
      const raw = await prisma.mcpOAuthConnection.findUniqueOrThrow({
        where: { serverId },
      });
      const rawText = JSON.stringify(raw);
      for (const secret of [ACCESS, REFRESH, CLIENT_SECRET]) {
        expect(rawText).not.toContain(secret);
      }
      expect(raw.accessTokenEncrypted).toBeTruthy();

      // Reads never carry a value.
      const read = await store.getConnection(serverId);
      const readText = JSON.stringify(read);
      for (const secret of [ACCESS, REFRESH, CLIENT_SECRET]) {
        expect(readText).not.toContain(secret);
      }
      expect(read).not.toHaveProperty("accessTokenEncrypted");
      expect(read).not.toHaveProperty("clientSecret");

      // Only the secrets accessor decrypts.
      const secrets = await store.getConnectionSecrets(serverId);
      expect(secrets).toMatchObject({
        clientId: "client-1",
        clientSecret: CLIENT_SECRET,
        accessToken: ACCESS,
        refreshToken: REFRESH,
        tokenEndpoint: "https://auth.example.test/token",
        tokenEndpointAuthMethods: ["client_secret_post"],
        resource: "https://mcp.example.test/mcp",
      });
    });

    it("records the redirect URI a DCR client was registered with", async () => {
      const v = await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        registration: "dcr",
        clientId: "dyn-1",
        redirectUri: "https://admin.example.test/cb",
      });
      expect(v.redirectUri).toBe("https://admin.example.test/cb");
      const manual = await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        clientId: "manual-1",
      });
      expect(manual.redirectUri).toBeNull();
    });

    it("stores a public client without a secret", async () => {
      const v = await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        clientId: "public-1",
        clientSecret: null,
      });
      expect(v.hasClientSecret).toBe(false);
      expect(
        (await store.getConnectionSecrets(serverId))?.clientSecret,
      ).toBeNull();
    });

    it("resets tokens and status when the connection is saved again", async () => {
      await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        clientId: "c1",
      });
      await store.saveTokens(serverId, {
        accessToken: ACCESS,
        refreshToken: REFRESH,
        expiresAt: null,
        scopes: [],
      });
      const v = await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        clientId: "c2",
      });
      expect(v.status).toBe("pending");
      expect(v.hasAccessToken).toBe(false);
      expect(v.hasRefreshToken).toBe(false);
      expect(v.clientId).toBe("c2");
    });

    it("sets status and deletes", async () => {
      await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        clientId: "c1",
      });
      expect((await store.setStatus(serverId, "reconnect_needed")).status).toBe(
        "reconnect_needed",
      );
      expect(await store.deleteConnection(serverId)).toBe(true);
      expect(await store.deleteConnection(serverId)).toBe(false);
      expect(await store.getConnection(serverId)).toBeNull();
      expect(await store.getConnectionSecrets(serverId)).toBeNull();
    });

    it("saveTokens without a connection fails", async () => {
      await expect(
        store.saveTokens(serverId, {
          accessToken: ACCESS,
          refreshToken: null,
          expiresAt: null,
          scopes: [],
        }),
      ).rejects.toThrow();
    });

    it("cascades with the server", async () => {
      await store.saveConnection(serverId, {
        issuer: "https://auth.example.test",
        clientId: "c1",
      });
      await store.createRequest({
        serverId,
        state: "state-cascade",
        codeVerifier: VERIFIER,
        expectedIssuer: "https://auth.example.test",
        issRequired: false,
        redirectUri: "https://admin.example.test/cb",
      });
      await prisma.agentMcpServer.delete({ where: { id: serverId } });
      expect(
        await prisma.mcpOAuthConnection.count({ where: { serverId } }),
      ).toBe(0);
      expect(await prisma.mcpOAuthRequest.count({ where: { serverId } })).toBe(
        0,
      );
    });
  });

  describe("sign-in requests", () => {
    const base = () => ({
      serverId,
      codeVerifier: VERIFIER,
      expectedIssuer: "https://auth.example.test",
      issRequired: true,
      redirectUri: "https://admin.example.test/cb",
      createdBy: "member-1",
    });

    it("stores a hashed state and an encrypted verifier", async () => {
      await store.createRequest({ ...base(), state: "raw-state-1" });
      const raw = await prisma.mcpOAuthRequest.findFirstOrThrow({
        where: { serverId },
      });
      const text = JSON.stringify(raw);
      expect(text).not.toContain("raw-state-1");
      expect(text).not.toContain(VERIFIER);
    });

    it("is single-use", async () => {
      await store.createRequest({ ...base(), state: "state-once" });
      const first = await store.consumeRequest("state-once");
      expect(first.ok).toBe(true);
      if (first.ok) {
        expect(first.request).toMatchObject({
          serverId,
          codeVerifier: VERIFIER,
          expectedIssuer: "https://auth.example.test",
          issRequired: true,
          redirectUri: "https://admin.example.test/cb",
          createdBy: "member-1",
        });
      }
      expect(await store.consumeRequest("state-once")).toEqual({
        ok: false,
        reason: "unknown",
      });
    });

    it("stores the pending connection encrypted and returns it on consume", async () => {
      await store.createRequest({
        ...base(),
        state: "state-conn",
        connection: {
          issuer: "https://auth.example.test",
          clientId: "pending-client",
          clientSecret: "pending-secret",
          resource: "https://mcp.example.test/mcp",
          scopes: ["files:read"],
        },
      });
      const raw = await prisma.mcpOAuthRequest.findFirstOrThrow({
        where: { serverId },
      });
      expect(JSON.stringify(raw)).not.toContain("pending-secret");
      const r = await store.consumeRequest("state-conn");
      expect(r.ok && r.request.connection).toMatchObject({
        clientId: "pending-client",
        clientSecret: "pending-secret",
        scopes: ["files:read"],
      });
    });

    it("leaves a request for another server unconsumed", async () => {
      await store.createRequest({ ...base(), state: "state-scoped" });
      expect(
        await store.consumeRequest("state-scoped", "other-server"),
      ).toEqual({ ok: false, reason: "unknown" });
      const r = await store.consumeRequest("state-scoped", serverId);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.request.connection).toBeNull();
    });

    it("only one of two concurrent consumers wins", async () => {
      await store.createRequest({ ...base(), state: "state-race" });
      const results = await Promise.all([
        store.consumeRequest("state-race"),
        store.consumeRequest("state-race"),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
    });

    it("rejects an unknown state", async () => {
      expect(await store.consumeRequest("never-issued")).toEqual({
        ok: false,
        reason: "unknown",
      });
      expect(await store.consumeRequest("")).toEqual({
        ok: false,
        reason: "unknown",
      });
    });

    it("rejects an expired request and still consumes it", async () => {
      await store.createRequest({
        ...base(),
        state: "state-old",
        ttlMs: 60_000,
      });
      now = new Date(now.getTime() + 61_000);
      expect(await store.consumeRequest("state-old")).toEqual({
        ok: false,
        reason: "expired",
      });
      expect(await store.consumeRequest("state-old")).toEqual({
        ok: false,
        reason: "unknown",
      });
    });

    it("caps the TTL", async () => {
      const r = await store.createRequest({
        ...base(),
        state: "state-long",
        ttlMs: 24 * 3600_000,
      });
      expect(r.expiresAt.getTime() - now.getTime()).toBeLessThanOrEqual(
        3600_000,
      );
    });

    it("purges expired requests", async () => {
      await store.createRequest({ ...base(), state: "p1", ttlMs: 1000 });
      await store.createRequest({ ...base(), state: "p2", ttlMs: 600_000 });
      now = new Date(now.getTime() + 5000);
      expect(await store.purgeExpiredRequests()).toBeGreaterThanOrEqual(1);
      expect(await prisma.mcpOAuthRequest.count({ where: { serverId } })).toBe(
        1,
      );
      expect((await store.consumeRequest("p2")).ok).toBe(true);
    });
  });
});
