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

  test("google pins issuers and the key set URL", async () => {
    expect(GOOGLE_ISSUERS).toEqual([
      "https://accounts.google.com",
      "accounts.google.com",
    ]);
    expect(await googleKeySource.getJwksUrl()).toBe(GOOGLE_JWKS_URL);
    expect(new URL(GOOGLE_JWKS_URL).host).toBe("www.googleapis.com");
  });
});
