/**
 * admin/src/request-metrics.smoke.test.ts
 *
 * In-process tests for the request metrics admin's root app sends, over the real
 * runtime API app (per-route auth) and an app built on createAdminApiHono (its
 * own "*" middleware): the route tag is the matched pattern, never the raw path,
 * and metrics never change a response.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { currentRouteContext } from "@app-vitals/agent-lib/pool-observability";
import type {
  MetricAttributeOptions,
  MetricsClient,
} from "@app-vitals/agent-lib/service-metrics";
import { Hono } from "hono";
import { createAdminApiHono, parseAdminApiKeys } from "./agents-api.ts";
import { createAgentRuntimeApp } from "./api.ts";
import { mountRequestMetrics } from "./request-metrics.ts";

const AUTH = { headers: { Authorization: "Bearer test-key" } };

function fakeClient() {
  const requests: MetricAttributeOptions["attributes"][] = [];
  const client: MetricsClient = {
    metrics: {
      gauge: () => {},
      count: () => {},
      distribution: (name, _value, options) => {
        if (name === "http_request_ms") requests.push(options?.attributes);
      },
    },
  };
  return { client, requests };
}

interface AppOverrides {
  getById?: () => Promise<null>;
}

function makeApp(client?: MetricsClient, overrides: AppOverrides = {}) {
  const root = new Hono();
  mountRequestMetrics(root, client);

  root.route(
    "/agents",
    createAgentRuntimeApp({
      agentEnvService: { getConfigBundle: async () => null },
      agentCronJobService: { list: async () => [] },
      agentService: { getById: overrides.getById ?? (async () => null) },
      agentPluginService: { listEnabled: async () => [] },
      adminApiKeys: parseAdminApiKeys("tests:test-key:*"),
      agentTokenService: { validate: async () => null },
      sessionSecret: "test-session-secret-32-characters!",
    }),
  );

  const api = createAdminApiHono();
  api.get("/widgets/:id", (c) => c.json({ ok: true }));
  root.route("/", api);

  // The route pg metrics would be tagged with while a request runs.
  const routes: (string | undefined)[] = [];
  root.use("*", async (_c, next) => {
    routes.push(currentRouteContext()?.route);
    await next();
  });
  root.get("/later/:id", (c) => c.text("ok"));

  return { app: root, routes };
}

describe("admin request metrics", () => {
  it("tags a request with the matched route pattern, method and status class", async () => {
    const { client, requests } = fakeClient();
    const { app, routes } = makeApp(client);

    const res = await app.request("/later/thing-9876");

    expect(res.status).toBe(200);
    expect(requests).toEqual([
      { route: "/later/:id", method: "GET", status_class: "2xx" },
    ]);
    expect(routes).toEqual(["/later/:id"]);
  });

  it("tags a sub-app route with its full pattern", async () => {
    const { client, requests } = fakeClient();
    const { app } = makeApp(client);

    const res = await app.request("/agents/agent-9876/config", AUTH);

    expect(res.status).toBe(404);
    expect(requests).toEqual([
      { route: "/agents/:id/config", method: "GET", status_class: "4xx" },
    ]);
  });

  it("keeps the route pattern when auth rejects the request", async () => {
    const { client, requests } = fakeClient();
    const { app } = makeApp(client);

    const res = await app.request("/agents/agent-9876/config");

    expect(res.status).toBe(401);
    expect(requests).toEqual([
      { route: "/agents/:id/config", method: "GET", status_class: "4xx" },
    ]);
  });

  it("uses one placeholder for unmatched paths despite wildcard middleware", async () => {
    const { client, requests } = fakeClient();
    const { app, routes } = makeApp(client);

    await app.request("/no/such/path-1234", AUTH);
    await app.request("/agents/agent-9876/nothing", AUTH);
    // A real path with a method no route serves: only its auth middleware matches.
    await app.request("/agents/agent-9876/config", {
      ...AUTH,
      method: "DELETE",
    });

    expect(requests.map((r) => r?.route)).toEqual([
      "unmatched",
      "unmatched",
      "unmatched",
    ]);
    expect(routes).toEqual(["unmatched", "unmatched", "unmatched"]);
  });

  it("measures an unhandled error as 5xx without changing the response", async () => {
    const { client, requests } = fakeClient();
    const { app } = makeApp(client, {
      getById: async () => {
        throw new Error("database unavailable");
      },
    });
    const errorLog = spyOn(console, "error").mockImplementation(() => {});

    const res = await app.request("/agents/agent-9876/config", AUTH);

    errorLog.mockRestore();
    expect(res.status).toBe(500);
    expect(requests).toEqual([
      { route: "/agents/:id/config", method: "GET", status_class: "5xx" },
    ]);
  });

  it("returns the same response when the metrics client throws", async () => {
    const boom = () => {
      throw new Error("metrics transport down");
    };
    const { app } = makeApp({
      metrics: { gauge: boom, count: boom, distribution: boom },
    });

    const res = await app.request("/widgets/widget-1");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
