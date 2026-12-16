/**
 * admin/src/admin-ui-credential-routes.smoke.test.ts
 * The Credential routes card on the agent page (Configuration section),
 * through createAdminUIApp via app.request(): the listing (kind, upstream,
 * source, credential availability, never a secret) as a status view with no
 * switch. In-memory doubles.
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

function setup(opts: { scope?: CallerScope } = {}) {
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
    },
  });
  return { app: createAdminUIApp(deps) };
}

const page = (app: ReturnType<typeof setup>["app"], c = cookie) =>
  app.request(`/admin/agents/${AGENT_ID}/configuration`, {
    headers: { Cookie: `admin_session=${c}` },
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
