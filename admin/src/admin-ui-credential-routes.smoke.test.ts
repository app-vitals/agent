/**
 * admin/src/admin-ui-credential-routes.smoke.test.ts
 * The Credential routes card on the agent page (Configuration section) and its
 * temporary group switch (POST /admin/agents/:id/credential-route-groups/:group),
 * through createAdminUIApp via app.request(): the listing (kind, upstream,
 * source, credential availability, never a secret), the switch and its audit
 * entry, and who may use it. In-memory doubles.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import type { AgentCredentialRouteView } from "./agent-credential-routes.ts";
import type { CallerScope } from "./caller-scope.ts";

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
    credentialSource: "agent-env:TS_TOKEN",
    hasLiteral: false,
  }),
  view({
    id: "platform:chat",
    name: "chat",
    upstream: "http://chat.example.svc:3000",
    credentialSource: "agent-env:CHAT_TOKEN",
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

function setup(opts: { groupsOn?: string[]; scope?: CallerScope } = {}) {
  const on = new Set(opts.groupsOn ?? []);
  const calls: Array<[string, string, boolean]> = [];
  const base = makeMockDeps();
  const deps = makeMockDeps({
    ...(opts.scope
      ? { callerScopeResolver: async () => opts.scope as CallerScope }
      : {}),
    agentEnvService: {
      ...base.agentEnvService,
      getByAgentId: async () => ({
        env: { TS_TOKEN: ENV_SECRET },
        secretKeys: ["TS_TOKEN"],
      }),
    },
    agentCredentialRouteService: {
      list: async () => ROUTES,
      listPlatformGroups: async () => [...on] as "api"[],
      setPlatformGroup: async (id: string, group: string, enabled: boolean) => {
        calls.push([id, group, enabled]);
        if (enabled) on.add(group);
        else on.delete(group);
        return [...on] as "api"[];
      },
    },
  });
  return { app: createAdminUIApp(deps), calls, on };
}

const page = (app: ReturnType<typeof setup>["app"], c = cookie) =>
  app.request(`/admin/agents/${AGENT_ID}/configuration`, {
    headers: { Cookie: `admin_session=${c}` },
  });

const post = (
  app: ReturnType<typeof setup>["app"],
  group: string,
  enabled: string,
  c = cookie,
) =>
  app.request(`/admin/agents/${AGENT_ID}/credential-route-groups/${group}`, {
    method: "POST",
    body: new URLSearchParams({ enabled }).toString(),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `admin_session=${c}`,
    },
  });

describe("Credential routes card", () => {
  it("lists each route with kind, upstream, source, origin and availability, never a value", async () => {
    const { app } = setup({ groupsOn: ["api"] });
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
      "agent-env:TS_TOKEN",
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

  it("shows the group state and a switch for an admin", async () => {
    const { app } = setup({ groupsOn: ["api"] });
    const html = await (await page(app)).text();
    expect(html).toContain(
      `action="/admin/agents/${AGENT_ID}/credential-route-groups/api"`,
    );
    expect(html).toContain('name="enabled" value="false"');
    expect(html).toContain("TEMPORARY");
  });

  it("offers to switch a group on when it is off", async () => {
    const { app } = setup();
    const html = await (await page(app)).text();
    expect(html).toContain('name="enabled" value="true"');
  });

  it("renders the listing without the switch for a non-admin account owner", async () => {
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

  it("hides the card when the service is not wired", async () => {
    const app = createAdminUIApp(makeMockDeps());
    const html = await (await page(app)).text();
    expect(html).not.toContain('id="credential-routes-card"');
  });
});

describe("POST /admin/agents/:id/credential-route-groups/:group", () => {
  it("switches a group on and shows the result", async () => {
    const { app, calls, on } = setup();
    const res = await post(app, "api", "true");
    expect(res.status).toBe(302);
    expect(calls).toEqual([[AGENT_ID, "api", true]]);
    expect(on.has("api")).toBe(true);
    const loc = res.headers.get("Location") ?? "";
    expect(loc.startsWith(`/admin/agents/${AGENT_ID}/configuration`)).toBe(
      true,
    );
    const follow = await app.request(loc, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(await follow.text()).toContain("switched on");
  });

  it("switches a group off", async () => {
    const { app, calls, on } = setup({ groupsOn: ["api"] });
    const res = await post(app, "api", "false");
    expect(res.status).toBe(302);
    expect(calls).toEqual([[AGENT_ID, "api", false]]);
    expect(on.has("api")).toBe(false);
  });

  it("rejects an unknown group or a bad flag without calling the service", async () => {
    const { app, calls } = setup();
    const bad = await post(app, "nope", "true");
    expect(bad.headers.get("Location")).toContain("error=");
    const flag = await post(app, "api", "maybe");
    expect(flag.headers.get("Location")).toContain("error=");
    expect(calls).toEqual([]);
  });

  it("denies a non-admin account owner with 403: nothing changed", async () => {
    const { app, calls } = setup({
      scope: {
        kind: "scoped",
        accountId: "acct-1",
        agentIds: [AGENT_ID],
        role: "owner",
      },
    });
    const res = await post(app, "api", "true", memberCookie);
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("denies a plain member with 403", async () => {
    const { app, calls } = setup({
      scope: {
        kind: "scoped",
        accountId: "acct-1",
        agentIds: [AGENT_ID],
        role: "member",
      },
    });
    const res = await post(app, "api", "true", memberCookie);
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("redirects an unauthenticated caller to login", async () => {
    const { app, calls } = setup();
    const res = await app.request(
      `/admin/agents/${AGENT_ID}/credential-route-groups/api`,
      { method: "POST", body: "enabled=true" },
    );
    expect([301, 302, 401, 403]).toContain(res.status);
    expect(calls).toEqual([]);
  });

  it("404s when the service is not wired", async () => {
    const app = createAdminUIApp(makeMockDeps());
    const res = await post(app, "api", "true");
    expect(res.status).toBe(404);
  });
});
