/**
 * admin/src/admin-ui-github-apps-card.unit.test.ts
 * Unit tests for the per-app GitHub Apps block (multi-github-apps 1.9).
 */

import { describe, expect, test } from "bun:test";
import {
  type GithubAppCardApp,
  githubAppInstallUrl,
  installationsForApp,
  renderGithubAppsCard,
} from "./admin-ui-github-apps-card.ts";
import { renderGithubInstallCard } from "./admin-ui-github-identity-pages.ts";
import { LOOKUP_MISSING_REASON } from "./github-apps-state.ts";

const appA: GithubAppCardApp = {
  id: "row-a",
  appId: "111",
  slug: "app-a",
  priority: 0,
};
const appB: GithubAppCardApp = {
  id: "row-b",
  appId: "222",
  slug: "app-b",
  priority: 1,
};

describe("renderGithubAppsCard", () => {
  test("a single app renders exactly today's install block plus the add-org link", () => {
    const html = renderGithubAppsCard("agent-1", [appA], []);
    expect(html.startsWith(renderGithubInstallCard("agent-1", "both"))).toBe(
      true,
    );
    expect(html).toContain(
      'href="https://github.com/apps/app-a/installations/new"',
    );
    expect(html).not.toContain("github-app-section");
  });

  test("no apps renders today's block with no link", () => {
    const html = renderGithubAppsCard("agent-1", [], []);
    expect(html.startsWith(renderGithubInstallCard("agent-1", "both"))).toBe(
      true,
    );
    expect(html).not.toContain("github-app-add-org");
  });

  test("several apps render one section each with installs and shadowed badge", () => {
    const html = renderGithubAppsCard(
      "agent-1",
      [appA, appB],
      [
        { owner: "acme", state: "ok", appId: "111", slug: "app-a" },
        {
          owner: "acme",
          state: "shadowed",
          appId: "222",
          lastError: "owned by app-a",
        },
        { owner: "globex", state: "ok", appId: "222" },
      ],
    );
    expect(html.match(/class="github-app-section"/g)?.length).toBe(2);
    const b = html.slice(html.indexOf('data-app-id="222"'));
    expect(b).toContain('data-badge="shadowed"');
    expect(b).toContain("owned by app-a");
    expect(b).toContain('data-owner="globex"');
    const a = html.slice(
      html.indexOf('data-app-id="111"'),
      html.indexOf('data-app-id="222"'),
    );
    expect(a).not.toContain("shadowed");
    expect(a).not.toContain("globex");
    expect(html).toContain("app-b/installations/new");
  });

  test("controls name the app and render only with the installer app", () => {
    const full = renderGithubAppsCard("agent-1", [appA, appB], [], "both");
    expect(full).toContain("/github-orgs?appId=row-b");
    expect(full).toContain("/github-apps/row-a/update");
    expect(full).toContain("/github-apps/row-a/remove");
    const linkOnly = renderGithubAppsCard(
      "agent-1",
      [appA, appB],
      [],
      "lookup_only",
    );
    expect(linkOnly).not.toContain("/github-orgs");
    expect(linkOnly).not.toContain("/remove");
    expect(linkOnly).not.toContain("/update");
    expect(linkOnly).toContain("app-a/installations/new");
  });

  test("escapes dynamic values and drops unsafe slugs from the link", () => {
    const html = renderGithubAppsCard(
      'a"><i>',
      [
        { id: "r1", appId: "1", slug: '"><script>x</script>', priority: 0 },
        { id: "r2", appId: "2", slug: "ok", priority: 1 },
      ],
      [{ owner: "<b>o</b>", state: "<i>", appId: "2", lastError: "<u>e</u>" }],
    );
    expect(html).not.toContain("<script>x");
    expect(html).not.toContain("<b>o");
    expect(html).not.toContain("<u>e");
    expect(html).not.toContain('a"><i>');
    expect(html).not.toContain("/apps/%22");
  });
});

describe("renderGithubAppsCard across apps states", () => {
  for (const state of ["both", "lookup_only", "lookup_missing"] as const) {
    test(`${state}: lists Apps with installations, add forms and the add-org link`, () => {
      const html = renderGithubAppsCard(
        "agent-1",
        [appA, appB],
        [
          {
            owner: "acme",
            state: "active",
            appId: "111",
            lastError: "token expired",
          },
        ],
        state,
      );
      expect(html).toContain('id="github-apps-add"');
      expect(html).toContain("/github-apps/new");
      expect(html).toContain("/github-apps/add");
      expect(html).toContain("app-a/installations/new");
      expect(html).toContain("github-app-section");
      expect(html).toContain("acme");
      expect(html).toContain("token expired");
    });

    test(`${state}: a single App still renders the add forms`, () => {
      const html = renderGithubAppsCard("agent-1", [appA], [], state);
      expect(html).toContain('id="github-apps-add"');
      expect(html).toContain("app-a/installations/new");
    });
  }

  test("lookup_missing: the install block carries the reason and does not load orgs", () => {
    const html = renderGithubAppsCard("agent-1", [appA], [], "lookup_missing");
    expect(html).toContain('data-reason="lookup-missing"');
    expect(html).toContain(LOOKUP_MISSING_REASON);
    expect(html).not.toContain("/github-orgs");
  });
});

describe("installationsForApp", () => {
  test("legacy rows without appId go to the first app; slug matches otherwise", () => {
    const rows = [
      { owner: "legacy", state: "ok" },
      { owner: "s", state: "ok", slug: "APP-B" },
    ];
    expect(
      installationsForApp(appA, [appA, appB], rows).map((r) => r.owner),
    ).toEqual(["legacy"]);
    expect(
      installationsForApp(appB, [appA, appB], rows).map((r) => r.owner),
    ).toEqual(["s"]);
  });

  test("builds the install url from the slug", () => {
    expect(githubAppInstallUrl("my-app")).toBe(
      "https://github.com/apps/my-app/installations/new",
    );
  });
});

describe("add-App forms (multi-github-apps 1.10)", () => {
  test("every card variant offers create-new and add-existing, escaping the agent id", () => {
    for (const apps of [[], [appA], [appA, appB]]) {
      const html = renderGithubAppsCard("agent-1", apps, []);
      expect(html).toContain('action="/admin/agents/agent-1/github-apps/new"');
      expect(html).toContain('action="/admin/agents/agent-1/github-apps/add"');
    }
    expect(renderGithubAppsCard('a"b', [], [])).not.toContain(
      'a"b/github-apps',
    );
  });

  test("create-new is private unless the box is ticked", () => {
    const html = renderGithubAppsCard("agent-1", [], []);
    expect(html).toContain('name="public" value="true"');
    expect(html).not.toContain('name="public" value="true" checked');
  });
});
