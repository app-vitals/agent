/**
 * admin/src/admin-ui-agent-tabs.smoke.test.ts
 * Smoke test: the six agent page tabs, which card each one holds for a viewer
 * who manages the agent and for one who only has access to it, the redirects
 * from old section paths, and where form posts land. In-memory doubles via
 * app.request().
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
  SESSION_SECRET,
} from "./admin-ui.fixtures.ts";
import { type AdminUIDeps, createAdminUIApp } from "./admin-ui.ts";

const BASE = `/admin/agents/${AGENT_ID}`;

const TABS = [
  ["", "Overview"],
  ["/automation", "Automation"],
  ["/connections", "Connections"],
  ["/environment", "Environment &amp; repos"],
  ["/tools", "Tools &amp; plugins"],
  ["/policy", "Policy"],
] as const;

/** A string that appears only when the card is on the page. */
const CARDS = {
  people: 'id="people"',
  tokens: '<div class="card-title">Task Store Tokens',
  slack: '<div class="card-title">Slack</div>',
  github: '<div class="card-title">GitHub</div>',
  mcp: 'id="mcp-servers-card"',
  routes: 'id="credential-routes-card"',
  env: 'id="env-vars"',
  repos: 'id="agent-repos"',
  tools: '<div class="card-title">Tools</div>',
  plugins: '<div class="card-title">Plugins',
  marketplaces: '<div class="card-title">Marketplaces</div>',
  policy: '<div class="card-title">Agent Policy',
  reviewAllowlist: '<div class="card-title">Author allowlist (review)',
  patchAllowlist: '<div class="card-title">Author allowlist (patch)',
  crons: '<div class="card-title">Cron Jobs',
} as const;

type Card = keyof typeof CARDS;

const EXPECTED: Record<string, Card[]> = {
  "": ["people", "tokens"],
  "/automation": ["crons"],
  "/connections": ["slack", "github", "mcp", "routes"],
  "/environment": ["env", "repos"],
  "/tools": ["tools", "plugins", "marketplaces"],
  "/policy": ["policy", "reviewAllowlist", "patchAllowlist"],
};

let adminCookie: string;
let viewerCookie: string;
beforeAll(async () => {
  adminCookie = await makeSessionCookie();
  viewerCookie = await makeSessionCookie(
    SESSION_SECRET,
    "google-sub-viewer",
    "viewer@example.com",
    false,
  );
});

function makeDeps(overrides: Partial<AdminUIDeps> = {}): AdminUIDeps {
  const base = makeMockDeps();
  return makeMockDeps({
    agentMcpServerService: { list: async () => [] } as never,
    agentCredentialRouteService: { list: async () => [] } as never,
    agentMemberService: {
      ...base.agentMemberService,
      listByAgentId: async () => [
        {
          id: "m1",
          agentId: AGENT_ID,
          email: "teammate@example.com",
          memberId: "member-1",
          createdAt: new Date("2024-01-01"),
        },
      ],
    },
    ...overrides,
  });
}

function makeSelfHostedDeps(): AdminUIDeps {
  const base = makeMockDeps();
  return makeDeps({
    agentService: {
      ...base.agentService,
      getDetail: async (id: string) => {
        const detail = await base.agentService.getDetail(id);
        return detail && { ...detail, selfHosted: true };
      },
    },
  });
}

/** Has access to the agent but may not configure it (another account's owner). */
function makeViewerDeps(): AdminUIDeps {
  const base = makeMockDeps();
  return makeDeps({
    callerScopeResolver: async () => ({
      kind: "scoped" as const,
      accountId: "acct-other",
      agentIds: [AGENT_ID],
      role: "owner" as const,
    }),
    agentService: {
      ...base.agentService,
      getDetail: async (id: string) => {
        const detail = await base.agentService.getDetail(id);
        return detail && { ...detail, accountId: "acct-a" };
      },
    },
  });
}

const get = (deps: AdminUIDeps, path: string, cookie = adminCookie) =>
  createAdminUIApp(deps).request(`${BASE}${path}`, {
    headers: { cookie: `admin_session=${cookie}` },
  });

