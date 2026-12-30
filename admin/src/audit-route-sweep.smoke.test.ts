/**
 * admin/src/audit-route-sweep.smoke.test.ts
 *
 * Audit drift sweep over the real apps: every mutating route of the platform
 * APIs (mountPlatformApis) and the console (createAdminUIApp), mounted on one
 * root like startAdmin does, must be in the audit action map, exempt with a
 * reason, or still in the shrinking baseline. Every optional dependency is
 * supplied so feature-gated routes are registered too. In-process, no DB:
 * services are stubs that throw if called.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { type AdminUIDeps, createAdminUIApp } from "./admin-ui.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { AUDIT_EXEMPT_ROUTES } from "./audit-route-exempt.ts";
import {
  assertAuditCoverage,
  mutatingRouteKeys,
  sweepAuditRoutes,
} from "./audit-route-sweep.ts";
import { mountPlatformApis, type PlatformApiDeps } from "./platform-routes.ts";

/** A callable, infinitely nested stub that throws when invoked. */
function unreachable(): unknown {
  return new Proxy(() => {}, {
    get: (_t, prop) => (prop === "then" ? undefined : unreachable()),
    apply: () => {
      throw new Error("service reached while building routes");
    },
  });
}

// Plain values the factories read at construction time; everything else is a
// truthy stub, which turns every optional feature on.
const VALUES: Record<string, unknown> = {
  sessionSecret: "s".repeat(32),
  adminApiKeys: [],
  adminAllowedEmails: ["admin@example.com"],
  appBaseUrl: "http://localhost",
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

const allDeps = new Proxy(
  {},
  {
    get: (_t, prop) =>
      typeof prop === "string" && prop in VALUES ? VALUES[prop] : unreachable(),
  },
);

function buildRoot(): Hono {
  const root = new Hono();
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
    secrets: allDeps,
  } as unknown as PlatformApiDeps);
  root.route("/", createAdminUIApp(allDeps as unknown as AdminUIDeps));
  return root;
}

const sweepOptions = () => ({
  routes: buildRoot().routes,
  actions: AUDIT_ACTIONS,
  exempt: AUDIT_EXEMPT_ROUTES,
});

describe("audit route sweep (API and console apps)", () => {
  it("every mutating route is mapped or exempt; nothing is stale", () => {
    const result = sweepAuditRoutes(sweepOptions());
    expect(result.unmapped).toEqual([]);
    expect(result.staleActions).toEqual([]);
    expect(result.staleExempt).toEqual([]);
    expect(result.conflicting).toEqual([]);
    expect(result.invalidParams).toEqual([]);
    assertAuditCoverage(sweepOptions());
  });

  it("covers both the API and the console apps", () => {
    const keys = mutatingRouteKeys(buildRoot().routes);
    expect(keys.length).toBeGreaterThan(140);
    expect(keys).toContain("POST /agents/:id/tokens");
    expect(keys).toContain("POST /admin/agents/:id/tokens/:tokenId/revoke");
    expect(keys).toContain("PUT /github-enterprise/apps/:role");
    expect(keys).toContain("POST /chat-api/agents/:agentId/threads");
  });

  it("the template sync route is audited as agent.template.sync; apply-settings is retired", () => {
    const keys = mutatingRouteKeys(buildRoot().routes);
    expect(keys).toContain("POST /admin/agents/:id/template/sync");
    expect(keys).not.toContain(
      "POST /admin/agents/:id/template/apply-settings",
    );
    const sync = AUDIT_ACTIONS.find(
      (a) => a.path === "/admin/agents/:id/template/sync",
    );
    expect(sync).toMatchObject({
      method: "POST",
      action: "agent.template.sync",
      targetType: "agent-template",
    });
    expect(AUDIT_ACTIONS.map((a) => a.action)).not.toContain(
      "agent.template.apply-settings",
    );
  });

  it("the runtime's repeated status reports are exempt, not audited", () => {
    for (const path of [
      "/agents/:id/mcp-servers/status",
      "/agents/:id/conditions",
    ]) {
      expect(AUDIT_EXEMPT_ROUTES).toContainEqual(
        expect.objectContaining({ method: "PUT", path }),
      );
      expect(AUDIT_ACTIONS.map((a) => `${a.method} ${a.path}`)).not.toContain(
        `PUT ${path}`,
      );
    }
  });

  it("every exempt route gives a reason", () => {
    for (const e of AUDIT_EXEMPT_ROUTES) {
      expect(e.reason.trim().length).toBeGreaterThan(0);
    }
  });
});
