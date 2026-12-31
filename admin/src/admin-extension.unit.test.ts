import { describe, expect, it, mock, spyOn } from "bun:test";
import { format, inspect } from "node:util";
import { Hono } from "hono";
import {
  ADMIN_EXTENSION_HOOK_ORDER,
  type AdminBackgroundPass,
  type AdminExtension,
  type AdminExtensionContext,
  type AdminPlatformServices,
  type AgentDetailCardPlacement,
  type AgentDetailCardSlot,
  applyOpenApiContributions,
  cardSectionOf,
  collectOpenApiContributions,
  collectServiceIntegrations,
  collectSpecialtyDefaults,
  listUndeclaredToolsRoutes,
  mergeAgentTypes,
  mountRouteContributions,
  renderAgentDetailCardSlots,
  renderAgentDetailCards,
  resolveAdminExtensions,
  startBackgroundPasses,
  warnUndeclaredToolsRoutes,
  withExtensionAgentTypes,
} from "./admin-extension.ts";
import type { OpenWorkPort } from "./reconcile-open-work.ts";

// The seam only hands the context through to hooks, so an opaque stand-in is
// enough — no hook under test reads from it.
const ctx = { env: {} } as unknown as AdminExtensionContext;

describe("resolveAdminExtensions", () => {
  it("openWork: absent from every extension is omitted; the last supplier wins", () => {
    const mk = (id: string): OpenWorkPort => ({
      listOpenWork: async () => [{ id, repo: "acme/x" }],
      blockOpenWork: async () => {},
    });
    expect("openWork" in resolveAdminExtensions([{}], ctx)).toBe(false);
    const first = mk("first");
    const last = mk("last");
    const resolved = resolveAdminExtensions(
      [
        { services: () => ({ openWork: first }) },
        { services: () => ({}) },
        { services: () => ({ openWork: last }) },
      ],
      ctx,
    );
    expect(resolved.openWork).toBe(last);
  });

  it("no extensions resolves to empty contributions", () => {
    expect(resolveAdminExtensions([], ctx)).toEqual({
      apiDeps: {},
      uiDeps: {},
      apiRoutes: [],
      adminUiRoutes: [],
      agentDetailCards: [],
      backgroundPasses: [],
      settingsNavItems: [],
      toolsTokenPolicy: [],
      runtimeTokenPolicy: [],
    });
  });

  it("an extension with no hooks changes nothing", () => {
    expect(resolveAdminExtensions([{}], ctx)).toEqual(
      resolveAdminExtensions([], ctx),
    );
    expect(resolveAdminExtensions([{ name: "empty" }, {}], ctx)).toEqual(
      resolveAdminExtensions([], ctx),
    );
  });

  it("invokes each hook across all extensions, hook by hook in the documented order", () => {
    const calls: string[] = [];
    const tracking = (id: string): AdminExtension => ({
      services: (c) => {
        calls.push(`${id}:services:${c === ctx}`);
        return {};
      },
      apiRoutes: (c) => {
        calls.push(`${id}:apiRoutes:${c === ctx}`);
        return [];
      },
      adminUiRoutes: (c) => {
        calls.push(`${id}:adminUiRoutes:${c === ctx}`);
        return [];
      },
      agentDetailCards: (c) => {
        calls.push(`${id}:agentDetailCards:${c === ctx}`);
        return [];
      },
      backgroundPasses: (c) => {
        calls.push(`${id}:backgroundPasses:${c === ctx}`);
        return [];
      },
      settingsNavItems: (c) => {
        calls.push(`${id}:settingsNavItems:${c === ctx}`);
        return [];
      },
      openApi: () => {
        calls.push(`${id}:openApi`);
        return {};
      },
    });
    resolveAdminExtensions([tracking("a"), tracking("b")], ctx);
    expect(calls).toEqual(
      ADMIN_EXTENSION_HOOK_ORDER.flatMap((hook) => [
        `a:${hook}:true`,
        `b:${hook}:true`,
      ]),
    );
    // openApi is a static, context-free hook resolved separately (spec
    // generation has no live context), never during resolve.
    expect(calls.some((c) => c.endsWith(":openApi"))).toBe(false);
  });

  it("pins the hook order: services first, settings nav items last", () => {
    expect([...ADMIN_EXTENSION_HOOK_ORDER]).toEqual([
      "services",
      "apiRoutes",
      "adminUiRoutes",
      "agentDetailCards",
      "backgroundPasses",
      "settingsNavItems",
    ]);
  });

  it("settingsNavItems: concatenates in extension order and passes adminOnly through", () => {
    const resolved = resolveAdminExtensions(
      [
        {
          settingsNavItems: () => [
            { section: "A", label: "a1", path: "/a1", adminOnly: true },
          ],
        },
        {},
        {
          settingsNavItems: (c) => [
            { section: c === ctx ? "B" : "?", label: "b1", path: "/b1" },
          ],
        },
      ],
      ctx,
    );
    expect(resolved.settingsNavItems).toEqual([
      { section: "A", label: "a1", path: "/a1", adminOnly: true },
      { section: "B", label: "b1", path: "/b1" },
    ]);
  });

  it("settingsNavItems: a throwing hook is logged and skipped, others unaffected", () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const resolved = resolveAdminExtensions(
        [
          {
            settingsNavItems: () => {
              throw new Error("boom");
            },
            backgroundPasses: () => [
              {
                name: "p",
                logPrefix: "[p]",
                intervalMs: 1,
                tick: async () => {},
              },
            ],
          },
          {
            settingsNavItems: () => [{ section: "S", label: "l", path: "/l" }],
          },
        ],
        ctx,
      );
      expect(resolved.settingsNavItems).toEqual([
        { section: "S", label: "l", path: "/l" },
      ]);
      expect(resolved.backgroundPasses).toHaveLength(1);
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("concatenates list contributions in extension order", () => {
    const app = new Hono();
    const pass = (name: string): AdminBackgroundPass => ({
      name,
      logPrefix: `[${name}]`,
      intervalMs: 1000,
      tick: async () => {},
    });
    const card = (name: string) => ({ name, render: async () => name });
    const resolved = resolveAdminExtensions(
      [
        {
          apiRoutes: () => [{ path: "/a", app }],
          adminUiRoutes: () => [{ path: "/ui-a", app }],
          agentDetailCards: () => [card("card-a")],
          backgroundPasses: () => [pass("a")],
        },
        {},
        {
          apiRoutes: () => [{ path: "/b", app }],
          agentDetailCards: () => [card("card-b")],
          backgroundPasses: () => [pass("b")],
        },
      ],
      ctx,
    );
    expect(resolved.apiRoutes.map((r) => r.path)).toEqual(["/a", "/b"]);
    expect(resolved.adminUiRoutes.map((r) => r.path)).toEqual(["/ui-a"]);
    expect(resolved.agentDetailCards.map((c) => c.name)).toEqual([
      "card-a",
      "card-b",
    ]);
    expect(resolved.backgroundPasses.map((p) => p.name)).toEqual(["a", "b"]);
  });

  it("merges service deps in extension order, later extensions winning", () => {
    const first = { getMany: async () => new Map() } as never;
    const second = { getMany: async () => new Map() } as never;
    const resolved = resolveAdminExtensions(
      [
        { services: () => ({ api: { sentryClient: first } }) },
        {
          services: () => ({
            api: { sentryClient: second },
            ui: { timezone: "UTC" },
          }),
        },
      ],
      ctx,
    );
    expect(resolved.apiDeps.sentryClient).toBe(second);
    expect(resolved.uiDeps).toEqual({ timezone: "UTC" });
  });
});

describe("collectServiceIntegrations", () => {
  const svc = (name: string) => ({
    name,
    tokenEnv: `${name}_T`,
    urlEnv: `${name}_U`,
    secretKey: name,
    mintToken: async () => ({ id: "", rawToken: "" }),
    revokeToken: async () => {},
    listTokensForAgent: async () => [],
  });

  it("is empty with no extensions or hookless ones", () => {
    expect(collectServiceIntegrations([], {})).toEqual([]);
    expect(collectServiceIntegrations([{}, { name: "x" }], {})).toEqual([]);
  });

  it("concatenates in extension order and hands env to each hook", () => {
    const seen: NodeJS.ProcessEnv[] = [];
    const env = { A: "1" };
    const out = collectServiceIntegrations(
      [
        {
          serviceIntegrations: (e) => {
            seen.push(e);
            return [svc("a"), svc("b")];
          },
        },
        { serviceIntegrations: () => [svc("c")] },
      ],
      env,
    );
    expect(out.map((i) => i.name)).toEqual(["a", "b", "c"]);
    expect(seen).toEqual([env]);
  });
});

describe("collectOpenApiContributions / applyOpenApiContributions", () => {
  const doc = {
    openapi: "3.1.0",
    paths: { "/agents": { get: { summary: "list" } } } as Record<
      string,
      Record<string, unknown>
    >,
    components: { schemas: { Agent: { type: "object" } } } as {
      schemas?: Record<string, unknown>;
    },
  };

  it("no extensions or hookless extensions contribute nothing", () => {
    expect(collectOpenApiContributions([])).toEqual({ paths: {}, schemas: {} });
    expect(collectOpenApiContributions([{}, { name: "x" }])).toEqual({
      paths: {},
      schemas: {},
    });
  });

  it("an empty contribution returns the document unchanged (same reference, same JSON)", () => {
    const before = JSON.stringify(doc, null, 2);
    const out = applyOpenApiContributions(doc, collectOpenApiContributions([]));
    expect(out).toBe(doc);
    expect(JSON.stringify(out, null, 2)).toBe(before);
  });

  it("merges contributed paths at the method level and appends schemas", () => {
    const contribution = collectOpenApiContributions([
      {
        openApi: () => ({
          paths: {
            "/agents": { post: { summary: "create" } },
            "/coding/x": { get: { summary: "x" } },
          },
          schemas: { CodingX: { type: "string" } },
        }),
      },
    ]);
    const out = applyOpenApiContributions(doc, contribution);
    expect(out.paths["/agents"]).toEqual({
      get: { summary: "list" },
      post: { summary: "create" },
    });
    expect(out.paths["/coding/x"]).toEqual({ get: { summary: "x" } });
    expect(out.components.schemas).toEqual({
      Agent: { type: "object" },
      CodingX: { type: "string" },
    });
    // The input document is not mutated.
    expect(doc.paths["/agents"]).toEqual({ get: { summary: "list" } });
  });
});

describe("applyOpenApiContributions — placeAfter", () => {
  const doc = {
    openapi: "3.1.0",
    paths: {
      "/a": { get: { summary: "a" } },
      "/b": { get: { summary: "b" } },
      "/c": { get: { summary: "c" } },
    } as Record<string, Record<string, unknown>>,
    components: { schemas: { A: {}, B: {}, C: {} } } as {
      schemas?: Record<string, unknown>;
    },
  };

  it("inserts placed paths and schemas after their anchors, chaining through earlier insertions", () => {
    const contribution = collectOpenApiContributions([
      {
        openApi: () => ({
          paths: {
            "/a/x": { get: {} },
            "/a/x/y": { put: {} },
            "/z": { get: {} },
          },
          schemas: { AX: {}, AY: {} },
          placeAfter: {
            paths: { "/a/x": "/a", "/a/x/y": "/a/x" },
            schemas: { AX: "A", AY: "AX" },
          },
        }),
      },
    ]);
    const out = applyOpenApiContributions(doc, contribution);
    expect(Object.keys(out.paths)).toEqual([
      "/a",
      "/a/x",
      "/a/x/y",
      "/b",
      "/c",
      "/z",
    ]);
    expect(Object.keys(out.components.schemas ?? {})).toEqual([
      "A",
      "AX",
      "AY",
      "B",
      "C",
    ]);
  });

  it("an existing key keeps its position whatever its placement says", () => {
    const out = applyOpenApiContributions(doc, {
      paths: { "/c": { post: {} } },
      placeAfter: { paths: { "/c": "/a" } },
    });
    expect(Object.keys(out.paths)).toEqual(["/a", "/b", "/c"]);
    expect(out.paths["/c"]).toEqual({ get: { summary: "c" }, post: {} });
  });

  it("throws on a placement anchored to a key the document lacks", () => {
    expect(() =>
      applyOpenApiContributions(doc, {
        paths: { "/x": { get: {} } },
        placeAfter: { paths: { "/x": "/missing" } },
      }),
    ).toThrow('places "/x" after unknown "/missing"');
  });
});

describe("mountRouteContributions", () => {
  it("mounts each contribution at its path, in order", async () => {
    const root = new Hono();
    const a = new Hono().get("/ping", (c) => c.text("a"));
    const b = new Hono().get("/ping", (c) => c.text("b"));
    mountRouteContributions(root, [
      { path: "/x", app: a },
      { path: "/y", app: b },
    ]);
    expect(await (await root.request("/x/ping")).text()).toBe("a");
    expect(await (await root.request("/y/ping")).text()).toBe("b");
  });

  it("no contributions leaves the root's routes untouched", () => {
    const root = new Hono().get("/health", (c) => c.text("ok"));
    const before = root.routes.length;
    mountRouteContributions(root, []);
    expect(root.routes.length).toBe(before);
  });
});

describe("startBackgroundPasses", () => {
  it("schedules each pass at its interval and logs its start", () => {
    const scheduled: number[] = [];
    const logs: string[] = [];
    startBackgroundPasses(
      [
        {
          name: "a",
          logPrefix: "[a]",
          intervalMs: 10,
          tick: async () => {},
        },
        {
          name: "b",
          logPrefix: "[b]",
          intervalMs: 20,
          tick: async () => {},
        },
      ],
      {
        schedule: (_fn, ms) => {
          scheduled.push(ms);
        },
        log: (m) => logs.push(m),
        error: () => {},
      },
    );
    expect(scheduled).toEqual([10, 20]);
    expect(logs).toEqual([
      "[admin] a started (interval: 10ms)",
      "[admin] b started (interval: 20ms)",
    ]);
  });

  it("a failing tick is logged with the pass's prefix and never throws", async () => {
    const fns: (() => void)[] = [];
    const errors: unknown[][] = [];
    startBackgroundPasses(
      [
        {
          name: "boom",
          logPrefix: "[boom]",
          intervalMs: 5,
          tick: async () => {
            throw new Error("nope");
          },
        },
      ],
      {
        schedule: (fn) => {
          fns.push(fn);
        },
        log: () => {},
        error: (...args) => errors.push(args),
      },
    );
    fns[0]();
    await new Promise((r) => setTimeout(r, 0));
    expect(errors[0][0]).toBe("[boom] tick error:");
    expect((errors[0][1] as Error).message).toBe("nope");
  });

  it("no passes schedules nothing", () => {
    let scheduled = 0;
    startBackgroundPasses([], {
      schedule: () => {
        scheduled++;
      },
      log: () => {},
      error: () => {},
    });
    expect(scheduled).toBe(0);
  });
});

describe("renderAgentDetailCards", () => {
  const cardCtx = { agentId: "agent-1", userEmail: "a@b.c", isAdmin: true };

  it("no slots renders nothing", async () => {
    expect(await renderAgentDetailCards([], cardCtx)).toEqual([]);
  });

  it("renders slots in order with the card context", async () => {
    const seen: unknown[] = [];
    const html = await renderAgentDetailCards(
      [
        {
          name: "one",
          render: async (c) => {
            seen.push(c);
            return "<div>1</div>";
          },
        },
        { name: "two", render: async () => "<div>2</div>" },
      ],
      cardCtx,
    );
    expect(html).toEqual(["<div>1</div>", "<div>2</div>"]);
    expect(seen).toEqual([cardCtx]);
  });

  it("a failing slot is omitted (and logged), the others still render", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = await renderAgentDetailCards(
        [
          {
            name: "bad",
            render: async () => {
              throw new Error("down");
            },
          },
          { name: "ok", render: async () => "<div>ok</div>" },
        ],
        cardCtx,
      );
      expect(html).toEqual(["<div>ok</div>"]);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0]?.join(" ")).toContain("bad");
    } finally {
      errors.mockRestore();
    }
  });

  it("a slot name containing %s is logged literally and the error is kept", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("down");
    try {
      await renderAgentDetailCards(
        [{ name: "card %s", render: () => Promise.reject(failure) }],
        cardCtx,
      );
      // format() applies console's %-substitution, so this is the printed line.
      const call = errors.mock.calls[0] ?? [];
      expect(format(...call)).toBe(
        `[admin] agent detail card "card %s" failed to render: ${inspect(failure)}`,
      );
      expect(call.at(-1)).toBe(failure);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("renderAgentDetailCardSlots", () => {
  const cardCtx = { agentId: "agent-1", userEmail: "a@b.c", isAdmin: true };
  const slot = (
    name: string,
    placement?: AgentDetailCardPlacement,
  ): AgentDetailCardSlot => ({
    name,
    ...(placement ? { placement } : {}),
    render: async () => `<div>${name}</div>`,
  });
  const empty = {
    header: [],
    environment: [],
    integrations: [],
    access: [],
    policy: [],
  };

  it("cardSectionOf defaults to header and folds configuration into environment", () => {
    expect(cardSectionOf(undefined)).toBe("header");
    expect(cardSectionOf("configuration")).toBe("environment");
    for (const p of [
      "header",
      "environment",
      "integrations",
      "access",
      "policy",
    ] as const) {
      expect(cardSectionOf(p)).toBe(p);
    }
  });

  it("no slots renders nothing in any placement", async () => {
    expect(await renderAgentDetailCardSlots([], cardCtx)).toEqual(empty);
  });

  it("groups one card per placement, defaulting to header", async () => {
    const html = await renderAgentDetailCardSlots(
      [
        slot("a"),
        slot("env", "environment"),
        slot("int", "integrations"),
        slot("acc", "access"),
        slot("pol", "policy"),
      ],
      cardCtx,
    );
    expect(html).toEqual({
      header: ["<div>a</div>"],
      environment: ["<div>env</div>"],
      integrations: ["<div>int</div>"],
      access: ["<div>acc</div>"],
      policy: ["<div>pol</div>"],
    });
  });

  it("the deprecated configuration alias lands in environment, after explicit environment cards", async () => {
    const html = await renderAgentDetailCardSlots(
      [
        slot("cfg-1", "configuration"),
        slot("env-1", "environment"),
        slot("cfg-2", "configuration"),
      ],
      cardCtx,
    );
    expect(html).toEqual({
      ...empty,
      environment: ["<div>env-1</div>", "<div>cfg-1</div>", "<div>cfg-2</div>"],
    });
  });

  it("a failing slot is omitted from its placement only", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = await renderAgentDetailCardSlots(
        [
          slot("a"),
          {
            name: "bad",
            placement: "configuration",
            render: async () => {
              throw new Error("down");
            },
          },
        ],
        cardCtx,
      );
      expect(html).toEqual({ ...empty, header: ["<div>a</div>"] });
    } finally {
      errors.mockRestore();
    }
  });

  it("slots outside the requested sections hold their place empty, unrendered", async () => {
    let rendered = 0;
    const counted = (
      name: string,
      placement?: AgentDetailCardPlacement,
    ): AgentDetailCardSlot => ({
      name,
      ...(placement ? { placement } : {}),
      render: async () => {
        rendered++;
        return `<div>${name}</div>`;
      },
    });
    const html = await renderAgentDetailCardSlots(
      [counted("a"), counted("b"), counted("acc", "access")],
      cardCtx,
      ["access"],
    );
    expect(html).toEqual({
      ...empty,
      header: ["", ""],
      access: ["<div>acc</div>"],
    });
    expect(rendered).toBe(1);
  });
});

