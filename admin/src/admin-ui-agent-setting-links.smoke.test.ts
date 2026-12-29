/**
 * admin/src/admin-ui-agent-setting-links.smoke.test.ts
 * Smoke tests for the role-aware cross-links on the agent page via
 * app.request(): every card that points at the page governing its setting is
 * rendered for a platform admin, an account owner and an agent member, and
 * every rendered link is followed as the viewer it was shown to. In-memory
 * doubles; no DB, no network.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeMockDeps,
  makeSessionCookie,
} from "./admin-ui.fixtures.ts";
import { createAdminUIApp } from "./admin-ui.ts";
import type { CallerScope } from "./caller-scope.ts";
import { resolveDefaultSpecialtyName } from "./specialty-types.ts";

const TYPE = resolveDefaultSpecialtyName();
const d = new Date("2024-01-01");
const base = `/admin/agents/${AGENT_ID}`;
const ACCOUNT = { id: "acct-1", name: "Account One" };

type Viewer = "admin" | "owner" | "member";
const EMAILS: Record<Viewer, string> = {
  admin: "admin@example.com",
  owner: "o@example.com",
  member: "m@example.com",
};
const ROLES: Record<Exclude<Viewer, "admin">, "owner" | "member"> = {
  owner: "owner",
  member: "member",
};

const cookies = {} as Record<Viewer, string>;
beforeAll(async () => {
  cookies.admin = await makeSessionCookie();
  cookies.owner = await makeSessionCookie(
    undefined,
    "sub-o",
    EMAILS.owner,
    false,
  );
  cookies.member = await makeSessionCookie(
    undefined,
    "sub-m",
    EMAILS.member,
    false,
  );
});

const json = (body: unknown) => Response.json(body);

function build(viewer: Viewer) {
  const b = makeMockDeps();
  const scope = (v: Exclude<Viewer, "admin">): CallerScope => ({
    kind: "scoped",
    accountId: ACCOUNT.id,
    agentIds: [AGENT_ID],
    role: ROLES[v],
  });
  const role = viewer === "admin" ? undefined : ROLES[viewer];
  const deps = makeMockDeps({
    agentsApi: (async (path: string) =>
      path.endsWith("/images")
        ? json({ images: [] })
        : json({ ok: true })) as never,
    ...(viewer === "admin"
      ? {}
      : { callerScopeResolver: async () => scope(viewer) }),
    accountServices: {
      accounts: {
        getByMemberEmail: async () => ACCOUNT,
        listWithCounts: async () => [{ ...ACCOUNT, agentCount: 1 }],
        getWithCounts: async () => ({ ...ACCOUNT, agentCount: 1 }),
      },
      members: {
        getByEmail: async (email: string) =>
          email === EMAILS.admin || !role
            ? null
            : { email, role, accountId: ACCOUNT.id },
      },
    } as never,
    accountImagesApi: (async (path: string) =>
      path.endsWith("/images")
        ? json({ images: [] })
        : json({ registries: [] })) as never,
    githubEnterpriseApi: (async () => json({})) as never,
    templateService: { list: async () => [] } as never,
    allowedServices: {
      allowlist: { list: async () => [] },
      adder: {},
      registries: { list: async () => [] },
    } as never,
    slackConfigToken: {
      tokens: { get: async () => null },
      rotateClient: {},
      encryptionConfigured: () => true,
    } as never,
    agentService: {
      ...b.agentService,
      getDetail: async () => ({
        ...(await b.agentService.getDetail(AGENT_ID)),
        id: AGENT_ID,
        name: "Test Agent",
        slackId: null,
        selfHosted: false,
        specialty: TYPE,
        accountId: ACCOUNT.id,
        repos: [],
        reviewAuthorAllowlist: [],
        patchAuthorAllowlist: [],
        restrictSlackToMembers: false,
        missingRequiredEnv: [],
        createdAt: d,
        updatedAt: d,
        templateDetached: false,
        templateApplied: {},
      }),
    },
    agentEnvService: {
      ...b.agentEnvService,
      getByAgentId: async () => ({
        env: { SLACK_APP_TOKEN: "x", GH_TOKEN: "t" },
        secretKeys: [],
      }),
    },
  });
  return createAdminUIApp(deps);
}

const get = (app: ReturnType<typeof build>, viewer: Viewer, path: string) =>
  app.request(path, {
    headers: { Cookie: `admin_session=${cookies[viewer]}` },
  });

const PAGES = [base, `${base}/environment`, `${base}/connections`];

/** Every `data-setting-link` paragraph on the agent pages: key -> hrefs. */
async function renderedLinks(
  app: ReturnType<typeof build>,
  viewer: Viewer,
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const page of PAGES) {
    const res = await get(app, viewer, page);
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const m of html.matchAll(
      /data-setting-link="(\w+)">([\s\S]*?)<\/p>/g,
    )) {
      const hrefs = [...(m[2] as string).matchAll(/href="([^"]+)"/g)].map((h) =>
        (h[1] as string).replaceAll("&amp;", "&"),
      );
      out[m[1] as string] = [...(out[m[1] as string] ?? []), ...hrefs];
    }
  }
  return out;
}

const KEYS = [
  "envTemplate",
  "githubEnterprise",
  "image",
  "services",
  "slack",
  "template",
];

describe("agent card cross-links", () => {
  it.each(["admin", "owner"] as const)(
    "a %s sees every link and each opens",
    async (viewer) => {
      const app = build(viewer);
      const links = await renderedLinks(app, viewer);
      expect(Object.keys(links).sort()).toEqual(KEYS);
      expect(links.image).toHaveLength(2);
      for (const hrefs of Object.values(links)) {
        for (const href of hrefs) {
          const res = await get(app, viewer, href.split("#")[0] as string);
          expect({ href, status: res.status }).toEqual({ href, status: 200 });
        }
      }
    },
  );

  it("the environment template link names the account, type and section", async () => {
    const links = await renderedLinks(build("owner"), "owner");
    const href = (links.envTemplate as string[])[0] as string;
    const url = new URL(href, "http://x");
    expect(url.pathname).toBe("/admin/settings/templates");
    expect(url.searchParams.get("accountId")).toBe(ACCOUNT.id);
    expect(url.searchParams.get("specialty")).toBe(TYPE);
    expect(url.hash).toBe("#template-section-environment");
    const res = await get(
      build("owner"),
      "owner",
      href.split("#")[0] as string,
    );
    const html = await res.text();
    expect(html).toContain('id="template-section-environment"');
    expect(html).toContain('id="template-env"');
    expect(html).toContain(`<option value="${TYPE}" selected`);
  });

  it("a member sees none of them", async () => {
    const links = await renderedLinks(build("member"), "member");
    expect(links).toEqual({});
  });
});
