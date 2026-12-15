/**
 * MCP OAuth connect routes against a real PostgreSQL DB with real AES-256-GCM
 * crypto and an in-process fake authorization server (no network): probe,
 * start, callback and disconnect through the admin API. Checks the stored
 * tokens are encrypted, state is single use, a bad issuer stores nothing, and
 * disconnect deletes the tokens when the provider's revoke fails.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "../prisma/client/client.ts";
import { AgentEnvService } from "./agent-envs.ts";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import { AgentTokenService } from "./agent-tokens.ts";
import { AgentService } from "./agents.ts";
import { createAdminApp, parseAdminApiKeys } from "./agents-api.ts";
import { McpOAuthConnectService } from "./mcp-oauth-connect.ts";
import { McpOAuthStore } from "./mcp-oauth-store.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { makeTokenCrypto } from "./token-crypto.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000003";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN_KEY = "oauth-admin-key";
const MCP_URL = "https://mcp.example.test/mcp";
const ISSUER = "https://auth.example.test";
const BASE = "https://admin.example.test";
const ACCESS = "at-fake-access-token";
const REFRESH = "rt-fake-refresh-token";
const CODE = "fake-auth-code";

interface FakeAs {
  fetch: typeof fetch;
  tokenBodies: URLSearchParams[];
  revokeBodies: URLSearchParams[];
  revokeStatus: number;
}

function makeFakeAs(): FakeAs {
  const fake: FakeAs = {
    tokenBodies: [],
    revokeBodies: [],
    revokeStatus: 200,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === MCP_URL && method === "POST") {
        return new Response("", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      if (url.startsWith("https://mcp.example.test/.well-known/")) {
        return Response.json({
          resource: MCP_URL,
          authorization_servers: [ISSUER],
          scopes_supported: ["files:read"],
        });
      }
      if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          revocation_endpoint: `${ISSUER}/revoke`,
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (url === `${ISSUER}/token` && method === "POST") {
        const body = new URLSearchParams(String(init?.body));
        fake.tokenBodies.push(body);
        if (body.get("code") !== CODE) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: ACCESS,
          refresh_token: REFRESH,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "files:read",
        });
      }
      if (url === `${ISSUER}/revoke` && method === "POST") {
        fake.revokeBodies.push(new URLSearchParams(String(init?.body)));
        return new Response("", { status: fake.revokeStatus });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  };
  return fake;
}

describeOrSkip("MCP OAuth connect routes", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAdminApp>;
  let agentId: string;
  let serverId: string;
  let as: FakeAs;

  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_KEY}`,
      },
    });

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeTokenCrypto(KEY);
    as = makeFakeAs();
    agentId = (
      await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          name: "OAuth Routes",
        },
      })
    ).id;
    const servers = new AgentMcpServerService(prisma, crypto);
    serverId = (
      await servers.create(agentId, {
        name: "docs",
        transport: "http",
        url: MCP_URL,
      })
    ).id;
    app = createAdminApp({
      agentService: new AgentService(prisma),
      agentEnvService: new AgentEnvService(prisma, crypto),
      agentTokenService: new AgentTokenService(prisma),
      agentMcpServerService: servers,
      mcpOAuthConnectService: new McpOAuthConnectService({
        store: new McpOAuthStore(prisma, crypto),
        servers,
        flowDeps: {
          fetch: as.fetch,
          resolve: async () => ["93.184.216.34"],
          clock: { now: () => new Date() },
          random: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
        },
        appBaseUrl: BASE,
      }),
      sessionSecret: SESSION_SECRET,
      adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_KEY}:*`),
      agentMemberService: {
        exists: async () => false,
        listByEmail: async () => [],
      },
    } as never);
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: agentId } });
    await prisma.$disconnect();
  });

  const oauth = () => `/agents/${agentId}/mcp-servers/${serverId}/oauth`;
  const start = async () => {
    const res = await call("POST", `${oauth()}/start`, {
      clientId: "client-1",
      clientSecret: "client-secret-1",
    });
    expect(res.status).toBe(200);
    const { authorizationUrl } = (await res.json()) as {
      authorizationUrl: string;
    };
    return new URL(authorizationUrl);
  };
  const callback = (q: Record<string, string>) =>
    call("GET", `${oauth()}/callback?${new URLSearchParams(q)}`);

  it("probe reports oauth and the issuer, and a blocked URL gets 422", async () => {
    const res = await call("POST", `/agents/${agentId}/mcp-oauth/probe`, {
      url: MCP_URL,
    });
    expect(await res.json()).toMatchObject({
      authType: "oauth",
      issuer: ISSUER,
    });
    const blocked = await call("POST", `/agents/${agentId}/mcp-oauth/probe`, {
      url: "http://localhost/mcp",
    });
    expect(blocked.status).toBe(422);
  });

  it("start, callback and disconnect round trip", async () => {
    const url = await start();
    expect(url.origin).toBe(ISSUER);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const state = url.searchParams.get("state") as string;

    const res = await callback({ state, code: CODE, iss: ISSUER });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(CODE);
    expect(text).not.toContain(ACCESS);
    expect(text).not.toContain(REFRESH);
    expect(JSON.parse(text)).toMatchObject({ serverId, status: "connected" });

    // PKCE: the exchange carried the verifier matching the challenge.
    const tokenBody = as.tokenBodies[0] as URLSearchParams;
    const { createHash } = await import("node:crypto");
    expect(
      createHash("sha256")
        .update(tokenBody.get("code_verifier") as string)
        .digest("base64url"),
    ).toBe(url.searchParams.get("code_challenge") as string);

    const conn = await prisma.mcpOAuthConnection.findUniqueOrThrow({
      where: { serverId },
    });
    expect(conn.status).toBe("connected");
    expect(conn.accessTokenEncrypted).not.toContain(ACCESS);
    expect(conn.refreshTokenEncrypted).not.toContain(REFRESH);
    expect(
      (
        await prisma.agentMcpServer.findUniqueOrThrow({
          where: { id: serverId },
        })
      ).authType,
    ).toBe("oauth");

    // State is single use.
    expect((await callback({ state, code: CODE, iss: ISSUER })).status).toBe(
      400,
    );

    const del = await call("DELETE", oauth());
    expect(await del.json()).toEqual({
      disconnected: true,
      revoked: true,
      revokeError: null,
    });
    expect(as.revokeBodies.map((b) => b.get("token")).sort()).toEqual(
      [ACCESS, REFRESH].sort(),
    );
    expect(
      await prisma.mcpOAuthConnection.findUnique({ where: { serverId } }),
    ).toBeNull();
  });

  it("a wrong issuer or state stores no tokens and never reaches the token endpoint", async () => {
    const state = (await start()).searchParams.get("state") as string;
    const bad = await callback({
      state,
      code: CODE,
      iss: "https://evil.example.test",
    });
    expect(bad.status).toBe(400);
    expect(as.tokenBodies).toHaveLength(0);
    expect((await callback({ state: "unknown", code: CODE })).status).toBe(400);
    // A failed sign-in changes nothing about the server.
    expect(
      await prisma.mcpOAuthConnection.findUnique({ where: { serverId } }),
    ).toBeNull();
    expect(
      (
        await prisma.agentMcpServer.findUniqueOrThrow({
          where: { id: serverId },
        })
      ).authType,
    ).toBe("header");
  });

  it("an abandoned reconnect keeps the working connection", async () => {
    const first = (await start()).searchParams.get("state") as string;
    expect(
      (await callback({ state: first, code: CODE, iss: ISSUER })).status,
    ).toBe(200);
    const before = await prisma.mcpOAuthConnection.findUniqueOrThrow({
      where: { serverId },
    });
    await start();
    const after = await prisma.mcpOAuthConnection.findUniqueOrThrow({
      where: { serverId },
    });
    expect(after.status).toBe("connected");
    expect(after.accessTokenEncrypted).toBe(before.accessTokenEncrypted);
    expect(after.refreshTokenEncrypted).toBe(before.refreshTokenEncrypted);
  });

  it("disconnect deletes the tokens when the provider revoke fails and reports it", async () => {
    const state = (await start()).searchParams.get("state") as string;
    await callback({ state, code: CODE, iss: ISSUER });
    as.revokeStatus = 500;
    const del = await call("DELETE", oauth());
    expect(del.status).toBe(200);
    const body = (await del.json()) as {
      revoked: boolean;
      revokeError: string | null;
    };
    expect(body.revoked).toBe(false);
    expect(body.revokeError).toContain("500");
    expect(
      await prisma.mcpOAuthConnection.findUnique({ where: { serverId } }),
    ).toBeNull();
  });
});
