import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import { Hono } from "hono";
import {
  type AdminExtension,
  type AdminExtensionContext,
  resolveAdminExtensions,
} from "./admin-extension.ts";
import { createAdminAuthMiddleware, parseAdminApiKeys } from "./api-auth.ts";
import { ForbiddenError } from "./errors.ts";
import {
  assertToolsTokenPreCheck,
  blankEnvForToolsToken,
  canReadConfigSecrets,
  createToolsTokenGuard,
  isPluginScriptPreCheck,
  normalizePolicyPath,
  RUNTIME_TOKEN_DENYLIST,
  RUNTIME_TOKEN_POLICY,
  resolveMintKind,
  ruleMatches,
  runtimeTokenDecision,
  runtimeTokenDenied,
  runtimeTokenPolicyMode,
  TOOLS_TOKEN_POLICY,
  type ToolsTokenPolicyRule,
  toolsTokenDecision,
} from "./tools-token-policy.ts";

describe("public re-exports", () => {
  it("still exposes ruleMatches and normalizePolicyPath", () => {
    expect(normalizePolicyPath("/a//b/")).toBe("/a/b");
    const rule: ToolsTokenPolicyRule = {
      method: "GET",
      path: "/a/{id}",
      decision: "allow",
    } as ToolsTokenPolicyRule;
    expect(ruleMatches(rule, "get", "/a/1")).toBe(true);
  });
});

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
    ["POST", `/agents/${ID}/credential-routes`],
    ["PATCH", `/agents/${ID}/credential-routes/r1`],
    ["DELETE", `/agents/${ID}/credential-routes/r1`],
    ["GET", `/agents/${ID}/credential-routes/resolved`],
    ["PUT", `/agents/${ID}/runtime-credentials`],
    ["DELETE", `/agents/${ID}/runtime-credentials/SLACK_BOT_TOKEN`],
    ["GET", `/agents/${ID}/runtime-credentials/resolved`],
  ];
  for (const [method, path] of denied) {
    it(`denies ${method} ${path}`, () => {
      expect(toolsTokenDecision(method, path)).toBe("deny");
    });
  }

  const allowed: Array<[string, string]> = [
    ["GET", `/agents/${ID}/config`],
    ["GET", `/agents/${ID}/envs`],
    ["GET", `/agents/${ID}/credential-routes`],
    ["GET", `/agents/${ID}/runtime-credentials`],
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

  it("is case-insensitive on the method", () => {
    expect(toolsTokenDecision("post", `/agents/${ID}/tokens`)).toBe("deny");
  });

  it("denies a route that matches no rule, under /agents/** or outside it", () => {
    expect(toolsTokenDecision("GET", `/agents/${ID}/something-new`)).toBe(
      "deny",
    );
    expect(toolsTokenDecision("GET", `/agents//${ID}//something-new/`)).toBe(
      "deny",
    );
    expect(toolsTokenDecision("GET", "/other/thing")).toBe("deny");
    expect(toolsTokenDecision("GET", "/agentsx/thing")).toBe("deny");
  });

  it("denies non-agent admin paths by default and allows them when a rule exists", () => {
    for (const path of ["/accounts/acct-1/images", "/github-enterprise/apps"]) {
      expect(toolsTokenDecision("GET", path)).toBe("deny");
      expect(toolsTokenDecision("POST", path)).toBe("deny");
      expect(
        toolsTokenDecision("GET", path, [
          { method: "GET", path, decision: "allow" },
        ]),
      ).toBe("allow");
    }
  });

  it("allows GET /doc only; other methods and sibling paths stay denied", () => {
    expect(toolsTokenDecision("GET", "/doc")).toBe("allow");
    expect(toolsTokenDecision("GET", "/doc/")).toBe("allow");
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(toolsTokenDecision(m, "/doc")).toBe("deny");
    }
    expect(toolsTokenDecision("GET", "/doc/other")).toBe("deny");
    expect(toolsTokenDecision("GET", "/docs")).toBe("deny");
  });

  it("an extension allow rule counts as a declaration; deny wins over allow", () => {
    const allow = {
      method: "GET",
      path: "/agents/{id}/something-new",
      decision: "allow",
    } as const;
    expect(
      toolsTokenDecision("GET", `/agents/${ID}/something-new`, [allow]),
    ).toBe("allow");
    expect(
      toolsTokenDecision("GET", `/agents/${ID}/something-new`, [
        allow,
        { ...allow, decision: "deny" },
      ]),
    ).toBe("deny");
  });

  it("every table entry has a unique method+path key", () => {
    const keys = TOOLS_TOKEN_POLICY.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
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

  it("declared deny blocks, undeclared extension routes are denied", () => {
    expect(
      toolsTokenDecision("PUT", `/agents/${ID}/widgets/w1`, resolved),
    ).toBe("deny");
    expect(toolsTokenDecision("PUT", `/agents/${ID}/other/w1`, resolved)).toBe(
      "deny",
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

describe("AdminExtension.runtimeTokenPolicy hook", () => {
  const rules = [
    { method: "PUT", path: "/agents/{id}/gizmos/{g}" },
    { method: "GET", path: "/agents/{id}/gizmos" },
  ];
  const other = [{ method: "POST", path: "/agents/{id}/doohickeys" }];
  const resolved = resolveAdminExtensions(
    [
      { runtimeTokenPolicy: () => rules },
      {},
      { runtimeTokenPolicy: () => other },
    ],
    ctx,
  ).runtimeTokenPolicy;
  afterEach(() => spyOn(console, "warn").mockRestore());

  it("is optional: extensions without it resolve to no rules", () => {
    expect(resolveAdminExtensions([{}], ctx).runtimeTokenPolicy).toEqual([]);
  });

  it("collects declared rules across extensions, in order", () => {
    expect(resolved).toEqual([...rules, ...other]);
  });

  it("collected rules allow their routes in enforce mode", () => {
    spyOn(console, "warn").mockImplementation(() => {});
    const opts = { mode: "enforce" as const, extensionRules: resolved };
    expect(runtimeTokenDenied("PUT", `/agents/${ID}/gizmos/g1`, opts)).toBe(
      false,
    );
    expect(runtimeTokenDenied("POST", `/agents/${ID}/doohickeys`, opts)).toBe(
      false,
    );
    expect(runtimeTokenDenied("PUT", `/agents/${ID}/other/g1`, opts)).toBe(
      true,
    );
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
  // These tests cover tools-token rules; pin the runtime mode to log so the
  // undeclared demo routes stay reachable for runtime tokens.
  const savedMode = process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
  beforeAll(() => {
    process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "log";
  });
  afterAll(() => {
    if (savedMode === undefined)
      delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
    else process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = savedMode;
  });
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
  it("allows reads and runtime tokens, denies undeclared routes to tools tokens", async () => {
    expect(
      (await call(app, TOOLS_KEY, "GET", `/agents/${ID}/envs`)).status,
    ).toBe(200);
    expect(
      (await call(app, TOOLS_KEY, "PUT", `/agents/${ID}/gadgets/g`)).status,
    ).toBe(403);
    expect(
      (await call(app, RUNTIME_KEY, "PUT", `/agents/${ID}/gadgets/g`)).status,
    ).toBe(200);
    expect(
      (await call(app, RUNTIME_KEY, "PUT", `/agents/${ID}/widgets/w`)).status,
    ).toBe(200);
  });
});

describe("createToolsTokenGuard (extension routes)", () => {
  // These tests cover tools-token rules; pin the runtime mode to log so the
  // undeclared demo routes stay reachable for runtime tokens.
  const savedMode = process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
  beforeAll(() => {
    process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "log";
  });
  afterAll(() => {
    if (savedMode === undefined)
      delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
    else process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = savedMode;
  });
  const app = new Hono();
  app.use(
    "/agents/*",
    createToolsTokenGuard({
      agentTokenService: tokenService,
      adminApiKeys: parseAdminApiKeys("a:admin-key:*"),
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
  it("denies undeclared extension routes for tools tokens only", async () => {
    const path = `/agents/${ID}/gadgets/g`;
    expect((await call(app, TOOLS_KEY, "PUT", path)).status).toBe(403);
    expect((await call(app, RUNTIME_KEY, "PUT", path)).status).toBe(200);
    expect((await call(app, "admin-key", "PUT", path)).status).toBe(200);
    expect((await call(app, null, "PUT", path)).status).toBe(200);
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
    ["POST", `/agents/${ID}/credential-routes`],
    ["PATCH", `/agents/${ID}/credential-routes/r1`],
    ["DELETE", `/agents/${ID}/credential-routes/r1`],
    ["PUT", `/agents/${ID}/runtime-credentials`],
    ["DELETE", `/agents/${ID}/runtime-credentials/SLACK_BOT_TOKEN`],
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
    ["GET", `/agents/${ID}/credential-routes`],
    ["GET", `/agents/${ID}/credential-routes/resolved`],
    ["GET", `/agents/${ID}/runtime-credentials`],
    ["GET", `/agents/${ID}/runtime-credentials/resolved`],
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

  describe("denial logging", () => {
    afterEach(() => spyOn(console, "warn").mockRestore());
    it("logs one line per denial and nothing when allowed", () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      expect(runtimeTokenDenied("post", `/agents/${ID}/envs`)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toBe(
        `[token-policy] runtime token denied POST "/agents/${ID}/envs"`,
      );
      expect(runtimeTokenDenied("GET", `/agents/${ID}/config`)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    });
    it("escapes control characters in the logged path (no log forging)", () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const path = `/agents/${ID}/envs/x\n[token-policy] runtime token denied POST /forged`;
      expect(runtimeTokenDenied("DELETE", path)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      const msg = String(warn.mock.calls[0]?.[0]);
      expect(msg).not.toContain("\n");
      expect(msg).toContain("\\n[token-policy]");
    });
  });
});

describe("runtime-kind enforcement points", () => {
  afterEach(() => {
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
    it(`${guard ? "guard" : "auth middleware"}: 403 on denied, 200 on allowed on allowed`, async () => {
      spyOn(console, "warn").mockImplementation(() => {});
      const app = mk(guard);
      expect(
        (await call(app, RUNTIME_KEY, "POST", `/agents/${ID}/tokens`)).status,
      ).toBe(403);
      expect(
        (await call(app, RUNTIME_KEY, "POST", `/agents/${ID}/crons/reconcile`))
          .status,
      ).toBe(200);
    });
  }
});

describe("github-apps routes", () => {
  const ID = "agent-1";
  for (const [m, p] of [
    ["POST", `/agents/${ID}/github-apps`],
    ["PATCH", `/agents/${ID}/github-apps/row1`],
    ["DELETE", `/agents/${ID}/github-apps/row1`],
  ] as const) {
    it(`denies ${m} ${p} for tools and runtime tokens`, () => {
      expect(toolsTokenDecision(m, p)).toBe("deny");
      expect(runtimeTokenDecision(m, p)).toBe("deny");
    });
  }
  it("allows the masked list read for tools tokens", () => {
    expect(toolsTokenDecision("GET", `/agents/${ID}/github-apps`)).toBe(
      "allow",
    );
  });
});

describe("canReadConfigSecrets", () => {
  const ID = "agent-1";
  it("allows admin key, admin session, own runtime token, own env key", () => {
    expect(canReadConfigSecrets({ kind: "admin" }, true, ID)).toBe(true);
    expect(canReadConfigSecrets(undefined, true, ID)).toBe(true);
    expect(
      canReadConfigSecrets(
        { kind: "agent", agentId: ID, tokenKind: "runtime" },
        false,
        ID,
      ),
    ).toBe(true);
    expect(
      canReadConfigSecrets({ kind: "agent", agentId: ID }, false, ID),
    ).toBe(true);
  });
  it("denies platform keys, member sessions, tools tokens and other agents", () => {
    expect(canReadConfigSecrets({ kind: "platform-read" }, false, ID)).toBe(
      false,
    );
    expect(canReadConfigSecrets({ kind: "platform-ops" }, false, ID)).toBe(
      false,
    );
    expect(canReadConfigSecrets(undefined, false, ID)).toBe(false);
    expect(
      canReadConfigSecrets(
        { kind: "agent", agentId: ID, tokenKind: "tools" },
        false,
        ID,
      ),
    ).toBe(false);
    expect(
      canReadConfigSecrets(
        { kind: "agent", agentId: "other", tokenKind: "runtime" },
        false,
        ID,
      ),
    ).toBe(false);
    expect(
      canReadConfigSecrets({ kind: "agent", agentId: "other" }, false, ID),
    ).toBe(false);
  });
});

describe("resolveMintKind", () => {
  const callers = [
    { name: "admin", isAdmin: true, selfHosted: false, free: true },
    { name: "self-hosted owner", isAdmin: false, selfHosted: true, free: true },
    {
      name: "owner on a normal agent",
      isAdmin: false,
      selfHosted: false,
      free: false,
    },
  ];
  for (const c of callers) {
    describe(c.name, () => {
      it("keeps runtime as the default or tools-only for restricted callers", () => {
        expect(
          resolveMintKind({ isAdmin: c.isAdmin, selfHosted: c.selfHosted }),
        ).toBe(c.free ? "runtime" : "tools");
      });
      it("tools request yields tools", () => {
        expect(
          resolveMintKind({
            isAdmin: c.isAdmin,
            selfHosted: c.selfHosted,
            requested: "tools",
          }),
        ).toBe("tools");
      });
      it("runtime request", () => {
        const run = () =>
          resolveMintKind({
            isAdmin: c.isAdmin,
            selfHosted: c.selfHosted,
            requested: "runtime",
          });
        if (c.free) expect(run()).toBe("runtime");
        else expect(run).toThrow(ForbiddenError);
      });
    });
  }
});

describe("runtime token policy: log vs enforce", () => {
  const unlisted = ["GET", "/agents/a1/nothing"] as const;
  afterEach(() => spyOn(console, "warn").mockRestore());

  it("log mode allows an unlisted route and logs it once with the caller", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(runtimeTokenDenied(...unlisted, { mode: "log", caller: "a1" })).toBe(
      false,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(
      '[token-policy] runtime token unlisted GET "/agents/a1/nothing" caller="a1" mode=log',
    );
  });

  it("enforce mode denies an unlisted route", () => {
    spyOn(console, "warn").mockImplementation(() => {});
    expect(runtimeTokenDenied(...unlisted, { mode: "enforce" })).toBe(true);
  });

  it("listed routes are allowed silently in both modes", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    for (const r of RUNTIME_TOKEN_POLICY) {
      const path = r.path.replace(/\{[^}]+\}/g, "x");
      for (const mode of ["log", "enforce"] as const) {
        expect(runtimeTokenDenied(r.method, path, { mode })).toBe(false);
      }
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("every denylist entry is refused in both modes", () => {
    spyOn(console, "warn").mockImplementation(() => {});
    for (const r of RUNTIME_TOKEN_DENYLIST) {
      const path = r.path.replace(/\{[^}]+\}/g, "x");
      for (const mode of ["log", "enforce"] as const) {
        expect(runtimeTokenDenied(r.method, path, { mode })).toBe(true);
      }
    }
  });

  it("an extension rule declares a route; a deny still wins over it", () => {
    spyOn(console, "warn").mockImplementation(() => {});
    const ext = [
      { method: "GET", path: "/agents/{id}/nothing" },
      { method: "POST", path: "/agents/{id}/envs" },
    ];
    expect(
      runtimeTokenDenied(...unlisted, { mode: "enforce", extensionRules: ext }),
    ).toBe(false);
    expect(
      runtimeTokenDenied("POST", "/agents/a1/envs", {
        mode: "enforce",
        extensionRules: ext,
      }),
    ).toBe(true);
  });

  it("paths outside /agents/** are never unlisted", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(runtimeTokenDenied("POST", "/work-queue", { mode: "enforce" })).toBe(
      false,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("mode comes from SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE, default enforce", () => {
    const saved = process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
    try {
      delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
      expect(runtimeTokenPolicyMode()).toBe("enforce");
      process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "bogus";
      expect(runtimeTokenPolicyMode()).toBe("enforce");
      process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "log";
      expect(runtimeTokenPolicyMode()).toBe("log");
    } finally {
      if (saved === undefined)
        delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
      else process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = saved;
    }
  });
});
