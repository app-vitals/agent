import { beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  GOOGLE_ISSUERS,
  GOOGLE_JWKS_URL,
  googleKeySource,
  OidcIdTokenError,
  OidcKeyCache,
  oktaKeySource,
  validateIdToken,
} from "./oidc-id-token";

const ISSUER = "https://idp.example.com";
const CLIENT = "client-1";
const NONCE = "nonce-1";
const JWKS_URL = "https://idp.example.com/keys";
const NOW = 1_800_000_000;

const b64 = (v: unknown) =>
  Buffer.from(JSON.stringify(v)).toString("base64url");

interface Pair {
  priv: CryptoKey;
  jwk: JsonWebKey & { kid: string; alg: string; use: string };
}

async function makeKey(kid: string): Promise<Pair> {
  const kp = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  return {
    priv: kp.privateKey,
    jwk: { ...jwk, kid, alg: "RS256", use: "sig" },
  };
}

async function sign(
  pair: Pair,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const h = { alg: "RS256", typ: "JWT", kid: pair.jwk.kid, ...header };
  const data = `${b64(h)}.${b64(claims)}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.priv,
    new TextEncoder().encode(data),
  );
  return `${data}.${Buffer.from(sig).toString("base64url")}`;
}

const goodClaims = (over: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: CLIENT,
  sub: "user-1",
  nonce: NONCE,
  iat: NOW - 10,
  exp: NOW + 3600,
  ...over,
});

let keyA: Pair;
let keyB: Pair;
beforeAll(async () => {
  keyA = await makeKey("kid-a");
  keyB = await makeKey("kid-b");
});

function setup(keySets: JsonWebKey[][]) {
  const calls: string[] = [];
  let n = 0;
  const fetchFn = (async (url: string) => {
    calls.push(String(url));
    const keys = keySets[Math.min(n++, keySets.length - 1)];
    return new Response(JSON.stringify({ keys }), { status: 200 });
  }) as unknown as typeof fetch;
  const cache = new OidcKeyCache({ fetchFn, now: () => NOW * 1000 });
  const keySource = { getJwksUrl: async () => JWKS_URL };
  const validate = (
    token: string,
    over: Partial<{ nonce: string; issuers: string[]; clientId: string }> = {},
  ) =>
    validateIdToken({
      token,
      issuers: over.issuers ?? [ISSUER],
      clientId: over.clientId ?? CLIENT,
      expectedNonce: over.nonce ?? NONCE,
      keySource,
      keyCache: cache,
      now: () => NOW * 1000,
    });
  return { calls, validate };
}

async function rejects(p: Promise<unknown>, token: string) {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(OidcIdTokenError);
  const msg = (err as Error).message;
  expect(msg).not.toContain(token);
  for (const part of token.split(".").filter(Boolean))
    expect(msg).not.toContain(part);
}

describe("validateIdToken", () => {
  test("accepts a valid token and returns claims", async () => {
    const { validate, calls } = setup([[keyA.jwk]]);
    const claims = await validate(await sign(keyA, goodClaims()));
    expect(claims.sub).toBe("user-1");
    expect(calls).toHaveLength(1);
  });

  test("accepts an audience array containing the client id", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const claims = await validate(
      await sign(keyA, goodClaims({ aud: ["x", CLIENT] })),
    );
    expect(claims.sub).toBe("user-1");
  });

  test("caches key sets across validations", async () => {
    const { validate, calls } = setup([[keyA.jwk]]);
    await validate(await sign(keyA, goodClaims()));
    await validate(await sign(keyA, goodClaims()));
    expect(calls).toHaveLength(1);
  });

  test("refetches exactly once on an unknown key id (rotation)", async () => {
    const { validate, calls } = setup([[keyA.jwk], [keyA.jwk, keyB.jwk]]);
    await validate(await sign(keyA, goodClaims()));
    const claims = await validate(await sign(keyB, goodClaims()));
    expect(claims.sub).toBe("user-1");
    expect(calls).toHaveLength(2);
  });

  test("rejects a kid that stays unknown after one refetch", async () => {
    const { validate, calls } = setup([[keyA.jwk]]);
    const t = await sign(keyB, goodClaims());
    await rejects(validate(t), t);
    expect(calls).toHaveLength(2);
  });

  test("rejects a tampered payload", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const t = await sign(keyA, goodClaims());
    const [h, , s] = t.split(".");
    const bad = `${h}.${b64(goodClaims({ sub: "attacker" }))}.${s}`;
    await rejects(validate(bad), bad);
  });

  test("rejects a token signed by another key under the same kid", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const t = await sign(keyB, goodClaims(), { kid: "kid-a" });
    await rejects(validate(t), t);
  });

  test("rejects expired tokens (beyond tolerance) but allows small skew", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const old = await sign(keyA, goodClaims({ exp: NOW - 120 }));
    await rejects(validate(old), old);
    const skew = await sign(keyA, goodClaims({ exp: NOW - 10 }));
    expect((await validate(skew)).sub).toBe("user-1");
  });

  test("rejects a missing exp", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const { exp: _exp, ...noExp } = goodClaims();
    const t = await sign(keyA, noExp);
    await rejects(validate(t), t);
  });

  test("rejects not-yet-valid tokens", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const t = await sign(keyA, goodClaims({ nbf: NOW + 600 }));
    await rejects(validate(t), t);
  });

  test("rejects another issuer", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const t = await sign(keyA, goodClaims({ iss: "https://evil.example.com" }));
    await rejects(validate(t), t);
  });

  test("rejects another audience", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const t = await sign(keyA, goodClaims({ aud: "other" }));
    await rejects(validate(t), t);
  });

  test("rejects a wrong or missing nonce", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const wrong = await sign(keyA, goodClaims({ nonce: "nope" }));
    await rejects(validate(wrong), wrong);
    const { nonce: _n, ...noNonce } = goodClaims();
    const missing = await sign(keyA, noNonce);
    await rejects(validate(missing), missing);
  });

  test("rejects a token without a key id", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const t = await sign(keyA, goodClaims(), { kid: undefined });
    await rejects(validate(t), t);
  });

  test("rejects alg none", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const t = `${b64({ alg: "none", typ: "JWT", kid: "kid-a" })}.${b64(goodClaims())}.`;
    await rejects(validate(t), t);
  });

  test("rejects HMAC signed with the public key as the secret", async () => {
    const { validate } = setup([[keyA.jwk]]);
    const secret = JSON.stringify(keyA.jwk);
    const data = `${b64({ alg: "HS256", typ: "JWT", kid: "kid-a" })}.${b64(goodClaims())}`;
    const t = `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
    await rejects(validate(t), t);
  });

  test("rejects garbage", async () => {
    const { validate } = setup([[keyA.jwk]]);
    await rejects(validate("not-a-token"), "not-a-token");
  });
});

