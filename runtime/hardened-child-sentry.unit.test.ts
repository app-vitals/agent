import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  captureChildFatal,
  type ChildSentryClient,
  initChildSentry,
  stripChildEvent,
  tagChildAgent,
} from "./hardened-child-sentry.ts";
import { buildHardenedChildEnv } from "./hardened-child-supervisor.ts";

function fakeClient() {
  const calls = {
    init: [] as Record<string, unknown>[],
    tags: [] as [string, string][],
    errors: [] as unknown[],
    flushed: 0,
  };
  const client: ChildSentryClient = {
    init: (o) => calls.init.push(o),
    setTag: (k, v) => calls.tags.push([k, v]),
    captureException: (e) => calls.errors.push(e),
    flush: async () => {
      calls.flushed++;
    },
  };
  return { calls, client };
}

const saved: Record<string, string | undefined> = {};
const KEYS = ["NODE_ENV", "SENTRY_DSN", "SENTRY_ENVIRONMENT"];
beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("buildHardenedChildEnv Sentry allowlist", () => {
  it("passes the DSN and environment name, still drops credentials", () => {
    const env = buildHardenedChildEnv({
      PATH: "/usr/bin",
      SENTRY_DSN: "https://k@o.example/1",
      SENTRY_ENVIRONMENT: "staging",
      SENTRY_AUTH_TOKEN: "t",
      GH_APP_PRIVATE_KEY: "y",
      SHIPWRIGHT_AGENT_API_KEY: "k",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      SENTRY_DSN: "https://k@o.example/1",
      SENTRY_ENVIRONMENT: "staging",
    });
  });
});

describe("initChildSentry", () => {
  it("is skipped without a DSN", () => {
    delete process.env.SENTRY_DSN;
    const { calls, client } = fakeClient();
    expect(initChildSentry("mcp-proxy", client)).toBe(false);
    expect(calls.init).toHaveLength(0);
  });

  it("initializes with the service tag and a minimal config", () => {
    process.env.SENTRY_DSN = "https://k@o.example/1";
    process.env.SENTRY_ENVIRONMENT = "staging";
    const { calls, client } = fakeClient();
    expect(initChildSentry("credential-broker", client)).toBe(true);
    const o = calls.init[0] as Record<string, any>;
    expect(o.environment).toBe("staging");
    expect(o.initialScope.tags.service).toBe("credential-broker");
    expect(o.defaultIntegrations).toBe(false);
    expect(o.sendDefaultPii).toBe(false);
    expect(o.enableLogs).toBe(false);
  });

  it("beforeSend strips request, env-bearing contexts and extras", () => {
    process.env.SENTRY_DSN = "https://k@o.example/1";
    const { calls, client } = fakeClient();
    initChildSentry("mcp-proxy", client);
    const before = calls.init[0].beforeSend as (
      e: object,
    ) => Record<string, unknown>;
    const out = before({
      message: "boom",
      tags: { service: "mcp-proxy" },
      request: {
        headers: { authorization: "x" },
        query_string: "a=b",
        data: "b",
      },
      contexts: { env: { KEY: "v" } },
      extra: { x: 1 },
      user: { ip_address: "1" },
      breadcrumbs: [{}],
    });
    expect(out).toEqual({ message: "boom", tags: { service: "mcp-proxy" } });
    expect(stripChildEvent({ a: 1 })).toEqual({ a: 1 });
  });
});

describe("tag and capture", () => {
  it("tags the agent id", () => {
    const { calls, client } = fakeClient();
    tagChildAgent("agent-1", client);
    expect(calls.tags).toEqual([["agent_id", "agent-1"]]);
  });

  it("captures and flushes, and never throws", async () => {
    const { calls, client } = fakeClient();
    const err = new Error("startup failed");
    await captureChildFatal(err, client);
    expect(calls.errors).toEqual([err]);
    expect(calls.flushed).toBe(1);
    await captureChildFatal(err, {
      ...client,
      captureException: () => {
        throw new Error("x");
      },
    });
  });
});
