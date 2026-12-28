/**
 * admin/src/mcp-oauth-cimd.smoke.test.ts
 *
 * The CIMD client metadata document is fetched anonymously by the
 * authorization server, so it is checked on a root composed like startAdmin:
 * the document first, then the real platform APIs and the console. Nothing in
 * that tree may ask it for credentials. In-process, no DB: services are stubs
 * that throw if called.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { type AdminUIDeps, createAdminUIApp } from "./admin-ui.ts";
import {
  CIMD_CALLBACK_PATH,
  CIMD_DOCUMENT_PATH,
  cimdRedirectUri,
  mountClientMetadataDocument,
} from "./mcp-oauth-cimd.ts";
import { mountPlatformApis, type PlatformApiDeps } from "./platform-routes.ts";

const PUBLIC_BASE = "https://admin.example.com";

/** A callable, infinitely nested stub that throws when invoked. */
function unreachable(): unknown {
  return new Proxy(() => {}, {
    get: (_t, prop) => (prop === "then" ? undefined : unreachable()),
    apply: () => {
      throw new Error("service reached by an anonymous request");
    },
  });
}

const VALUES: Record<string, unknown> = {
  sessionSecret: "s".repeat(32),
  adminApiKeys: [],
  adminAllowedEmails: ["admin@example.com"],
  googleClientId: "id",
  googleClientSecret: "secret",
  oktaClientId: "okta-id",
  oktaClientSecret: "okta-secret",
  oktaIssuer: "https://okta.example.com",
  vapidPublicKey: "vapid-public-key",
  pushWebhookToken: "push-webhook-token",
  timezone: "UTC",
  appVersion: "0.0.0",
  headerLogoUrl: undefined,
  pwaAssetsDir: undefined,
  devAuthEnabled: false,
  agentDetailCards: [],
  settingsNavItems: [],
  pageHelp: undefined,
  toolsTokenPolicy: [],
  agentDetailErrorMessages: {},
  decrypt: () => "",
};

function composedRoot(appBaseUrl: string): Hono {
  const allDeps = new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "appBaseUrl") return appBaseUrl;
        return typeof prop === "string" && prop in VALUES
          ? VALUES[prop]
          : unreachable();
      },
    },
  );
  const root = new Hono();
  mountClientMetadataDocument(root, {
    publicBaseUrl: appBaseUrl,
    redirectUri: cimdRedirectUri(appBaseUrl),
  });
  mountPlatformApis(root, {
    runtime: allDeps,
    adminApi: allDeps,
    accounts: allDeps,
    principals: allDeps,
    accountImages: allDeps,
    accountAllowedServices: allDeps,
    accountRepoLookup: allDeps,
    templates: allDeps,
    githubEnterprise: allDeps,
    chatApi: allDeps,
  } as unknown as PlatformApiDeps);
  root.route("/", createAdminUIApp(allDeps as unknown as AdminUIDeps));
  return root;
}

describe(`GET ${CIMD_DOCUMENT_PATH} (anonymous)`, () => {
  it("returns the document with a public https base URL", async () => {
    const res = await composedRoot(`${PUBLIC_BASE}/`).request(
      CIMD_DOCUMENT_PATH,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({
      client_id: `${PUBLIC_BASE}${CIMD_DOCUMENT_PATH}`,
      redirect_uris: [`${PUBLIC_BASE}${CIMD_CALLBACK_PATH}`],
      token_endpoint_auth_method: "none",
    });
  });

  it.each(["http://localhost:3000", "http://admin.example.com"])(
    "is absent with the base URL %p",
    async (base) => {
      const res = await composedRoot(base).request(CIMD_DOCUMENT_PATH);
      expect(res.status).toBe(404);
    },
  );

  it("leaves the shared callback behind the session", async () => {
    const res = await composedRoot(PUBLIC_BASE).request(
      `${CIMD_CALLBACK_PATH}?code=c&state=r.agent.server`,
    );
    expect(res.status).toBe(401);
  });
});
