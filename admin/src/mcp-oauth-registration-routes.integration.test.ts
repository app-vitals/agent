/**
 * MCP OAuth client registration through the admin API, against a real
 * PostgreSQL DB with real AES-256-GCM crypto and an in-process fake
 * authorization server (no network). The connect service is built as
 * admin-boot builds it, so each path is covered end to end: manual client,
 * Client ID Metadata Document, Dynamic Client Registration, and a server that
 * supports none of them.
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
import { CIMD_DOCUMENT_PATH, cimdRedirectUri } from "./mcp-oauth-cimd.ts";
import { McpOAuthConnectService } from "./mcp-oauth-connect.ts";
import { storeDcrClientCache } from "./mcp-oauth-dcr.ts";
import { McpOAuthStore } from "./mcp-oauth-store.ts";
import { createAdminPrismaClient } from "./prisma-client.ts";
import { defaultAccountId } from "./test-support/fixture-account.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const KEY = "0000000000000000000000000000000000000000000000000000000000000004";
const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN_KEY = "oauth-registration-admin-key";
const MCP_URL = "https://mcp.example.test/mcp";
const ISSUER = "https://auth.example.test";
const BASE = "https://admin.example.com";
const MOVED_BASE = "https://console.example.com";
const CODE = "fake-auth-code";

interface FakeAs {
  fetch: typeof fetch;
  /** Advertise client_id_metadata_document_supported. */
  cimd: boolean;
  /** Advertise a registration_endpoint. */
  dcr: boolean;
  registrations: Record<string, unknown>[];
  tokenBodies: URLSearchParams[];
  tokenAuthHeaders: (string | null)[];
}