describe("collectSpecialtyDefaults", () => {
  it("returns undefined with no extensions or hookless extensions", () => {
    expect(collectSpecialtyDefaults([])("coding")).toBeUndefined();
    expect(
      collectSpecialtyDefaults([{ name: "bare" }])("coding"),
    ).toBeUndefined();
  });

  it("returns the first extension's defaults that answers for the specialty", () => {
    const resolve = collectSpecialtyDefaults([
      { specialtyDefaults: (s) => (s === "a" ? { tools: ["A"] } : undefined) },
      { specialtyDefaults: () => ({ tools: ["B"] }) },
    ]);
    expect(resolve("a")).toEqual({ tools: ["A"] });
    expect(resolve("b")).toEqual({ tools: ["B"] });
  });
});

describe("mergeAgentTypes", () => {
  const base = [
    { name: "specialist", displayName: "Specialist" },
    { name: "coding", displayName: "Manifest Coding" },
  ];

  it("returns the base list unchanged with no or hookless extensions", () => {
    expect(mergeAgentTypes(base, [])).toEqual(base);
    expect(mergeAgentTypes(base, [{ name: "bare" }])).toEqual(base);
    expect(mergeAgentTypes([], [])).toEqual([]);
  });

  it("appends extension types, across multiple extensions", () => {
    const merged = mergeAgentTypes(base, [
      { agentTypes: () => [{ name: "a", displayName: "A" }] },
      { agentTypes: () => [{ name: "b", displayName: "B" }] },
    ]);
    expect(merged.map((t) => t.name)).toEqual([
      "specialist",
      "coding",
      "a",
      "b",
    ]);
  });

  it("lets the extension win on a name collision, keeping position", () => {
    const merged = mergeAgentTypes(base, [
      { agentTypes: () => [{ name: "coding", displayName: "Coding Agent" }] },
      { agentTypes: () => [{ name: "coding", displayName: "Later Wins" }] },
    ]);
    expect(merged).toEqual([
      { name: "specialist", displayName: "Specialist" },
      { name: "coding", displayName: "Later Wins" },
    ]);
  });
});

