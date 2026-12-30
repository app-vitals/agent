/**
 * admin/src/admin-ui-agent-configured.smoke.test.ts
 * Smoke tests for the Configured card on the agent Overview via app.request():
 * the same content for platform admins, owners and agent members, per agent
 * state, with the link of each row. In-memory doubles.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  MOCK_CRON,
  makeFakeRuntimeCredentials,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import type { AgentMcpServerView } from "./agent-mcp-server-contract.ts";
import type { CallerScope } from "./caller-scope.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

const TYPE = resolveDefaultSpecialtyName();
const d = new Date("2024-01-01");
const base = `/admin/agents/${AGENT_ID}`;

type Viewer = "admin" | "owner" | "member";
const SCOPES: Record<Exclude<Viewer, "admin">, CallerScope> = {
  owner: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: [AGENT_ID],
    role: "owner",
  },
  member: {
    kind: "scoped",
    accountId: "acct-1",
    agentIds: [AGENT_ID],
    role: "member",
  },
};

const cookies = {} as Record<Viewer, string>;
beforeAll(async () => {
  cookies.admin = await makeSessionCookie();
  cookies.owner = await makeSessionCookie(
    undefined,
    "sub-o",
    "o@example.com",
    false,
  );
  cookies.member = await makeSessionCookie(
    undefined,
    "sub-m",
    "m@example.com",
    false,
  );
});

interface State {
  env?: Record<string, string>;
  missingRequiredEnv?: string[];
  detached?: boolean;
  drift?: boolean;
  mcp?: Partial<AgentMcpServerView>[];
  /** OAuth connect is wired (the Connections tab offers Connect). */
  oauth?: boolean;
  imageId?: string;
  services?: Record<string, unknown>;
  slack?: boolean;
  github?: boolean;
  allowlists?: boolean;
  /** Answer of the conditions read; 404 when unset. */
  conditions?: () => Response;
}

function build(state: State = {}, viewer: Viewer = "admin") {
  const b = makeMockDeps();
  const env: Record<string, string> = { ...(state.env ?? {}) };
  const deps = makeMockDeps({
    agentsApi: (async (path: string) => {
      if (!path.endsWith("/conditions")) return Response.json({ ok: true });
      return state.conditions?.() ?? new Response(null, { status: 404 });
    }) as never,
    // Slack and GitHub are connected when the runtime credential record holds
    // both Slack tokens and the PAT.
    agentRuntimeCredentialService: makeFakeRuntimeCredentials([
      ...(state.slack === false ? [] : ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]),
      ...(state.github === false ? [] : ["GH_TOKEN"]),
    ]),
    templateReconcile: {
      reconcile: async () => {},
      resolveSettings: async () =>
        state.drift ? { restrictSlackToMembers: true } : {},
    } as never,
    ...(viewer === "admin"
      ? {}
      : { callerScopeResolver: async () => SCOPES[viewer] }),
    ...(state.oauth
      ? {
          mcpOAuthConnectService: {
            redirectUri: () => "https://admin.example.test/cb",
          } as never,
        }
      : {}),
    agentService: {
      ...b.agentService,
      getDetail: async () => ({
        ...(await b.agentService.getDetail(AGENT_ID)),
        id: AGENT_ID,
        name: "Test Agent",
        slackId: null,
        selfHosted: false,
        specialty: TYPE,
        accountId: "acct-1",
        createdAt: d,
        updatedAt: d,
        repos: ["org/one", "org/two"],
        reviewAuthorAllowlist: state.allowlists ? ["dev-a"] : [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: state.missingRequiredEnv ?? [],
        templateDetached: state.detached ?? false,
        templateApplied: { restrictSlackToMembers: false },
        ...(state.imageId ? { imageId: state.imageId } : {}),
        ...(state.services ? { services: state.services } : {}),
      }),
    },
    agentEnvService: {
      ...b.agentEnvService,
      getByAgentId: async () => ({ env, secretKeys: [] }),
    },
    agentCronJobService: {
      ...b.agentCronJobService,
      listWithRunSummary: async () => [
        {
          ...MOCK_CRON,
          id: "c1",
          enabled: true,
          lastRun: null,
          runCountToday: 0,
        },
        {
          ...MOCK_CRON,
          id: "c2",
          enabled: false,
          lastRun: null,
          runCountToday: 0,
        },
      ],
    },
    agentMemberService: {
      ...b.agentMemberService,
      listByAgentId: async () => [
        {
          id: "m1",
          agentId: AGENT_ID,
          memberId: "x1",
          email: "a@example.com",
          createdAt: d,
        },
        {
          id: "m2",
          agentId: AGENT_ID,
          memberId: "x2",
          email: "b@example.com",
          createdAt: d,
        },
      ],
    },
    agentMcpServerService: {
      list: async () =>
        (state.mcp ?? []).map((m, i) => ({
          id: `s${i}`,
          agentId: AGENT_ID,
          name: `srv-${i}`,
          transport: "http",
          command: null,
          args: [],
          url: "https://mcp.example.com",
          toolAllowlist: [],
          enabled: true,
          credentialKeys: [],
          authorizedBy: null,
          identityLabel: null,
          createdAt: d,
          updatedAt: d,
          ...m,
        })),
    } as never,
  });
  return createAdminUIApp(deps);
}

