/**
 * Unit tests for HttpConditionsReporter and startConditionsReporting (change
 * detection, heartbeat with an injected Clock, retry after a failed send,
 * payload hygiene, never-throws behavior) and for fetchReportedConditions.
 */

import { describe, expect, test } from "bun:test";
import { createConditionList } from "./agent-conditions.ts";
import {
  CONDITIONS_HEARTBEAT_MS,
  CONDITIONS_TICK_MS,
  fetchReportedConditions,
  HttpConditionsReporter,
  startConditionsReporting,
} from "./conditions-reporter.ts";

function harness(responses: (Response | Error)[] = []) {
  let nowMs = Date.UTC(2026, 0, 1);
  const clock = { now: () => new Date(nowMs) };
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  let i = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const r = responses[i++] ?? new Response("{}", { status: 200 });
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  const reporter = new HttpConditionsReporter({
    apiUrl: "http://api",
    agentId: "a1",
    apiKey: "KEY",
    fetchFn,
    clock,
  });
  const conditions = createConditionList({ clock });
  return {
    reporter,
    conditions,
    calls,
    bodies: () => calls.map((c) => JSON.parse(String(c.init?.body))),
    advance: (ms: number) => {
      nowMs += ms;
    },
    at: (ms: number) => new Date(nowMs + ms),
  };
}

/** Captures the interval callback so a test can run a tick by hand. */
function fakeInterval() {
  const ticks: { fn: () => void; ms: number }[] = [];
  const setIntervalFn = ((fn: () => void, ms: number) => {
    ticks.push({ fn, ms });
    return 0;
  }) as unknown as typeof setInterval;
  return { ticks, setIntervalFn };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const login = {
  type: "model-login-rejected",
  pauses: "all",
  runtime: "claude",
  reason: "secret-looking free text",
} as const;

describe("HttpConditionsReporter", () => {
  test("PUTs only fixed fields, never the reason", async () => {
    const h = harness();
    h.conditions.start(login);
    await h.reporter.report(h.conditions.list());
    expect(h.calls[0]?.url).toBe("http://api/agents/a1/conditions");
    expect(h.calls[0]?.init?.method).toBe("PUT");
    expect(new Headers(h.calls[0]?.init?.headers).get("Authorization")).toBe(
      "Bearer KEY",
    );
    expect(h.bodies()[0]).toEqual({
      conditions: [
        {
          type: "model-login-rejected",
          runtime: "claude",
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
  });

  test("leaves out unknown types and keeps the rest", async () => {
    const h = harness();
    h.conditions.start({ type: "something-else", pauses: "all", reason: "x" });
    h.conditions.start({
      type: "github-rate-limit",
      pauses: "loop",
      reason: "x",
      endsAt: h.at(60_000),
    });
    await h.reporter.report(h.conditions.list());
    expect(h.bodies()[0].conditions).toEqual([
      {
        type: "github-rate-limit",
        startedAt: "2026-01-01T00:00:00.000Z",
        endsAt: "2026-01-01T00:01:00.000Z",
      },
    ]);
  });

  test("an unchanged list is sent again only after the heartbeat", async () => {
    const h = harness();
    await h.reporter.report([]);
    await h.reporter.report([]);
    expect(h.calls.length).toBe(1);
    h.advance(CONDITIONS_HEARTBEAT_MS);
    await h.reporter.report([]);
    expect(h.calls.length).toBe(2);
  });

  test.each([
    ["a network error", new Error("boom")],
    ["a non-2xx answer", new Response("no", { status: 503 })],
    ["an older admin without the route", new Response("no", { status: 404 })],
  ])("never throws on %s, and sends again on the next call", async (_n, r) => {
    const h = harness([r]);
    await h.reporter.report([]);
    await h.reporter.report([]);
    await h.reporter.report([]);
    expect(h.calls.length).toBe(2);
  });

  test("overlapping reports are sent one at a time, newest last", async () => {
    const h = harness();
    h.conditions.start(login);
    const first = h.reporter.report(h.conditions.list());
    h.conditions.end(login.type, "claude");
    const second = h.reporter.report(h.conditions.list());
    await Promise.all([first, second]);
    expect(h.bodies().map((b) => b.conditions.length)).toEqual([1, 0]);
  });
});

describe("fetchReportedConditions", () => {
  test("GETs this agent's conditions with its key and parses them", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return Response.json({
        snapshot: {
          conditions: [
            {
              type: "model-login-rejected",
              runtime: "claude",
              startedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              type: "github-rate-limit",
              startedAt: "2026-01-01T00:00:00.000Z",
              endsAt: "2026-01-01T00:01:00.000Z",
            },
          ],
        },
      });
    }) as unknown as typeof fetch;

    const conditions = await fetchReportedConditions({
      apiUrl: "http://api",
      agentId: "a1",
      apiKey: "KEY",
      fetchFn,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://api/agents/a1/conditions");
    expect(calls[0]?.init?.method).toBe("GET");
    expect(new Headers(calls[0]?.init?.headers).get("Authorization")).toBe(
      "Bearer KEY",
    );
    expect(conditions).toEqual([
      {
        type: "model-login-rejected",
        runtime: "claude",
        startedAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        type: "github-rate-limit",
        startedAt: new Date("2026-01-01T00:00:00Z"),
        endsAt: new Date("2026-01-01T00:01:00Z"),
      },
    ]);
  });
});

describe("startConditionsReporting", () => {
  test("sends on each change without waiting for a tick", async () => {
    const h = harness();
    const { setIntervalFn } = fakeInterval();
    const stop = startConditionsReporting(h.reporter, h.conditions, {
      setIntervalFn,
    });
    h.conditions.start(login);
    await flush();
    h.conditions.end(login.type, "claude");
    await flush();
    expect(h.bodies().map((b) => b.conditions.length)).toEqual([1, 0]);
    stop();
    h.conditions.start(login);
    await flush();
    expect(h.calls.length).toBe(2);
  });

  test("ticks within a minute, noticing a passed end time", async () => {
    const h = harness();
    const { ticks, setIntervalFn } = fakeInterval();
    startConditionsReporting(h.reporter, h.conditions, { setIntervalFn });
    expect(ticks[0]?.ms).toBe(CONDITIONS_TICK_MS);
    expect(CONDITIONS_TICK_MS).toBeLessThan(60_000);
    h.conditions.start({
      type: "github-rate-limit",
      pauses: "loop",
      reason: "x",
      endsAt: h.at(1_000),
    });
    await flush();
    h.advance(2_000);
    ticks[0]?.fn();
    await flush();
    expect(h.bodies().at(-1).conditions).toEqual([]);
    expect(h.calls.length).toBe(2);
  });

  test("a failed send of a change is retried on the next tick", async () => {
    const h = harness([new Error("down")]);
    const { ticks, setIntervalFn } = fakeInterval();
    startConditionsReporting(h.reporter, h.conditions, { setIntervalFn });
    h.conditions.start(login);
    await flush();
    ticks[0]?.fn();
    await flush();
    expect(h.bodies().map((b) => b.conditions.length)).toEqual([1, 1]);
  });
});
