import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SECRET_ENV_VARS } from "./secret-env-vars.ts";
import {
  type AgentIdentityTagClient,
  initSentry,
  liveSecretValues,
  readAgentIdentity,
  redactAgentIdentity,
  SENTRY_DATA_COLLECTION,
  scrubEvent,
  scrubLog,
  setAgentIdentityTags,
} from "./sentry.ts";

function createFakeSentryClient() {
  const calls: unknown[] = [];
  return {
    init: (options: unknown) => {
      calls.push(options);
    },
    calls,
  };
}

// Snapshot the env vars this suite touches so we can restore them exactly,
// keeping this suite isolated from sibling suites sharing the Bun test process.
const ENV_KEYS_UNDER_TEST = [
  ...SECRET_ENV_VARS,
  "SENTRY_DSN",
  "SENTRY_ENVIRONMENT",
  "NODE_ENV",
];
const originalEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS_UNDER_TEST) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS_UNDER_TEST) {
    const original = originalEnv[key];
    if (original === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = original;
    }
  }
});

describe("initSentry — SENTRY_DSN unset", () => {
  test("never calls sentryClient.init", () => {
    delete process.env.SENTRY_DSN;
    const fakeClient = createFakeSentryClient();

    initSentry({ service: "metrics" }, fakeClient);

    expect(fakeClient.calls.length).toBe(0);
  });
});

describe("initSentry — NODE_ENV=test", () => {
  test("never calls sentryClient.init even with SENTRY_DSN set", () => {
    process.env.NODE_ENV = "test";
    process.env.SENTRY_DSN = "https://example@o0.ingest.sentry.io/0";
    const fakeClient = createFakeSentryClient();

    initSentry({ service: "metrics" }, fakeClient);

    expect(fakeClient.calls.length).toBe(0);
  });
});

