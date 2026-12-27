/**
 * admin/src/admin-ui-github-apps-card.unit.test.ts
 * Unit tests for the per-app GitHub Apps block (multi-github-apps 1.9).
 */

import { describe, expect, test } from "bun:test";
import {
  type GithubAppCardApp,
  githubAppInstallUrl,
  installationsForApp,
  renderGithubAppGaps,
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

describe("renderGithubAppGaps", () => {
  test("no gaps renders nothing at all", () => {
    expect(renderGithubAppGaps([])).toBe("");
  });

  test("bad_key says to check the App ID and generate a new key", () => {
    const html = renderGithubAppGaps([{ kind: "bad_key" }]);
    expect(html).toContain('data-gap="bad_key"');
    expect(html).toContain("alert alert-warning");
    expect(html).toContain("Check the App ID");
    expect(html).toContain("generate a new private key");
  });

  test("missing_permission names the GitHub setting and level", () => {
    const html = renderGithubAppGaps([
      {
        kind: "missing_permission",
        permission: "pull_requests",
        required: "write",
      },
      { kind: "missing_permission", permission: "actions", required: "read" },
      { kind: "missing_permission", permission: "contents", required: "write" },
      { kind: "missing_permission", permission: "metadata", required: "read" },
    ]);
    expect(html.match(/data-gap="missing_permission"/g)?.length).toBe(4);
    expect(html).toContain("Permissions &amp; events");
    expect(html).toContain("Pull requests to Read and write");
    expect(html).toContain("Actions to Read-only");
    expect(html).toContain("Contents to Read and write");
    expect(html).toContain("Metadata to Read-only");
    expect(html).toContain("approve the change on each installation");
  });

  test("uncovered_repo names the repo and the owner's installation", () => {
    const gaps = [{ kind: "uncovered_repo", repo: "example-org/web" }] as const;
    const html = renderGithubAppGaps(gaps);
    expect(html).toContain('data-gap="uncovered_repo"');
    expect(html).toContain("add example-org/web under Repository access");
    expect(html).toContain("installation on example-org");
    expect(html).not.toContain("another App on this agent");
    expect(renderGithubAppGaps(gaps, { severalApps: true })).toContain(
      "another App on this agent",
    );
  });

  test("not_installed says to install or unsuspend", () => {
    const html = renderGithubAppGaps([{ kind: "not_installed" }]);
    expect(html).toContain('data-gap="not_installed"');
    expect(html).toContain("Install the App on GitHub, or unsuspend it");
    expect(html).toContain("installation ID");
  });

  test("could_not_check can appear alongside other gaps", () => {
    const html = renderGithubAppGaps([
      { kind: "not_installed" },
      { kind: "could_not_check" },
    ]);
    expect(html).toContain('data-gap="not_installed"');
    expect(html).toContain('data-gap="could_not_check"');
    expect(html).toContain("Could not check");
  });

  test("escapes repo and permission names", () => {
    const html = renderGithubAppGaps([
      { kind: "uncovered_repo", repo: "<b>o</b>/<i>r</i>" },
      {
        kind: "missing_permission",
        permission: "<u>p</u>",
        required: "write",
      },
    ]);
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
    expect(html).not.toContain("<u>");
    expect(html).toContain("&lt;u&gt;p&lt;/u&gt;");
  });
});

describe("GitHub App check placeholders", () => {
  const count = (html: string) =>
    html.match(/<div data-github-app-checks /g)?.length ?? 0;

  for (const state of ["both", "lookup_only", "lookup_missing"] as const) {
    test(`${state}: one placeholder per App, with the loader`, () => {
      const one = renderGithubAppsCard("agent-1", [appA], [], state);
      expect(count(one)).toBe(1);
      expect(one).toContain(
        'data-url="/admin/agents/agent-1/github-apps/row-a/checks"',
      );
      expect(one).toContain("querySelectorAll('[data-github-app-checks]')");

      const two = renderGithubAppsCard("agent-1", [appA, appB], [], state);
      expect(count(two)).toBe(2);
      expect(two).toContain("/github-apps/row-b/checks");
      expect(two).toContain("querySelectorAll('[data-github-app-checks]')");
    });
  }

  test("no Apps: no placeholder and no loader", () => {
    const html = renderGithubAppsCard("agent-1", [], []);
    expect(html).not.toContain("data-github-app-checks");
  });

  test("escapes the agent and row ids in the check URL", () => {
    const html = renderGithubAppsCard(
      'a"b',
      [{ ...appA, id: 'r"/<x>' }],
      [],
      "lookup_only",
    );
    expect(html).toContain("/github-apps/r%22%2F%3Cx%3E/checks");
    expect(html).not.toContain('a"b/github-apps');
  });
});

describe("GitHub App check loader", () => {
  interface FakeResponse {
    ok: boolean;
    redirected: boolean;
    text: () => Promise<string>;
  }

  /** Runs the card's inline loader against one fake placeholder. */
  async function load(respond: () => Promise<FakeResponse>) {
    const card = renderGithubAppsCard("agent-1", [appA], [], "lookup_only");
    const script = [...card.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1] ?? "")
      .find((body) => body.includes("data-github-app-checks"));
    const placeholder = {
      innerHTML: "",
      textContent: "",
      getAttribute: () => "/checks",
    };
    new Function("document", "fetch", script ?? "")(
      { querySelectorAll: () => [placeholder] },
      respond,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    return placeholder;
  }

  const response = (over: Partial<FakeResponse>) => async () => ({
    ok: true,
    redirected: false,
    text: async () => "<p>fragment</p>",
    ...over,
  });

  test("fills the placeholder with the fragment", async () => {
    const out = await load(response({}));
    expect(out.innerHTML).toBe("<p>fragment</p>");
    expect(out.textContent).toBe("");
  });

  const failures: [string, () => Promise<FakeResponse>][] = [
    ["a non-OK response", response({ ok: false })],
    ["a redirected response", response({ redirected: true })],
    [
      "a network error",
      async () => {
        throw new TypeError("offline");
      },
    ],
  ];
  for (const [name, respond] of failures) {
    test(`${name} reads as could not check`, async () => {
      const out = await load(respond);
      expect(out.innerHTML).toBe("");
      expect(out.textContent).toContain("Could not check this App");
    });
  }
});
