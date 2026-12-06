/**
 * admin/src/mcp-oauth-token-resolver.unit.test.ts
 * Fresh-token resolution: refresh window, single-flight, rotation, failure
 * handling, and that listResolved never exposes more than the bearer header.
 * Fake clock, fetch, store and Prisma; no DB.
 */

import { describe, expect, it } from "bun:test";
import { AgentMcpServerService } from "./agent-mcp-servers.ts";
import type {
  McpOAuthConnectionSecrets,
  McpOAuthStatus,
  McpOAuthStore,
} from "./mcp-oauth-store.ts";
import {
  McpOAuthTokenResolver,
  REFRESH_SKEW_MS,
} from "./mcp-oauth-token-resolver.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const NOW = new Date("2026-06-01T00:00:00Z");
const OLD_ACCESS = "at-old-made-up";
const OLD_REFRESH = "rt-old-made-up";
const NEW_ACCESS = "at-new-made-up";
const NEW_REFRESH = "rt-new-made-up";
const CLIENT_SECRET = "cs-made-up-secret";

function makeConn(
  over: Partial<McpOAuthConnectionSecrets> = {},
): McpOAuthConnectionSecrets {
  return {
    serverId: "srv1",
    issuer: "https://auth.example.test",
    clientId: "client-1",
    clientSecret: CLIENT_SECRET,
    accessToken: OLD_ACCESS,
    refreshToken: OLD_REFRESH,
    tokenEndpoint: "https://auth.example.test/token",
    tokenEndpointAuthMethods: ["client_secret_post"],
    resource: "https://mcp.example.test/mcp",
    expiresAt: new Date(NOW.getTime() + 60 * 60_000),
    scopes: ["read"],
    status: "connected",
    ...over,
  };
}

function setup(
  conn: McpOAuthConnectionSecrets | null,
  respond?: () => Response,
) {
  const state = {
    conn,
    now: new Date(NOW),
    tokenRequests: 0,
    bodies: [] as string[],
  };
  const statuses: McpOAuthStatus[] = [];
  const store = {
    getConnectionSecrets: async () => (state.conn ? { ...state.conn } : null),
    saveTokens: async (
      _id: string,
      t: {
        accessToken: string;
        refreshToken: string | null;
        expiresAt: Date | null;
        scopes: string[];
      },
    ) => {
      if (state.conn) {
        state.conn = { ...state.conn, ...t, status: "connected" };
      }
    },
    setStatus: async (_id: string, s: McpOAuthStatus) => {
      statuses.push(s);
      if (state.conn) state.conn = { ...state.conn, status: s };
    },
  } as unknown as McpOAuthStore;
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ $executeRaw: async () => 0 }),
  };
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    state.tokenRequests++;
    state.bodies.push(String(init?.body ?? ""));
    await new Promise((r) => setTimeout(r, 5));
    return (
      respond?.() ??
      Response.json({
        access_token: NEW_ACCESS,
        refresh_token: NEW_REFRESH,
        token_type: "Bearer",
        expires_in: 3600,
      })
    );
  }) as unknown as typeof fetch;
  const resolver = new McpOAuthTokenResolver({
    // biome-ignore lint/suspicious/noExplicitAny: test double
    prisma: prisma as any,
    store,
    flow: { fetch: fetchFn, resolve: async () => ["93.184.216.34"] },
    clock: { now: () => state.now },
  });
  return { state, statuses, resolver, store, prisma };
}

const opts = { serverId: "srv1" };