describe("initSentry — SENTRY_DSN set", () => {
  test("calls sentryClient.init with the data-collection baseline, service tag, and scrub hooks wired", () => {
    process.env.SENTRY_DSN = "https://example@o0.ingest.sentry.io/0";
    const fakeClient = createFakeSentryClient();

    initSentry({ service: "metrics" }, fakeClient);

    expect(fakeClient.calls.length).toBe(1);
    const options = fakeClient.calls[0] as {
      dsn: string;
      dataCollection: unknown;
      traceLifecycle: string;
      initialScope: { tags: { service: string } };
      beforeSend: unknown;
      beforeSendLog: unknown;
      environment: string;
    };

    expect(options.dsn).toBe("https://example@o0.ingest.sentry.io/0");
    expect(options.dataCollection).toBe(SENTRY_DATA_COLLECTION);
    expect(options.traceLifecycle).toBe("static");
    expect(SENTRY_DATA_COLLECTION.userInfo).toBe(false);
    expect(SENTRY_DATA_COLLECTION.httpBodies).toEqual([]);
    expect(options.initialScope.tags.service).toBe("metrics");
    expect(options.beforeSend).toBe(scrubEvent);
    expect(options.beforeSendLog).toBe(scrubLog);
  });

  test("SENTRY_DATA_COLLECTION pins the privacy baseline (deny lists and disabled flags)", () => {
    // Literal values on purpose: emptying the deny list or flipping a flag
    // must fail this test, so v11 can't start sending client IPs, headers or
    // query data unnoticed.
    const deny = ["forwarded", "-ip", "remote-", "via", "-user"];
    expect(SENTRY_DATA_COLLECTION).toEqual({
      userInfo: false,
      cookies: { deny },
      urlQueryParams: { deny },
      httpHeaders: {
        request: { deny },
        response: { deny },
      },
      httpBodies: [],
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      graphQL: { document: false, variables: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 7,
    });
  });

  test("environment falls back to SENTRY_ENVIRONMENT, then NODE_ENV, then production", () => {
    process.env.SENTRY_DSN = "https://example@o0.ingest.sentry.io/0";

    process.env.SENTRY_ENVIRONMENT = "staging";
    process.env.NODE_ENV = "production";
    let fakeClient = createFakeSentryClient();
    initSentry({ service: "agent" }, fakeClient);
    expect((fakeClient.calls[0] as { environment: string }).environment).toBe(
      "staging",
    );

    delete process.env.SENTRY_ENVIRONMENT;
    process.env.NODE_ENV = "development";
    fakeClient = createFakeSentryClient();
    initSentry({ service: "agent" }, fakeClient);
    expect((fakeClient.calls[0] as { environment: string }).environment).toBe(
      "development",
    );

    delete process.env.SENTRY_ENVIRONMENT;
    delete process.env.NODE_ENV;
    fakeClient = createFakeSentryClient();
    initSentry({ service: "agent" }, fakeClient);
    expect((fakeClient.calls[0] as { environment: string }).environment).toBe(
      "production",
    );
  });

  test("integrations include a console logging integration configured for log/warn/error", () => {
    process.env.SENTRY_DSN = "https://example@o0.ingest.sentry.io/0";
    const fakeClient = createFakeSentryClient();

    initSentry({ service: "task-store" }, fakeClient);

    const options = fakeClient.calls[0] as { integrations: unknown[] };
    expect(Array.isArray(options.integrations)).toBe(true);
    expect(options.integrations.length).toBeGreaterThan(0);
  });

  test("agent_id tag is included in initialScope.tags when agentId is passed", () => {
    process.env.SENTRY_DSN = "https://example@o0.ingest.sentry.io/0";
    const fakeClient = createFakeSentryClient();

    initSentry({ service: "agent", agentId: "test-agent-123" }, fakeClient);

    expect(fakeClient.calls.length).toBe(1);
    const options = fakeClient.calls[0] as {
      initialScope: { tags: Record<string, string> };
    };
    expect(options.initialScope.tags.agent_id).toBe("test-agent-123");
  });

  test("agent_id tag is absent when agentId is not passed", () => {
    process.env.SENTRY_DSN = "https://example@o0.ingest.sentry.io/0";
    const fakeClient = createFakeSentryClient();

    initSentry({ service: "metrics" }, fakeClient);

    expect(fakeClient.calls.length).toBe(1);
    const options = fakeClient.calls[0] as {
      initialScope: { tags: Record<string, unknown> };
    };
    expect(options.initialScope.tags).not.toHaveProperty("agent_id");
  });
});

describe("scrubEvent — header stripping", () => {
  test("strips Authorization and Cookie request headers unconditionally, even with no secrets set", () => {
    const event = {
      request: {
        headers: {
          Authorization: "Bearer abc123",
          Cookie: "session=xyz",
          "User-Agent": "test-agent",
        },
      },
    };

    const scrubbed = scrubEvent(event as never, {} as never);

    expect(scrubbed?.request?.headers?.Authorization).toBe("[Filtered]");
    expect(scrubbed?.request?.headers?.Cookie).toBe("[Filtered]");
    expect(scrubbed?.request?.headers?.["User-Agent"]).toBe("test-agent");
  });
});

describe("scrubEvent — secret redaction", () => {
  test("redacts a nested error message matching a currently-set secret env var", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-super-secret-value";
    const event = {
      exception: {
        values: [
          {
            type: "Error",
            value: "sk-ant-super-secret-value",
          },
        ],
      },
    };

    const scrubbed = scrubEvent(event as never, {} as never) as {
      exception: { values: Array<{ value: string }> };
    };

    expect(scrubbed.exception.values[0].value).toBe("[Filtered]");
  });

  test("redacts a secret embedded within a longer string, not just an exact match", () => {
    process.env.GH_TOKEN = "ghp_secretvalue";
    const event = {
      exception: {
        values: [
          {
            type: "Error",
            value: "Failed to authenticate: Bearer ghp_secretvalue",
          },
        ],
      },
    };

    const scrubbed = scrubEvent(event as never, {} as never) as {
      exception: { values: Array<{ value: string }> };
    };

    expect(scrubbed.exception.values[0].value).toBe(
      "Failed to authenticate: Bearer [Filtered]",
    );
  });

  test("does not redact anything when no secrets are set (no false positives)", () => {
    const event = {
      message: "a perfectly normal message",
      extra: { note: "nothing sensitive here", count: 42 },
    };

    const scrubbed = scrubEvent(
      JSON.parse(JSON.stringify(event)) as never,
      {} as never,
    );

    expect(scrubbed).toEqual(event as never);
  });

  test("does not touch non-string values", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-super-secret-value";
    const event = {
      extra: { count: 42, enabled: true, nothing: null },
    };

    const scrubbed = scrubEvent(event as never, {} as never) as unknown as {
      extra: { count: number; enabled: boolean; nothing: null };
    };

    expect(scrubbed.extra.count).toBe(42);
    expect(scrubbed.extra.enabled).toBe(true);
    expect(scrubbed.extra.nothing).toBeNull();
  });
});

