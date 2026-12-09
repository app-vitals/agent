/**
 * admin/src/admin-ui-route-auth-sweep.smoke.test.ts
 *
 * Every route of the admin UI app (createAdminUIApp) must redirect an
 * unauthenticated request to login, answer 401/403, or be on the explicit
 * public list with a reason. In-process, no DB: services are stubs that
 * throw if an unauthenticated request ever reaches them.
 */

import { describe, expect, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
  type SweepApp,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { Hono } from "hono";
import { type AdminUIDeps, createAdminUIApp } from "./admin-ui.ts";

const sessionSecret = "s".repeat(32);

/** A service stub whose every method fails the test if reached. */
function unreachable(): unknown {
  return new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "then") return undefined;
        return () => {
          throw new Error(`service reached unauthenticated: ${String(prop)}`);
        };
      },
    },
  );
}

const get = (path: string, reason: string): PublicRoute => ({
  method: "GET",
  path,
  reason,
});

// Routes reachable without a session. Anything not listed must redirect to
// login or answer 401/403.
const PUBLIC: PublicRoute[] = [
  get("/admin/login", "login page"),
  get("/admin/auth/google", "starts the Google sign-in flow"),
  get("/admin/auth/callback", "completes the Google sign-in flow"),
  get("/admin/auth/okta", "starts the Okta sign-in flow"),
  get("/admin/auth/okta/callback", "completes the Okta sign-in flow"),
  get("/admin/manifest.webmanifest", "PWA manifest, fetched without cookies"),
  get("/admin/sw.js", "PWA service worker, fetched without cookies"),
  get("/admin/offline.html", "PWA offline page"),
  get("/admin/icons/:filename", "static PWA icons"),
  get("/admin/dev-login", "404 unless dev auth is allowed"),
  get(
    "/admin/provision",
    "legacy redirect to /admin/agents/new, which requires a session",
  ),
];

function makeApp(): SweepApp {
  const deps = {
    prisma: unreachable(),
    auditEvents: unreachable(),
    agentEnvService: unreachable(),
    agentCronJobService: unreachable(),
    agentToolService: unreachable(),
    agentTokenService: unreachable(),
    agentPluginService: unreachable(),
    agentMemberService: unreachable(),
    agentService: unreachable(),
    provisioner: unreachable(),
    serviceIntegrations: unreachable(),
    chatService: unreachable(),
    slack: unreachable(),
    decrypt: () => "",
    sessionSecret,
    googleClient: unreachable(),
    googleClientId: "id",
    googleClientSecret: "secret",
    oktaClient: unreachable(),
    oktaClientId: "okta-id",
    oktaClientSecret: "okta-secret",
    oktaIssuer: "https://okta.example.com",
    adminAllowedEmails: ["admin@example.com"],
    slackClient: unreachable(),
    githubAppClient: unreachable(),
    appBaseUrl: "http://localhost",
    devAuthEnabled: false,
    // Push on, so /admin/push/notify exercises its bearer-token check.
    pushService: unreachable(),
    vapidPublicKey: "vapid-public-key",
    pushWebhookToken: "push-webhook-token",
  } as unknown as AdminUIDeps;
  const app = createAdminUIApp(deps);
  // The sweep fills path params with "1", which fails the constrained
  // `:section{general|...}` pattern and would 404 before auth runs. Request
  // that route with a real section instead.
  return {
    routes: app.routes.map((r) =>
      r.path.startsWith("/admin/agents/:id/:section{")
        ? { ...r, path: "/admin/agents/:id/general" }
        : r,
    ),
    request: (path, init) => app.request(path, init),
  };
}

describe("admin UI route authentication sweep", () => {
  it("every route redirects to login, rejects, or is declared public", async () => {
    await assertRoutesAuthenticated(makeApp(), {
      publicRoutes: PUBLIC,
      loginPath: "/admin/login",
    });
  });

  it("covers the whole app", async () => {
    const app = makeApp();
    expect(app.routes.length).toBeGreaterThan(70);
  });

  it("includes the audit events page", () => {
    expect(
      makeApp().routes.some(
        (r) => r.method === "GET" && r.path === "/admin/audit-events",
      ),
    ).toBe(true);
  });

  it("flags an undeclared open route", async () => {
    const open = new Hono();
    open.get("/admin/open", (c) => c.json({ ok: true }));
    await expect(
      assertRoutesAuthenticated(open, { loginPath: "/admin/login" }),
    ).rejects.toThrow("GET /admin/open");
  });
});