async function overview(state: State = {}, viewer: Viewer = "admin") {
  const res = await build(state, viewer).request(base, {
    headers: { Cookie: `admin_session=${cookies[viewer]}` },
  });
  expect(res.status).toBe(200);
  return res.text();
}

/** The card's rows as {label -> {status, text, href}}. */
function rows(html: string) {
  const card = html.slice(html.indexOf('id="configured"'));
  const end = card.indexOf("</ul>");
  const out: Record<string, { status: string; text: string; href: string }> =
    {};
  const re =
    /data-status="(\w+)" data-row="([^"]+)"[^>]*>\s*<span>[^<]*<strong>[^<]*<\/strong>: ([^<]*)<\/span>\s*<a href="([^"]+)"/g;
  for (const m of card.slice(0, end).matchAll(re)) {
    out[m[2] as string] = {
      status: m[1] as string,
      text: (m[3] as string).replaceAll("&amp;", "&"),
      href: (m[4] as string).replaceAll("&amp;", "&"),
    };
  }
  return out;
}

const heading = (html: string) =>
  html.match(/id="configured"[^>]*>\s*<div class="card-title">([^<]*)</)?.[1];

describe("Configured card on the agent Overview", () => {
  it("fully set up agent: no row needs attention", async () => {
    const html = await overview({ allowlists: true });
    expect(heading(html)).toBe("Configured: nothing needs attention");
    const r = rows(html);
    expect(r.Template).toMatchObject({ status: "ok", href: base });
    expect(r.Slack).toMatchObject({
      status: "ok",
      href: `${base}/connections`,
    });
    expect(r.GitHub).toMatchObject({
      status: "ok",
      href: `${base}/connections`,
    });
    expect(r.Repos).toMatchObject({
      status: "ok",
      text: "2 repos",
      href: `${base}/environment`,
    });
    expect(r.Crons).toMatchObject({
      status: "ok",
      text: "1 of 2 active",
      href: `${base}/automation`,
    });
    expect(r.Members).toMatchObject({
      text: "2 members",
      href: `${base}#people`,
    });
    expect(r["Author allowlists"]).toMatchObject({
      text: "review set, patch not set",
      href: `${base}/policy`,
    });
    expect(r["Tools &amp; plugins"]?.href).toBe(`${base}/tools`);
    expect(r["MCP servers"]?.href).toBe(`${base}/connections`);
    expect(r["Image and services"]?.text).toBe(
      "Platform default image; no services",
    );
  });

  it("places the card above the stat strip and keeps the strip", async () => {
    const html = await overview();
    expect(html.indexOf('id="configured"')).toBeLessThan(
      html.indexOf('class="stat-strip"'),
    );
    expect(html).toContain("crons active");
  });

  it("Slack unconnected: attention, links to Connections", async () => {
    const html = await overview({ slack: false });
    expect(heading(html)).toBe("Configured: 1 area needs attention");
    expect(rows(html).Slack).toEqual({
      status: "attention",
      text: "Not connected",
      href: `${base}/connections`,
    });
  });

  it("missing required env var: attention, links to Environment", async () => {
    const html = await overview({ missingRequiredEnv: ["API_KEY"] });
    expect(heading(html)).toBe("Configured: 1 area needs attention");
    expect(rows(html)["Environment variables"]).toMatchObject({
      status: "attention",
      href: `${base}/environment`,
    });
    expect(rows(html)["Environment variables"]?.text).toContain("API_KEY");
  });

  it("MCP server needing authorization: attention, links to Connections", async () => {
    const html = await overview({ mcp: [{ authType: "oauth" }], oauth: true });
    expect(heading(html)).toBe("Configured: 1 area needs attention");
    expect(rows(html)["MCP servers"]).toMatchObject({
      status: "attention",
      href: `${base}/connections`,
    });
    expect(rows(html)["MCP servers"]?.text).toContain("1 server to authorize");
  });

  it("unconnected oauth server without OAuth set up: no attention (the tab offers no Connect)", async () => {
    const html = await overview({ mcp: [{ authType: "oauth" }] });
    expect(heading(html)).toBe("Configured: nothing needs attention");
    expect(rows(html)["MCP servers"]).toMatchObject({
      status: "ok",
      text: "1 MCP server",
    });
  });

  it("custom image and services: Image and services row reflects the agent", async () => {
    const html = await overview({
      imageId: "img-1",
      services: { db: { image: "postgres:16" }, cache: { image: "redis:7" } },
    });
    expect(rows(html)["Image and services"]).toMatchObject({
      status: "neutral",
      text: "Custom image; 2 services",
      href: `${base}/environment`,
    });
  });

  it("detached agent: Template row neutral", async () => {
    const html = await overview({ detached: true });
    expect(rows(html).Template).toMatchObject({
      status: "neutral",
      href: base,
    });
    expect(heading(html)).toBe("Configured: nothing needs attention");
  });

  it("template fields differ: attention, links to the Overview", async () => {
    const html = await overview({ drift: true });
    expect(rows(html).Template).toMatchObject({
      status: "attention",
      href: base,
    });
    expect(rows(html).Template?.text).toContain("Restrict Slack to members");
    expect(heading(html)).toBe("Configured: 1 area needs attention");
  });

  const STATES: Array<[string, State]> = [
    ["fully set up", { allowlists: true }],
    ["Slack unconnected", { slack: false }],
    ["missing required env", { missingRequiredEnv: ["K"] }],
    [
      "MCP server needing authorization",
      { mcp: [{ authType: "oauth" }], oauth: true },
    ],
    ["detached from template", { detached: true }],
    ["template fields differ", { drift: true }],
    ["several attention rows", { slack: false, missingRequiredEnv: ["K"] }],
  ];

  describe.each(["owner", "member"] as const)("a %s", (viewer) => {
    it.each(STATES)(
      "sees the same card as a platform admin: %s",
      async (_name, state) => {
        const asViewer = await overview(state, viewer);
        const asAdmin = await overview(state, "admin");
        expect(rows(asViewer)).toEqual(rows(asAdmin));
        expect(heading(asViewer)).toBe(heading(asAdmin));
        expect(Object.keys(rows(asViewer)).length).toBeGreaterThan(0);
      },
    );
  });

  it("counts attention rows in the heading", async () => {
    expect(
      heading(await overview({ slack: false, missingRequiredEnv: ["K"] })),
    ).toBe("Configured: 2 areas need attention");
  });
});

describe("Configured card with reported conditions", () => {
  const report =
    (conditions: unknown, reportedAt = new Date()) =>
    () =>
      Response.json({
        snapshot: { reportedAt: reportedAt.toISOString(), conditions },
      });

  it("a rejected login adds an attention row linking to its fix", async () => {
    const html = await overview({
      conditions: report([
        { type: "model-login-rejected", runtime: "claude" },
        { type: "github-login-missing" },
      ]),
    });
    expect(heading(html)).toBe("Configured: 2 areas need attention");
    expect(rows(html)["Claude login"]?.status).toBe("attention");
    expect(rows(html)["GitHub login"]).toMatchObject({
      status: "attention",
      href: `${base}/connections#github-connection`,
    });
  });

  it.each([
    ["never reported", undefined],
    ["a failed read", () => new Response(null, { status: 503 })],
    ["an unreadable body", () => new Response("nope")],
    ["no snapshot in the body", () => Response.json({})],
    ["no conditions", report([])],
    ["a malformed list", report([null, "x", {}])],
  ])("%s: the card is unchanged", async (_name, conditions) => {
    const html = await overview(conditions ? { conditions } : {});
    expect(rows(html)).toEqual(rows(await overview()));
    expect(heading(html)).toBe("Configured: nothing needs attention");
  });
});