describe("withExtensionAgentTypes", () => {
  const registry = {
    getType: () => {
      throw new Error("unused");
    },
    tryGetType: () => undefined,
    listTypes: () => [{ name: "specialist", displayName: "Specialist" }],
  };

  it("merges listTypes and reports extension-only types", () => {
    const wrapped = withExtensionAgentTypes(registry, [
      { agentTypes: () => [{ name: "coding", displayName: "Coding Agent" }] },
    ]);
    expect(wrapped.listTypes().map((t) => t.name)).toEqual([
      "specialist",
      "coding",
    ]);
    expect(wrapped.hasExtensionType?.("coding")).toBe(true);
    expect(wrapped.hasExtensionType?.("specialist")).toBe(false);
  });
});

describe("AdminPlatformServices.githubLookup", () => {
  it("is optional: a services object without it satisfies the type", () => {
    // Compile-time check (tsc): the Omit<> shape is assignable only while the
    // member is optional.
    const without = {} as Omit<AdminPlatformServices, "githubLookup">;
    const services: AdminPlatformServices = without;
    expect(services.githubLookup).toBeUndefined();
    const withLookup: Pick<AdminPlatformServices, "githubLookup"> = {
      githubLookup: {
        listRepositories: async () => ({ configured: false, repos: [] }),
      },
    };
    expect(withLookup.githubLookup).toBeDefined();
  });
});