describe("scrubLog — secret redaction", () => {
  test("redacts log attributes matching a currently-set secret env var", () => {
    process.env.SHIPWRIGHT_SESSION_SECRET = "super-session-secret-value";
    const log = {
      level: "error" as const,
      message: "session created",
      attributes: {
        sessionSecret: "super-session-secret-value",
        userId: "user-123",
      },
    };

    const scrubbed = scrubLog(structuredClone(log));

    expect(scrubbed.attributes?.sessionSecret).toBe("[Filtered]");
    expect(scrubbed.attributes?.userId).toBe("user-123");
  });

  test("does not redact anything when no secrets are set (no false positives)", () => {
    const log = {
      level: "info" as const,
      message: "normal log line",
      attributes: { foo: "bar", count: 1 },
    };

    const scrubbed = scrubLog(structuredClone(log));

    expect(scrubbed).toEqual(log);
  });

  test("handles circular references without infinite looping", () => {
    process.env.GH_TOKEN = "ghp_secretvalue";
    const attributes: Record<string, unknown> = { token: "ghp_secretvalue" };
    attributes.self = attributes;
    const log = {
      level: "warn" as const,
      message: "circular test",
      attributes,
    };

    // Should complete without throwing / hanging.
    const scrubbed = scrubLog(log);

    expect(scrubbed.attributes?.token).toBe("[Filtered]");
  });
});

describe("liveSecretValues — additional secret env vars", () => {
  test("includes CODEX_API_KEY, which is not in SECRET_ENV_VARS", () => {
    expect(SECRET_ENV_VARS).not.toContain("CODEX_API_KEY");
    expect(
      liveSecretValues({ CODEX_API_KEY: "sk-codex-live-secret" }),
    ).toContain("sk-codex-live-secret");
  });
});

function fakeTagClient() {
  const tags: Record<string, string | undefined> = {};
  const client: AgentIdentityTagClient = {
    getGlobalScope: () => ({
      setTag: (key, value) => {
        tags[key] = value;
      },
    }),
  };
  return { tags, client };
}

describe("agent identity tags", () => {
  test("reads only the non-empty name and account strings", () => {
    const bundle = {
      agentName: "Test Agent",
      accountId: "acct-1",
      memberEmails: ["dev@example.com"],
    };
    expect(readAgentIdentity(bundle)).toEqual({
      agentName: "Test Agent",
      accountId: "acct-1",
    });
    expect(readAgentIdentity({})).toEqual({});
    expect(readAgentIdentity({ agentName: "", accountId: null })).toEqual({});
    expect(readAgentIdentity({ agentName: 7, accountId: "a" })).toEqual({
      accountId: "a",
    });
  });

  test("sets the tags on the global scope and removes a value that went away", () => {
    const { tags, client } = fakeTagClient();
    setAgentIdentityTags(
      { agentName: "Test Agent", accountId: "acct-1" },
      client,
    );
    expect(tags).toEqual({ agent_name: "Test Agent", account_id: "acct-1" });
    setAgentIdentityTags({ accountId: "acct-2" }, client);
    expect(tags).toEqual({ agent_name: undefined, account_id: "acct-2" });
  });

  test("tags only the agent id at init, then name and account once known", () => {
    process.env.SENTRY_DSN = "https://example@o0.ingest.sentry.io/0";
    const sentry = createFakeSentryClient();
    const { tags, client } = fakeTagClient();

    initSentry({ service: "agent", agentId: "agent-1" }, sentry);
    expect(sentry.calls[0]).toMatchObject({
      initialScope: { tags: { service: "agent", agent_id: "agent-1" } },
    });
    expect(JSON.stringify(sentry.calls[0])).not.toContain("agent_name");
    expect(tags).toEqual({});

    setAgentIdentityTags(
      { agentName: "Test Agent", accountId: "acct-1" },
      client,
    );
    expect(tags).toEqual({ agent_name: "Test Agent", account_id: "acct-1" });
  });

  test("redacts live secret values", () => {
    process.env[SECRET_ENV_VARS[0]] = "secret-value-123";
    expect(
      redactAgentIdentity({
        agentName: "bot secret-value-123",
        accountId: "acct-1",
      }),
    ).toEqual({ agentName: "bot [Filtered]", accountId: "acct-1" });
    expect(redactAgentIdentity({})).toEqual({});
  });
});
