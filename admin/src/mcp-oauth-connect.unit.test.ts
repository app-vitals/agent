/**
 * McpOAuthConnectService with an injected flow core and an in-memory store:
 * probe outcomes, start, callback ordering and storage rules, disconnect.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMcpServerView } from "./agent-mcp-server-contract.ts";
import { ApiError } from "./errors.ts";
import {
  defaultMcpOAuthFlowCore,
  McpOAuthConnectService,
  type McpOAuthFlowCore,
} from "./mcp-oauth-connect.ts";
import {
  type AuthorizationServerMetadata,
  McpOAuthError,
  type McpOAuthTokens,
} from "./mcp-oauth-flow.ts";
import { McpOAuthSsrfError } from "./mcp-oauth-ssrf.ts";
import type {
  CreateMcpOAuthRequestInput,
  McpAuthType,
  SaveMcpOAuthConnectionInput,
} from "./mcp-oauth-store.ts";

const ISSUER = "https://auth.example.test";
const META: AuthorizationServerMetadata = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  revocation_endpoint: `${ISSUER}/revoke`,
  authorization_response_iss_parameter_supported: true,
};
const TOKENS: McpOAuthTokens = {
  accessToken: "at-1",
  refreshToken: "rt-1",
  expiresAt: new Date("2026-06-01T01:00:00Z"),
  scopes: ["files:read"],
};

const SERVER = {
  id: "s1",
  agentId: "a1",
  name: "docs",
  transport: "http",
  url: "https://mcp.example.test/mcp",
} as AgentMcpServerView;

function makeFlow(over: Partial<McpOAuthFlowCore> = {}) {
  const calls: string[] = [];
  const flow: McpOAuthFlowCore = {
    ...defaultMcpOAuthFlowCore,
    discoverOAuth: async () => ({
      resource: SERVER.url as string,
      issuer: ISSUER,
      metadata: META,
      scopes: ["files:read"],
      resourceMetadataUrl: null,
    }),
    fetchAuthorizationServerMetadata: async () => META,
    createState: () => "state-1",
    createPkcePair: () => ({ verifier: "ver-1", challenge: "chal-1" }),
    verifyAuthorizationResponse: (input) => {
      calls.push("verify");
      return defaultMcpOAuthFlowCore.verifyAuthorizationResponse(input);
    },
    exchangeAuthorizationCode: async () => {
      calls.push("exchange");
      return TOKENS;
    },
    revokeToken: async () => {
      calls.push("revoke");
    },
    ...over,
  };
  return { flow, calls };
}

interface FakeRequest {
  serverId: string;
  codeVerifier: string;
  expectedIssuer: string;
  issRequired: boolean;
  redirectUri: string;
  expiresAt: Date;
  connection: SaveMcpOAuthConnectionInput | null;
  createdBy: string | null;
}

function makeStore() {
  const log: string[] = [];
  const requests = new Map<string, FakeRequest>();
  let conn: Record<string, unknown> | null = null;
  const store = {
    log,
    requests,
    saved: [] as unknown[],
    get conn() {
      return conn;
    },
    set conn(v: Record<string, unknown> | null) {
      conn = v;
    },
    saveConnection: async (
      serverId: string,
      input: SaveMcpOAuthConnectionInput,
    ) => {
      log.push("saveConnection");
      conn = {
        serverId,
        clientId: input.clientId,
        clientSecret: input.clientSecret ?? null,
        issuer: input.issuer,
        resource: input.resource,
        scopes: input.scopes,
        accessToken: null,
        refreshToken: null,
      };
      return {} as never;
    },
    saveTokens: async (_id: string, t: McpOAuthTokens) => {
      log.push("saveTokens");
      conn = {
        ...conn,
        accessToken: t.accessToken,
        refreshToken: t.refreshToken,
      };
      return { scopes: t.scopes, expiresAt: t.expiresAt } as never;
    },
    getConnectionSecrets: async () => conn as never,
    deleteConnection: async () => {
      log.push("deleteConnection");
      conn = null;
      return true;
    },
    createRequest: async (input: CreateMcpOAuthRequestInput) => {
      log.push("createRequest");
      const r: FakeRequest = {
        serverId: input.serverId,
        codeVerifier: input.codeVerifier,
        expectedIssuer: input.expectedIssuer,
        issRequired: input.issRequired,
        redirectUri: input.redirectUri,
        expiresAt: new Date("2026-06-01T00:10:00Z"),
        connection: input.connection ?? null,
        createdBy: input.createdBy ?? null,
      };
      requests.set(input.state, r);
      return { id: "r1", expiresAt: r.expiresAt };
    },
    consumeRequest: async (state: string, serverId?: string) => {
      const r = requests.get(state);
      if (!r || (serverId !== undefined && r.serverId !== serverId)) {
        return { ok: false, reason: "unknown" } as const;
      }
      requests.delete(state);
      return {
        ok: true,
        request: { id: "r1", ...r },
      } as never;
    },
    setAuthType: async (_id: string, t: McpAuthType) => {
      log.push(`authType:${t}`);
    },
  };
  return store;
}

function build(flowOver: Partial<McpOAuthFlowCore> = {}) {
  const { flow, calls } = makeFlow(flowOver);
  const store = makeStore();
  const service = new McpOAuthConnectService({
    store,
    servers: { list: async () => [SERVER] },
    flowDeps: {} as never,
    appBaseUrl: "https://admin.example.test/",
    flow,
  });
  return { service, store, calls };
}

const cb = (q: Record<string, string>) => new URLSearchParams(q);
const ADMIN = { isAdmin: true };

async function rejects(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
  throw new Error("expected rejection");
}

describe("probe", () => {
  it("reports oauth with the discovered issuer", async () => {
    const { service } = build();
    expect(await service.probe(SERVER.url as string)).toMatchObject({
      authType: "oauth",
      issuer: ISSUER,
      scopes: ["files:read"],
    });
  });

  it("reports none for an open server", async () => {
    const { service } = build({
      discoverOAuth: async () => {
        throw new McpOAuthError("not_protected", "open");
      },
    });
    expect((await service.probe(SERVER.url as string)).authType).toBe("none");
  });

  it("reports header when the challenge has no OAuth metadata", async () => {
    const { service } = build({
      discoverOAuth: async () => {
        throw new McpOAuthError("discovery_failed", "none");
      },
    });
    const r = await service.probe(SERVER.url as string);
    expect(r).toMatchObject({ authType: "header", issuer: null });
  });

  it("gives 422 for a blocked URL", async () => {
    const { service } = build({
      discoverOAuth: async () => {
        throw new McpOAuthSsrfError("address is not allowed");
      },
    });
    const e = await rejects(service.probe("http://10.0.0.1/mcp"));
    expect(e.statusCode).toBe(422);
  });

  it("gives 502 for an unreachable URL", async () => {
    const { service } = build({
      discoverOAuth: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const e = await rejects(service.probe(SERVER.url as string));
    expect(e.statusCode).toBe(502);
  });

  it("gives 422 for a non-http URL", async () => {
    const { service } = build();
    expect(
      (await rejects(service.probe("ftp://x.example.test"))).statusCode,
    ).toBe(422);
    expect((await rejects(service.probe("nonsense"))).statusCode).toBe(422);
  });
});

describe("start", () => {
  it("records the request and returns the provider URL", async () => {
    const { service, store } = build();
    const out = await service.start("a1", "s1", {
      clientId: "cid",
      createdBy: "me@example.com",
    });
    const url = new URL(out.authorizationUrl);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge")).toBe("chal-1");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://admin.example.test/agents/a1/mcp-servers/s1/oauth/callback",
    );
    // Nothing about the server changes until the callback succeeds.
    expect(store.log).toEqual(["createRequest"]);
    expect(store.conn).toBeNull();
    expect(store.requests.get("state-1")?.connection).toMatchObject({
      issuer: ISSUER,
      clientId: "cid",
      resource: SERVER.url,
      scopes: ["files:read"],
    });
  });

  it("leaves a working connection and authType alone until the callback", async () => {
    const { service, store } = build();
    const live = {
      serverId: "s1",
      issuer: ISSUER,
      clientId: "old-cid",
      clientSecret: "old-secret",
      resource: SERVER.url,
      scopes: ["files:read"],
      accessToken: "live-at",
      refreshToken: "live-rt",
    };
    store.conn = { ...live };
    await service.start("a1", "s1", { clientId: "new-cid", createdBy: null });
    // Abandoned or denied: the live tokens and client are untouched.
    expect(store.conn).toEqual(live);
    expect(store.log).not.toContain("saveConnection");
    expect(store.log.some((l) => l.startsWith("authType:"))).toBe(false);
  });

  it("reuses the stored client when none is supplied", async () => {
    const { service, store } = build();
    store.conn = {
      serverId: "s1",
      issuer: ISSUER,
      clientId: "old-cid",
      clientSecret: "old-secret",
      accessToken: "live-at",
    };
    await service.start("a1", "s1", { createdBy: null });
    expect(store.requests.get("state-1")?.connection).toMatchObject({
      clientId: "old-cid",
      clientSecret: "old-secret",
    });
    expect(store.conn?.accessToken).toBe("live-at");
  });

  it("is 404 for an unknown server and 422 without a client", async () => {
    const { service } = build();
    expect(
      (await rejects(service.start("a1", "nope", { createdBy: null })))
        .statusCode,
    ).toBe(404);
    expect(
      (await rejects(service.start("a1", "s1", { createdBy: null })))
        .statusCode,
    ).toBe(422);
  });

  it("is 422 for a stdio server", async () => {
    const { flow } = makeFlow();
    const service = new McpOAuthConnectService({
      store: makeStore(),
      servers: {
        list: async () => [{ ...SERVER, transport: "stdio", url: null }],
      },
      flowDeps: {} as never,
      appBaseUrl: "https://admin.example.test",
      flow,
    });
    expect(
      (
        await rejects(
          service.start("a1", "s1", { clientId: "c", createdBy: null }),
        )
      ).statusCode,
    ).toBe(422);
  });
});

describe("callback", () => {
  async function started() {
    const ctx = build();
    await ctx.service.start("a1", "s1", { clientId: "cid", createdBy: null });
    return ctx;
  }
  const good = { state: "state-1", code: "code-1", iss: ISSUER };

  it("stores tokens after the checks pass and returns no secret", async () => {
    const { service, store, calls } = await started();
    const out = await service.callback("a1", "s1", cb(good), ADMIN);
    expect(out).toEqual({
      serverId: "s1",
      status: "connected",
      scopes: ["files:read"],
      expiresAt: TOKENS.expiresAt,
    });
    expect(calls).toEqual(["verify", "exchange"]);
    // The connection, tokens and authType are written only after the exchange.
    expect(store.log).toEqual([
      "createRequest",
      "saveConnection",
      "saveTokens",
      "authType:oauth",
    ]);
    expect(store.conn).toMatchObject({
      clientId: "cid",
      accessToken: "at-1",
      refreshToken: "rt-1",
    });
    expect(JSON.stringify(out)).not.toContain("code-1");
    expect(JSON.stringify(out)).not.toContain("at-1");
  });

  it("passes the stored verifier to the exchange", async () => {
    let seen: { codeVerifier?: string; code?: string } = {};
    const { service } = build({
      exchangeAuthorizationCode: async (input) => {
        seen = input;
        return TOKENS;
      },
    });
    await service.start("a1", "s1", { clientId: "cid", createdBy: null });
    await service.callback("a1", "s1", cb(good), ADMIN);
    expect(seen).toMatchObject({ codeVerifier: "ver-1", code: "code-1" });
  });

  it("rejects an unknown state without exchanging or storing", async () => {
    const { service, store, calls } = await started();
    const e = await rejects(
      service.callback("a1", "s1", cb({ ...good, state: "bad" }), ADMIN),
    );
    expect(e.statusCode).toBe(400);
    expect(calls).toEqual([]);
    expect(store.log).not.toContain("saveTokens");
  });

  it("rejects a wrong issuer without exchanging or storing", async () => {
    const { service, store, calls } = await started();
    const e = await rejects(
      service.callback(
        "a1",
        "s1",
        cb({ ...good, iss: "https://evil.example.test" }),
        ADMIN,
      ),
    );
    expect(e.statusCode).toBe(400);
    expect(calls).toEqual(["verify"]);
    expect(store.log).not.toContain("saveTokens");
  });

  it("rejects a missing iss when the AS advertised support", async () => {
    const { service, calls } = await started();
    const e = await rejects(
      service.callback(
        "a1",
        "s1",
        cb({ state: "state-1", code: "code-1" }),
        ADMIN,
      ),
    );
    expect(e.statusCode).toBe(400);
    expect(calls).toEqual(["verify"]);
  });

  it("rejects a provider error and a state replay", async () => {
    const { service } = await started();
    const e = await rejects(
      service.callback(
        "a1",
        "s1",
        cb({ state: "state-1", iss: ISSUER, error: "access_denied" }),
        ADMIN,
      ),
    );
    expect(e.message).toContain("access_denied");
    const replay = await rejects(service.callback("a1", "s1", cb(good), ADMIN));
    expect(replay.statusCode).toBe(400);
  });

  it("rejects state started for another server without consuming it", async () => {
    const { service, store, calls } = await started();
    const other = { ...SERVER, id: "s2" };
    const svc = new McpOAuthConnectService({
      store,
      servers: { list: async () => [SERVER, other] },
      flowDeps: {} as never,
      appBaseUrl: "https://admin.example.test",
      flow: (service as never as { flow: McpOAuthFlowCore }).flow,
    });
    const e = await rejects(svc.callback("a1", "s2", cb(good), ADMIN));
    expect(e.statusCode).toBe(400);
    expect(calls).toEqual([]);
    // The right server's callback still completes the sign-in.
    const out = await svc.callback("a1", "s1", cb(good), ADMIN);
    expect(out.status).toBe("connected");
  });

  it("a second start keeps the first request's client", async () => {
    const seen: string[] = [];
    let n = 0;
    const { service, store } = build({
      createState: () => `state-${++n}`,
      exchangeAuthorizationCode: async (input) => {
        seen.push(input.client.clientId);
        return TOKENS;
      },
    });
    await service.start("a1", "s1", { clientId: "cid-a", createdBy: null });
    await service.start("a1", "s1", { clientId: "cid-b", createdBy: null });
    await service.callback(
      "a1",
      "s1",
      cb({ state: "state-1", code: "c", iss: ISSUER }),
      ADMIN,
    );
    expect(seen).toEqual(["cid-a"]);
    expect(store.conn?.clientId).toBe("cid-a");
  });

  it("a denied reconnect leaves the working connection and authType alone", async () => {
    const { service, store } = await started();
    await service.callback("a1", "s1", cb(good), ADMIN);
    const before = { ...store.conn };
    const logLen = store.log.length;
    await service.start("a1", "s1", { clientId: "cid-2", createdBy: null });
    await rejects(
      service.callback(
        "a1",
        "s1",
        cb({ state: "state-1", iss: ISSUER, error: "access_denied" }),
        ADMIN,
      ),
    );
    expect(store.conn).toEqual(before);
    expect(store.log.slice(logLen)).toEqual(["createRequest"]);
  });

  it("a failed exchange stores nothing and leaks no code", async () => {
    const { service, store } = build({
      exchangeAuthorizationCode: async () => {
        throw new McpOAuthError(
          "token_request_failed",
          "token endpoint returned 400 (invalid_grant)",
        );
      },
    });
    await service.start("a1", "s1", { clientId: "cid", createdBy: null });
    const e = await rejects(service.callback("a1", "s1", cb(good), ADMIN));
    expect(e.statusCode).toBe(502);
    expect(e.message).not.toContain("code-1");
    expect(store.log).not.toContain("saveTokens");
    expect(store.log).not.toContain("saveConnection");
    expect(store.log).not.toContain("authType:oauth");
    expect(store.conn).toBeNull();
  });
});

describe("callback completer", () => {
  const good = { state: "state-1", code: "code-1", iss: ISSUER };

  async function startedBy(createdBy: string | null) {
    const ctx = build();
    await ctx.service.start("a1", "s1", { clientId: "cid", createdBy });
    return ctx;
  }

  it("lets the user who started the sign-in finish it", async () => {
    const { service } = await startedBy("Me@Example.com");
    const out = await service.callback("a1", "s1", cb(good), {
      email: "me@example.com",
    });
    expect(out.status).toBe("connected");
  });

  it.each([
    ["another user", { email: "other@example.com" }],
    ["another user who is an admin", { email: "o@example.com", isAdmin: true }],
    ["a non-user admin caller", { isAdmin: true }],
    ["no completer", undefined],
  ])("refuses %s and stores nothing", async (_label, completer) => {
    const { service, store, calls } = await startedBy("me@example.com");
    const e = await rejects(service.callback("a1", "s1", cb(good), completer));
    expect(e.statusCode).toBe(403);
    expect(calls).toEqual([]);
    expect(store.log).toEqual(["createRequest"]);
  });

  it("lets only a platform admin finish a non-user sign-in", async () => {
    const refused = await startedBy(null);
    const e = await rejects(
      refused.service.callback("a1", "s1", cb(good), {
        email: "me@example.com",
      }),
    );
    expect(e.statusCode).toBe(403);
    expect(refused.calls).toEqual([]);

    const allowed = await startedBy(null);
    const out = await allowed.service.callback("a1", "s1", cb(good), {
      email: "root@example.com",
      isAdmin: true,
    });
    expect(out.status).toBe("connected");
  });
});

describe("disconnect", () => {
  async function connected(over: Partial<McpOAuthFlowCore> = {}) {
    const ctx = build(over);
    await ctx.service.start("a1", "s1", { clientId: "cid", createdBy: null });
    await ctx.service.callback(
      "a1",
      "s1",
      cb({ state: "state-1", code: "c", iss: ISSUER }),
      ADMIN,
    );
    return ctx;
  }

  it("revokes both tokens then deletes", async () => {
    const { service, store, calls } = await connected();
    const out = await service.disconnect("a1", "s1");
    expect(out).toEqual({
      disconnected: true,
      revoked: true,
      revokeError: null,
    });
    expect(calls.filter((c) => c === "revoke")).toHaveLength(2);
    expect(store.conn).toBeNull();
    expect(store.log.at(-1)).toBe("authType:header");
  });

  it("deletes the tokens even when revoke fails, and says so", async () => {
    const { service, store } = await connected({
      revokeToken: async () => {
        throw new McpOAuthError(
          "token_request_failed",
          "revocation endpoint returned 500",
        );
      },
    });
    const out = await service.disconnect("a1", "s1");
    expect(out.revoked).toBe(false);
    expect(out.revokeError).toBe("revocation endpoint returned 500");
    expect(store.conn).toBeNull();
  });

  it("deletes even when provider metadata cannot be fetched", async () => {
    const ctx = await connected();
    (
      ctx.service as never as { flow: McpOAuthFlowCore }
    ).flow.fetchAuthorizationServerMetadata = async () => {
      throw new TypeError("fetch failed");
    };
    const out = await ctx.service.disconnect("a1", "s1");
    expect(out.revokeError).toBe("could not reach the authorization server");
    expect(ctx.store.conn).toBeNull();
  });

  it("is 404 without a connection", async () => {
    const { service } = build();
    expect((await rejects(service.disconnect("a1", "s1"))).statusCode).toBe(
      404,
    );
  });
});

describe("redirectUri", () => {
  it("defaults to the API callback route", () => {
    const { service } = build();
    expect(service.redirectUri("a1", "s 1")).toBe(
      "https://admin.example.test/agents/a1/mcp-servers/s%201/oauth/callback",
    );
  });

  it("uses callbackBasePath for the UI callback route", () => {
    const svc = new McpOAuthConnectService({
      store: makeStore(),
      servers: { list: async () => [SERVER] },
      flowDeps: {} as never,
      appBaseUrl: "https://admin.example.test/",
      callbackBasePath: "/admin/agents/",
    });
    expect(svc.redirectUri("a1", "s1")).toBe(
      "https://admin.example.test/admin/agents/a1/mcp-servers/s1/oauth/callback",
    );
  });
});
