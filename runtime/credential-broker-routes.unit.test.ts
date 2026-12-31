import { describe, expect, it } from "bun:test";
import type { ChildEnvBrokerRouting } from "@app-vitals/agent-lib/child-env";
import {
  AdminCredentialRouteRegistry,
  fetchEnabledHttpCredentialRoutes,
  hasEnabledCredentialRoutes,
  listEnabledCredentialRoutes,
  listEnabledCredentialRoutesOrNull,
  type ResolvedCredentialRoute,
  refreshChildEnvRouting,
  toBrokerRoutes,
} from "./credential-broker-routes.ts";

const KEY = "unit-fake-runtime-key-c0de";
const SECRET = "unit-fake-route-value-91ab";

const HTTP_ENV: ResolvedCredentialRoute = {
  id: "r1",
  name: "tasks",
  kind: "http",
  upstream: "https://upstream.test/",
  policy: { methods: ["GET"], paths: ["/tasks"] },
  credential: { source: "platform:groq", value: SECRET },
};

describe("toBrokerRoutes", () => {
  it("keeps http routes with platform and literal sources", () => {
    const literal = {
      ...HTTP_ENV,
      name: "lit",
      credential: { source: "literal", value: SECRET },
    };
    expect(toBrokerRoutes([HTTP_ENV, literal])).toEqual([
      {
        name: "tasks",
        upstream: "https://upstream.test/",
        policy: { methods: ["GET"], paths: ["/tasks"] },
        credential: SECRET,
      },
      {
        name: "lit",
        upstream: "https://upstream.test/",
        policy: { methods: ["GET"], paths: ["/tasks"] },
        credential: SECRET,
      },
    ]);
  });

  it("serves git routes (kind kept) with platform/literal credentials", () => {
    expect(
      toBrokerRoutes([
        {
          ...HTTP_ENV,
          name: "git",
          kind: "git",
          upstream: "https://github.com",
          policy: { methods: ["*"], paths: ["/acme/**"] },
        },
      ]),
    ).toEqual([
      {
        name: "git",
        kind: "git",
        upstream: "https://github.com",
        policy: { methods: ["*"], paths: ["/acme/**"] },
        credential: SECRET,
      },
    ]);
  });

  it("serves gh routes (kind kept), including the github-app source", () => {
    const gh: ResolvedCredentialRoute = {
      ...HTTP_ENV,
      name: "gh",
      kind: "gh",
      upstream: "https://github.com",
      policy: { methods: ["*"], paths: ["/acme/**"] },
    };
    expect(
      toBrokerRoutes([
        gh,
        {
          ...gh,
          name: "gh2",
          credential: { source: "github-app", value: null },
        },
      ]),
    ).toEqual([
      {
        name: "gh",
        kind: "gh",
        upstream: "https://github.com",
        policy: { methods: ["*"], paths: ["/acme/**"] },
        credential: SECRET,
      },
      {
        name: "gh2",
        kind: "gh",
        upstream: "https://github.com",
        policy: { methods: ["*"], paths: ["/acme/**"] },
        credential: null,
        credentialSource: "github-app",
      },
    ]);
  });

  it("skips http routes with the github-app source", () => {
    expect(
      toBrokerRoutes([
        { ...HTTP_ENV, credential: { source: "github-app", value: null } },
      ]),
    ).toEqual([]);
  });

  it("keeps an unset platform value as an unavailable route", () => {
    expect(
      toBrokerRoutes([
        {
          ...HTTP_ENV,
          credential: { source: "platform:groq", value: null },
        },
      ])[0]?.credential,
    ).toBeNull();
  });
});

function fakeFetch(
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
    });
    return respond(url, init);
  }) as typeof fetch;
  return { fn, calls };
}

