/**
 * runtime/runtime-credentials.unit.test.ts
 * Record-only resolution (a bundle value is ignored) and the fetch source's
 * failure handling: only a 200 replaces the values, a 404/503 or any other
 * failure keeps the last good ones, and nothing logged carries a value.
 */

import { describe, expect, it } from "bun:test";
import {
  BROKER_PLACEHOLDER_TOKEN,
  buildChildEnv,
  RUNTIME_ONLY_ENV_VARS,
  setChildEnvBrokerRouting,
} from "@app-vitals/agent-lib/child-env";
import { RECORD_ONLY_CREDENTIAL_NAMES } from "@app-vitals/agent-lib/credential-source";
import {
  createIgnoredBundleCredentialWarner,
  ignoredBundleCredentialNames,
  RuntimeCredentialSource,
  withRuntimeCredentials,
} from "./runtime-credentials.ts";

describe("leftover variables under platform names", () => {
  it("never reach the agent's child env", () => {
    const names = [
      ...new Set([...RECORD_ONLY_CREDENTIAL_NAMES, ...RUNTIME_ONLY_ENV_VARS]),
    ];
    expect(names).toContain("SLACK_BOT_TOKEN");
    expect(names).toContain("ELEVENLABS_API_KEY");
    const bundle: Record<string, string> = { WIDGET_MODE: "on" };
    for (const name of names) bundle[name] = `leftover-${name}`;
    const child = buildChildEnv(withRuntimeCredentials(bundle, {}));
    expect(child).toEqual({ WIDGET_MODE: "on" });
  });
});

describe("ignoredBundleCredentialNames", () => {
  it("lists record-only names with a bundle value and no record value", () => {
    expect(
      ignoredBundleCredentialNames(
        {
          SLACK_BOT_TOKEN: "xoxb-bundle",
          SLACK_APP_TOKEN: "xapp-bundle",
          GROQ_API_KEY: "",
          OTHER: "o",
        },
        { SLACK_BOT_TOKEN: "xoxb-record", SLACK_APP_TOKEN: "" },
      ),
    ).toEqual(["SLACK_APP_TOKEN"]);
  });
});

describe("createIgnoredBundleCredentialWarner", () => {
  it("logs each ignored name once, by name only, with the migration hint", () => {
    const logs: string[] = [];
    const warn = createIgnoredBundleCredentialWarner((m) => logs.push(m));
    const bundle = { SLACK_BOT_TOKEN: "xoxb-secret-value" };
    warn(bundle, {});
    warn(bundle, {});
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("SLACK_BOT_TOKEN");
    expect(logs[0]).toContain("runtime credential record");
    expect(logs[0]).not.toContain("migrate-");
    expect(logs[0]).not.toContain("xoxb-secret-value");

    // A newly ignored name is logged once too; already-warned names are not repeated.
    warn({ ...bundle, GROQ_API_KEY: "gsk-secret" }, {});
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("GROQ_API_KEY");
    expect(logs[1]).not.toContain("SLACK_BOT_TOKEN");
    expect(logs[1]).not.toContain("gsk-secret");
  });

  it("logs nothing when the record holds every bundle name", () => {
    const logs: string[] = [];
    const warn = createIgnoredBundleCredentialWarner((m) => logs.push(m));
    warn(
      { SLACK_BOT_TOKEN: "xoxb-bundle" },
      { SLACK_BOT_TOKEN: "xoxb-record" },
    );
    warn({ OTHER: "o" }, {});
    expect(logs).toEqual([]);
  });
});

