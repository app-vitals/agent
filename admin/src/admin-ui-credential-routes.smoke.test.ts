/**
 * admin/src/admin-ui-credential-routes.smoke.test.ts
 * The Credential routes card on the agent page (Configuration section),
 * through createAdminUIApp via app.request(): the listing (kind, upstream,
 * source, credential availability, never a secret), no group switch, and the
 * add, edit and delete forms for custom routes. In-memory doubles.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import type {
  AgentCredentialRouteService,
  AgentCredentialRouteView,
} from "./agent-credential-routes.ts";
import type { CallerScope } from "./caller-scope.ts";
import {
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from "./errors.ts";

const d = new Date("2024-01-01");
const LITERAL_SECRET = "literal-secret-value-xyz";
const ENV_SECRET = "env-secret-value-abc";

const view = (
  over: Partial<AgentCredentialRouteView>,
): AgentCredentialRouteView => ({
  id: "r-1",
  agentId: AGENT_ID,
  name: "widgets",
  kind: "http",
  upstream: "https://widgets.example.com",
  credentialSource: "literal",
  hasLiteral: true,
  policy: { methods: ["GET"], paths: ["/**"] },
  enabled: true,
  createdAt: d,
  updatedAt: d,
  ...over,
});

const ROUTES: AgentCredentialRouteView[] = [
  view({}),
  view({
    id: "r-2",
    name: "no-literal",
    credentialSource: "literal",
    hasLiteral: false,
  }),
  view({
    id: "platform:task-store",
    name: "task-store",
    upstream: "http://task-store.example.svc:4000",
    credentialSource: "platform:task-store",
    hasLiteral: false,
  }),
  view({
    id: "platform:chat",
    name: "chat",
    upstream: "http://chat.example.svc:3000",
    credentialSource: "platform:chat",
    hasLiteral: false,
  }),
];

let cookie: string;
let memberCookie: string;
beforeAll(async () => {
  cookie = await makeSessionCookie();
  memberCookie = await makeSessionCookie(
    undefined,
    "sub",
    "member@example.com",
    false,
  );
});

function setup(
  opts: { scope?: CallerScope; routes?: AgentCredentialRouteView[] } = {},
) {
  const base = makeMockDeps();
  const deps = makeMockDeps({
    ...(opts.scope
      ? { callerScopeResolver: async () => opts.scope as CallerScope }
      : {}),
    agentEnvService: {
      ...base.agentEnvService,
      getByAgentId: async () => ({
        env: { SHIPWRIGHT_TASK_STORE_TOKEN: ENV_SECRET },
        secretKeys: ["SHIPWRIGHT_TASK_STORE_TOKEN"],
      }),
    },
    agentCredentialRouteService: {
      list: async () => opts.routes ?? ROUTES,
    },
  });
  return { app: createAdminUIApp(deps) };
}

const page = (app: ReturnType<typeof setup>["app"], c = cookie) =>
  app.request(`/admin/agents/${AGENT_ID}/connections`, {
    headers: { Cookie: `admin_session=${c}` },
  });

describe("Credential routes card labels (CFGUX-10.6)", () => {
  const labelled = [
    view({ id: "r-t", name: "from-template", source: "template" }),
    view({ id: "r-c", name: "by-hand", source: "custom" }),
    view({
      id: "platform:chat",
      name: "chat",
      upstream: "http://chat.example.svc:3000",
      credentialSource: "platform:chat",
      hasLiteral: false,
    }),
  ];

  it("shows Template or Agent on custom rows for every viewer, Default on platform routes", async () => {
    const cases = [
      { c: cookie, admin: true, scope: undefined },
      ...(["owner", "member"] as const).map((role) => ({
        c: memberCookie,
        admin: false,
        scope: {
          kind: "scoped",
          accountId: "acct-1",
          agentIds: [AGENT_ID],
          role,
        } as CallerScope,
      })),
    ];
    for (const { c, admin, scope } of cases) {
      const { app } = setup({ routes: labelled, scope });
      const html = await (await page(app, c)).text();
      const card = html.slice(html.indexOf('id="credential-routes-card"'));
      expect(card).toMatch(
        /data-credential-route="from-template"[\s\S]*?data-source="template"/,
      );
      expect(card).toMatch(
        /data-credential-route="by-hand"[\s\S]*?data-source="custom"/,
      );
      expect(card.match(/data-source="(template|custom)"/g)?.length).toBe(2);
      expect(card.includes('data-source="built-in"')).toBe(admin);
      expect(card.includes("Platform-managed routes")).toBe(admin);
      expect(html).not.toContain(LITERAL_SECRET);
    }
  });
});

describe("Credential routes card", () => {
  it("lists each route with kind, upstream, source, origin and availability, never a value", async () => {
    const { app } = setup();
    const res = await page(app);
    expect(res.status).toBe(200);
    const html = await res.text();
    const card = html.slice(html.indexOf('id="credential-routes-card"'));
    expect(card).toContain("Credential routes");
    for (const s of [
      "widgets",
      "https://widgets.example.com",
      "task-store",
      "http://task-store.example.svc:4000",
      "platform:task-store",
      "generated",
      "custom",
    ]) {
      expect(card).toContain(s);
    }
    // widgets has a literal and task-store's env key is set; the others miss one.
    expect(card.match(/data-credential="available"/g)?.length).toBe(2);
    expect(card.match(/data-credential="missing"/g)?.length).toBe(2);
    expect(html).not.toContain(LITERAL_SECRET);
    expect(html).not.toContain(ENV_SECRET);
  });

  it("shows a secret route available only when the service reports it", async () => {
    const secretRoutes = [
      view({
        id: "r-s1",
        name: "sent",
        credentialSource: "secret:WIDGET_TOKEN",
        hasLiteral: false,
      }),
      view({
        id: "r-s2",
        name: "unsent",
        credentialSource: "secret:OTHER_TOKEN",
        hasLiteral: false,
      }),
    ];
    const asked: string[] = [];
    const app = createAdminUIApp(
      makeMockDeps({
        agentEnvService: makeMockDeps().agentEnvService,
        agentCredentialRouteService: {
          list: async () => secretRoutes,
          secretRouteAvailability: async (agentId: string) => {
            asked.push(agentId);
            return new Set(["r-s1"]);
          },
        } as unknown as AgentCredentialRouteService,
      }),
    );
    const html = await (await page(app)).text();
    const card = html.slice(html.indexOf('id="credential-routes-card"'));
    expect(asked).toEqual([AGENT_ID]);
    expect(card).toContain("secret:WIDGET_TOKEN");
    const row = (name: string) =>
      card.slice(
        card.indexOf(`data-credential-route="${name}"`),
        card.indexOf("</tr>", card.indexOf(`data-credential-route="${name}"`)),
      );
    expect(row("sent")).toContain('data-credential="available"');
    expect(row("unsent")).toContain('data-credential="missing"');
  });

  it("renders no group switch, for an admin or anyone else", async () => {
    const { app } = setup();
    const html = await (await page(app)).text();
    expect(html).not.toContain("credential-route-groups");
    expect(html).not.toContain("TEMPORARY");
  });

  it("renders the listing for a non-admin account owner", async () => {
    const { app } = setup({
      scope: {
        kind: "scoped",
        accountId: "acct-1",
        agentIds: [AGENT_ID],
        role: "owner",
      },
    });
    const res = await page(app, memberCookie);
    const html = await res.text();
    expect(html).toContain('id="credential-routes-card"');
    expect(html).not.toContain("credential-route-groups/api");
  });

  for (const role of ["owner", "member"] as const) {
    it(`hides generated routes from a non-admin ${role}, keeps custom ones`, async () => {
      const { app } = setup({
        scope: {
          kind: "scoped",
          accountId: "acct-1",
          agentIds: [AGENT_ID],
          role,
        },
      });
      const html = await (await page(app, memberCookie)).text();
      const card = html.slice(html.indexOf('id="credential-routes-card"'));
      expect(card).toContain("widgets");
      expect(card).not.toContain("task-store");
      expect(card).not.toContain("http://chat.example.svc:3000");
      expect(card).not.toContain("Platform-managed routes");
      expect(card).not.toContain("generated");
    });
  }

  it("shows generated routes to a platform admin in a collapsed section", async () => {
    const { app } = setup();
    const html = await (await page(app)).text();
    const card = html.slice(html.indexOf('id="credential-routes-card"'));
    expect(card).toContain("Platform-managed routes");
    expect(card).toMatch(/<details id="credential-routes-platform">/);
    const platform = card.slice(card.indexOf("<details"));
    expect(platform).toContain("task-store");
    expect(card.indexOf("widgets")).toBeLessThan(card.indexOf("<details"));
  });

  it("shows the custom-only empty state to a non-admin when only platform routes exist", async () => {
    const base = makeMockDeps();
    const app = createAdminUIApp(
      makeMockDeps({
        callerScopeResolver: async () => ({
          kind: "scoped",
          accountId: "acct-1",
          agentIds: [AGENT_ID],
          role: "owner",
        }),
        agentEnvService: base.agentEnvService,
        agentCredentialRouteService: { list: async () => [ROUTES[2]!] },
      }),
    );
    const html = await (await page(app, memberCookie)).text();
    expect(html).toContain("No custom credential routes.");
    expect(html).not.toContain("task-store");
  });

  it("hides the card when the service is not wired", async () => {
    const app = createAdminUIApp(makeMockDeps());
    const html = await (await page(app)).text();
    expect(html).not.toContain('id="credential-routes-card"');
  });
});

describe("Credential routes card: managing custom routes", () => {
  const NEW_SECRET = "new-literal-secret-qrs";
  const base = `/admin/agents/${AGENT_ID}/credential-routes`;
  const post = (
    _path: string,
    fields: Record<string, string>,
    c: string = cookie,
  ) => ({
    method: "POST",
    body: new URLSearchParams(fields).toString(),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `admin_session=${c}`,
    },
  });

  function manageSetup(opts: { scope?: CallerScope } = {}) {
    const rows = ROUTES.map((r) => ({ ...r }));
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const service = {
      list: async () => rows,
      create: async (_a: string, input: { upstream: string; name: string }) => {
        calls.push({ op: "create", args: [input] });
        if (!input.upstream)
          throw new UnprocessableEntityError("upstream is required");
        if (rows.some((r) => r.name === input.name))
          throw new ConflictError(`route ${input.name} already exists`);
        const v = view({
          id: "r-new",
          name: input.name,
          upstream: input.upstream,
        });
        rows.push(v);
        return v;
      },
      update: async (_a: string, id: string, input: unknown) => {
        calls.push({ op: "update", args: [id, input] });
        if (!rows.some((r) => r.id === id)) throw new NotFoundError("nope");
        return view({ id });
      },
      delete: async (_a: string, id: string) => {
        calls.push({ op: "delete", args: [id] });
      },
    } as unknown as AgentCredentialRouteService;
    const app = createAdminUIApp(
      makeMockDeps({
        agentCredentialRouteService: service,
        ...(opts.scope
          ? { callerScopeResolver: async () => opts.scope as CallerScope }
          : {}),
      }),
    );
    return { app, calls };
  }

  const envPage = (app: ReturnType<typeof manageSetup>["app"], q = "") =>
    app.request(`/admin/agents/${AGENT_ID}/connections${q}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });

  it("renders add, edit and delete controls for custom routes only", async () => {
    const { app } = manageSetup();
    const html = await (await envPage(app)).text();
    const card = html.slice(html.indexOf('id="credential-routes-card"'));
    expect(card).toContain('id="add-credential-route-form"');
    expect(card).toContain(`${base}/r-1/update`);
    expect(card).toContain(`${base}/r-1/delete`);
    expect(card).not.toContain("platform:task-store/");
    expect(card).not.toContain(LITERAL_SECRET);
  });

  it("refuses a value for the route itself, on create and on edit, and never echoes it", async () => {
    const { app, calls } = manageSetup();
    const fields = {
      name: "widgets",
      kind: "http",
      upstream: "https://widgets.example.com",
      methods: "GET",
      paths: "/**",
      credentialValue: NEW_SECRET,
    };
    for (const [path, message] of [
      [base, "choose a platform credential"],
      [`${base}/r-1/update`, "can no longer be stored on a route"],
    ] as const) {
      const res = await app.request(path, post(path, fields));
      expect(res.status).toBe(302);
      const loc = new URL(
        res.headers.get("location") ?? "",
        "http://localhost",
      );
      expect(loc.searchParams.get("routeError")).toContain(message);
      expect(loc.href).not.toContain(NEW_SECRET);
    }
    expect(calls).toEqual([]);
  });

  it("creates a platform route and drops any submitted secret", async () => {
    const { app, calls } = manageSetup();
    const res = await app.request(
      base,
      post(base, {
        name: "voice",
        kind: "http",
        upstream: "https://api.groq.com",
        methods: "POST",
        paths: "/**",
        platformCredential: "groq",
        credentialValue: NEW_SECRET,
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).not.toContain(NEW_SECRET);
    const input = calls[0]?.args[0] as Record<string, unknown>;
    expect(input.credentialSource).toBe("platform:groq");
    expect(input).not.toHaveProperty("credentialValue");
  });

  it("shows a 422 inline and keeps the secret out of the redirect", async () => {
    const { app } = manageSetup();
    const res = await app.request(
      base,
      post(base, {
        name: "bad",
        kind: "http",
        upstream: "",
        methods: "GET",
        paths: "/**",
        platformCredential: "groq",
        credentialValue: NEW_SECRET,
      }),
    );
    const loc = res.headers.get("location") ?? "";
    expect(res.status).toBe(302);
    expect(decodeURIComponent(loc)).toContain("upstream is required");
    expect(loc).not.toContain(NEW_SECRET);
    const html = await (await envPage(app, loc.slice(loc.indexOf("?")))).text();
    const card = html.slice(html.indexOf('id="credential-routes-card"'));
    expect(card).toContain('id="credential-routes-error"');
    expect(card).toContain("upstream is required");
  });

  it("redirects route errors back to the connections tab", async () => {
    const { app } = manageSetup();
    const res = await app.request(
      base,
      post(base, {
        name: "bad",
        kind: "http",
        upstream: "",
        methods: "GET",
        paths: "/**",
        platformCredential: "groq",
        credentialValue: NEW_SECRET,
      }),
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location") ?? "", "http://localhost");
    expect(loc.pathname).toBe(`/admin/agents/${AGENT_ID}/connections`);
    expect(loc.searchParams.get("routeError")).toContain(
      "upstream is required",
    );
  });

  it("shows a 409 for a duplicate route name inline and keeps the secret out of the redirect", async () => {
    const { app, calls } = manageSetup();
    const res = await app.request(
      base,
      post(base, {
        name: "widgets",
        kind: "http",
        upstream: "https://widgets.example.com",
        methods: "GET",
        paths: "/**",
        platformCredential: "groq",
        credentialValue: NEW_SECRET,
      }),
    );
    const loc = res.headers.get("location") ?? "";
    expect(res.status).toBe(302);
    expect(loc).toContain("routeError=");
    expect(decodeURIComponent(loc)).toContain("route widgets already exists");
    expect(loc).not.toContain(NEW_SECRET);
    expect(calls.map((c) => c.op)).toEqual(["create"]);
    const html = await (await envPage(app, loc.slice(loc.indexOf("?")))).text();
    const card = html.slice(html.indexOf('id="credential-routes-card"'));
    expect(card).toContain('id="credential-routes-error"');
    expect(card).toContain("route widgets already exists");
    expect(html).not.toContain(NEW_SECRET);
  });

  it("edits without a value to keep the stored secret", async () => {
    const { app, calls } = manageSetup();
    const res = await app.request(
      `${base}/r-1/update`,
      post(base, {
        name: "widgets",
        kind: "http",
        upstream: "https://widgets2.example.com",
        methods: "GET,POST",
        paths: "/v1/**",
        credentialValue: "",
      }),
    );
    expect(res.status).toBe(302);
    const sent = calls[0]?.args[1] as Record<string, unknown>;
    expect(sent.upstream).toBe("https://widgets2.example.com");
    expect("credentialValue" in sent).toBe(false);
  });

  it("deletes a custom route", async () => {
    const { app, calls } = manageSetup();
    const res = await app.request(`${base}/r-1/delete`, post(base, {}));
    expect(res.status).toBe(302);
    expect(calls).toEqual([{ op: "delete", args: ["r-1"] }]);
  });

  it("answers 404 inline for a platform-managed route without calling the service", async () => {
    const { app, calls } = manageSetup();
    for (const op of ["update", "delete"]) {
      const res = await app.request(
        `${base}/platform:task-store/${op}`,
        post(base, { name: "task-store" }),
      );
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain(
        "not found",
      );
    }
    expect(calls).toEqual([]);
  });

  it("answers 403 to a member with no scope on this agent, calling no service write", async () => {
    const { app, calls } = manageSetup({
      scope: {
        kind: "scoped",
        accountId: "acct-other",
        agentIds: [],
        role: "member",
      },
    });
    const fields = {
      name: "gadgets",
      kind: "http",
      upstream: "https://gadgets.example.com",
      methods: "GET",
      paths: "/**",
      credentialValue: NEW_SECRET,
    };
    for (const path of [base, `${base}/r-1/update`, `${base}/r-1/delete`]) {
      const res = await app.request(path, post(path, fields, memberCookie));
      expect(res.status).toBe(403);
    }
    expect(calls).toEqual([]);
  });
});