describe("McpOAuthTokenResolver", () => {
  it("does not refresh when the token is outside the skew window", async () => {
    const t = setup(
      makeConn({ expiresAt: new Date(NOW.getTime() + REFRESH_SKEW_MS + 1000) }),
    );
    expect(await t.resolver.resolveAccessToken(opts)).toBe(OLD_ACCESS);
    expect(t.state.tokenRequests).toBe(0);
  });

  it("refreshes inside the window and stores the rotated tokens", async () => {
    const t = setup(
      makeConn({ expiresAt: new Date(NOW.getTime() + REFRESH_SKEW_MS - 1000) }),
    );
    expect(await t.resolver.resolveAccessToken(opts)).toBe(NEW_ACCESS);
    expect(t.state.tokenRequests).toBe(1);
    expect(t.state.conn?.accessToken).toBe(NEW_ACCESS);
    expect(t.state.conn?.refreshToken).toBe(NEW_REFRESH);
  });

  it("refreshes when the access token is missing", async () => {
    const t = setup(makeConn({ accessToken: null, expiresAt: null }));
    expect(await t.resolver.resolveAccessToken(opts)).toBe(NEW_ACCESS);
  });

  it("refreshes an already expired token", async () => {
    const t = setup(makeConn({ expiresAt: new Date(NOW.getTime() - 1000) }));
    expect(await t.resolver.resolveAccessToken(opts)).toBe(NEW_ACCESS);
  });

  it("makes one token request for concurrent resolves", async () => {
    const t = setup(makeConn({ expiresAt: new Date(NOW.getTime() - 1000) }));
    const out = await Promise.all([
      t.resolver.resolveAccessToken(opts),
      t.resolver.resolveAccessToken(opts),
      t.resolver.resolveAccessToken(opts),
    ]);
    expect(out).toEqual([NEW_ACCESS, NEW_ACCESS, NEW_ACCESS]);
    expect(t.state.tokenRequests).toBe(1);
  });

  it("skips the refresh when the re-read after the lock is fresh", async () => {
    const t = setup(makeConn({ expiresAt: new Date(NOW.getTime() - 1000) }));
    // Another replica refreshes while we wait for the lock.
    const racing = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        t.state.conn = makeConn({ accessToken: "at-from-other-replica" });
        return fn({ $executeRaw: async () => 0 });
      },
    };
    const resolver = new McpOAuthTokenResolver({
      // biome-ignore lint/suspicious/noExplicitAny: test double
      prisma: racing as any,
      store: t.store,
      flow: {
        fetch: (async () => {
          throw new Error("unexpected");
        }) as unknown as typeof fetch,
        resolve: async () => [],
      },
      clock: { now: () => t.state.now },
    });
    expect(await resolver.resolveAccessToken(opts)).toBe(
      "at-from-other-replica",
    );
  });

  it("marks reconnect_needed on invalid_grant and returns no token", async () => {
    const t = setup(
      makeConn({ expiresAt: new Date(NOW.getTime() - 1000) }),
      () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    );
    expect(await t.resolver.resolveAccessToken(opts)).toBeNull();
    expect(t.statuses).toEqual(["reconnect_needed"]);
  });

  it("leaves the status alone on a 5xx", async () => {
    const t = setup(
      makeConn({ expiresAt: new Date(NOW.getTime() - 1000) }),
      () => new Response("boom", { status: 503 }),
    );
    expect(await t.resolver.resolveAccessToken(opts)).toBeNull();
    expect(t.statuses).toEqual([]);
  });

  it("returns null without a status change when the network fails", async () => {
    const t = setup(
      makeConn({ expiresAt: new Date(NOW.getTime() - 1000) }),
      () => {
        throw new Error("ECONNRESET");
      },
    );
    expect(await t.resolver.resolveAccessToken(opts)).toBeNull();
    expect(t.statuses).toEqual([]);
  });

  it("needs reconnect when expired with no refresh token or endpoint", async () => {
    const a = setup(
      makeConn({ refreshToken: null, expiresAt: new Date(NOW.getTime() - 1) }),
    );
    expect(await a.resolver.resolveAccessToken(opts)).toBeNull();
    expect(a.statuses).toEqual(["reconnect_needed"]);
    const b = setup(
      makeConn({ tokenEndpoint: null, expiresAt: new Date(NOW.getTime() - 1) }),
    );
    expect(await b.resolver.resolveAccessToken(opts)).toBeNull();
    expect(b.statuses).toEqual(["reconnect_needed"]);
    expect(a.state.tokenRequests + b.state.tokenRequests).toBe(0);
  });

  it("gives no credential for pending, reconnect_needed or missing connections", async () => {
    for (const status of ["pending", "reconnect_needed"] as const) {
      const t = setup(makeConn({ status }));
      expect(await t.resolver.resolveAccessToken(opts)).toBeNull();
      expect(t.state.tokenRequests).toBe(0);
    }
    expect(await setup(null).resolver.resolveAccessToken(opts)).toBeNull();
  });
});

describe("AgentMcpServerService.listResolved with oauth servers", () => {
  const crypto = makeTokenCrypto(
    "0000000000000000000000000000000000000000000000000000000000000001",
  );
  function row(over: Record<string, unknown>) {
    return {
      id: "srv1",
      agentId: "a1",
      name: "docs",
      transport: "http",
      command: null,
      args: [],
      url: "https://mcp.example.test/mcp",
      toolAllowlist: [],
      enabled: true,
      credentialsEncrypted: null,
      credentialKeys: [],
      authType: "oauth",
      ...over,
    };
  }
  const prismaFor = (rows: unknown[]) =>
    ({ agentMcpServer: { findMany: async () => rows } }) as never;

  it("returns only the bearer header, never refresh token or client secret", async () => {
    const t = setup(makeConn({ expiresAt: new Date(NOW.getTime() - 1000) }));
    const svc = new AgentMcpServerService(
      prismaFor([row({})]),
      crypto,
      undefined,
      t.resolver,
    );
    const [server] = await svc.listResolved("a1");
    expect(server?.credentials).toEqual({
      Authorization: `Bearer ${NEW_ACCESS}`,
    });
    const json = JSON.stringify(server);
    for (const secret of [OLD_REFRESH, NEW_REFRESH, CLIENT_SECRET]) {
      expect(json).not.toContain(secret);
    }
  });

  it("resolves without a credential when the connection needs reconnect", async () => {
    const t = setup(makeConn({ status: "reconnect_needed" }));
    const svc = new AgentMcpServerService(
      prismaFor([row({})]),
      crypto,
      undefined,
      t.resolver,
    );
    expect((await svc.listResolved("a1"))[0]?.credentials).toEqual({});
  });

  it("resolves oauth servers without a credential when no resolver is wired", async () => {
    const svc = new AgentMcpServerService(prismaFor([row({})]), crypto);
    expect((await svc.listResolved("a1"))[0]?.credentials).toEqual({});
  });

  it("leaves header servers as before", async () => {
    const t = setup(makeConn());
    const enc = crypto.encrypt(JSON.stringify({ "X-Key": "k-made-up" }));
    const svc = new AgentMcpServerService(
      prismaFor([row({ authType: "header", credentialsEncrypted: enc })]),
      crypto,
      undefined,
      t.resolver,
    );
    expect((await svc.listResolved("a1"))[0]?.credentials).toEqual({
      "X-Key": "k-made-up",
    });
    expect(t.state.tokenRequests).toBe(0);
  });
});