describe("withRuntimeCredentials", () => {
  it("keeps a record GH_TOKEN, and any bundle copy, out of the env", () => {
    expect(
      withRuntimeCredentials(
        { GH_TOKEN: "bundle-pat", OTHER: "o" },
        { GH_TOKEN: "record-pat" },
      ),
    ).toEqual({ OTHER: "o" });
  });

  it("ignores a bundle GH_TOKEN without a record value", () => {
    const bundle = { GH_TOKEN: "bundle-pat", OTHER: "o" };
    expect(withRuntimeCredentials(bundle, {})).toEqual({ OTHER: "o" });
    expect(withRuntimeCredentials(bundle, { GH_TOKEN: "" })).toEqual({
      OTHER: "o",
    });
  });

  it("warns once about an ignored bundle GH_TOKEN, naming it and never its value", () => {
    const logs: string[] = [];
    const warn = createIgnoredBundleCredentialWarner((m) => logs.push(m));
    warn({ GH_TOKEN: "bundle-pat" }, {});
    warn({ GH_TOKEN: "bundle-pat" }, {});
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("GH_TOKEN");
    expect(logs[0]).not.toContain("bundle-pat");
  });

  it("uses the record value and ignores a bundle value under a record name", () => {
    expect(
      withRuntimeCredentials(
        { SLACK_BOT_TOKEN: "xoxb-bundle", SLACK_APP_TOKEN: "xapp-bundle" },
        { SLACK_BOT_TOKEN: "xoxb-record" },
      ),
    ).toEqual({ SLACK_BOT_TOKEN: "xoxb-record" });
  });

  it("ignores every bundle value of a record-only name when the record is empty", () => {
    const bundle = {
      SLACK_BOT_TOKEN: "xoxb-bundle",
      SLACK_APP_TOKEN: "xapp-bundle",
      GROQ_API_KEY: "gsk-bundle",
      ELEVENLABS_API_KEY: "el-bundle",
      SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "ts-bundle",
      SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-bundle",
      OTHER: "o",
    };
    expect(withRuntimeCredentials(bundle, {})).toEqual({ OTHER: "o" });
    expect(withRuntimeCredentials(bundle, { SLACK_BOT_TOKEN: "" })).toEqual({
      OTHER: "o",
    });
  });

  it("adds a record-only value the bundle lacks, and leaves the inputs alone", () => {
    const bundle = { OTHER: "o" };
    const record = { SLACK_APP_TOKEN: "xapp-record" };
    expect(withRuntimeCredentials(bundle, record)).toEqual({
      OTHER: "o",
      SLACK_APP_TOKEN: "xapp-record",
    });
    expect(bundle).toEqual({ OTHER: "o" });
  });
});

