import { describe, expect, test } from "bun:test";
import {
  currentRouteContext,
  runWithRouteContext,
} from "./pool-observability.ts";
import {
  enableEventLoopLag,
  enablePoolMetrics,
  type MatchedRoute,
  type MetricAttributeOptions,
  type MetricsClient,
  patternRouteResolver,
  requestMetricsMiddleware,
  routePattern,
  UNMATCHED_ROUTE,
} from "./service-metrics.ts";

// ─── Fakes ────────────────────────────────────────────────────────────────────

interface Sent {
  kind: "gauge" | "count" | "distribution";
  name: string;
  value: number | undefined;
  options?: MetricAttributeOptions;
}

function fakeClient() {
  const sent: Sent[] = [];
  const client: MetricsClient = {
    metrics: {
      gauge: (name, value) => {
        sent.push({ kind: "gauge", name, value });
      },
      count: (name, value) => {
        sent.push({ kind: "count", name, value });
      },
      distribution: (name, value, options) => {
        sent.push({ kind: "distribution", name, value, options });
      },
    },
  };
  return { client, sent };
}

const boom = () => {
  throw new Error("metrics transport down");
};
const throwingClient: MetricsClient = {
  metrics: { gauge: boom, count: boom, distribution: boom },
};

function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function fakeTimers() {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  return {
    timers,
    options: {
      setInterval: (fn: () => void, ms: number) => {
        const timer = { fn, ms, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearInterval: (handle: unknown) => {
        (handle as { cleared: boolean }).cleared = true;
      },
    },
    fire: () => {
      for (const t of timers) if (!t.cleared) t.fn();
    },
  };
}

// ─── Route pattern ────────────────────────────────────────────────────────────

describe("routePattern", () => {
  const mw = (path: string): MatchedRoute => ({ method: "ALL", path });

  test("returns the handler route, ignoring middleware", () => {
    expect(
      routePattern([
        mw("/*"),
        mw("/widgets/:id"),
        { method: "GET", path: "/widgets/:id" },
        mw("/*"),
      ]),
    ).toBe("/widgets/:id");
  });

  test("returns the first handler, which is the one hono runs", () => {
    expect(
      routePattern([
        { method: "GET", path: "/widgets/summary" },
        { method: "GET", path: "/widgets/:id" },
      ]),
    ).toBe("/widgets/summary");
  });

  test("returns the placeholder when only middleware or a bare wildcard matched", () => {
    expect(routePattern([])).toBe(UNMATCHED_ROUTE);
    expect(routePattern([mw("/*"), mw("/admin/*")])).toBe(UNMATCHED_ROUTE);
    expect(
      routePattern([
        { method: "GET", path: "/*" },
        { method: "GET", path: "*" },
      ]),
    ).toBe(UNMATCHED_ROUTE);
  });

  test("patternRouteResolver never yields an empty list", () => {
    const resolve = patternRouteResolver(() => []);
    expect(resolve({})).toEqual([{ path: UNMATCHED_ROUTE }]);
  });
});

// ─── Request duration ─────────────────────────────────────────────────────────

interface FakeContext {
  req: { method: string };
  res: { status: number };
  finalized: boolean;
}

const context = (status = 200): FakeContext => ({
  req: { method: "GET" },
  res: { status },
  finalized: true,
});

const widgetRoute = () => [{ method: "GET", path: "/widgets/:id" }];

describe("requestMetricsMiddleware", () => {
  test("sends http_request_ms with route, method and status class", async () => {
    const { client, sent } = fakeClient();
    const clock = fakeClock();
    const mw = requestMetricsMiddleware(widgetRoute, client, clock.now);

    await mw(context(404), async () => clock.advance(42));

    expect(sent).toEqual([
      {
        kind: "distribution",
        name: "http_request_ms",
        value: 42,
        options: {
          unit: "millisecond",
          attributes: {
            route: "/widgets/:id",
            method: "GET",
            status_class: "4xx",
          },
        },
      },
    ]);
  });

  test("measures a thrown error as 5xx and rethrows it", async () => {
    const { client, sent } = fakeClient();
    const mw = requestMetricsMiddleware(widgetRoute, client, () => 0);
    const c = context(200);
    c.finalized = false;

    await expect(
      mw(c, async () => {
        throw new Error("handler blew up");
      }),
    ).rejects.toThrow("handler blew up");

    expect(sent[0]?.options?.attributes?.status_class).toBe("5xx");
  });

  test("does not read the response when none was produced", async () => {
    const { client, sent } = fakeClient();
    const mw = requestMetricsMiddleware(widgetRoute, client, () => 0);
    let reads = 0;
    const c: FakeContext = {
      req: { method: "GET" },
      finalized: false,
      get res() {
        reads++;
        return { status: 200 };
      },
    };

    await mw(c, async () => {});

    expect(reads).toBe(0);
    expect(sent[0]?.options?.attributes?.status_class).toBe("5xx");
  });

  test("is a pass-through without a metrics client", async () => {
    for (const client of [undefined, {}]) {
      let called = 0;
      const mw = requestMetricsMiddleware(
        () => {
          throw new Error("must not resolve routes");
        },
        client,
        () => {
          throw new Error("must not read the clock");
        },
      );
      await mw(context(), async () => {
        called++;
      });
      expect(called).toBe(1);
    }
  });

  test("swallows a metrics error", async () => {
    const mw = requestMetricsMiddleware(widgetRoute, throwingClient, () => 0);
    await expect(mw(context(), async () => {})).resolves.toBeUndefined();
  });
});

// ─── Event-loop lag ───────────────────────────────────────────────────────────

describe("enableEventLoopLag", () => {
  test("gauges the timer drift as event_loop_lag_ms", () => {
    const { client, sent } = fakeClient();
    const clock = fakeClock();
    const timers = fakeTimers();
    enableEventLoopLag(client, clock.now, {
      ...timers.options,
      intervalMs: 100,
    });
    expect(timers.timers.map((t) => t.ms)).toEqual([100]);

    clock.advance(130);
    timers.fire();
    clock.advance(90);
    timers.fire();

    expect(sent).toEqual([
      { kind: "gauge", name: "event_loop_lag_ms", value: 30 },
      { kind: "gauge", name: "event_loop_lag_ms", value: 0 },
    ]);
  });

  test("defaults to a 5 s interval and stops its timer", () => {
    const timers = fakeTimers();
    const lag = enableEventLoopLag(
      fakeClient().client,
      () => 0,
      timers.options,
    );
    expect(timers.timers[0]?.ms).toBe(5000);
    lag.stop();
    expect(timers.timers[0]?.cleared).toBe(true);
  });

  test("starts no timer without a metrics client", () => {
    const timers = fakeTimers();
    enableEventLoopLag(undefined, () => 0, timers.options).stop();
    enableEventLoopLag({}, () => 0, timers.options).stop();
    expect(timers.timers).toEqual([]);
  });

  test("swallows a metrics error", () => {
    const timers = fakeTimers();
    enableEventLoopLag(throwingClient, () => 0, timers.options);
    expect(() => timers.fire()).not.toThrow();
  });
});

// ─── Pool metrics ─────────────────────────────────────────────────────────────

type Callback = (err: unknown, client?: unknown) => void;

function fakePool() {
  const listeners: Record<string, (() => void)[]> = {};
  const state = { dial: false, fail: false, work: () => {} };
  const emit = (event: string) => {
    for (const listener of listeners[event] ?? []) listener();
  };
  const pool = {
    totalCount: 3,
    idleCount: 2,
    waitingCount: 1,
    connect: (cb?: Callback): Promise<string> | undefined => {
      if (state.dial) emit("connect");
      state.work();
      if (cb) {
        cb(undefined, "client");
        return undefined;
      }
      return state.fail
        ? Promise.reject(new Error("no connection"))
        : Promise.resolve("client");
    },
    on: (event: "connect" | "remove", listener: () => void) => {
      listeners[event] ??= [];
      listeners[event].push(listener);
    },
    off: (event: "connect" | "remove", listener: () => void) => {
      listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener);
    },
  };
  return { pool, state, emit, listeners };
}

const acquires = (sent: Sent[]) =>
  sent.filter((m) => m.name === "pg_acquire_ms");

describe("enablePoolMetrics", () => {
  test("samples the pool gauges on its interval", () => {
    const { client, sent } = fakeClient();
    const timers = fakeTimers();
    enablePoolMetrics(fakePool().pool, client, () => 0, timers.options);
    expect(timers.timers[0]?.ms).toBe(15_000);

    timers.fire();

    expect(sent).toEqual([
      { kind: "gauge", name: "pg_pool_total", value: 3 },
      { kind: "gauge", name: "pg_pool_idle", value: 2 },
      { kind: "gauge", name: "pg_pool_waiting", value: 1 },
    ]);
  });

  test("counts pool connect and remove events", () => {
    const { client, sent } = fakeClient();
    const { pool, emit } = fakePool();
    enablePoolMetrics(pool, client, () => 0, fakeTimers().options);

    emit("connect");
    emit("remove");

    expect(sent).toEqual([
      { kind: "count", name: "pg_pool_connect", value: 1 },
      { kind: "count", name: "pg_pool_remove", value: 1 },
    ]);
  });

  test("times a promise acquire, tagged with the current route", async () => {
    const { client, sent } = fakeClient();
    const clock = fakeClock();
    const { pool, state } = fakePool();
    state.work = () => clock.advance(7);
    enablePoolMetrics(pool, client, clock.now, fakeTimers().options);

    const got = await runWithRouteContext(
      { method: "GET", route: "/widgets/:id" },
      () => pool.connect(),
    );

    expect(got).toBe("client");
    expect(acquires(sent)).toEqual([
      {
        kind: "distribution",
        name: "pg_acquire_ms",
        value: 7,
        options: {
          unit: "millisecond",
          attributes: { route: "GET /widgets/:id", new_connection: false },
        },
      },
    ]);
  });

  test("times a callback acquire outside a request and flags a new connection", () => {
    const { client, sent } = fakeClient();
    const { pool, state } = fakePool();
    state.dial = true;
    enablePoolMetrics(pool, client, () => 0, fakeTimers().options);
    let got: unknown;

    pool.connect((_err, c) => {
      got = c;
    });

    expect(currentRouteContext()).toBeUndefined();
    expect(got).toBe("client");
    expect(acquires(sent)[0]?.options?.attributes).toEqual({
      route: "unknown",
      new_connection: true,
    });
  });

  test("times a failed acquire and passes the error through", async () => {
    const { client, sent } = fakeClient();
    const { pool, state } = fakePool();
    state.fail = true;
    enablePoolMetrics(pool, client, () => 0, fakeTimers().options);

    await expect(pool.connect()).rejects.toThrow("no connection");

    expect(acquires(sent)).toHaveLength(1);
  });

  test("stop restores connect, detaches listeners and clears the timer", () => {
    const timers = fakeTimers();
    const { pool, listeners } = fakePool();
    const original = pool.connect;
    const metrics = enablePoolMetrics(
      pool,
      fakeClient().client,
      () => 0,
      timers.options,
    );

    metrics.stop();

    expect(pool.connect).toBe(original);
    expect(listeners.connect).toEqual([]);
    expect(listeners.remove).toEqual([]);
    expect(timers.timers[0]?.cleared).toBe(true);
  });

  test("leaves the pool alone without a metrics client", () => {
    const timers = fakeTimers();
    const { pool, listeners } = fakePool();
    const original = pool.connect;

    enablePoolMetrics(pool, undefined, () => 0, timers.options).stop();
    enablePoolMetrics(pool, {}, () => 0, timers.options).stop();

    expect(pool.connect).toBe(original);
    expect(listeners).toEqual({});
    expect(timers.timers).toEqual([]);
  });

  test("swallows metrics errors without affecting acquires or events", async () => {
    const timers = fakeTimers();
    const { pool, emit } = fakePool();
    enablePoolMetrics(pool, throwingClient, () => 0, timers.options);
    let got: unknown;

    expect(() => timers.fire()).not.toThrow();
    expect(() => emit("connect")).not.toThrow();
    expect(() => emit("remove")).not.toThrow();
    pool.connect((_err, c) => {
      got = c;
    });
    expect(got).toBe("client");
    await expect(pool.connect()).resolves.toBe("client");
  });
});
