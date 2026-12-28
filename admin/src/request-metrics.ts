/**
 * admin/src/request-metrics.ts
 *
 * The per-request instrumentation startAdmin mounts on its root app, ahead of
 * every other middleware so each request is measured (auth refusals included).
 */

import { routeContextMiddleware } from "@app-vitals/agent-lib/pool-observability";
import {
  type MetricsClient,
  patternRouteResolver,
  requestMetricsMiddleware,
} from "@app-vitals/agent-lib/service-metrics";
import type { Hono } from "hono";
import { matchedRoutes } from "hono/route";

/**
 * Sends `http_request_ms` per request (nothing without a client) and records the
 * route pattern so pool logs and metrics can name it.
 */
export function mountRequestMetrics(root: Hono, client?: MetricsClient): void {
  root.use("*", requestMetricsMiddleware(matchedRoutes, client));
  root.use("*", routeContextMiddleware(patternRouteResolver(matchedRoutes)));
}
