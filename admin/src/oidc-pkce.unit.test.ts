import { describe, expect, it } from "bun:test";
import {
  deriveCodeChallenge,
  generateCodeVerifier,
  generateOidcNonce,
  parseOAuthStateCookie,
} from "./oidc-pkce";

describe("deriveCodeChallenge", () => {
  it("matches the RFC 7636 appendix B vector", () => {
    expect(
      deriveCodeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    ).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("generateCodeVerifier / generateOidcNonce", () => {
  it("are URL-safe, long enough and unique", () => {
    const a = generateCodeVerifier();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(generateCodeVerifier()).not.toBe(a);
    const n = generateOidcNonce();
    expect(n).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    expect(n).not.toBe(a);
  });
});

describe("parseOAuthStateCookie", () => {
  const full = {
    nonce: "n",
    codeVerifier: "v",
    oidcNonce: "o",
    returnTo: "/admin/agents",
  };

  it("parses a complete cookie", () => {
    expect(parseOAuthStateCookie(JSON.stringify(full))).toEqual(full);
  });

  it("leaves returnTo undefined when absent", () => {
    const { returnTo: _r, ...rest } = full;
    expect(
      parseOAuthStateCookie(JSON.stringify(rest))?.returnTo,
    ).toBeUndefined();
  });

  it("rejects missing, malformed and non-object cookies", () => {
    expect(parseOAuthStateCookie(undefined)).toBeNull();
    expect(parseOAuthStateCookie("")).toBeNull();
    expect(parseOAuthStateCookie("{not json")).toBeNull();
    expect(parseOAuthStateCookie("null")).toBeNull();
    expect(parseOAuthStateCookie("42")).toBeNull();
  });

  it("rejects a cookie lacking the verifier, nonce or csrf value", () => {
    expect(
      parseOAuthStateCookie(JSON.stringify({ nonce: "n", oidcNonce: "o" })),
    ).toBeNull();
    expect(
      parseOAuthStateCookie(JSON.stringify({ nonce: "n", codeVerifier: "v" })),
    ).toBeNull();
    expect(
      parseOAuthStateCookie(
        JSON.stringify({ codeVerifier: "v", oidcNonce: "o" }),
      ),
    ).toBeNull();
    expect(parseOAuthStateCookie(JSON.stringify({ nonce: "n" }))).toBeNull();
  });
});
