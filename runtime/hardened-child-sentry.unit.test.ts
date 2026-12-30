import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  type ChildSentryClient,
  captureChildFatal,
  initChildSentry,
  installChildFatalHandlers,
  stripChildEvent,
  tagChildAgent,
  tagChildIdentity,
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
    expect(o.sendDefaultPii).toBeUndefined();
    expect(o.enableLogs).toBeUndefined();
    expect(o.traceLifecycle).toBe("static");
    expect(o.dataCollection.userInfo).toBe(false);
    expect(o.dataCollection.cookies).toBe(false);
    expect(o.dataCollection.httpBodies).toEqual([]);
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
  it("tags the handoff's agent id and nothing secret", () => {
    const { calls, client } = fakeClient();
    tagChildAgent(
      {
        agentId: "agent-1",
        apiKey: "unit-secret-key",
        apiUrl: "http://a",
      } as { agentId: string },
      client,
    );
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

describe("agent name and account tags", () => {
  function identityClient() {
    const tags: Record<string, string | undefined> = {};
    return {
      tags,
      client: {
        getGlobalScope: () => ({
          setTag: (k: string, v: string | undefined) => {
            tags[k] = v;
          },
        }),
      },
    };
  }

  it("tags them from the handoff next to the agent id", () => {
    const { calls, client } = fakeClient();
    const identity = identityClient();
    tagChildAgent(
      {
        agentId: "agent-1",
        agentName: "Test Agent",
        accountId: "acct-1",
        apiKey: "unit-secret-key",
      } as { agentId: string },
      client,
      identity.client,
    );
    expect(calls.tags).toEqual([["agent_id", "agent-1"]]);
    expect(identity.tags).toEqual({
      agent_name: "Test Agent",
      account_id: "acct-1",
    });
  });

  it("updates and removes them later", () => {
    const identity = identityClient();
    tagChildIdentity({ agentName: "A", accountId: "1" }, identity.client);
    tagChildIdentity({ agentName: "B" }, identity.client);
    expect(identity.tags).toEqual({ agent_name: "B", account_id: undefined });
  });

  it("beforeSend redacts live secret values in the tags", () => {
    process.env.SENTRY_DSN = "https://k@o.example/1";
    const savedToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "unit-gh-token-value";
    try {
      const { calls, client } = fakeClient();
      initChildSentry("mcp-proxy", client);
      const before = calls.init[0].beforeSend as (e: object) => unknown;
      expect(before({ tags: { agent_name: "x unit-gh-token-value" } })).toEqual(
        { tags: { agent_name: "x [Filtered]" } },
      );
    } finally {
      if (savedToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = savedToken;
    }
  });
});

describe("installChildFatalHandlers", () => {
  const EVENTS = ["uncaughtException", "unhandledRejection"] as const;

  for (const event of EVENTS) {
    it(`${event}: captures, flushes, then exits 1`, async () => {
      // Isolate: park the runner's listeners so only ours see the emit.
      const parked = EVENTS.map((e) => [e, process.listeners(e)] as const);
      for (const e of EVENTS) process.removeAllListeners(e);
      const order: string[] = [];
      const { calls, client } = fakeClient();
      let exited!: () => void;
      const done = new Promise<void>((r) => {
        exited = r;
      });
      try {
        installChildFatalHandlers(
          {
            ...client,
            captureException: (e) => {
              order.push("capture");
              client.captureException(e);
            },
            flush: async () => {
              await Promise.resolve();
              order.push("flush");
              calls.flushed++;
            },
          },
          (code) => {
            order.push(`exit:${code}`);
            exited();
          },
        );
        expect(process.listenerCount("uncaughtException")).toBe(1);
        expect(process.listenerCount("unhandledRejection")).toBe(1);
        const err = new Error(`fatal via ${event}`);
        (process.emit as (e: string, ...a: unknown[]) => boolean)(event, err);
        await done;
        expect(calls.errors).toEqual([err]);
        expect(order).toEqual(["capture", "flush", "exit:1"]);
      } finally {
        for (const e of EVENTS) process.removeAllListeners(e);
        for (const [e, ls] of parked) {
          for (const l of ls) process.on(e, l as (...a: unknown[]) => void);
        }
      }
    });
  }
});
