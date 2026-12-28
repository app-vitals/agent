/**
 * admin/src/mcp-oauth-cimd.unit.test.ts
 * CIMD document, public-URL guard, strategy applicability and the route.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  buildCimdState,
  buildClientMetadataDocument,
  CIMD_CALLBACK_PATH,
  CIMD_DOCUMENT_PATH,
  cimdClientStrategy,
  cimdRedirectUri,
  mountClientMetadataDocument,
  parseCimdState,
  resolvePublicHttpsBase,
} from "./mcp-oauth-cimd.ts";
import type { AuthorizationServerMetadata } from "./mcp-oauth-flow.ts";
import {
  type McpOAuthRegistrationContext,
  manualClientStrategy,
  selectRegistrationStrategy,
} from "./mcp-oauth-registration.ts";

const BASE = "https://admin.example.com";
const REDIRECT = `${BASE}/oauth/callback`;

function ctx(supported: boolean | undefined): McpOAuthRegistrationContext {
  const metadata: AuthorizationServerMetadata = {
    issuer: "https://auth.example.test",
    authorization_endpoint: "https://auth.example.test/authorize",
    token_endpoint: "https://auth.example.test/token",
    client_id_metadata_document_supported: supported,
  };
  return { metadata, redirectUri: REDIRECT, scopes: [] };
}

describe("buildClientMetadataDocument", () => {
  it("is a public client at its own URL with the callback and no secret", () => {
    const doc = buildClientMetadataDocument(BASE, REDIRECT);
    expect(doc.client_id).toBe(`${BASE}${CIMD_DOCUMENT_PATH}`);
    expect(doc.redirect_uris).toEqual([REDIRECT]);
    expect(doc.token_endpoint_auth_method).toBe("none");
    expect(doc.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(JSON.stringify(doc)).not.toContain("secret");
    expect(Object.keys(doc)).not.toContain("client_secret");
  });
});

describe("resolvePublicHttpsBase", () => {
  it("keeps only the origin of a public https URL", () => {
    expect(resolvePublicHttpsBase("https://admin.example.com/x?y=1")).toBe(
      BASE,
    );
  });

  it.each([
    undefined,
    null,
    "",
    "not a url",
    "http://admin.example.com",
    "https://localhost:3000",
    "https://admin.localhost",
    "https://10.0.0.5",
    "https://192.168.1.2",
    "https://203.0.113.9",
    "https://[::1]",
    "https://intranet",
    "https://svc.internal",
    "https://user:pw@admin.example.com",
  ])("returns null for %p", (v) => {
    expect(resolvePublicHttpsBase(v)).toBeNull();
  });
});

describe("cimdClientStrategy", () => {
  it("is applicable only when the server advertises support", async () => {
    const s = cimdClientStrategy({ publicBaseUrl: BASE });
    expect(s.isApplicable(ctx(true))).toBe(true);
    expect(s.isApplicable(ctx(false))).toBe(false);
    expect(s.isApplicable(ctx(undefined))).toBe(false);
    expect(await s.register(ctx(true))).toEqual({
      kind: "cimd",
      clientId: `${BASE}${CIMD_DOCUMENT_PATH}`,
      clientSecret: null,
    });
  });

  it("is skipped for a server that does not accept a public client", () => {
    const s = cimdClientStrategy({ publicBaseUrl: BASE });
    const withMethods = (methods: string[]) => ({
      ...ctx(true),
      metadata: {
        ...ctx(true).metadata,
        token_endpoint_auth_methods_supported: methods,
      },
    });
    expect(s.isApplicable(withMethods(["client_secret_basic"]))).toBe(false);
    expect(s.isApplicable(withMethods(["client_secret_post", "none"]))).toBe(
      true,
    );
  });

  it("is skipped, not failing, without a public https URL", () => {
    const s = cimdClientStrategy({ publicBaseUrl: "http://localhost:3000" });
    expect(s.isApplicable(ctx(true))).toBe(false);
  });

  it("loses to a manual client and wins otherwise", () => {
    const cimd = cimdClientStrategy({ publicBaseUrl: BASE });
    const withManual = manualClientStrategy({ clientId: "m" });
    const none = manualClientStrategy({ clientId: "" });
    expect(selectRegistrationStrategy([withManual, cimd], ctx(true)).kind).toBe(
      "manual",
    );
    expect(selectRegistrationStrategy([none, cimd], ctx(true)).kind).toBe(
      "cimd",
    );
    expect(() =>
      selectRegistrationStrategy([none, cimd], ctx(false)),
    ).toThrow();
  });
});

describe("shared CIMD callback", () => {
  it("builds the redirect URI from the admin base URL", () => {
    expect(cimdRedirectUri(BASE)).toBe(`${BASE}${CIMD_CALLBACK_PATH}`);
    expect(cimdRedirectUri(`${BASE}//`)).toBe(`${BASE}${CIMD_CALLBACK_PATH}`);
  });

  it("carries the agent and server in the state", () => {
    const state = buildCimdState("r4nd0m_-x", {
      agentId: "agent-1",
      serverId: "srv-1",
    });
    expect(state).toBe("r4nd0m_-x.agent-1.srv-1");
    expect(parseCimdState(state)).toEqual({
      agentId: "agent-1",
      serverId: "srv-1",
    });
  });

  it.each([
    "",
    "plain-state",
    "r.agent",
    "r..srv",
    ".agent.srv",
    "r.agent.",
    "r.agent.srv.extra",
    "r...",
  ])("parses %p as no target", (state) => {
    expect(parseCimdState(state)).toBeNull();
  });
});

describe("mountClientMetadataDocument", () => {
  it("serves the document anonymously as JSON", async () => {
    const app = new Hono();
    mountClientMetadataDocument(app, {
      publicBaseUrl: BASE,
      redirectUri: REDIRECT,
    });
    const res = await app.request(CIMD_DOCUMENT_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual(
      buildClientMetadataDocument(BASE, REDIRECT),
    );
  });

  it("mounts nothing without a public https URL", async () => {
    const app = new Hono();
    mountClientMetadataDocument(app, {
      publicBaseUrl: "http://localhost:3000",
      redirectUri: REDIRECT,
    });
    expect((await app.request(CIMD_DOCUMENT_PATH)).status).toBe(404);
  });
});
