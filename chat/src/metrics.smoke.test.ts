/**
 * chat/src/metrics.smoke.test.ts
 *
 * In-process tests for the request metrics the chat app sends: the route tag is
 * the matched pattern (never the raw path), and metrics never change a
 * response.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { currentRouteContext } from "@app-vitals/agent-lib/pool-observability";
import type {
  MetricAttributeOptions,
  MetricsClient,
} from "@app-vitals/agent-lib/service-metrics";
import { createChatServiceApp } from "./app.ts";
import {
  fakeAdminTokenService,
  fakeMessageService,
  fakeThreadService,
} from "./test-support/test-fakes.ts";

const AUTH = { headers: { Authorization: "Bearer admin-token" } };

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

function makeApp(sentryClient?: MetricsClient) {
  const routes: (string | undefined)[] = [];
  const tokenService = fakeAdminTokenService();
  const validate = tokenService.validate;
  // Records the route pg metrics would be tagged with while auth queries run.
  tokenService.validate = async (raw) => {
    routes.push(currentRouteContext()?.route);
    return validate(raw);
  };
  const threadService = fakeThreadService();
  const app = createChatServiceApp({
    tokenService,
    threadService,
    messageService: fakeMessageService(),
    sentryClient,
  });
  return { app, threadService, routes };
}

describe("chat request metrics", () => {
  it("tags a request with the matched route pattern, method and status class", async () => {
    const { client, requests } = fakeClient();
    const { app, routes } = makeApp(client);

    const res = await app.request("/threads/thread-9876", AUTH);

    expect(res.status).toBe(404);
    expect(requests).toEqual([
      { route: "/threads/:id", method: "GET", status_class: "4xx" },
    ]);
    expect(routes).toEqual(["/threads/:id"]);
  });

  it("tags a nested route and a successful response", async () => {
    const { client, requests } = fakeClient();
    const { app, threadService } = makeApp(client);
    const thread = await threadService.create({ agentId: "agent-1" });

    const res = await app.request(`/threads/${thread.id}/messages`, AUTH);

    expect(res.status).toBe(200);
    expect(requests).toEqual([
      {
        route: "/threads/:threadId/messages",
        method: "GET",
        status_class: "2xx",
      },
    ]);
  });

  it("keeps the route pattern when auth rejects the request", async () => {
    const { client, requests } = fakeClient();
    const { app } = makeApp(client);

    const res = await app.request("/threads/thread-9876");

    expect(res.status).toBe(401);
    expect(requests).toEqual([
      { route: "/threads/:id", method: "GET", status_class: "4xx" },
    ]);
  });

  it("uses one placeholder for unmatched paths, with or without auth", async () => {
    const { client, requests } = fakeClient();
    const { app, routes } = makeApp(client);

    const anonymous = await app.request("/no/such/path-1234");
    const authed = await app.request("/no/such/path-1234", AUTH);

    expect(anonymous.status).toBe(401);
    expect(authed.status).toBe(404);
    expect(requests.map((r) => r?.route)).toEqual(["unmatched", "unmatched"]);
    expect(routes).toEqual(["unmatched"]);
  });

  it("measures an unhandled error as 5xx without changing the response", async () => {
    const { client, requests } = fakeClient();
    const { app, threadService } = makeApp(client);
    threadService.findById = async () => {
      throw new Error("database unavailable");
    };
    const errorLog = spyOn(console, "error").mockImplementation(() => {});

    const res = await app.request("/threads/thread-9876", AUTH);

    errorLog.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
    expect(requests).toEqual([
      { route: "/threads/:id", method: "GET", status_class: "5xx" },
    ]);
  });

  it("returns the same response when the metrics client throws", async () => {
    const boom = () => {
      throw new Error("metrics transport down");
    };
    const { app } = makeApp({
      metrics: { gauge: boom, count: boom, distribution: boom },
    });

    const res = await app.request("/health");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", service: "chat" });
  });
});