function source(responses: Array<Response | Error>, logs: string[] = []) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      auth: new Headers(init?.headers).get("Authorization"),
    });
    const next = responses.shift();
    if (!next || next instanceof Error) throw next ?? new Error("no response");
    return next;
  }) as unknown as typeof fetch;
  const src = new RuntimeCredentialSource({
    apiUrl: "http://admin.example.test/",
    agentId: "agent 1",
    apiKey: "runtime-key",
    fetch: fetchFn,
    log: (m) => logs.push(m),
  });
  return { src, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("tools token: record first, then the child-env mapping", () => {
  const bundle = {
    SHIPWRIGHT_AGENT_API_KEY: "runtime-key",
    SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-bundle",
    SHIPWRIGHT_API_URL: "http://admin.ns.svc:3001",
  };

  it("hands the record value to the child as SHIPWRIGHT_AGENT_API_KEY", () => {
    const env = withRuntimeCredentials(bundle, {
      SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-record",
    });
    const child = buildChildEnv(env);
    expect(child.SHIPWRIGHT_AGENT_API_KEY).toBe("tools-record");
    expect("SHIPWRIGHT_AGENT_TOOLS_API_KEY" in child).toBe(false);
  });

  it("ignores a bundle value (no record, no child agent key)", () => {
    const child = buildChildEnv(withRuntimeCredentials(bundle, {}));
    expect(child.SHIPWRIGHT_AGENT_API_KEY).toBeUndefined();
  });

  it("works for a new agent with no bundle copy", () => {
    const { SHIPWRIGHT_AGENT_TOOLS_API_KEY: _omit, ...noTools } = bundle;
    const child = buildChildEnv(
      withRuntimeCredentials(noTools, {
        SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-record",
      }),
    );
    expect(child.SHIPWRIGHT_AGENT_API_KEY).toBe("tools-record");
  });

  it("keeps the broker placeholder swap for platform:admin", () => {
    setChildEnvBrokerRouting({
      baseUrl: "http://127.0.0.1:3462",
      routes: [
        {
          name: "admin",
          upstream: "http://admin.ns.svc:3001",
          tokenVar: "SHIPWRIGHT_AGENT_TOOLS_API_KEY",
        },
      ],
    });
    try {
      const child = buildChildEnv(
        withRuntimeCredentials(
          { SHIPWRIGHT_API_URL: "http://admin.ns.svc:3001" },
          { SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-record" },
        ),
      );
      expect(child.SHIPWRIGHT_AGENT_API_KEY).toBe(BROKER_PLACEHOLDER_TOKEN);
      expect(child.SHIPWRIGHT_API_URL).toBe("http://127.0.0.1:3462/admin");
    } finally {
      setChildEnvBrokerRouting(null);
    }
  });
});

describe("RuntimeCredentialSource", () => {
  it("fetches the runtime-only resolved view with the runtime key", async () => {
    const { src, calls } = source([
      json({ credentials: { SLACK_BOT_TOKEN: "xoxb-record" } }),
    ]);
    expect(await src.refresh()).toEqual({ SLACK_BOT_TOKEN: "xoxb-record" });
    expect(calls).toEqual([
      {
        url: "http://admin.example.test/agents/agent%201/runtime-credentials/resolved",
        auth: "Bearer runtime-key",
      },
    ]);
  });

  it("is empty on a 404 or 503 before any good fetch, logging nothing", async () => {
    const logs: string[] = [];
    const { src } = source(
      [
        json({ error: "not found" }, 404),
        json({ error: "not configured" }, 503),
      ],
      logs,
    );
    expect(await src.refresh()).toEqual({});
    expect(await src.refresh()).toEqual({});
    expect(logs).toEqual([]);
  });

  it("keeps the last good values on a 404 or 503; only a 200 replaces them", async () => {
    const { src } = source([
      json({ credentials: { SLACK_BOT_TOKEN: "xoxb-record" } }),
      json({ error: "not found" }, 404),
      json({ error: "not configured" }, 503),
      json({ error: "boom" }, 500),
      json({ credentials: {} }),
    ]);
    await src.refresh();
    for (let i = 0; i < 3; i++) {
      expect(await src.refresh()).toEqual({ SLACK_BOT_TOKEN: "xoxb-record" });
    }
    expect(await src.refresh()).toEqual({});
  });

  it("keeps the last good values on a network error, a 500, non-JSON or a malformed body, logging no value", async () => {
    const logs: string[] = [];
    const { src } = source(
      [
        json({ credentials: { SLACK_BOT_TOKEN: "xoxb-record" } }),
        new Error("connect ECONNREFUSED xoxb-record"),
        json({ error: "boom" }, 500),
        new Response("not json", { status: 200 }),
        json({ credentials: { SLACK_BOT_TOKEN: 5 } }),
      ],
      logs,
    );
    await src.refresh();
    for (let i = 0; i < 4; i++) {
      expect(await src.refresh()).toEqual({ SLACK_BOT_TOKEN: "xoxb-record" });
    }
    expect(logs).toHaveLength(4);
    expect(logs.join("\n")).not.toContain("xoxb-record");
  });

  it("is empty before the first good fetch, and makes no call without a key", async () => {
    const { src } = source([new Error("down")]);
    expect(await src.refresh()).toEqual({});
    let called = false;
    const keyless = new RuntimeCredentialSource({
      apiUrl: "http://admin.example.test",
      agentId: "a",
      apiKey: "",
      fetch: (async () => {
        called = true;
        return json({ credentials: {} });
      }) as unknown as typeof fetch,
    });
    expect(await keyless.refresh()).toEqual({});
    expect(called).toBe(false);
  });
});
