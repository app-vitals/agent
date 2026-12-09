/**
 * admin/src/mcp-oauth-token-resolver.integration.test.ts
 * Token refresh against a real PostgreSQL DB: concurrent resolves (separate
 * resolver instances, as with separate replicas) refresh once under the
 * advisory lock, and the rotated tokens are stored encrypted.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { McpOAuthStore } from "./mcp-oauth-store.ts";
import { McpOAuthTokenResolver } from "./mcp-oauth-token-resolver.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeTokenCrypto } from "./token-crypto.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000003";

describeOrSkip("MCP OAuth token resolver", () => {
  let prisma: PrismaClient;
  let store: McpOAuthStore;
  let agentId: string;
  let serverId: string;
  const now = new Date("2026-06-01T00:00:00Z");

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    store = new McpOAuthStore(prisma, makeTokenCrypto(KEY), { now: () => now });
    agentId = (
      await prisma.agent.create({
        data: { accountId: await defaultAccountId(prisma), name: "Refresh A" },
      })
    ).id;
    serverId = (
      await prisma.agentMcpServer.create({
        data: {
          agentId,
          name: "docs",
          transport: "http",
          url: "https://mcp.example.test/mcp",
          authType: "oauth",
        },
      })
    ).id;
    await store.saveConnection(serverId, {
      issuer: "https://auth.example.test",
      clientId: "client-1",
      clientSecret: "cs-made-up",
      tokenEndpoint: "https://auth.example.test/token",
      tokenEndpointAuthMethods: ["client_secret_post"],
      resource: "https://mcp.example.test/mcp",
    });
    await store.saveTokens(serverId, {
      accessToken: "at-old",
      refreshToken: "rt-old",
      expiresAt: new Date(now.getTime() - 1000),
      scopes: ["read"],
    });
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: agentId } });
    await prisma.$disconnect();
  });

  it("refreshes once for concurrent resolves and stores the rotation", async () => {
    let tokenRequests = 0;
    const fetchFn = (async () => {
      tokenRequests++;
      await new Promise((r) => setTimeout(r, 50));
      return Response.json({
        access_token: "at-new",
        refresh_token: "rt-new",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }) as unknown as typeof fetch;
    const make = () =>
      new McpOAuthTokenResolver({
        prisma,
        store,
        flow: { fetch: fetchFn, resolve: async () => ["93.184.216.34"] },
        clock: { now: () => now },
      });
    const out = await Promise.all([
      make().resolveAccessToken({ serverId }),
      make().resolveAccessToken({ serverId }),
      make().resolveAccessToken({ serverId }),
    ]);
    expect(out).toEqual(["at-new", "at-new", "at-new"]);
    expect(tokenRequests).toBe(1);
    const secrets = await store.getConnectionSecrets(serverId);
    expect(secrets?.accessToken).toBe("at-new");
    expect(secrets?.refreshToken).toBe("rt-new");
    expect(secrets?.status).toBe("connected");
  });
});
