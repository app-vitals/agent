/**
 * admin/src/mcp-oauth-dcr.unit.test.ts
 * Dynamic Client Registration: request shape, reuse, secret handling and the
 * full manual > CIMD > DCR selection order, with injected fetch and DNS.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { cimdClientStrategy } from "./mcp-oauth-cimd.ts";
import {
  type DcrClientCache,
  dcrAuthMethod,
  dcrClientStrategy,
  storeDcrClientCache,
} from "./mcp-oauth-dcr.ts";
import {
  type AuthorizationServerMetadata,
  McpOAuthError,
  selectTokenEndpointAuthMethod,
} from "./mcp-oauth-flow.ts";
import {
  type McpOAuthClientRegistration,
  type McpOAuthRegistrationContext,
  manualClientStrategy,
  selectRegistrationStrategy,
} from "./mcp-oauth-registration.ts";
import type { McpOAuthStore } from "./mcp-oauth-store.ts";

const REDIRECT = "https://admin.example.com/oauth/callback";
const SECRET = "cs-made-up-registered-secret";

function ctx(
  extra: Partial<AuthorizationServerMetadata> = {},
  scopes: string[] = [],
  redirectUri: string = REDIRECT,
): McpOAuthRegistrationContext {
  return {
    metadata: {
      issuer: "https://auth.example.test",
      authorization_endpoint: "https://auth.example.test/authorize",
      token_endpoint: "https://auth.example.test/token",
      registration_endpoint: "https://auth.example.test/register",
      ...extra,
    },
    redirectUri,
    scopes,
  };
}

function memoryCache(): DcrClientCache & {
  saved: McpOAuthClientRegistration[];
} {
  const saved: McpOAuthClientRegistration[] = [];
  return {
    saved,
    get: async () => saved[0] ?? null,
    put: async (_c, r) => {
      saved.push(r);
    },
  };
}

function harness(
  respond: () => Response,
  cache: DcrClientCache = memoryCache(),
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const strategy = dcrClientStrategy({
    cache,
    resolve: async () => ["93.184.216.34"],
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return respond();
    }) as unknown as typeof fetch,
  });
  return { strategy, calls };
}

const created = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 201 });

describe("dcrClientStrategy", () => {
  it("is applicable only with a registration endpoint", () => {
    const { strategy } = harness(() => created({}));
    expect(strategy.isApplicable(ctx())).toBe(true);
    expect(
      strategy.isApplicable(ctx({ registration_endpoint: undefined })),
    ).toBe(false);
  });

  it("registers a public client with the callback as the only redirect", async () => {
    const cache = memoryCache();
    const { strategy, calls } = harness(
      () => created({ client_id: "dyn-1" }),
      cache,
    );
    const reg = await strategy.register(
      ctx({ token_endpoint_auth_methods_supported: ["none"] }, [
        "read",
        "write",
      ]),
    );
    expect(reg).toEqual({ kind: "dcr", clientId: "dyn-1", clientSecret: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://auth.example.test/register");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      client_name: "Shipwright Admin",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "read write",
    });
    expect(cache.saved).toEqual([reg]);
  });

  it("returns the issued secret for a confidential client", async () => {
    const { strategy } = harness(() =>
      created({ client_id: "dyn-2", client_secret: SECRET }),
    );
    const reg = await strategy.register(
      ctx({ token_endpoint_auth_methods_supported: ["client_secret_post"] }),
    );
    expect(reg.clientSecret).toBe(SECRET);
  });

  it("registers once and reuses the stored client", async () => {
    const cache = memoryCache();
    const { strategy, calls } = harness(
      () => created({ client_id: "dyn-3", client_secret: SECRET }),
      cache,
    );
    const first = await strategy.register(ctx());
    const second = await strategy.register(ctx());
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
  });

  it("rejects bad responses without echoing the body or any secret", async () => {
    const cases: Response[] = [
      new Response(`denied ${SECRET}`, { status: 400 }),
      new Response(`not json ${SECRET}`, { status: 201 }),
      created({ client_secret: SECRET }),
      created({ client_id: "bad\nid", client_secret: SECRET }),
      created({ client_id: "ok", client_secret: 42 }),
      created({ client_id: "x".repeat(300), client_secret: SECRET }),
    ];
    const log = spyOn(console, "log");
    const err = spyOn(console, "error");
    for (const res of cases) {
      const { strategy } = harness(() => res);
      const e = await strategy.register(ctx()).catch((x) => x);
      expect(e).toBeInstanceOf(McpOAuthError);
      expect((e as McpOAuthError).code).toBe("invalid_client");
      expect((e as Error).message).not.toContain(SECRET);
    }
    expect(log).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    log.mockRestore();
    err.mockRestore();
  });

  it("refuses an oversized declared Content-Length before reading", async () => {
    // A small, valid body: only the declared length can trip the cap.
    const { strategy } = harness(
      () =>
        new Response(JSON.stringify({ client_id: "ok" }), {
          status: 201,
          headers: { "content-length": String(64 * 1024 + 1) },
        }),
    );
    const e = await strategy.register(ctx()).catch((x) => x);
    expect((e as McpOAuthError).code).toBe("invalid_client");
    expect((e as Error).message).toContain("too large");
  });

  it("stops reading a streamed body once it passes 64 KiB", async () => {
    let sent = 0;
    const chunk = new Uint8Array(16 * 1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const { strategy } = harness(() => new Response(body, { status: 201 }));
    const e = await strategy.register(ctx()).catch((x) => x);
    expect((e as McpOAuthError).code).toBe("invalid_client");
    expect((e as Error).message).toContain("too large");
    expect(sent).toBeLessThanOrEqual(6 * chunk.byteLength);
  });

  it("caps by bytes, not UTF-16 code units", async () => {
    // 30,000 three-byte characters: ~90 KB of UTF-8 but only 30,000 units.
    const json = JSON.stringify({
      client_id: "ok",
      pad: "\u20ac".repeat(30_000),
    });
    expect(json.length).toBeLessThan(64 * 1024);
    const { strategy } = harness(() => new Response(json, { status: 201 }));
    const e = await strategy.register(ctx()).catch((x) => x);
    expect((e as Error).message).toContain("too large");
  });

  it("accepts a multi-byte body under the cap", async () => {
    const { strategy } = harness(() =>
      created({ client_id: "dyn-\u20ac", client_name: "\u20ac".repeat(100) }),
    );
    const reg = await strategy.register(ctx());
    expect(reg.clientId).toBe("dyn-\u20ac");
  });

  it("fails cleanly when the endpoint is unsafe or unreachable", async () => {
    const strategy = dcrClientStrategy({
      cache: memoryCache(),
      resolve: async () => ["127.0.0.1"],
      fetch: (async () =>
        created({ client_id: "x" })) as unknown as typeof fetch,
    });
    const e = await strategy.register(ctx()).catch((x) => x);
    expect((e as McpOAuthError).code).toBe("invalid_client");
  });

  it("refuses redirects from the registration endpoint", async () => {
    const { strategy } = harness(
      () =>
        new Response(null, {
          status: 307,
          headers: { location: "https://other.example.test/register" },
        }),
    );
    const e = await strategy.register(ctx()).catch((x) => x);
    expect((e as McpOAuthError).code).toBe("invalid_client");
  });
});

describe("dcrAuthMethod", () => {
  it("prefers none, then basic, then post, defaulting to basic", () => {
    expect(dcrAuthMethod(["client_secret_basic", "none"])).toBe("none");
    expect(dcrAuthMethod(["client_secret_post", "client_secret_basic"])).toBe(
      "client_secret_basic",
    );
    expect(dcrAuthMethod(["client_secret_post"])).toBe("client_secret_post");
    expect(dcrAuthMethod(["client_secret_basic"])).toBe("client_secret_basic");
    expect(dcrAuthMethod(undefined)).toBe("client_secret_basic");
  });

  it("registers the secret method the token request will use", () => {
    const lists: (string[] | undefined)[] = [
      undefined,
      ["client_secret_basic"],
      ["client_secret_post"],
      ["client_secret_post", "client_secret_basic"],
      ["client_secret_basic", "client_secret_post"],
      ["private_key_jwt", "client_secret_post"],
    ];
    for (const list of lists) {
      expect(dcrAuthMethod(list)).toBe(
        selectTokenEndpointAuthMethod(list, true),
      );
    }
  });

  it("refuses a server with no method this client can use", () => {
    const e = (() => {
      try {
        return dcrAuthMethod(["private_key_jwt"]);
      } catch (x) {
        return x;
      }
    })();
    expect(e).toBeInstanceOf(McpOAuthError);
    expect((e as McpOAuthError).code).toBe("unsupported_auth_method");
  });
});

describe("storeDcrClientCache", () => {
  function fakeStore() {
    const rows = new Map<string, Record<string, unknown>>();
    const store = {
      saveConnection: async (id: string, input: Record<string, unknown>) => {
        rows.set(id, input);
      },
      getConnection: async (id: string) => {
        const r = rows.get(id);
        return r
          ? {
              registration: r.registration,
              issuer: r.issuer,
              redirectUri: r.redirectUri ?? null,
            }
          : null;
      },
      getConnectionSecrets: async (id: string) => {
        const r = rows.get(id);
        return r
          ? { clientId: r.clientId, clientSecret: r.clientSecret }
          : null;
      },
    };
    return { store: store as unknown as McpOAuthStore, rows };
  }

  it("saves a dcr connection and reads it back for the same issuer", async () => {
    const { store, rows } = fakeStore();
    const cache = storeDcrClientCache(store, "srv-1");
    expect(await cache.get(ctx())).toBeNull();
    await cache.put(ctx({}, ["read"]), {
      kind: "dcr",
      clientId: "dyn-4",
      clientSecret: SECRET,
    });
    expect(rows.get("srv-1")).toMatchObject({
      registration: "dcr",
      issuer: "https://auth.example.test",
      clientId: "dyn-4",
      clientSecret: SECRET,
      tokenEndpoint: "https://auth.example.test/token",
      redirectUri: REDIRECT,
      scopes: ["read"],
    });
    expect(await cache.get(ctx())).toEqual({
      kind: "dcr",
      clientId: "dyn-4",
      clientSecret: SECRET,
    });
  });

  it("ignores a client registered with a different redirect URI", async () => {
    const { store } = fakeStore();
    const cache = storeDcrClientCache(store, "srv-1");
    await cache.put(ctx(), {
      kind: "dcr",
      clientId: "dyn-5",
      clientSecret: SECRET,
    });
    expect(await cache.get(ctx())).not.toBeNull();
    expect(
      await cache.get(
        ctx({}, [], "https://new-admin.example.com/oauth/callback"),
      ),
    ).toBeNull();
  });

  it("ignores a dcr row with no recorded redirect URI", async () => {
    const { store, rows } = fakeStore();
    const cache = storeDcrClientCache(store, "srv-1");
    rows.set("srv-1", {
      registration: "dcr",
      issuer: "https://auth.example.test",
      clientId: "legacy",
    });
    expect(await cache.get(ctx())).toBeNull();
  });

  it("re-registers through the strategy when the callback URL changed", async () => {
    const { store } = fakeStore();
    const cache = storeDcrClientCache(store, "srv-1");
    let n = 0;
    const { strategy, calls } = harness(
      () => created({ client_id: `dyn-${++n}` }),
      cache,
    );
    const first = await strategy.register(ctx());
    expect((await strategy.register(ctx())).clientId).toBe(first.clientId);
    const moved = "https://new-admin.example.com/oauth/callback";
    const second = await strategy.register(ctx({}, [], moved));
    expect(second.clientId).not.toBe(first.clientId);
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]?.init.body)).redirect_uris).toEqual([
      moved,
    ]);
  });

  it.each([
    { hasAccessToken: true, hasRefreshToken: false },
    { hasAccessToken: false, hasRefreshToken: true },
  ])("does not overwrite a live connection (%p)", async (tokens) => {
    const saved: string[] = [];
    const store = {
      getConnection: async () => ({ registration: "manual", ...tokens }),
      saveConnection: async (id: string) => {
        saved.push(id);
      },
    } as unknown as McpOAuthStore;
    await storeDcrClientCache(store, "srv-1").put(ctx(), {
      kind: "dcr",
      clientId: "dyn-6",
      clientSecret: SECRET,
    });
    expect(saved).toEqual([]);
  });

  it("saves over a connection that holds no tokens", async () => {
    const saved: string[] = [];
    const store = {
      getConnection: async () => ({
        registration: "dcr",
        hasAccessToken: false,
        hasRefreshToken: false,
      }),
      saveConnection: async (id: string) => {
        saved.push(id);
      },
    } as unknown as McpOAuthStore;
    await storeDcrClientCache(store, "srv-1").put(ctx(), {
      kind: "dcr",
      clientId: "dyn-7",
      clientSecret: null,
    });
    expect(saved).toEqual(["srv-1"]);
  });

  it("ignores a manual or other-issuer connection", async () => {
    const { store, rows } = fakeStore();
    const cache = storeDcrClientCache(store, "srv-1");
    rows.set("srv-1", {
      registration: "manual",
      issuer: "https://auth.example.test",
      clientId: "m",
    });
    expect(await cache.get(ctx())).toBeNull();
    rows.set("srv-1", {
      registration: "dcr",
      issuer: "https://elsewhere.example.test",
      clientId: "d",
    });
    expect(await cache.get(ctx())).toBeNull();
  });
});

describe("selection order: manual, then CIMD, then DCR", () => {
  const dcr = () => harness(() => created({ client_id: "dyn" })).strategy;
  const cimd = cimdClientStrategy({
    publicBaseUrl: "https://admin.example.com",
  });
  const manual = (id: string | null) => manualClientStrategy({ clientId: id });
  const kind = (
    m: ReturnType<typeof manual>,
    c: ReturnType<typeof ctx>,
    withCimd = true,
  ) =>
    selectRegistrationStrategy([m, ...(withCimd ? [cimd] : []), dcr()], c).kind;

  it("manual wins over CIMD and DCR", () => {
    expect(
      kind(manual("c1"), ctx({ client_id_metadata_document_supported: true })),
    ).toBe("manual");
  });

  it("CIMD wins over DCR when supported", () => {
    expect(
      kind(manual(null), ctx({ client_id_metadata_document_supported: true })),
    ).toBe("cimd");
  });

  it("falls back to DCR with no manual client and no CIMD support", () => {
    expect(kind(manual(null), ctx())).toBe("dcr");
    expect(kind(manual(null), ctx(), false)).toBe("dcr");
  });

  it("errors pointing at the Advanced client ID fields when none applies", () => {
    const c = ctx({ registration_endpoint: undefined });
    try {
      kind(manual(null), c);
      throw new Error("expected a throw");
    } catch (e) {
      expect((e as McpOAuthError).code).toBe("no_registration");
      expect((e as Error).message).toContain("Advanced client ID fields");
    }
  });
});