describe("undeclared tools-token route listing", () => {
  const sub = new Hono();
  sub.use("*", async (_c, next) => next());
  sub.get("/:id/declared", (c) => c.json({}));
  sub.put("/:id/gadgets/:g", (c) => c.json({}));
  sub.get("/:id/tokens", (c) => c.json({}));
  const other = new Hono();
  other.get("/health", (c) => c.json({}));
  const routes = [
    { path: "/agents", app: sub },
    { path: "/", app: other },
  ];
  const rules = [
    { method: "GET", path: "/agents/{id}/declared", decision: "allow" },
  ] as const;

  it("lists only undeclared /agents/** routes by method and path", () => {
    expect(listUndeclaredToolsRoutes(routes, rules)).toEqual([
      "PUT /agents/:id/gadgets/:g",
    ]);
  });

  it("warns once naming each, and is silent when all declared", () => {
    const warn = mock((_m: string) => {});
    warnUndeclaredToolsRoutes(routes, rules, warn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("PUT /agents/:id/gadgets/:g");
    const quiet = mock((_m: string) => {});
    warnUndeclaredToolsRoutes(
      routes,
      [
        ...rules,
        { method: "PUT", path: "/agents/{id}/gadgets/{g}", decision: "deny" },
      ],
      quiet,
    );
    expect(quiet).not.toHaveBeenCalled();
  });
});