describe("AdminCredentialRouteRegistry", () => {
  const base = {
    apiUrl: "http://admin.test/",
    agentId: "agent 1",
    apiKey: KEY,
  };

  it("fetches the resolved routes with the runtime key", async () => {
    const f = fakeFetch(() => Response.json({ routes: [HTTP_ENV] }));
    const logs: string[] = [];
    const reg = new AdminCredentialRouteRegistry({
      ...base,
      fetch: f.fn,
      log: (m) => logs.push(m),
    });
    expect(await reg.refresh()).toBe(true);
    expect(f.calls).toEqual([
      {
        url: "http://admin.test/agents/agent%201/credential-routes/resolved",
        auth: `Bearer ${KEY}`,
      },
    ]);
    expect(reg.routes().map((r) => r.name)).toEqual(["tasks"]);
    expect(reg.secrets()).toEqual([SECRET]);
    expect(await reg.refresh()).toBe(false); // unchanged
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("does not serve an unknown source, with or without a value", () => {
    for (const value of [SECRET, null]) {
      expect(
        toBrokerRoutes(
          [
            {
              ...HTTP_ENV,
              credential: { source: "other-store:TASKS_TOKEN", value },
            },
          ],
          { SHIPWRIGHT_TASK_STORE_TOKEN: "runtime-ts-token" },
        ),
      ).toEqual([]);
    }
  });

  it("serves a secret source and no http route with github-app", () => {
    const withSource = (source: string) => ({
      ...HTTP_ENV,
      credential: { source, value: SECRET },
    });
    expect(
      toBrokerRoutes([withSource("secret:WIDGET_KEY")])[0]?.credential,
    ).toBe(SECRET);
    expect(toBrokerRoutes([withSource("github-app")])).toEqual([]);
  });

  it("logs a route with an unserved source once per route name, names only", async () => {
    const legacy = {
      ...HTTP_ENV,
      id: "r2",
      name: "old",
      credential: { source: "other-store:OLD_TOKEN", value: SECRET },
    };
    const f = fakeFetch(() => Response.json({ routes: [HTTP_ENV, legacy] }));
    const logs: string[] = [];
    const reg = new AdminCredentialRouteRegistry({
      ...base,
      fetch: f.fn,
      log: (m) => logs.push(m),
    });
    await reg.refresh();
    await reg.refresh();
    expect(reg.routes().map((r) => r.name)).toEqual(["tasks"]);
    const dropped = logs.filter((m) => m.includes("not served"));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain('"old"');
    expect(logs.join("\n")).not.toContain("OLD_TOKEN");
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(logs.some((m) => m.includes('"tasks"'))).toBe(false);
  });

  it("treats 404 (admin without the endpoint) as no routes", async () => {
    const f = fakeFetch(() => new Response("{}", { status: 404 }));
    const reg = new AdminCredentialRouteRegistry({ ...base, fetch: f.fn });
    await reg.refresh();
    expect(reg.routes()).toEqual([]);
  });

  it("keeps the last good routes on an error, a non-JSON or a malformed body", async () => {
    let mode = "ok";
    const f = fakeFetch(() => {
      if (mode === "ok") return Response.json({ routes: [HTTP_ENV] });
      if (mode === "500") return new Response("boom", { status: 500 });
      if (mode === "text") return new Response("not json");
      if (mode === "throw") throw new Error(`net ${SECRET}`);
      return Response.json({ routes: [{ name: 1 }] });
    });
    const logs: string[] = [];
    const reg = new AdminCredentialRouteRegistry({
      ...base,
      fetch: f.fn,
      log: (m) => logs.push(m),
    });
    await reg.refresh();
    for (mode of ["500", "text", "throw", "malformed"]) {
      expect(await reg.refresh()).toBe(false);
      expect(reg.routes()).toHaveLength(1);
    }
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(KEY);
  });
});

describe("listEnabledCredentialRoutes", () => {
  it("lists enabled routes by name and kind", async () => {
    const f = fakeFetch(() =>
      Response.json({
        routes: [
          { name: "git", kind: "git", enabled: true },
          { name: "t", kind: "http", enabled: false },
        ],
      }),
    );
    expect(
      await listEnabledCredentialRoutes({
        apiUrl: "http://admin.test",
        agentId: "a1",
        apiKey: KEY,
        fetch: f.fn,
      }),
    ).toEqual([{ name: "git", kind: "git" }]);
  });
});

describe("listEnabledCredentialRoutesOrNull", () => {
  const base = { apiUrl: "http://admin.test", agentId: "a1", apiKey: KEY };

  it("lists enabled routes by name and kind", async () => {
    const f = fakeFetch(() =>
      Response.json({ routes: [{ name: "g", kind: "gh", enabled: true }] }),
    );
    expect(
      await listEnabledCredentialRoutesOrNull({ ...base, fetch: f.fn }),
    ).toEqual([{ name: "g", kind: "gh" }]);
  });

  it("is empty when the admin has no routes (404) or says none are configured (503)", async () => {
    for (const respond of [
      () => new Response("", { status: 404 }),
      () =>
        Response.json(
          { error: "Credential routes are not configured" },
          { status: 503 },
        ),
    ]) {
      const f = fakeFetch(respond);
      expect(
        await listEnabledCredentialRoutesOrNull({ ...base, fetch: f.fn }),
      ).toEqual([]);
    }
  });

  it("is null on a 503 that is not the admin's not-configured answer", async () => {
    for (const respond of [
      () => new Response("", { status: 503 }),
      () => new Response("<html>unavailable</html>", { status: 503 }),
      () => Response.json({ error: "Service Unavailable" }, { status: 503 }),
    ]) {
      const f = fakeFetch(respond);
      expect(
        await listEnabledCredentialRoutesOrNull({ ...base, fetch: f.fn }),
      ).toBeNull();
    }
  });

  it("is null on a failed lookup, unlike listEnabledCredentialRoutes", async () => {
    const failing = [
      fakeFetch(() => new Response("", { status: 500 })),
      fakeFetch(() => {
        throw new Error("unreachable");
      }),
      fakeFetch(() => Response.json({ nope: true })),
    ];
    for (const f of failing) {
      expect(
        await listEnabledCredentialRoutesOrNull({ ...base, fetch: f.fn }),
      ).toBeNull();
      expect(
        await listEnabledCredentialRoutes({ ...base, fetch: f.fn }),
      ).toEqual([]);
    }
  });
});

describe("hasEnabledCredentialRoutes", () => {
  it("is true with only an enabled git route (git routes opt in)", async () => {
    const f = fakeFetch(() =>
      Response.json({ routes: [{ name: "g", kind: "git", enabled: true }] }),
    );
    expect(
      await hasEnabledCredentialRoutes({
        apiUrl: "http://admin.test",
        agentId: "a1",
        apiKey: KEY,
        fetch: f.fn,
      }),
    ).toBe(true);
  });

  const base = { apiUrl: "http://admin.test", agentId: "a1", apiKey: KEY };

  it("is true with only an enabled gh route", async () => {
    const f = fakeFetch(() =>
      Response.json({ routes: [{ name: "g", kind: "gh", enabled: true }] }),
    );
    expect(await hasEnabledCredentialRoutes({ ...base, fetch: f.fn })).toBe(
      true,
    );
  });

  it("is true when the masked list has an enabled http route", async () => {
    const f = fakeFetch(() =>
      Response.json({
        routes: [
          { name: "g", kind: "git", enabled: true },
          { name: "t", kind: "http", enabled: true },
        ],
      }),
    );
    expect(await hasEnabledCredentialRoutes({ ...base, fetch: f.fn })).toBe(
      true,
    );
    expect(f.calls[0]?.url).toBe(
      "http://admin.test/agents/a1/credential-routes",
    );
  });

  it("is false with only disabled or non-http routes, on errors and on 404/503", async () => {
    for (const respond of [
      () =>
        Response.json({
          routes: [
            { name: "t", kind: "http", enabled: false },
            { name: "o", kind: "other", enabled: true },
          ],
        }),
      () => new Response("{}", { status: 404 }),
      () => new Response("{}", { status: 503 }),
      () => new Response("nope"),
      () => {
        throw new Error("down");
      },
    ]) {
      const f = fakeFetch(respond);
      expect(await hasEnabledCredentialRoutes({ ...base, fetch: f.fn })).toBe(
        false,
      );
    }
  });
});

describe("fetchEnabledHttpCredentialRoutes", () => {
  const base = { apiUrl: "http://admin.test", agentId: "a1", apiKey: KEY };

  it("is empty on 404 and null on other errors", async () => {
    const f404 = fakeFetch(() => new Response("{}", { status: 404 }));
    expect(
      await fetchEnabledHttpCredentialRoutes({ ...base, fetch: f404.fn }),
    ).toEqual([]);
    for (const respond of [
      () => new Response("{}", { status: 500 }),
      () => new Response("{}", { status: 503 }),
      () => new Response("nope"),
      () => Response.json({ routes: "x" }),
      () => {
        throw new Error("down");
      },
    ]) {
      const f = fakeFetch(respond);
      expect(
        await fetchEnabledHttpCredentialRoutes({ ...base, fetch: f.fn }),
      ).toBeNull();
    }
  });
});

describe("refreshChildEnvRouting route env vars", () => {
  it("carries a route's URL and token variable names into the routing", async () => {
    const route = {
      name: "widgets",
      kind: "http",
      enabled: true,
      upstream: "https://api.widgets.test",
      credentialSource: "literal",
    };
    const f = fakeFetch(() =>
      Response.json({
        routes: [
          { ...route, urlEnvVar: "WIDGET_URL", tokenEnvVar: "WIDGET_TOKEN" },
          { ...route, name: "off", enabled: false, urlEnvVar: "OFF_URL" },
          { ...route, name: "plain", urlEnvVar: 7, tokenEnvVar: null },
        ],
      }),
    );
    const applied: Array<ChildEnvBrokerRouting | null> = [];
    await refreshChildEnvRouting({
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: KEY,
      fetch: f.fn,
      port: 3462,
      apply: (r) => applied.push(r),
    });
    expect(applied[0]?.routes).toEqual([
      {
        name: "widgets",
        upstream: "https://api.widgets.test",
        tokenVar: null,
        urlEnvVar: "WIDGET_URL",
        tokenEnvVar: "WIDGET_TOKEN",
      },
      { name: "plain", upstream: "https://api.widgets.test", tokenVar: null },
    ]);
  });
});

describe("refreshChildEnvRouting", () => {
  const base = { apiUrl: "http://admin.test", agentId: "a1", apiKey: KEY };
  const ROUTE = {
    name: "t",
    kind: "http",
    enabled: true,
    upstream: "https://upstream.test",
    credentialSource: "platform:groq",
  };

  it("keeps the previous routing when the fetch fails and clears it on a successful empty list", async () => {
    let mode = "ok";
    const f = fakeFetch(() => {
      if (mode === "ok") return Response.json({ routes: [ROUTE] });
      if (mode === "500") return new Response("boom", { status: 500 });
      if (mode === "throw") throw new Error("down");
      return Response.json({ routes: [] });
    });
    const applied: Array<ChildEnvBrokerRouting | null> = [];
    const opts = {
      ...base,
      fetch: f.fn,
      port: 3462,
      apply: (r: ChildEnvBrokerRouting | null) => applied.push(r),
    };

    expect(await refreshChildEnvRouting(opts)).toBe(true);
    expect(applied).toEqual([
      {
        baseUrl: "http://127.0.0.1:3462",
        routes: [
          {
            name: "t",
            upstream: "https://upstream.test",
            tokenVar: "GROQ_API_KEY",
          },
        ],
      },
    ]);

    for (mode of ["500", "throw"]) {
      expect(await refreshChildEnvRouting(opts)).toBe(false);
    }
    expect(applied).toHaveLength(1); // previous routing untouched

    mode = "empty";
    expect(await refreshChildEnvRouting(opts)).toBe(true);
    expect(applied.at(-1)).toBeNull();
  });

  it("clears the routing without fetching while the broker is not serving", async () => {
    const f = fakeFetch(() => Response.json({ routes: [ROUTE] }));
    const applied: Array<ChildEnvBrokerRouting | null> = [];
    expect(
      await refreshChildEnvRouting({
        ...base,
        fetch: f.fn,
        port: null,
        apply: (r) => applied.push(r),
      }),
    ).toBe(true);
    expect(applied).toEqual([null]);
    expect(f.calls).toHaveLength(0);
  });
});

describe("routes without a credential", () => {
  const base = { apiUrl: "http://admin.test", agentId: "a1", apiKey: KEY };
  const routeNamed = (name: string) => ({
    name,
    kind: "http",
    enabled: true,
    upstream: `https://${name}.test`,
    credentialSource: "platform:groq",
  });

  it("redirects every enabled route to the broker, which reports a missing credential", async () => {
    const f = fakeFetch(() =>
      Response.json({ routes: [routeNamed("a"), routeNamed("b")] }),
    );
    const applied: Array<ChildEnvBrokerRouting | null> = [];
    await refreshChildEnvRouting({
      ...base,
      fetch: f.fn,
      port: 3462,
      apply: (r) => applied.push(r),
    });
    expect(applied.at(-1)?.routes.map((r) => r.name)).toEqual(["a", "b"]);
  });
});

describe("toBrokerRoutes runtime env fallback", () => {
  const taskStore = (value: string | null): ResolvedCredentialRoute => ({
    ...HTTP_ENV,
    name: "task-store",
    credential: { source: "platform:task-store", value },
  });
  const runtimeEnv = {
    SHIPWRIGHT_TASK_STORE_TOKEN: "runtime-ts-token",
    SHIPWRIGHT_CHAT_SERVICE_TOKEN: "runtime-chat-token",
  };

  it("fills an empty runtime-fallback platform value from the runtime env", () => {
    expect(toBrokerRoutes([taskStore(null)], runtimeEnv)[0]?.credential).toBe(
      "runtime-ts-token",
    );
    expect(toBrokerRoutes([taskStore("")], runtimeEnv)[0]?.credential).toBe(
      "runtime-ts-token",
    );
  });

  it("lets an admin-resolved value win", () => {
    expect(
      toBrokerRoutes([taskStore("admin-value")], runtimeEnv)[0]?.credential,
    ).toBe("admin-value");
  });

  it("stays empty without a runtime env", () => {
    expect(toBrokerRoutes([taskStore(null)])[0]?.credential).toBeNull();
    expect(toBrokerRoutes([taskStore(null)], {})[0]?.credential).toBeNull();
  });

  it("never supplies a platform source without a runtime fallback, even if the map holds it", () => {
    const sneaky = { ...runtimeEnv, GROQ_API_KEY: "groq-key" };
    expect(
      toBrokerRoutes(
        [{ ...HTTP_ENV, credential: { source: "platform:groq", value: null } }],
        sneaky,
      )[0]?.credential,
    ).toBeNull();
  });

  it("injects an admin-resolved runtime-held platform credential", () => {
    const route: ResolvedCredentialRoute = {
      ...HTTP_ENV,
      credential: { source: "platform:slack-bot", value: "xoxb-fixture" },
    };
    expect(toBrokerRoutes([route], runtimeEnv)[0]?.credential).toBe(
      "xoxb-fixture",
    );
    expect(toBrokerRoutes([route])).toHaveLength(1);
  });

  it("fills platform sources from the runtime env where allowed", () => {
    const platform = (name: string): ResolvedCredentialRoute => ({
      ...HTTP_ENV,
      name,
      credential: { source: `platform:${name}`, value: null },
    });
    const env = {
      ...runtimeEnv,
      SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-key",
    };
    expect(toBrokerRoutes([platform("task-store")], env)[0]?.credential).toBe(
      "runtime-ts-token",
    );
    expect(toBrokerRoutes([platform("chat")], env)[0]?.credential).toBe(
      "runtime-chat-token",
    );
    // admin has no runtime fallback, and unknown names resolve to nothing.
    expect(toBrokerRoutes([platform("admin")], env)[0]?.credential).toBeNull();
    expect(toBrokerRoutes([platform("nope")], env)[0]?.credential).toBeNull();
  });

  it("does not apply to literal sources", () => {
    const lit: ResolvedCredentialRoute = {
      ...HTTP_ENV,
      credential: { source: "literal", value: null },
    };
    expect(toBrokerRoutes([lit], runtimeEnv)[0]?.credential).toBeNull();
  });

  it("applies through the registry", async () => {
    const reg = new AdminCredentialRouteRegistry({
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: KEY,
      runtimeEnv,
      fetch: (async () =>
        Response.json({
          routes: [taskStore(null)],
        })) as unknown as typeof fetch,
      log: () => {},
    });
    await reg.refresh();
    expect(reg.routes()[0]?.credential).toBe("runtime-ts-token");
    expect(reg.secrets()).toEqual(["runtime-ts-token"]);
  });
});

describe("refreshChildEnvRouting npm route", () => {
  const NPM = {
    name: "npm",
    kind: "npm",
    enabled: true,
    upstream: "https://registry.private.example/repo/",
    credentialSource: "secret:EXAMPLE_REGISTRY_TOKEN",
    scopes: ["@example-scope"],
  };
  const EXPECTED = {
    name: "npm",
    upstream: NPM.upstream,
    scopes: NPM.scopes,
    credentialSource: NPM.credentialSource,
  };

  async function routingFor(routes: unknown[], port: number | null = 3462) {
    const f = fakeFetch(() => Response.json({ routes }));
    const applied: Array<ChildEnvBrokerRouting | null> = [];
    await refreshChildEnvRouting({
      apiUrl: "http://admin.test",
      agentId: "a1",
      apiKey: KEY,
      fetch: f.fn,
      port,
      apply: (r) => applied.push(r),
    });
    return applied[0];
  }

  it("routes npm for an agent with no http route", async () => {
    expect(await routingFor([NPM])).toEqual({
      baseUrl: "http://127.0.0.1:3462",
      routes: [],
      npm: EXPECTED,
    });
  });

  it("carries npm beside the http routes", async () => {
    const routing = await routingFor([
      {
        name: "t",
        kind: "http",
        enabled: true,
        upstream: "https://upstream.test",
        credentialSource: "literal",
      },
      { ...NPM, credentialSource: "literal" },
    ]);
    expect(routing?.routes.map((r) => r.name)).toEqual(["t"]);
    expect(routing?.npm).toEqual({ ...EXPECTED, credentialSource: "literal" });
  });

  it.each([
    ["disabled", { enabled: false }],
    ["without scopes", { scopes: [] }],
    ["with malformed scopes", { scopes: [7] }],
    ["on an unserved source", { credentialSource: "other-store:X" }],
  ])("sets no routing for an npm route %s", async (_, change) => {
    expect(await routingFor([{ ...NPM, ...change }])).toBeNull();
  });

  it("sets no routing while the broker is not serving", async () => {
    expect(await routingFor([NPM], null)).toBeNull();
  });
});
