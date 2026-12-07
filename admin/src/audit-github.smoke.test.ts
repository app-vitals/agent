/**
 * admin/src/audit-github.smoke.test.ts
 * GitHub actions through the audit middleware: the enterprise App routes and
 * the org refresh write one event with the real actor, and every mapped
 * GitHub route has an action. In-process, no DB, no network.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { parseAdminApiKeys } from "./api-auth.ts";
import { AUDIT_ACTIONS } from "./audit-actions.ts";
import { AUDIT_ACTIONS_GITHUB } from "./audit-actions-github.ts";
import { auditContextMiddleware } from "./audit-context.ts";
import { auditMiddleware } from "./audit-middleware.ts";
import { AuditRecorder } from "./audit-recorder.ts";
import { AUDIT_BASELINE_ROUTES } from "./audit-route-baseline.ts";
import { createGithubEnterpriseApp } from "./github-enterprise-api.ts";

function build() {
  const rows: Array<Record<string, unknown>> = [];
  const recorder = new AuditRecorder({
    prisma: {
      adminAuditEvent: {
        create: (async ({ data }: { data: Record<string, unknown> }) => {
          rows.push(data);
          return data;
        }) as never,
      },
    },
    log: () => {},
    logError: () => {},
  });
  const app = createGithubEnterpriseApp({
    appService: {
      list: async () => [],
      get: async () => null,
      delete: async () => {},
    },
    agentService: { getSummary: async () => null },
    agentGitHubAppService: { list: async () => [] },
    sessionSecret: "test-secret-32chars-for-ghe-api!!",
    adminApiKeys: parseAdminApiKeys("root:tok-admin:*"),
    agentTokenService: { validate: async () => null },
    refreshAction: {
      requestRefresh: async () => ({ status: "requested" }) as never,
    },
  } as never);
  const root = new Hono();
  root.use("*", auditContextMiddleware({ env: {} }));
  root.use("*", auditMiddleware({ recorder, actions: AUDIT_ACTIONS }));
  root.route("/", app as never);
  return { root, rows };
}

const ADMIN = { Authorization: "Bearer tok-admin" };

describe("GitHub audit events", () => {
  it("refresh writes an event with the real actor", async () => {
    const { root, rows } = build();
    const res = await root.request("/github-enterprise/refresh", {
      method: "POST",
      headers: ADMIN,
    });
    expect(res.status).toBe(202);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "github-enterprise.refresh",
      actorKind: "admin",
      actorName: "root",
      outcome: "success",
    });
  });

  it("removing an App records the role", async () => {
    const { root, rows } = build();
    const res = await root.request("/github-enterprise/apps/installer", {
      method: "DELETE",
      headers: ADMIN,
    });
    expect(res.status).toBeLessThan(300);
    expect(rows[0]).toMatchObject({
      action: "github-enterprise.app.remove",
      targetId: "installer",
      actorName: "root",
    });
  });

  it("every mapped GitHub route is out of the sweep baseline", () => {
    const baseline = new Set(AUDIT_BASELINE_ROUTES);
    for (const e of AUDIT_ACTIONS_GITHUB) {
      expect(baseline.has(`${e.method} ${e.path}`)).toBe(false);
    }
    expect(AUDIT_ACTIONS_GITHUB.length).toBeGreaterThanOrEqual(23);
  });
});
