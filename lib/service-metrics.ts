/**
 * lib/service-metrics.ts
 * Baseline service metrics for Sentry: request duration, event-loop lag and pg
 * pool usage.
 *
 * Every helper is a no-op without a client that has `metrics`, and a metrics
 * error is swallowed so it never changes a response or a query. Types are
 * structural so this module needs no direct dependency on `pg` or `hono`.
 */

import { currentRouteContext } from "./pool-observability.ts";

// ─── Client ───────────────────────────────────────────────────────────────────

export interface MetricAttributeOptions {
  unit?: string;
  attributes?: Record<string, string | boolean>;
}

export interface MetricsSink {
  gauge: (name: string, value: number) => void;
  count: (name: string, value?: number) => void;
  distribution: (
    name: string,
    value: number,
    options?: MetricAttributeOptions,
  ) => void;
}

/** The slice of `Sentry` these helpers use. */
export interface MetricsClient {
  metrics?: MetricsSink;
}

function safely(send: () => void): void {
  try {
    send();
  } catch {
    // metrics must never affect the caller
  }
}

const monotonicNow = (): number => performance.now();

// ─── Route pattern ────────────────────────────────────────────────────────────

/** The one route value reported for a request no handler route matches. */
export const UNMATCHED_ROUTE: string = "unmatched";

/** The slice of a hono `RouterRoute` these helpers read. */
export interface MatchedRoute {
  method: string;
  path: string;
}

/**
 * The route pattern serving a request, never the raw path. Middleware mounted
 * with `use()` registers as method "ALL" and matches unknown paths too, so only
 * method routes count; the first one is the handler hono runs.
 */
export function routePattern(matched: readonly MatchedRoute[]): string {
  const handler = matched.find(
    (r) => r.method !== "ALL" && r.path !== "*" && r.path !== "/*",
  );
  return handler?.path ?? UNMATCHED_ROUTE;
}

/**
 * A resolver for `routeContextMiddleware` yielding `routePattern`. It never
 * yields an empty list, so that middleware cannot fall back to the raw path.
 */
export function patternRouteResolver<C>(
  resolveMatched: (c: C) => readonly MatchedRoute[],
): (c: C) => { path: string }[] {
  return (c) => [{ path: routePattern(resolveMatched(c)) }];
}

// ─── Request duration ─────────────────────────────────────────────────────────

export interface RequestMetricsRequest {
  method: string;
}

export interface RequestMetricsResponse {
  status: number;
}

/** The slice of a hono `Context` the request middleware reads. */
export interface RequestMetricsContext {
  req: RequestMetricsRequest;
  res: RequestMetricsResponse;
  /** False until a response exists; reading `res` before then would create one. */
  finalized: boolean;
}

/** Hono middleware sending `http_request_ms` by route, method and status class. */
export function requestMetricsMiddleware<C extends RequestMetricsContext>(
  resolveMatched: (c: C) => readonly MatchedRoute[],
  client?: MetricsClient,
  now: () => number = monotonicNow,
) {
  return async (c: C, next: () => Promise<void>): Promise<void> => {
    const metrics = client?.metrics;
    if (!metrics) return next();
    const startedAt = now();
    let threw = true;
    try {
      await next();
      threw = false;
    } finally {
      safely(() => {
        const status = !threw && c.finalized ? c.res.status : 500;
        metrics.distribution("http_request_ms", now() - startedAt, {
          unit: "millisecond",
          attributes: {
            route: routePattern(resolveMatched(c)),
            method: c.req.method,
            status_class: `${Math.floor(status / 100)}xx`,
          },
        });
      });
    }
  };
}

// ─── Interval sampling ────────────────────────────────────────────────────────