describe("OidcKeyCache forced refetch", () => {
  function cacheSetup(fail: () => boolean = () => false) {
    const calls: string[] = [];
    let clock = NOW * 1000;
    let release: (() => void) | undefined;
    let gate: Promise<void> | undefined;
    const fetchFn = (async (url: string) => {
      calls.push(String(url));
      if (gate) await gate;
      if (fail()) return new Response("down", { status: 503 });
      return new Response(JSON.stringify({ keys: [keyA.jwk] }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const cache = new OidcKeyCache({
      fetchFn,
      now: () => clock,
      refreshCooldownMs: 30_000,
    });
    return {
      cache,
      calls,
      advance: (ms: number) => {
        clock += ms;
      },
      hold: () => {
        gate = new Promise((r) => {
          release = r;
        });
      },
      release: () => {
        gate = undefined;
        release?.();
      },
    };
  }

  const unknownKid = () => sign(keyB, goodClaims());
  const validateWith = (cache: OidcKeyCache, token: string) =>
    validateIdToken({
      token,
      issuers: [ISSUER],
      clientId: CLIENT,
      expectedNonce: NONCE,
      keySource: { getJwksUrl: async () => JWKS_URL },
      keyCache: cache,
      now: () => NOW * 1000,
    });

  test("cooldown suppresses repeated refetches for unknown key ids", async () => {
    const { cache, calls } = cacheSetup();
    const t = await unknownKid();
    await rejects(validateWith(cache, t), t);
    expect(calls).toHaveLength(2);
    for (let i = 0; i < 5; i++) {
      let err: unknown;
      try {
        await validateWith(cache, t);
      } catch (e) {
        err = e;
      }
      expect((err as Error).message).toContain("unknown key id");
    }
    expect(calls).toHaveLength(2);
  });

  test("allows a forced refetch again after the cooldown elapses", async () => {
    const { cache, calls, advance } = cacheSetup();
    await cache.getKeys(JWKS_URL);
    await cache.getKeys(JWKS_URL, true);
    await cache.getKeys(JWKS_URL, true);
    expect(calls).toHaveLength(2);
    advance(29_999);
    await cache.getKeys(JWKS_URL, true);
    expect(calls).toHaveLength(2);
    advance(1);
    await cache.getKeys(JWKS_URL, true);
    expect(calls).toHaveLength(3);
  });

  test("concurrent callers share one in-flight fetch", async () => {
    const { cache, calls, hold, release } = cacheSetup();
    hold();
    const all = Promise.all([
      cache.getKeys(JWKS_URL),
      cache.getKeys(JWKS_URL, true),
      cache.getKeys(JWKS_URL),
    ]);
    release();
    const results = await all;
    expect(calls).toHaveLength(1);
    for (const keys of results) expect(keys[0]?.kid).toBe("kid-a");
  });

  test("a failed fetch does not stick", async () => {
    let down = true;
    const { cache, calls } = cacheSetup(() => down);
    await expect(cache.getKeys(JWKS_URL)).rejects.toBeInstanceOf(
      OidcIdTokenError,
    );
    down = false;
    const keys = await cache.getKeys(JWKS_URL);
    expect(keys[0]?.kid).toBe("kid-a");
    expect(calls).toHaveLength(2);
  });

  test("a failed forced refetch keeps the cached keys and retries after cooldown", async () => {
    let down = false;
    const { cache, calls, advance } = cacheSetup(() => down);
    await cache.getKeys(JWKS_URL);
    down = true;
    await expect(cache.getKeys(JWKS_URL, true)).rejects.toBeInstanceOf(
      OidcIdTokenError,
    );
    expect((await cache.getKeys(JWKS_URL, true))[0]?.kid).toBe("kid-a");
    expect(calls).toHaveLength(2);
    down = false;
    advance(30_000);
    expect((await cache.getKeys(JWKS_URL, true))[0]?.kid).toBe("kid-a");
    expect(calls).toHaveLength(3);
  });
});

describe("OidcKeyCache fetch failures", () => {
  const SECRET_CAUSE = "getaddrinfo ENOTFOUND internal-host-xyz";

  async function rejection(p: Promise<unknown>): Promise<Error> {
    let err: unknown;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OidcIdTokenError);
    return err as Error;
  }

  test("a hung fetch times out and clears the in-flight entry", async () => {
    const calls: string[] = [];
    let hang = true;
    const fetchFn = ((url: string, init?: RequestInit) => {
      calls.push(String(url));
      if (!hang) {
        return Promise.resolve(
          new Response(JSON.stringify({ keys: [keyA.jwk] }), { status: 200 }),
        );
      }
      // Never settles on its own; only the abort signal ends it.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      });
    }) as unknown as typeof fetch;
    const cache = new OidcKeyCache({ fetchFn, fetchTimeoutMs: 20 });
    const first = cache.getKeys(JWKS_URL);
    const shared = cache.getKeys(JWKS_URL, true);
    await rejection(first);
    await rejection(shared);
    expect(calls).toHaveLength(1);
    hang = false;
    const keys = await cache.getKeys(JWKS_URL);
    expect(keys[0]?.kid).toBe("kid-a");
    expect(calls).toHaveLength(2);
  });

  test("a rejecting fetch surfaces as OidcIdTokenError without the cause", async () => {
    const fetchFn = (async () => {
      throw new TypeError(SECRET_CAUSE);
    }) as unknown as typeof fetch;
    const cache = new OidcKeyCache({ fetchFn });
    const err = await rejection(cache.getKeys(JWKS_URL));
    expect(err.message).not.toContain(SECRET_CAUSE);
  });

  test("an invalid JSON body surfaces as OidcIdTokenError", async () => {
    const fetchFn = (async () =>
      new Response("<html>not json", {
        status: 200,
      })) as unknown as typeof fetch;
    const cache = new OidcKeyCache({ fetchFn });
    const err = await rejection(cache.getKeys(JWKS_URL));
    expect(err.message).not.toContain("<html>");
  });

  test("validateIdToken maps a rejecting fetch to OidcIdTokenError", async () => {
    const fetchFn = (async () => {
      throw new TypeError(SECRET_CAUSE);
    }) as unknown as typeof fetch;
    const t = await sign(keyA, goodClaims());
    const p = validateIdToken({
      token: t,
      issuers: [ISSUER],
      clientId: CLIENT,
      expectedNonce: NONCE,
      keySource: { getJwksUrl: async () => JWKS_URL },
      keyCache: new OidcKeyCache({ fetchFn }),
      now: () => NOW * 1000,
    });
    await rejects(p, t);
    const err = await rejection(p);
    expect(err.message).not.toContain(SECRET_CAUSE);
  });

  test("validateIdToken wraps a key source that throws a non-OIDC error", async () => {
    const t = await sign(keyA, goodClaims());
    const p = validateIdToken({
      token: t,
      issuers: [ISSUER],
      clientId: CLIENT,
      expectedNonce: NONCE,
      keySource: {
        getJwksUrl: async () => {
          throw new SyntaxError(SECRET_CAUSE);
        },
      },
      keyCache: new OidcKeyCache(),
      now: () => NOW * 1000,
    });
    const err = await rejection(p);
    expect(err.message).toContain("signing keys unavailable");
    expect(err.message).not.toContain(SECRET_CAUSE);
  });
});

describe("key sources", () => {
  test("okta resolves the JWKS URL from discovery and caches it", async () => {
    const calls: string[] = [];
    const fetchFn = (async (url: string) => {
      calls.push(String(url));
      return new Response(
        JSON.stringify({
          issuer: ISSUER,
          jwks_uri: JWKS_URL,
          keys: [keyA.jwk],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const cache = new OidcKeyCache({ fetchFn, now: () => NOW * 1000 });
    const src = oktaKeySource(ISSUER, cache, () => NOW * 1000);
    const t = await sign(keyA, goodClaims());
    for (let i = 0; i < 2; i++) {
      const c = await validateIdToken({
        token: t,
        issuers: [ISSUER],
        clientId: CLIENT,
        expectedNonce: NONCE,
        keySource: src,
        keyCache: cache,
        now: () => NOW * 1000,
      });
      expect(c.sub).toBe("user-1");
    }
    expect(calls).toEqual([
      `${ISSUER}/.well-known/openid-configuration`,
      JWKS_URL,
    ]);
  });

  test("okta rejects a discovery document for a different issuer", async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({ issuer: "https://other", jwks_uri: JWKS_URL }),
        {
          status: 200,
        },
      )) as unknown as typeof fetch;
    const src = oktaKeySource(ISSUER, new OidcKeyCache({ fetchFn }));
    await expect(src.getJwksUrl()).rejects.toBeInstanceOf(OidcIdTokenError);
  });

  test("okta rejects a discovery document without an issuer", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ jwks_uri: JWKS_URL }), {
        status: 200,
      })) as unknown as typeof fetch;
    const src = oktaKeySource(ISSUER, new OidcKeyCache({ fetchFn }));
    await expect(src.getJwksUrl()).rejects.toBeInstanceOf(OidcIdTokenError);
  });

  test("google pins issuers and the key set URL", async () => {
    expect(GOOGLE_ISSUERS).toEqual([
      "https://accounts.google.com",
      "accounts.google.com",
    ]);
    expect(await googleKeySource.getJwksUrl()).toBe(GOOGLE_JWKS_URL);
    expect(new URL(GOOGLE_JWKS_URL).host).toBe("www.googleapis.com");
  });
});
