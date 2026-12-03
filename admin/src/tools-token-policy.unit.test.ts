import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Hono } from "hono";
import {
  type AdminExtension,
  type AdminExtensionContext,
  resolveAdminExtensions,
} from "./admin-extension.ts";
import { createAdminAuthMiddleware } from "./api-auth.ts";
import { ForbiddenError } from "./errors.ts";
import {
  assertToolsTokenPreCheck,
  blankEnvForToolsToken,
  createToolsTokenGuard,
  isPluginScriptPreCheck,
  isRuntimePolicyEnforced,
  RUNTIME_TOKEN_DENYLIST,
  ruleMatches,
  runtimeTokenDecision,
  runtimeTokenDenied,
  TOOLS_TOKEN_POLICY,
  type ToolsTokenPolicyRule,
  toolsTokenDecision,
} from "./tools-token-policy.ts";

const ID = "agent-1";
const ctx = { env: {} } as unknown as AdminExtensionContext;

describe("toolsTokenDecision", () => {
  const denied: Array<[string, string]> = [
    ["POST", `/agents/${ID}/tokens`],
    ["GET", `/agents/${ID}/tokens`],
    ["DELETE", `/agents/${ID}/tokens/t1`],
    ["POST", `/agents/${ID}/envs`],
    ["PATCH", `/agents/${ID}/envs`],
    ["DELETE", `/agents/${ID}/envs/FOO`],
    ["POST", `/agents/${ID}/tools`],
    ["PATCH", `/agents/${ID}/tools/t1`],
    ["DELETE", `/agents/${ID}/tools/t1`],
    ["POST", `/agents/${ID}/plugins`],
    ["PATCH", `/agents/${ID}/plugins`],
    ["DELETE", `/agents/${ID}/plugins`],
    ["POST", `/agents/${ID}/marketplaces`],
    ["DELETE", `/agents/${ID}/marketplaces/m1`],
  ];
  for (const [method, path] of denied) {
    it(`denies ${method} ${path}`, () => {
      expect(toolsTokenDecision(method, path)).toBe("deny");
    });
  }

  const allowed: Array<[string, string]> = [
    ["GET", `/agents/${ID}/config`],
    ["GET", `/agents/${ID}/envs`],
    ["GET", `/agents/${ID}/crons`],
    ["POST", `/agents/${ID}/crons`],
    ["PATCH", `/agents/${ID}/crons/c1`],
    ["GET", `/agents/${ID}/crons/c1/runs`],
    ["GET", `/agents/${ID}/tools`],
    ["GET", `/agents/${ID}/plugins`],
    ["GET", `/agents/${ID}/marketplaces`],
  ];
  for (const [method, path] of allowed) {
    it(`allows ${method} ${path}`, () => {
      expect(toolsTokenDecision(method, path)).toBe("allow");
    });
  }

  it("normalizes trailing slashes, repeated slashes and encoding", () => {
    expect(toolsTokenDecision("POST", `/agents/${ID}/tokens/`)).toBe("deny");
    expect(toolsTokenDecision("POST", `/agents//${ID}//tokens`)).toBe("deny");
    expect(toolsTokenDecision("POST", `/agents/${ID}/%74okens`)).toBe("deny");
  });

  it("is case-insensitive on the method and a route with no rule is allowed", () => {
    expect(toolsTokenDecision("post", `/agents/${ID}/tokens`)).toBe("deny");
    expect(toolsTokenDecision("GET", `/agents/${ID}/something-new`)).toBe(
      "allow",
    );
  });

  it("every table entry has a unique method+path key", () => {
    const keys = TOOLS_TOKEN_POLICY.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("ruleMatches treats {param} as exactly one segment", () => {
    const rule: ToolsTokenPolicyRule = {
      method: "GET",
      path: "/agents/{id}/x",
      decision: "deny",
    };
    expect(ruleMatches(rule, "GET", "/agents/a/x")).toBe(true);
    expect(ruleMatches(rule, "GET", "/agents/a/b/x")).toBe(false);
    expect(ruleMatches(rule, "GET", "/agents/a/x/y")).toBe(false);
    expect(
      ruleMatches({ ...rule, subpaths: true }, "GET", "/agents/a/x/y"),
    ).toBe(true);
  });
});

describe("preCheck pattern", () => {
  for (const ok of ["plugin:script", "my-plugin:check_1.sh", "A9:b.c-d_e"]) {
    it(`accepts ${ok}`, () => expect(isPluginScriptPreCheck(ok)).toBe(true));
  }
  for (const bad of [
    "",
    "script",
    "plugin:",
    ":script",
    "/usr/bin/true",
    "./check.sh",
    "../x:y",
    "..:x",
    "x:..",
    ".:x",
    "x:.",
    "plugin/x:script",
    "plugin:dir/script",
    "a:b:c",
    "plugin:script arg",
    "plugin:script;rm",
    "plugin:script\n",
    "plug in:script",
  ]) {
    it(`rejects ${JSON.stringify(bad)}`, () =>
      expect(isPluginScriptPreCheck(bad)).toBe(false));
  }

  const tools = { kind: "agent", agentId: ID, tokenKind: "tools" } as const;
  const runtime = { kind: "agent", agentId: ID, tokenKind: "runtime" } as const;
  it("403s a tools-kind caller with a path-form preCheck only", () => {
    expect(() => assertToolsTokenPreCheck(tools, "/bin/sh")).toThrow(
      ForbiddenError,
    );
    expect(() => assertToolsTokenPreCheck(tools, "p:s")).not.toThrow();
    expect(() => assertToolsTokenPreCheck(tools, null)).not.toThrow();
    expect(() => assertToolsTokenPreCheck(tools, undefined)).not.toThrow();
  });
  it("leaves runtime, admin and unset scopes alone", () => {
    expect(() => assertToolsTokenPreCheck(runtime, "/bin/sh")).not.toThrow();
    expect(() =>
      assertToolsTokenPreCheck({ kind: "admin" }, "/bin/sh"),
    ).not.toThrow();
    expect(() => assertToolsTokenPreCheck(undefined, "/bin/sh")).not.toThrow();
  });
});

describe("blankEnvForToolsToken", () => {
  it("blanks env for tools-kind only", () => {
    const env = { A: "1" };
    expect(
      blankEnvForToolsToken({ kind: "agent", tokenKind: "tools" }, env),
    ).toEqual({});
    expect(
      blankEnvForToolsToken({ kind: "agent", tokenKind: "runtime" }, env),
    ).toBe(env);
    expect(blankEnvForToolsToken({ kind: "admin" }, env)).toBe(env);
    expect(blankEnvForToolsToken(undefined, env)).toBe(env);
  });
});

describe("AdminExtension.toolsTokenPolicy hook", () => {
  const ext: AdminExtension = {
    toolsTokenPolicy: () => [
      { method: "PUT", path: "/agents/{id}/widgets/{w}", decision: "deny" },
      { method: "GET", path: "/agents/{id}/widgets", decision: "allow" },
      { method: "POST", path: "/agents/{id}/config", decision: "allow" },
    ],
  };
  const resolved = resolveAdminExtensions([ext, {}], ctx).toolsTokenPolicy;

  it("is optional: extensions without it resolve to no rules", () => {
    expect(resolveAdminExtensions([{}], ctx).toolsTokenPolicy).toEqual([]);
  });

  it("collects declared rules across extensions", () => {
    expect(resolved).toHaveLength(3);
  });

  it("declared deny blocks, undeclared extension routes are allowed", () => {
    expect(
      toolsTokenDecision("PUT", `/agents/${ID}/widgets/w1`, resolved),
    ).toBe("deny");
    expect(toolsTokenDecision("PUT", `/agents/${ID}/other/w1`, resolved)).toBe(
      "allow",
    );
    expect(toolsTokenDecision("GET", `/agents/${ID}/widgets`, resolved)).toBe(
      "allow",
    );
  });

  it("an extension allow cannot lift a platform deny", () => {
    expect(
      toolsTokenDecision("POST", `/agents/${ID}/tokens`, [
        { method: "POST", path: "/agents/{id}/tokens", decision: "allow" },
      ]),
    ).toBe("deny");
  });
});

const TOOLS_KEY = "tools-key";
const RUNTIME_KEY = "runtime-key";
const tokenService = {
  validate: async (raw: string) =>
    raw === TOOLS_KEY
      ? { agentId: ID, kind: "tools" as const }
      : raw === RUNTIME_KEY
        ? { agentId: ID, kind: "runtime" as const }
        : null,
};
const extensionRules: ToolsTokenPolicyRule[] = [
  { method: "PUT", path: "/agents/{id}/widgets/{w}", decision: "deny" },
];

function call(app: Hono, token: string | null, method: string, path: string) {
  return app.request(path, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

describe("createAdminAuthMiddleware tools-token policy", () => {
  const app = new Hono();
  app.use(
    "/agents/*",
    createAdminAuthMiddleware({
      sessionSecret: "s".repeat(32),
      agentTokenService: tokenService,
      toolsTokenPolicy: extensionRules,
    }),
  );
  app.all("/agents/*", (c) => c.json({ ok: true }));

  it("403s a tools token on a denied route and on a declared extension deny", async () => {
    expect(
      (await call(app, TOOLS_KEY, "POST", `/agents/${ID}/tokens`)).status,
    ).toBe(403);
    expect(
      (await call(app, TOOLS_KEY, "PUT", `/agents/${ID}/widgets/w`)).status,
    ).toBe(403);
  });
  it("allows reads, undeclared extension routes, and runtime tokens everywhere", async () => {
    expect(
      (await call(app, TOOLS_KEY, "GET", `/agents/${ID}/envs`)).status,
    ).toBe(200);
    expect(
      (await call(app, TOOLS_KEY, "PUT", `/agents/${ID}/gadgets/g`)).status,
    ).toBe(200);
    expect(
      (await call(app, RUNTIME_KEY, "PUT", `/agents/${ID}/widgets/w`)).status,
    ).toBe(200);
  });
});

describe("createToolsTokenGuard (extension routes)", () => {
  const app = new Hono();
  app.use(
    "/agents/*",
    createToolsTokenGuard({
      agentTokenService: tokenService,
      adminApiKeys: new Map([["admin-key", { name: "a", scope: "*" }]]),
      extensionRules,
    }),
  );
  app.all("/agents/*", (c) => c.json({ ok: true }));

  it("403s only tools-kind bearers on denied routes", async () => {
    const path = `/agents/${ID}/widgets/w`;
    expect((await call(app, TOOLS_KEY, "PUT", path)).status).toBe(403);
    expect((await call(app, RUNTIME_KEY, "PUT", path)).status).toBe(200);
    expect((await call(app, "admin-key", "PUT", path)).status).toBe(200);
    expect((await call(app, "bogus", "PUT", path)).status).toBe(200);
    expect((await call(app, null, "PUT", path)).status).toBe(200);
  });
  it("allows undeclared extension routes for tools tokens", async () => {
    expect(
      (await call(app, TOOLS_KEY, "PUT", `/agents/${ID}/gadgets/g`)).status,
    ).toBe(200);
  });
});

describe("runtime-kind denylist", () => {
  const denied: Array<[string, string]> = [
    ["POST", `/agents/${ID}/tokens`],
    ["GET", `/agents/${ID}/tokens`],
    ["DELETE", `/agents/${ID}/tokens/t1`],
    ["POST", `/agents/${ID}/envs`],
    ["PATCH", `/agents/${ID}/envs`],
    ["DELETE", `/agents/${ID}/envs/FOO`],
    ["POST", `/agents/${ID}/tools`],
    ["PATCH", `/agents/${ID}/tools/t1`],
    ["DELETE", `/agents/${ID}/tools/t1`],
    ["POST", `/agents/${ID}/plugins`],
    ["PATCH", `/agents/${ID}/plugins`],
    ["DELETE", `/agents/${ID}/plugins`],
    ["POST", `/agents/${ID}/marketplaces`],
    ["DELETE", `/agents/${ID}/marketplaces/m1`],
    ["POST", `/agents/${ID}/crons`],
    ["PATCH", `/agents/${ID}/crons/c1`],
    ["DELETE", `/agents/${ID}/crons/c1`],
  ];
  const allowed: Array<[string, string]> = [
    ["GET", `/agents/${ID}/config`],
    ["GET", `/agents/${ID}/crons`],
    ["POST", `/agents/${ID}/crons/reconcile`],
    ["POST", `/agents/${ID}/template/reconcile`],
    ["POST", `/agents/${ID}/crons/c1/runs`],
    ["PATCH", `/agents/${ID}/crons/c1/runs/r1`],
    ["GET", `/agents/${ID}/crons/c1/runs`],
    ["PUT", `/agents/${ID}/github-installations`],
    ["GET", `/agents/${ID}/github-installations`],
    ["PUT", `/agents/${ID}/baked-marketplaces`],
    ["POST", `/agents/${ID}/chat-tokens/daily`],
    ["GET", `/agents/${ID}/chat-tokens/daily/stats`],
    ["POST", `/agents/${ID}/work-queue`],
    ["PUT", `/agents/${ID}/phase-methodology`],
    ["GET", `/agents/${ID}/envs`],
  ];
  for (const [m, p] of denied)
    it(`denies ${m} ${p}`, () =>
      expect(runtimeTokenDecision(m, p)).toBe("deny"));
  for (const [m, p] of allowed)
    it(`allows ${m} ${p}`, () =>
      expect(runtimeTokenDecision(m, p)).toBe("allow"));

  it("has unique method+path entries, all deny", () => {
    const keys = RUNTIME_TOKEN_DENYLIST.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of RUNTIME_TOKEN_DENYLIST) expect(r.decision).toBe("deny");
  });

  describe("kill switch and logging", () => {
    afterEach(() => spyOn(console, "warn").mockRestore());
    it("defaults to enforce; only `off` disables", () => {
      expect(isRuntimePolicyEnforced({})).toBe(true);
      expect(
        isRuntimePolicyEnforced({ SHIPWRIGHT_RUNTIME_TOKEN_POLICY: "enforce" }),
      ).toBe(true);
      expect(
        isRuntimePolicyEnforced({ SHIPWRIGHT_RUNTIME_TOKEN_POLICY: "garbage" }),
      ).toBe(true);
      expect(
        isRuntimePolicyEnforced({ SHIPWRIGHT_RUNTIME_TOKEN_POLICY: "off" }),
      ).toBe(false);
    });
    it("logs one line per denial and nothing when off or allowed", () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      expect(runtimeTokenDenied("post", `/agents/${ID}/envs`, {})).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toBe(
        `[token-policy] runtime token denied POST "/agents/${ID}/envs"`,
      );
      expect(
        runtimeTokenDenied("POST", `/agents/${ID}/envs`, {
          SHIPWRIGHT_RUNTIME_TOKEN_POLICY: "off",
        }),
      ).toBe(false);
      expect(runtimeTokenDenied("GET", `/agents/${ID}/config`, {})).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    });
    it("escapes control characters in the logged path (no log forging)", () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const path = `/agents/${ID}/envs/x\n[token-policy] runtime token denied POST /forged`;
      expect(runtimeTokenDenied("DELETE", path, {})).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      const msg = String(warn.mock.calls[0]?.[0]);
      expect(msg).not.toContain("\n");
      expect(msg).toContain("\\n[token-policy]");
    });
  });
});

describe("runtime-kind enforcement points", () => {
  const prev = process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY;
  afterEach(() => {
    if (prev === undefined) delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY;
    else process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY = prev;
    spyOn(console, "warn").mockRestore();
  });
  const mk = (guard: boolean) => {
    const app = new Hono();
    app.use(
      "/agents/*",
      guard
        ? createToolsTokenGuard({ agentTokenService: tokenService })
        : createAdminAuthMiddleware({
            sessionSecret: "s".repeat(32),
            agentTokenService: tokenService,
          }),
    );
    app.all("/agents/*", (c) => c.json({ ok: true }));
    return app;
  };
  for (const guard of [false, true]) {
    it(`${guard ? "guard" : "auth middleware"}: 403 on denied, 200 on allowed, switch off restores`, async () => {
      spyOn(console, "warn").mockImplementation(() => {});
      const app = mk(guard);
      delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY;
      expect(
        (await call(app, RUNTIME_KEY, "POST", `/agents/${ID}/tokens`)).status,
      ).toBe(403);
      expect(
        (await call(app, RUNTIME_KEY, "POST", `/agents/${ID}/crons/reconcile`))
          .status,
      ).toBe(200);
      process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY = "off";
      expect(
        (await call(app, RUNTIME_KEY, "POST", `/agents/${ID}/tokens`)).status,
      ).toBe(200);
    });
  }
});
