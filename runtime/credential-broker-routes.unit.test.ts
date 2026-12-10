import { describe, expect, it } from "bun:test";
import type { ChildEnvBrokerRouting } from "@app-vitals/agent-lib/child-env";
import {
  AdminCredentialRouteRegistry,
  fetchCredentialedRouteNames,
  fetchEnabledHttpCredentialRoutes,
  hasEnabledCredentialRoutes,
  hasGitHubAppRoute,
  keepCredentialedRoutes,
  listEnabledCredentialRoutes,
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
  credential: { source: "agent-env:TASKS_TOKEN", value: SECRET },
};

describe("toBrokerRoutes", () => {
  it("keeps http routes with agent-env and literal sources", () => {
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

  it("serves git routes (kind kept) with agent-env/literal credentials", () => {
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

  it("keeps an unset agent-env value as an unavailable route", () => {
    expect(
      toBrokerRoutes([
        {
          ...HTTP_ENV,
          credential: { source: "agent-env:TASKS_TOKEN", value: null },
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

describe("refreshChildEnvRouting", () => {
  const base = { apiUrl: "http://admin.test", agentId: "a1", apiKey: KEY };
  const ROUTE = {
    name: "t",
    kind: "http",
    enabled: true,
    upstream: "https://upstream.test",
    credentialSource: "agent-env:T_TOKEN",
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
      credentialed: async () => new Set(["t"]) as ReadonlySet<string>,
      apply: (r: ChildEnvBrokerRouting | null) => applied.push(r),
    };

    expect(await refreshChildEnvRouting(opts)).toBe(true);
    expect(applied).toEqual([
      {
        baseUrl: "http://127.0.0.1:3462",
        routes: [
          { name: "t", upstream: "https://upstream.test", tokenVar: "T_TOKEN" },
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

describe("credential-less routes keep direct access", () => {
  const base = { apiUrl: "http://admin.test", agentId: "a1", apiKey: KEY };
  const routeNamed = (name: string) => ({
    name,
    kind: "http",
    enabled: true,
    upstream: `https://${name}.test`,
    credentialSource: `agent-env:${name.toUpperCase()}_TOKEN`,
  });

  it("keepCredentialedRoutes drops routes without a credential and warns by name only", () => {
    const warnings: string[] = [];
    const kept = keepCredentialedRoutes(
      [{ name: "a" }, { name: "b" }],
      new Set(["a"]),
      (m) => warnings.push(m),
    );
    expect(kept).toEqual([{ name: "a" }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"b"');
  });

  it("redirects only credentialed routes and follows a route gaining a credential", async () => {
    const f = fakeFetch(() =>
      Response.json({ routes: [routeNamed("a"), routeNamed("b")] }),
    );
    let have = new Set(["a"]);
    const applied: Array<ChildEnvBrokerRouting | null> = [];
    const opts = {
      ...base,
      fetch: f.fn,
      port: 3462,
      credentialed: async () => have as ReadonlySet<string>,
      apply: (r: ChildEnvBrokerRouting | null) => applied.push(r),
    };
    await refreshChildEnvRouting(opts);
    expect(applied.at(-1)?.routes.map((r) => r.name)).toEqual(["a"]);
    have = new Set(["a", "b"]);
    await refreshChildEnvRouting(opts);
    expect(applied.at(-1)?.routes.map((r) => r.name)).toEqual(["a", "b"]);
    have = new Set();
    await refreshChildEnvRouting(opts);
    expect(applied.at(-1)).toBeNull();
  });

  it("keeps the previous routing when the broker cannot say", async () => {
    const f = fakeFetch(() => Response.json({ routes: [routeNamed("a")] }));
    const applied: Array<ChildEnvBrokerRouting | null> = [];
    const ok = await refreshChildEnvRouting({
      ...base,
      fetch: f.fn,
      port: 3462,
      credentialed: async () => null,
      apply: (r) => applied.push(r),
    });
    expect(ok).toBe(false);
    expect(applied).toHaveLength(0);
  });

  it("fetchCredentialedRouteNames reads names and returns null on failure", async () => {
    const good = fakeFetch(() => Response.json({ credentialed: ["a"] }));
    expect(await fetchCredentialedRouteNames(1, good.fn)).toEqual(
      new Set(["a"]),
    );
    for (const respond of [
      () => new Response("x", { status: 503 }),
      () => Response.json({ credentialed: "a" }),
      () => {
        throw new Error("down");
      },
    ]) {
      expect(
        await fetchCredentialedRouteNames(1, fakeFetch(respond).fn),
      ).toBeNull();
    }
  });
});

describe("toBrokerRoutes runtime env fallback", () => {
  const taskStore = (value: string | null): ResolvedCredentialRoute => ({
    ...HTTP_ENV,
    name: "task-store",
    credential: { source: "agent-env:SHIPWRIGHT_TASK_STORE_TOKEN", value },
  });
  const runtimeEnv = {
    SHIPWRIGHT_TASK_STORE_TOKEN: "runtime-ts-token",
    SHIPWRIGHT_CHAT_SERVICE_TOKEN: "runtime-chat-token",
  };

  it("fills an empty allowlisted agent-env value from the runtime env", () => {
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

  it("never supplies any other name, even if the map holds it", () => {
    const sneaky = { ...runtimeEnv, SHIPWRIGHT_AGENT_API_KEY: "agent-key" };
    const route: ResolvedCredentialRoute = {
      ...HTTP_ENV,
      credential: { source: "agent-env:SHIPWRIGHT_AGENT_API_KEY", value: null },
    };
    expect(toBrokerRoutes([route], sneaky)[0]?.credential).toBeNull();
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

describe("hasGitHubAppRoute", () => {
  it("is true for a github-app git or gh route, false for anything else", () => {
    const app = "github-app";
    expect(
      hasGitHubAppRoute([{ name: "git", kind: "git", credentialSource: app }]),
    ).toBe(true);
    expect(
      hasGitHubAppRoute([{ name: "gh", kind: "gh", credentialSource: app }]),
    ).toBe(true);
    expect(
      hasGitHubAppRoute([
        { name: "gh", kind: "gh", credentialSource: "agent-env:GH_TOKEN" },
        { name: "tasks", kind: "http", credentialSource: app },
      ]),
    ).toBe(false);
  });
});
