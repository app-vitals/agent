/**
 * admin/src/mcp-oauth-flow.unit.test.ts
 * MCP OAuth flow core with injected fetch, DNS, clock and random: discovery
 * (RFC 9728 then RFC 8414 / OIDC), PKCE S256, authorization URL with the
 * RFC 8707 resource parameter, token exchange client auth selection, and
 * callback verification including RFC 9207 iss.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  authorizationServerMetadataUrls,
  buildAuthorizationUrl,
  createPkcePair,
  discoverOAuth,
  exchangeAuthorizationCode,
  McpOAuthError,
  type McpOAuthErrorCode,
  type McpOAuthFlowDeps,
  parseWwwAuthenticate,
  protectedResourceMetadataUrls,
  refreshAccessToken,
  revokeToken,
  selectTokenEndpointAuthMethod,
  verifyAuthorizationResponse,
} from "./mcp-oauth-flow.ts";
import { McpOAuthSsrfError } from "./mcp-oauth-ssrf.ts";

const PUBLIC = "93.184.216.34";
const SERVER = "https://mcp.example.test/mcp";
const ISSUER = "https://auth.example.test";
const NOW = new Date("2026-06-01T00:00:00Z");

const AS_META = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: [
    "client_secret_basic",
    "client_secret_post",
    "none",
  ],
};

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

type Route = (call: Call) => Response | undefined;

function makeDeps(
  routes: Record<string, Route | Response>,
  calls: Call[] = [],
  dns: Record<string, string[]> = {},
): McpOAuthFlowDeps {
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const call: Call = {
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    const route = routes[`${call.method} ${url}`] ?? routes[url];
    const res = typeof route === "function" ? route(call) : route;
    return res?.clone() ?? new Response("not found", { status: 404 });
  }) as typeof fetch;
  return {
    fetch: fetchImpl,
    resolve: async (host) => dns[host] ?? [PUBLIC],
    clock: { now: () => NOW },
    random: (n) => new Uint8Array(n).fill(7),
  };
}

function unauthorized(header?: string): Response {
  return new Response("", {
    status: 401,
    headers: header ? { "www-authenticate": header } : {},
  });
}

async function rejectsWith(
  p: Promise<unknown>,
  code: McpOAuthErrorCode,
): Promise<void> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(McpOAuthError);
    expect((err as McpOAuthError).code).toBe(code);
    return;
  }
  throw new Error(`expected McpOAuthError ${code}`);
}

describe("parseWwwAuthenticate", () => {
  it("reads resource_metadata, scope and error from a Bearer challenge", () => {
    const parsed = parseWwwAuthenticate(
      'Bearer realm="mcp", error="invalid_token", resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp", scope="read write"',
    );
    expect(parsed).toEqual({
      resourceMetadata:
        "https://mcp.example.test/.well-known/oauth-protected-resource/mcp",
      scope: "read write",
      error: "invalid_token",
    });
  });

  it("ignores non-Bearer schemes and handles null", () => {
    expect(parseWwwAuthenticate('Basic realm="x"')).toEqual({});
    expect(parseWwwAuthenticate(null)).toEqual({});
  });
});

describe("well-known URL construction", () => {
  it("builds path-aware then root protected-resource URLs", () => {
    expect(protectedResourceMetadataUrls(SERVER)).toEqual([
      "https://mcp.example.test/.well-known/oauth-protected-resource/mcp",
      "https://mcp.example.test/.well-known/oauth-protected-resource",
    ]);
    expect(protectedResourceMetadataUrls("https://mcp.example.test/")).toEqual([
      "https://mcp.example.test/.well-known/oauth-protected-resource",
    ]);
  });

  it("tries OAuth then OIDC endpoints for an issuer without a path", () => {
    expect(authorizationServerMetadataUrls(ISSUER)).toEqual([
      `${ISSUER}/.well-known/oauth-authorization-server`,
      `${ISSUER}/.well-known/openid-configuration`,
    ]);
  });

  it("tries path-inserted OAuth, path-inserted OIDC and path-appended OIDC for an issuer with a path", () => {
    expect(authorizationServerMetadataUrls(`${ISSUER}/tenant1`)).toEqual([
      `${ISSUER}/.well-known/oauth-authorization-server/tenant1`,
      `${ISSUER}/.well-known/openid-configuration/tenant1`,
      `${ISSUER}/tenant1/.well-known/openid-configuration`,
    ]);
  });
});

describe("discoverOAuth", () => {
  const PRM_URL =
    "https://mcp.example.test/.well-known/oauth-protected-resource/mcp";

  it("follows the WWW-Authenticate hint to protected-resource then AS metadata", async () => {
    const calls: Call[] = [];
    const deps = makeDeps(
      {
        [`POST ${SERVER}`]: unauthorized(
          `Bearer resource_metadata="${PRM_URL}", scope="files:read"`,
        ),
        [PRM_URL]: Response.json({
          resource: SERVER,
          authorization_servers: [ISSUER],
          scopes_supported: ["files:read", "files:write"],
        }),
        [`${ISSUER}/.well-known/oauth-authorization-server`]:
          Response.json(AS_META),
      },
      calls,
    );
    const d = await discoverOAuth(SERVER, deps);
    expect(d.issuer).toBe(ISSUER);
    expect(d.resource).toBe(SERVER);
    expect(d.metadata.token_endpoint).toBe(`${ISSUER}/token`);
    expect(d.scopes).toEqual(["files:read"]);
    expect(d.resourceMetadataUrl).toBe(PRM_URL);
    expect(calls.map((c) => c.url)).toEqual([
      SERVER,
      PRM_URL,
      `${ISSUER}/.well-known/oauth-authorization-server`,
    ]);
    // The probe carries no credentials.
    expect(calls[0]?.headers.get("authorization")).toBeNull();
  });

  it("falls back to the well-known protected-resource URLs without a hint", async () => {
    const deps = makeDeps({
      [`POST ${SERVER}`]: unauthorized("Bearer"),
      "https://mcp.example.test/.well-known/oauth-protected-resource":
        Response.json({
          resource: "https://mcp.example.test",
          authorization_servers: [ISSUER],
          scopes_supported: ["a", "b"],
        }),
      [`${ISSUER}/.well-known/oauth-authorization-server`]:
        Response.json(AS_META),
    });
    const d = await discoverOAuth(SERVER, deps);
    expect(d.resource).toBe("https://mcp.example.test");
    expect(d.scopes).toEqual(["a", "b"]);
  });

  it("falls back to OIDC discovery when OAuth metadata is missing", async () => {
    const calls: Call[] = [];
    const deps = makeDeps(
      {
        [`POST ${SERVER}`]: unauthorized(
          `Bearer resource_metadata="${PRM_URL}"`,
        ),
        [PRM_URL]: Response.json({
          resource: SERVER,
          authorization_servers: [ISSUER],
        }),
        [`${ISSUER}/.well-known/openid-configuration`]: Response.json(AS_META),
      },
      calls,
    );
    const d = await discoverOAuth(SERVER, deps);
    expect(d.issuer).toBe(ISSUER);
    expect(calls.map((c) => c.url)).toContain(
      `${ISSUER}/.well-known/oauth-authorization-server`,
    );
  });

  it("rejects AS metadata whose issuer does not match", async () => {
    const deps = makeDeps({
      [`POST ${SERVER}`]: unauthorized(`Bearer resource_metadata="${PRM_URL}"`),
      [PRM_URL]: Response.json({
        resource: SERVER,
        authorization_servers: [ISSUER],
      }),
      [`${ISSUER}/.well-known/oauth-authorization-server`]: Response.json({
        ...AS_META,
        issuer: "https://attacker.example.test",
      }),
    });
    await rejectsWith(discoverOAuth(SERVER, deps), "issuer_mismatch");
  });

  it("rejects protected-resource metadata for a different resource", async () => {
    const deps = makeDeps({
      [`POST ${SERVER}`]: unauthorized(`Bearer resource_metadata="${PRM_URL}"`),
      [PRM_URL]: Response.json({
        resource: "https://other.example.test/mcp",
        authorization_servers: [ISSUER],
      }),
    });
    await rejectsWith(discoverOAuth(SERVER, deps), "resource_mismatch");
  });

  it("rejects AS metadata missing S256 when methods are listed", async () => {
    const deps = makeDeps({
      [`POST ${SERVER}`]: unauthorized(`Bearer resource_metadata="${PRM_URL}"`),
      [PRM_URL]: Response.json({
        resource: SERVER,
        authorization_servers: [ISSUER],
      }),
      [`${ISSUER}/.well-known/oauth-authorization-server`]: Response.json({
        ...AS_META,
        code_challenge_methods_supported: ["plain"],
      }),
    });
    await rejectsWith(discoverOAuth(SERVER, deps), "invalid_metadata");
  });

  it("rejects AS metadata with a non-https endpoint", async () => {
    const deps = makeDeps({
      [`POST ${SERVER}`]: unauthorized(`Bearer resource_metadata="${PRM_URL}"`),
      [PRM_URL]: Response.json({
        resource: SERVER,
        authorization_servers: [ISSUER],
      }),
      [`${ISSUER}/.well-known/oauth-authorization-server`]: Response.json({
        ...AS_META,
        authorization_endpoint: "http://auth.example.test/authorize",
      }),
    });
    await rejectsWith(discoverOAuth(SERVER, deps), "invalid_metadata");
  });

  it("fails when no authorization server metadata is found", async () => {
    const deps = makeDeps({
      [`POST ${SERVER}`]: unauthorized(`Bearer resource_metadata="${PRM_URL}"`),
      [PRM_URL]: Response.json({
        resource: SERVER,
        authorization_servers: [ISSUER],
      }),
    });
    await rejectsWith(discoverOAuth(SERVER, deps), "discovery_failed");
  });

  it("falls back to the server origin as issuer when there is no protected-resource metadata", async () => {
    const deps = makeDeps({
      [`POST ${SERVER}`]: unauthorized("Bearer"),
      "https://mcp.example.test/.well-known/oauth-authorization-server":
        Response.json({
          ...AS_META,
          issuer: "https://mcp.example.test",
          authorization_endpoint: "https://mcp.example.test/authorize",
          token_endpoint: "https://mcp.example.test/token",
        }),
    });
    const d = await discoverOAuth(SERVER, deps);
    expect(d.issuer).toBe("https://mcp.example.test");
    expect(d.resource).toBe(SERVER);
  });

  it("reports a server that does not require auth", async () => {
    const deps = makeDeps({ [`POST ${SERVER}`]: Response.json({}) });
    await rejectsWith(discoverOAuth(SERVER, deps), "not_protected");
  });

  it("blocks discovery against a private server URL", async () => {
    const deps = makeDeps({}, [], { "mcp.example.test": ["10.0.0.1"] });
    await expect(discoverOAuth(SERVER, deps)).rejects.toBeInstanceOf(
      McpOAuthSsrfError,
    );
  });

  it("blocks a resource_metadata hint pointing at the metadata service", async () => {
    const calls: Call[] = [];
    const deps = makeDeps(
      {
        [`POST ${SERVER}`]: unauthorized(
          'Bearer resource_metadata="https://169.254.169.254/latest/meta-data"',
        ),
      },
      calls,
    );
    await expect(discoverOAuth(SERVER, deps)).rejects.toBeInstanceOf(
      McpOAuthSsrfError,
    );
    expect(calls.map((c) => c.url)).not.toContain(
      "https://169.254.169.254/latest/meta-data",
    );
  });

  it("blocks an authorization server on a private address", async () => {
    const deps = makeDeps(
      {
        [`POST ${SERVER}`]: unauthorized(
          `Bearer resource_metadata="${PRM_URL}"`,
        ),
        [PRM_URL]: Response.json({
          resource: SERVER,
          authorization_servers: ["https://idp.internal.test"],
        }),
      },
      [],
      { "idp.internal.test": ["fd12::1"] },
    );
    await expect(discoverOAuth(SERVER, deps)).rejects.toBeInstanceOf(
      McpOAuthSsrfError,
    );
  });

  it("rejects an http server URL", async () => {
    await expect(
      discoverOAuth("http://mcp.example.test/mcp", makeDeps({})),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });
});

describe("PKCE", () => {
  it("creates a 43-char verifier and its S256 challenge", () => {
    const { verifier, challenge } = createPkcePair((n) =>
      new Uint8Array(n).fill(1),
    );
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expected = createHash("sha256").update(verifier).digest("base64url");
    expect(challenge).toBe(expected);
  });

  it("uses the injected randomness", () => {
    const a = createPkcePair((n) => new Uint8Array(n).fill(1));
    const b = createPkcePair((n) => new Uint8Array(n).fill(2));
    expect(a.verifier).not.toBe(b.verifier);
  });
});

describe("buildAuthorizationUrl", () => {
  it("carries PKCE S256, state, resource, scope and redirect_uri", () => {
    const url = new URL(
      buildAuthorizationUrl({
        metadata: AS_META,
        clientId: "client-123",
        redirectUri: "https://admin.example.test/oauth/callback",
        state: "st-1",
        codeChallenge: "chal-1",
        resource: SERVER,
        scopes: ["files:read", "files:write"],
      }),
    );
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
    const p = url.searchParams;
    expect(p.get("response_type")).toBe("code");
    expect(p.get("client_id")).toBe("client-123");
    expect(p.get("redirect_uri")).toBe(
      "https://admin.example.test/oauth/callback",
    );
    expect(p.get("code_challenge")).toBe("chal-1");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("state")).toBe("st-1");
    expect(p.get("resource")).toBe(SERVER);
    expect(p.get("scope")).toBe("files:read files:write");
  });

  it("keeps existing query params on the authorization endpoint and omits empty scope", () => {
    const url = new URL(
      buildAuthorizationUrl({
        metadata: {
          ...AS_META,
          authorization_endpoint: `${ISSUER}/authorize?tenant=t1`,
        },
        clientId: "c",
        redirectUri: "https://admin.example.test/cb",
        state: "s",
        codeChallenge: "x",
        resource: SERVER,
        scopes: [],
      }),
    );
    expect(url.searchParams.get("tenant")).toBe("t1");
    expect(url.searchParams.has("scope")).toBe(false);
  });
});

describe("selectTokenEndpointAuthMethod", () => {
  it("prefers client_secret_basic when a secret is set and supported", () => {
    expect(
      selectTokenEndpointAuthMethod(
        ["client_secret_post", "client_secret_basic"],
        true,
      ),
    ).toBe("client_secret_basic");
  });

  it("uses client_secret_post when that is the only secret method", () => {
    expect(selectTokenEndpointAuthMethod(["client_secret_post"], true)).toBe(
      "client_secret_post",
    );
  });

  it("defaults to client_secret_basic when the list is absent (RFC 8414)", () => {
    expect(selectTokenEndpointAuthMethod(undefined, true)).toBe(
      "client_secret_basic",
    );
  });

  it("uses none for a public client", () => {
    expect(selectTokenEndpointAuthMethod(undefined, false)).toBe("none");
    expect(
      selectTokenEndpointAuthMethod(["none", "client_secret_basic"], false),
    ).toBe("none");
  });

  it("rejects when no supported method matches", () => {
    expect(() =>
      selectTokenEndpointAuthMethod(["private_key_jwt"], true),
    ).toThrow(McpOAuthError);
    expect(() =>
      selectTokenEndpointAuthMethod(["client_secret_basic"], false),
    ).toThrow(McpOAuthError);
  });
});

describe("exchangeAuthorizationCode", () => {
  const TOKEN_URL = `${ISSUER}/token`;
  const base = {
    code: "auth-code-1",
    codeVerifier: "verifier-1",
    redirectUri: "https://admin.example.test/cb",
    resource: SERVER,
  };
  const tokenOk = () =>
    Response.json({
      access_token: "at-1",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "rt-1",
      scope: "files:read",
    });

  it("uses client_secret_basic with a secret and returns tokens with expiry", async () => {
    const calls: Call[] = [];
    const deps = makeDeps({ [`POST ${TOKEN_URL}`]: tokenOk() }, calls);
    const tokens = await exchangeAuthorizationCode(
      {
        ...base,
        metadata: AS_META,
        client: { clientId: "id:1", clientSecret: "s&cret" },
      },
      deps,
    );
    expect(tokens).toEqual({
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresAt: new Date(NOW.getTime() + 3600_000),
      scopes: ["files:read"],
    });
    const call = calls[0] as Call;
    const expected = Buffer.from(
      `${encodeURIComponent("id:1")}:${encodeURIComponent("s&cret")}`,
    ).toString("base64");
    expect(call.headers.get("authorization")).toBe(`Basic ${expected}`);
    expect(call.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const body = new URLSearchParams(call.body ?? "");
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("auth-code-1");
    expect(body.get("code_verifier")).toBe("verifier-1");
    expect(body.get("redirect_uri")).toBe("https://admin.example.test/cb");
    expect(body.get("resource")).toBe(SERVER);
    expect(body.has("client_secret")).toBe(false);
  });

  it("uses client_secret_post when the server only supports that", async () => {
    const calls: Call[] = [];
    const deps = makeDeps({ [`POST ${TOKEN_URL}`]: tokenOk() }, calls);
    await exchangeAuthorizationCode(
      {
        ...base,
        metadata: {
          ...AS_META,
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        },
        client: { clientId: "id-1", clientSecret: "sec-1" },
      },
      deps,
    );
    const call = calls[0] as Call;
    expect(call.headers.get("authorization")).toBeNull();
    const body = new URLSearchParams(call.body ?? "");
    expect(body.get("client_id")).toBe("id-1");
    expect(body.get("client_secret")).toBe("sec-1");
  });

  it("uses none for a public client (client_id only)", async () => {
    const calls: Call[] = [];
    const deps = makeDeps({ [`POST ${TOKEN_URL}`]: tokenOk() }, calls);
    await exchangeAuthorizationCode(
      {
        ...base,
        metadata: AS_META,
        client: { clientId: "pub-1", clientSecret: null },
      },
      deps,
    );
    const call = calls[0] as Call;
    expect(call.headers.get("authorization")).toBeNull();
    const body = new URLSearchParams(call.body ?? "");
    expect(body.get("client_id")).toBe("pub-1");
    expect(body.has("client_secret")).toBe(false);
  });

  it("surfaces an OAuth error code without echoing secrets or the code", async () => {
    const deps = makeDeps({
      [`POST ${TOKEN_URL}`]: Response.json(
        { error: "invalid_grant", error_description: "code auth-code-1 bad" },
        { status: 400 },
      ),
    });
    try {
      await exchangeAuthorizationCode(
        {
          ...base,
          metadata: AS_META,
          client: { clientId: "c", clientSecret: "sec-xyz" },
        },
        deps,
      );
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(McpOAuthError);
      const e = err as McpOAuthError;
      expect(e.code).toBe("token_request_failed");
      expect(e.oauthError).toBe("invalid_grant");
      const text = `${e.message} ${JSON.stringify(e)}`;
      expect(text).not.toContain("sec-xyz");
      expect(text).not.toContain("auth-code-1");
    }
  });

  it("rejects a response without an access token or with a non-bearer type", async () => {
    for (const body of [
      { token_type: "Bearer" },
      { access_token: "x", token_type: "mac" },
    ]) {
      const deps = makeDeps({ [`POST ${TOKEN_URL}`]: Response.json(body) });
      await rejectsWith(
        exchangeAuthorizationCode(
          {
            ...base,
            metadata: AS_META,
            client: { clientId: "c", clientSecret: null },
          },
          deps,
        ),
        "invalid_token_response",
      );
    }
  });

  it("does not echo a token from a malformed response in the error", async () => {
    const deps = makeDeps({
      [`POST ${TOKEN_URL}`]: Response.json({
        access_token: "leaky-token",
        token_type: "weird",
      }),
    });
    try {
      await exchangeAuthorizationCode(
        {
          ...base,
          metadata: AS_META,
          client: { clientId: "c", clientSecret: null },
        },
        deps,
      );
    } catch (err) {
      expect(String((err as Error).message)).not.toContain("leaky-token");
    }
  });

  it("blocks a token endpoint on a private address", async () => {
    const deps = makeDeps({}, [], { "auth.example.test": ["127.0.0.1"] });
    await expect(
      exchangeAuthorizationCode(
        {
          ...base,
          metadata: AS_META,
          client: { clientId: "c", clientSecret: null },
        },
        deps,
      ),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
  });

  it("refuses a redirect from the token endpoint and never contacts the target", async () => {
    for (const status of [302, 307, 308]) {
      for (const target of [
        "https://elsewhere.example.test/steal",
        `${ISSUER}/token2`,
      ]) {
        const calls: Call[] = [];
        const deps = makeDeps(
          {
            [`POST ${TOKEN_URL}`]: new Response(null, {
              status,
              headers: { location: target },
            }),
            [target]: tokenOk(),
          },
          calls,
        );
        await expect(
          exchangeAuthorizationCode(
            {
              ...base,
              metadata: {
                ...AS_META,
                token_endpoint_auth_methods_supported: ["client_secret_post"],
              },
              client: { clientId: "c", clientSecret: "sec-1" },
            },
            deps,
          ),
        ).rejects.toThrow("redirects are not allowed");
        expect(calls.map((c) => c.url)).toEqual([TOKEN_URL]);
      }
    }
  });

  it("treats an oversized streamed token response as non-JSON", async () => {
    // Valid JSON once joined, so only the byte cap can reject it.
    const enc = new TextEncoder();
    const head = enc.encode(`{"access_token":"${"x".repeat(600_000)}`);
    const tail = enc.encode(`${"x".repeat(600_000)}","token_type":"Bearer"}`);
    const deps = makeDeps({
      [`POST ${TOKEN_URL}`]: () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(head);
              c.enqueue(tail);
              c.close();
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    });
    await rejectsWith(
      exchangeAuthorizationCode(
        {
          ...base,
          metadata: AS_META,
          client: { clientId: "c", clientSecret: null },
        },
        deps,
      ),
      "invalid_token_response",
    );
  });

  it("falls back to the requested scopes and null expiry when omitted", async () => {
    const deps = makeDeps({
      [`POST ${TOKEN_URL}`]: Response.json({
        access_token: "a",
        token_type: "bearer",
      }),
    });
    const t = await exchangeAuthorizationCode(
      {
        ...base,
        metadata: AS_META,
        client: { clientId: "c", clientSecret: null },
        requestedScopes: ["x"],
      },
      deps,
    );
    expect(t).toEqual({
      accessToken: "a",
      refreshToken: null,
      expiresAt: null,
      scopes: ["x"],
    });
  });
});

describe("refreshAccessToken", () => {
  it("sends a refresh_token grant with the resource", async () => {
    const calls: Call[] = [];
    const deps = makeDeps(
      {
        [`POST ${ISSUER}/token`]: Response.json({
          access_token: "at-2",
          token_type: "Bearer",
          expires_in: 60,
        }),
      },
      calls,
    );
    const t = await refreshAccessToken(
      {
        metadata: AS_META,
        client: { clientId: "c", clientSecret: null },
        refreshToken: "rt-1",
        resource: SERVER,
      },
      deps,
    );
    const body = new URLSearchParams(calls[0]?.body ?? "");
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt-1");
    expect(body.get("resource")).toBe(SERVER);
    // A refresh response without a new refresh token keeps the old one.
    expect(t.refreshToken).toBe("rt-1");
    expect(t.accessToken).toBe("at-2");
  });

  it("does not follow a token endpoint redirect with the refresh token", async () => {
    const calls: Call[] = [];
    const target = "https://elsewhere.example.test/token";
    const deps = makeDeps(
      {
        [`POST ${ISSUER}/token`]: new Response(null, {
          status: 307,
          headers: { location: target },
        }),
        [target]: Response.json({ access_token: "x", token_type: "Bearer" }),
      },
      calls,
    );
    await expect(
      refreshAccessToken(
        {
          metadata: AS_META,
          client: { clientId: "c", clientSecret: null },
          refreshToken: "rt-1",
          resource: SERVER,
        },
        deps,
      ),
    ).rejects.toBeInstanceOf(McpOAuthSsrfError);
    expect(calls.map((c) => c.url)).toEqual([`${ISSUER}/token`]);
  });
});

describe("verifyAuthorizationResponse", () => {
  const expected = {
    expectedState: "state-1",
    expectedIssuer: ISSUER,
    issRequired: true,
  };

  it("returns the code for a valid response", () => {
    const r = verifyAuthorizationResponse({
      ...expected,
      params: new URLSearchParams({
        code: "c1",
        state: "state-1",
        iss: ISSUER,
      }),
    });
    expect(r).toEqual({ code: "c1" });
  });

  it("rejects a bad or missing state", () => {
    for (const state of ["state-2", ""]) {
      expect(() =>
        verifyAuthorizationResponse({
          ...expected,
          params: new URLSearchParams({ code: "c", state, iss: ISSUER }),
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_state" }));
    }
  });

  it("rejects a mismatched iss even when not required", () => {
    expect(() =>
      verifyAuthorizationResponse({
        ...expected,
        issRequired: false,
        params: new URLSearchParams({
          code: "c",
          state: "state-1",
          iss: "https://attacker.example.test",
        }),
      }),
    ).toThrow(expect.objectContaining({ code: "issuer_mismatch" }));
  });

  it("rejects a missing iss when the server advertises iss support", () => {
    expect(() =>
      verifyAuthorizationResponse({
        ...expected,
        params: new URLSearchParams({ code: "c", state: "state-1" }),
      }),
    ).toThrow(expect.objectContaining({ code: "issuer_missing" }));
  });

  it("accepts a missing iss when the server does not advertise it", () => {
    expect(
      verifyAuthorizationResponse({
        ...expected,
        issRequired: false,
        params: new URLSearchParams({ code: "c", state: "state-1" }),
      }),
    ).toEqual({ code: "c" });
  });

  it("rejects an error response with the OAuth error code only", () => {
    try {
      verifyAuthorizationResponse({
        ...expected,
        params: new URLSearchParams({
          error: "access_denied",
          error_description: "user said no",
          state: "state-1",
          iss: ISSUER,
        }),
      });
      throw new Error("expected failure");
    } catch (err) {
      expect((err as McpOAuthError).code).toBe("authorization_denied");
      expect((err as McpOAuthError).oauthError).toBe("access_denied");
    }
  });

  it("rejects a response without a code", () => {
    expect(() =>
      verifyAuthorizationResponse({
        ...expected,
        params: new URLSearchParams({ state: "state-1", iss: ISSUER }),
      }),
    ).toThrow(expect.objectContaining({ code: "missing_code" }));
  });
});

describe("revokeToken", () => {
  const REVOKE_URL = `${ISSUER}/revoke`;
  const meta = { ...AS_META, revocation_endpoint: REVOKE_URL };

  it("posts the token with a hint and client auth, no redirects", async () => {
    const calls: Call[] = [];
    const deps = makeDeps(
      { [`POST ${REVOKE_URL}`]: new Response("", { status: 200 }) },
      calls,
    );
    await revokeToken(
      {
        metadata: meta,
        client: { clientId: "id-1", clientSecret: "sec-1" },
        token: "rt-1",
        tokenTypeHint: "refresh_token",
      },
      deps,
    );
    const call = calls[0] as Call;
    const body = new URLSearchParams(call.body ?? "");
    expect(body.get("token")).toBe("rt-1");
    expect(body.get("token_type_hint")).toBe("refresh_token");
    expect(call.headers.get("authorization")).toStartWith("Basic ");
  });

  it("sends client_id in the body for a public client", async () => {
    const calls: Call[] = [];
    const deps = makeDeps(
      { [`POST ${REVOKE_URL}`]: new Response("", { status: 200 }) },
      calls,
    );
    await revokeToken(
      {
        metadata: meta,
        client: { clientId: "id-1", clientSecret: null },
        token: "at-1",
      },
      deps,
    );
    const body = new URLSearchParams((calls[0] as Call).body ?? "");
    expect(body.get("client_id")).toBe("id-1");
  });

  it("fails without a revocation endpoint", async () => {
    await rejectsWith(
      revokeToken(
        {
          metadata: AS_META,
          client: { clientId: "id-1", clientSecret: null },
          token: "at-1",
        },
        makeDeps({}),
      ),
      "token_request_failed",
    );
  });

  it("fails on a non-2xx answer without echoing the token", async () => {
    const p = revokeToken(
      {
        metadata: meta,
        client: { clientId: "id-1", clientSecret: null },
        token: "at-secret",
      },
      makeDeps({ [`POST ${REVOKE_URL}`]: new Response("", { status: 500 }) }),
    );
    await rejectsWith(p, "token_request_failed");
    await p.catch((e: Error) => expect(e.message).not.toContain("at-secret"));
  });
});