function makeFakeAs(): FakeAs {
  const fake: FakeAs = {
    cimd: false,
    dcr: false,
    registrations: [],
    tokenBodies: [],
    tokenAuthHeaders: [],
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
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
          authorization_response_iss_parameter_supported: true,
          ...(fake.cimd ? { client_id_metadata_document_supported: true } : {}),
          ...(fake.dcr ? { registration_endpoint: `${ISSUER}/register` } : {}),
        });
      }
      if (url === `${ISSUER}/register` && method === "POST") {
        fake.registrations.push(JSON.parse(String(init?.body)));
        return Response.json(
          { client_id: `dyn-${fake.registrations.length}` },
          { status: 201 },
        );
      }
      if (url === `${ISSUER}/token` && method === "POST") {
        fake.tokenBodies.push(new URLSearchParams(String(init?.body)));
        fake.tokenAuthHeaders.push(
          new Headers(init?.headers).get("authorization"),
        );
        const n = fake.tokenBodies.length;
        return Response.json({
          access_token: `at-fake-${n}`,
          refresh_token: `rt-fake-${n}`,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  };
  return fake;
}

describeOrSkip("MCP OAuth client registration routes", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createAdminApp>;
  let appAt: (appBaseUrl: string) => ReturnType<typeof createAdminApp>;
  let agentId: string;
  let serverId: string;
  let as: FakeAs;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    const crypto = makeTokenCrypto(KEY);
    as = makeFakeAs();
    agentId = (
      await prisma.agent.create({
        data: {
          accountId: await defaultAccountId(prisma),
          name: "OAuth Registration",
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
    const store = new McpOAuthStore(prisma, crypto);
    appAt = (appBaseUrl) =>
      createAdminApp({
        agentService: new AgentService(prisma),
        agentEnvService: new AgentEnvService(prisma, crypto),
        agentTokenService: new AgentTokenService(prisma),
        agentMcpServerService: servers,
        mcpOAuthConnectService: new McpOAuthConnectService({
          store,
          servers,
          flowDeps: {
            fetch: as.fetch,
            resolve: async () => ["93.184.216.34"],
            clock: { now: () => new Date() },
            random: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
          },
          appBaseUrl,
          callbackBasePath: "/admin/agents",
          cimdRedirectUri: cimdRedirectUri(appBaseUrl),
          dcrClientCache: (id) => storeDcrClientCache(store, id),
        }),
        sessionSecret: SESSION_SECRET,
        adminApiKeys: parseAdminApiKeys(`admin:${ADMIN_KEY}:*`),
        agentMemberService: {
          exists: async () => false,
          listByEmail: async () => [],
        },
      } as never);
    app = appAt(BASE);
  });

  afterEach(async () => {
    await prisma.agent.deleteMany({ where: { id: agentId } });
    await prisma.$disconnect();
  });

  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN_KEY}`,
      },
    });
  const oauth = () => `/agents/${agentId}/mcp-servers/${serverId}/oauth`;
  const perServer = (base: string = BASE) =>
    `${base}/admin/agents/${agentId}/mcp-servers/${serverId}/oauth/callback`;

  const start = async (body: Record<string, string> = {}) => {
    const res = await call("POST", `${oauth()}/start`, body);
    expect(res.status).toBe(200);
    const { authorizationUrl } = (await res.json()) as {
      authorizationUrl: string;
    };
    const p = new URL(authorizationUrl).searchParams;
    return {
      clientId: p.get("client_id"),
      redirectUri: p.get("redirect_uri"),
      state: p.get("state") as string,
    };
  };
  const finish = async (state: string) => {
    const q = new URLSearchParams({ state, code: CODE, iss: ISSUER });
    const res = await call("GET", `${oauth()}/callback?${q}`);
    expect(res.status).toBe(200);
  };
  const connection = () =>
    prisma.mcpOAuthConnection.findUniqueOrThrow({ where: { serverId } });

  it("manual: an entered client wins over CIMD and DCR, and is reused", async () => {
    as.cimd = true;
    as.dcr = true;
    const first = await start({
      clientId: "client-1",
      clientSecret: "client-secret-1",
    });
    expect(first.clientId).toBe("client-1");
    expect(first.redirectUri).toBe(perServer());
    expect(first.state).not.toContain(".");
    await finish(first.state);
    expect(as.tokenBodies[0]?.get("redirect_uri")).toBe(perServer());
    expect(as.tokenBodies[0]?.get("client_secret")).toBe("client-secret-1");
    expect((await connection()).registration).toBe("manual");

    const again = await start();
    expect(again.clientId).toBe("client-1");
    expect(again.redirectUri).toBe(perServer());
    expect(as.registrations).toHaveLength(0);
  });

  it("CIMD: connects with no client ID through the shared callback, without a secret", async () => {
    as.cimd = true;
    as.dcr = true;
    const clientId = `${BASE}${CIMD_DOCUMENT_PATH}`;
    const first = await start();
    expect(first.clientId).toBe(clientId);
    expect(first.redirectUri).toBe(cimdRedirectUri(BASE));
    expect(first.state.split(".").slice(1)).toEqual([agentId, serverId]);
    await finish(first.state);

    const body = as.tokenBodies[0] as URLSearchParams;
    expect(body.get("redirect_uri")).toBe(cimdRedirectUri(BASE));
    expect(body.get("client_id")).toBe(clientId);
    expect(body.get("client_secret")).toBeNull();
    expect(as.tokenAuthHeaders[0]).toBeNull();
    const conn = await connection();
    expect(conn).toMatchObject({
      registration: "cimd",
      status: "connected",
      clientSecretEncrypted: null,
    });

    // A reconnect is still CIMD, not a manual client with the stored ID.
    const again = await start();
    expect(again.clientId).toBe(clientId);
    expect(again.redirectUri).toBe(cimdRedirectUri(BASE));
    await finish(again.state);
    expect((await connection()).registration).toBe("cimd");
    expect(as.registrations).toHaveLength(0);
  });

  it("DCR: a server with only a registration endpoint connects with no client ID, registering once", async () => {
    as.dcr = true;
    const first = await start();
    expect(first.clientId).toBe("dyn-1");
    expect(first.redirectUri).toBe(perServer());
    expect(first.state).not.toContain(".");
    expect(as.registrations[0]?.redirect_uris).toEqual([perServer()]);
    await finish(first.state);
    expect(as.tokenBodies[0]?.get("client_id")).toBe("dyn-1");
    const connected = await connection();
    expect(connected).toMatchObject({
      registration: "dcr",
      status: "connected",
      redirectUri: perServer(),
    });

    const again = await start();
    expect(again.clientId).toBe("dyn-1");
    expect(as.registrations).toHaveLength(1);
    const pending = await connection();
    expect(pending.status).toBe("connected");
    expect(pending.accessTokenEncrypted).toBe(connected.accessTokenEncrypted);
    expect(pending.refreshTokenEncrypted).toBe(connected.refreshTokenEncrypted);
    await finish(again.state);
    expect((await connection()).accessTokenEncrypted).not.toBe(
      connected.accessTokenEncrypted,
    );

    // Disconnect forgets the client.
    expect((await call("DELETE", oauth())).status).toBe(200);
    expect((await start()).clientId).toBe("dyn-2");
  });

  it("DCR: registering again never touches a live connection before the sign-in succeeds", async () => {
    as.dcr = true;
    await finish((await start()).state);
    const before = await connection();

    // A moved admin has a new callback URL, so the cached client is not used.
    app = appAt(MOVED_BASE);
    const moved = await start();
    expect(moved.clientId).toBe("dyn-2");
    expect(moved.redirectUri).toBe(perServer(MOVED_BASE));
    const pending = await connection();
    expect(pending).toMatchObject({
      status: "connected",
      clientId: "dyn-1",
      accessTokenEncrypted: before.accessTokenEncrypted,
      refreshTokenEncrypted: before.refreshTokenEncrypted,
    });

    await finish(moved.state);
    expect(await connection()).toMatchObject({
      clientId: "dyn-2",
      redirectUri: perServer(MOVED_BASE),
      status: "connected",
    });
  });

  it("no method: fails pointing at the Advanced client ID fields and stores nothing", async () => {
    const res = await call("POST", `${oauth()}/start`, {});
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("Advanced client ID fields");
    expect(await prisma.mcpOAuthRequest.count({ where: { serverId } })).toBe(0);
    expect(
      await prisma.mcpOAuthConnection.findUnique({ where: { serverId } }),
    ).toBeNull();
  });
});