export interface IntervalMetricsOptions {
  intervalMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export interface MetricsHandle {
  stop: () => void;
}

const NOOP_HANDLE: MetricsHandle = { stop: () => {} };

/** Runs `sample` on an interval that does not keep the process alive. */
function every(
  intervalMs: number,
  sample: () => void,
  options: IntervalMetricsOptions,
): () => void {
  const {
    setInterval: start = (fn, ms) => {
      const timer = setInterval(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearInterval: clear = (h) =>
      clearInterval(h as ReturnType<typeof setInterval>),
  } = options;
  const handle = start(sample, intervalMs);
  return () => clear(handle);
}

// ─── Event-loop lag ───────────────────────────────────────────────────────────

const DEFAULT_LAG_INTERVAL_MS = 5000;

/**
 * Gauges `event_loop_lag_ms`: how late each interval tick fired. Measures timer
 * drift because Bun only partially supports `monitorEventLoopDelay`.
 */
export function enableEventLoopLag(
  client?: MetricsClient,
  now: () => number = monotonicNow,
  options: IntervalMetricsOptions = {},
): MetricsHandle {
  const metrics = client?.metrics;
  if (!metrics) return NOOP_HANDLE;

  const intervalMs = options.intervalMs ?? DEFAULT_LAG_INTERVAL_MS;
  let expectedAt = now() + intervalMs;
  const stop = every(
    intervalMs,
    () => {
      const t = now();
      const lagMs = Math.max(0, t - expectedAt);
      expectedAt = t + intervalMs;
      safely(() => metrics.gauge("event_loop_lag_ms", lagMs));
    },
    options,
  );
  return { stop };
}

// ─── Pool metrics ─────────────────────────────────────────────────────────────

const DEFAULT_POOL_INTERVAL_MS = 15_000;

/** The slice of `pg.Pool` the pool metrics touch. */
export interface MetricsPool {
  // biome-ignore lint/suspicious/noExplicitAny: matches pg's overloaded connect()
  connect: (...args: any[]) => any;
  on: (event: "connect" | "remove", listener: () => void) => unknown;
  off: (event: "connect" | "remove", listener: () => void) => unknown;
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}

/**
 * Sends pool gauges (`pg_pool_total`, `pg_pool_idle`, `pg_pool_waiting`),
 * lifecycle counts (`pg_pool_connect`, `pg_pool_remove`) and per-acquire
 * latency (`pg_acquire_ms`, by route and whether a new client was dialed).
 * Observes only: pool settings and connect semantics are unchanged.
 */
export function enablePoolMetrics(
  pool: MetricsPool,
  client?: MetricsClient,
  now: () => number = monotonicNow,
  options: IntervalMetricsOptions = {},
): MetricsHandle {
  const metrics = client?.metrics;
  if (!metrics) return NOOP_HANDLE;

  const stopSampling = every(
    options.intervalMs ?? DEFAULT_POOL_INTERVAL_MS,
    () =>
      safely(() => {
        metrics.gauge("pg_pool_total", pool.totalCount);
        metrics.gauge("pg_pool_idle", pool.idleCount);
        metrics.gauge("pg_pool_waiting", pool.waitingCount);
      }),
    options,
  );

  // pg dials while connect() is in flight, so a 'connect' event between start
  // and settle means this acquire waited on a new client.
  let connectEvents = 0;
  const onConnect = () => {
    connectEvents++;
    safely(() => metrics.count("pg_pool_connect", 1));
  };
  const onRemove = () => safely(() => metrics.count("pg_pool_remove", 1));
  pool.on("connect", onConnect);
  pool.on("remove", onRemove);

  const originalConnect = pool.connect;
  pool.connect = function (this: unknown, ...args: unknown[]) {
    const startedAt = now();
    const connectsBefore = connectEvents;
    // Read the route now: a queued callback fires in the releasing request's
    // async context, which would name the wrong route.
    const context = currentRouteContext();
    const route = context ? `${context.method} ${context.route}` : "unknown";
    const record = () =>
      safely(() =>
        metrics.distribution("pg_acquire_ms", now() - startedAt, {
          unit: "millisecond",
          attributes: {
            route,
            new_connection: connectEvents > connectsBefore,
          },
        }),
      );

    // pg-pool's Pool.query calls connect(callback).
    const callback = args[0];
    if (typeof callback === "function") {
      args[0] = function (this: unknown, ...callbackArgs: unknown[]) {
        record();
        return callback.apply(this, callbackArgs);
      };
      return originalConnect.apply(this, args);
    }
    return Promise.resolve(originalConnect.apply(this, args)).finally(record);
  };

  return {
    stop: () => {
      stopSampling();
      pool.connect = originalConnect;
      pool.off("connect", onConnect);
      pool.off("remove", onRemove);
    },
  };
}