const post = (
  deps: AdminUIDeps,
  path: string,
  fields: Record<string, string>,
) =>
  createAdminUIApp(deps).request(`${BASE}${path}`, {
    method: "POST",
    headers: {
      cookie: `admin_session=${adminCookie}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields).toString(),
  });

const present = (html: string): Card[] =>
  (Object.keys(CARDS) as Card[]).filter((c) => html.includes(CARDS[c]));

describe("agent page tabs", () => {
  it("lists the six tabs in order and no retired ones", async () => {
    const html = await (await get(makeDeps(), "")).text();
    const labels = [
      ...html.matchAll(
        /<a class="settings-nav-link" href="\/admin\/agents\/[^"]*"[^>]*>([^<]*)<\/a>/g,
      ),
    ].map((m) => m[1]);
    // The layout renders the nav more than once; each label counts once.
    expect([...new Set(labels)]).toEqual(TABS.map(([, label]) => label));
  });

  for (const [path] of TABS) {
    it(`${path || "Overview"} holds exactly its cards`, async () => {
      const res = await get(makeDeps(), path);
      expect(res.status).toBe(200);
      expect(present(await res.text()).sort()).toEqual(
        [...(EXPECTED[path] as Card[])].sort(),
      );
    });
  }

  it("the People card holds the owner, identities and members", async () => {
    const html = await (await get(makeDeps(), "")).text();
    const people = html.slice(html.indexOf('id="people"'));
    expect(people).toContain("Owner email");
    expect(people).toContain("GitHub username");
    expect(people).toContain("teammate@example.com");
    expect(people).toContain(`action="${BASE}/members"`);
  });

  it("task store tokens sit under Advanced for in-cluster agents", async () => {
    const html = await (await get(makeDeps(), "")).text();
    expect(html).toMatch(
      /<details id="advanced"[^>]*>\s*<summary[^>]*>Advanced<\/summary>\s*<div class="card" id="task-store-tokens">/,
    );
    expect(html).not.toContain('<details id="advanced" open');
  });

  it("task store tokens show directly for self-hosted agents", async () => {
    const html = await (await get(makeSelfHostedDeps(), "")).text();
    expect(html).toContain('id="task-store-tokens"');
    expect(html).not.toContain('id="advanced"');
  });

  it("a created token is shown on Overview with Advanced open", async () => {
    const res = await post(makeDeps(), "/tokens", { label: "ci" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("sw_raw123456");
    expect(html).toContain('<details id="advanced" open');
    expect(html).toContain(`href="${BASE}" aria-current="page"`);
  });

  it("revoking a token returns to Overview with Advanced open", async () => {
    const res = await post(makeDeps(), "/tokens/token-test-abc/revoke", {});
    expect(res.headers.get("location")).toBe(`${BASE}?tokens=open`);
    const html = await (await get(makeDeps(), "?tokens=open")).text();
    expect(html).toContain('<details id="advanced" open');
  });
});

describe("agent page tabs for a viewer who cannot manage the agent", () => {
  const viewerExpected: Record<string, Card[]> = {
    "": ["people", "tokens"],
    "/automation": ["crons"],
    "/connections": ["mcp", "routes"],
    "/environment": ["env", "repos"],
    "/tools": ["tools", "plugins", "marketplaces"],
    "/policy": ["policy", "reviewAllowlist", "patchAllowlist"],
  };

  for (const [path] of TABS) {
    it(`${path || "Overview"} shows no management control`, async () => {
      const res = await get(makeViewerDeps(), path, viewerCookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(present(html).sort()).toEqual(
        [...(viewerExpected[path] as Card[])].sort(),
      );
      // The only POST form left is the layout's own log out.
      const actions = [
        ...html.matchAll(/<form\b[^>]*method="POST"[^>]*>/g),
      ].filter((m) => m[0].includes("/admin/agents/"));
      expect(actions).toEqual([]);
      expect(html).not.toContain("Danger Zone");
    });
  }

  it("the People card hides members and identity rows", async () => {
    const html = await (await get(makeViewerDeps(), "", viewerCookie)).text();
    expect(html).toContain("Owner email");
    expect(html).not.toContain("teammate@example.com");
    expect(html).not.toContain("GitHub username");
    expect(html).not.toContain("Anthropic identity name");
  });
});

describe("old agent section paths", () => {
  for (const [old, now] of [
    ["access", "connections"],
    ["integrations", "tools"],
    ["extensions", "tools"],
    ["configuration", "environment"],
  ] as const) {
    it(`/${old} redirects to /${now} with the query kept`, async () => {
      const res = await get(makeDeps(), `/${old}?success=ok&error=a%26b`);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        `${BASE}/${now}?success=ok&error=a%26b`,
      );
      const bare = await get(makeDeps(), `/${old}`);
      expect(bare.headers.get("location")).toBe(`${BASE}/${now}`);
    });

    it(`/${old} requires a session`, async () => {
      const res = await createAdminUIApp(makeDeps()).request(`${BASE}/${old}`);
      expect(res.status).toBe(401);
      expect(res.headers.get("location")).toBeNull();
    });
  }
});

describe("agent form posts land on the card's tab", () => {
  for (const [path, fields, expected] of [
    ["/members", { email: "new@example.com" }, BASE],
    ["/members/delete", { memberId: "m1" }, BASE],
    ["/review-author-allowlist/add", { login: "octocat" }, `${BASE}/policy`],
    ["/patch-author-allowlist/add", { login: "octocat" }, `${BASE}/policy`],
    ["/settings", { restrictSlackToMembers: "false" }, `${BASE}/connections`],
    ["/settings", { minConfidence: "50" }, `${BASE}/policy`],
    ["/tools", { pattern: "Bash(git:*)" }, `${BASE}/tools`],
  ] as const) {
    it(`POST ${path} ${Object.keys(fields)[0]} -> ${expected}`, async () => {
      const res = await post(makeDeps(), path, fields);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(expected);
    });
  }
});

describe("env editor notice", () => {
  it("names what the agent cannot read", async () => {
    const html = await (await get(makeDeps(), "/environment")).text();
    const start = html.indexOf('id="env-visibility-notice"');
    const notice = html.slice(start, html.indexOf("</div>", start));
    expect(notice).toContain("cannot read values set under these names");
    for (const name of [
      "SLACK_BOT_TOKEN",
      "SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN",
      "SHIPWRIGHT_AGENT_API_KEY",
      "CODEX_API_KEY",
    ]) {
      expect(notice).toContain(name);
    }
    expect(notice).not.toContain("ANTHROPIC_API_KEY");
  });
});
