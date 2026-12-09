/**
 * admin/src/admin-ui-github-identity-pages.unit.test.ts
 * Unit tests for the GHE-2.5 GitHub identity row and install blocks, and for their placement in renderAgentDetailPage.
 */

import { describe, expect, test } from "bun:test";
import {
  renderGithubInstallCard,
  renderGithubOrgsFragment,
  renderGithubUninstallConfirm,
  renderGithubUsernameRow,
} from "./admin-ui-github-identity-pages.ts";
import {
  AGENT_SECTIONS,
  type AgentDetail,
  renderAgentDetailPage as renderAgentDetailSection,
} from "./admin-ui-pages.ts";

/**
 * Renders every agent detail section (SGL-1.2) concatenated, so card-level
 * assertions don't depend on which section a card lives in. Pass
 * `opts.section` to render a single section instead.
 */
function renderAgentDetailPage(
  ...args: Parameters<typeof renderAgentDetailSection>
): string {
  const opts = args[9];
  if (opts?.section) return renderAgentDetailSection(...args);
  return AGENT_SECTIONS.map((section) => {
    const a = [...args] as typeof args;
    a[9] = { ...opts, section };
    return renderAgentDetailSection(...a);
  }).join("\n");
}

const AGENT: AgentDetail = {
  id: "agent-123",
  name: "Test Agent",
  slackId: "U12345",
  selfHosted: false,
  createdAt: new Date("2024-01-01T00:00:00Z"),
  updatedAt: new Date("2024-01-02T00:00:00Z"),
  repos: [],
  authorAllowlist: [],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  specialty: "coding",
  missingRequiredEnv: [],
  autoPostReviews: true,
  allowSelfReview: false,
  minConfidence: 75,
  maxFindings: 5,
  cleanupMergedWorktrees: true,
  cleanupAfterDays: 14,
};

function page(
  isAdmin: boolean,
  configured: boolean | undefined,
  githubUsername?: string | null,
): string {
  return renderAgentDetailPage(
    { ...AGENT, githubUsername },
    {},
    [],
    [],
    [],
    [],
    [],
    "u@x.com",
    isAdmin,
    {
      timezone: "UTC",
      ...(configured === undefined
        ? {}
        : { githubEnterpriseConfigured: configured }),
    },
  );
}

describe("agent detail — identity card (GHE-2.5)", () => {
  test("card is retitled Owner & identities", () => {
    const html = page(true, false);
    expect(html).toContain('<div class="card-title">Owner &amp; identities');
    expect(html).not.toContain("Owner &amp; Anthropic identity");
  });

  test("present but disabled with the reason when enterprise apps are not configured", () => {
    for (const cfg of [false, undefined]) {
      const html = page(true, cfg);
      expect(html).toContain("GitHub username");
      expect(html).toContain('data-reason="github-username-disabled"');
      expect(html).not.toContain("github-username-form");
      expect(html).not.toContain(
        'action="/admin/agents/agent-123/github-username"',
      );
    }
  });

  test("hidden for a non-admin even when configured", () => {
    const html = page(false, true, "octo");
    expect(html).not.toContain("GitHub username");
    expect(html).not.toContain("Preview access");
  });

  test("admin with configured apps sees save and clear", () => {
    const html = page(true, true, "octo");
    expect(html).toContain("GitHub username");
    expect(html).toContain('action="/admin/agents/agent-123/github-username"');
    expect(html).toContain('value="octo"');
    expect(html).toContain("Save");
    expect(html).toContain("Clear");
    expect(html).not.toContain("Preview access");
  });

  test("clear is omitted when no username is bound", () => {
    const html = page(true, true, null);
    expect(html).not.toContain('id="clear-github-username"');
  });

  test("username is escaped", () => {
    const row = renderGithubUsernameRow("a", '"><script>x</script>');
    expect(row).not.toContain("<script>x</script>");
  });
});

describe("Install on org block (GHC-1.2)", () => {
  const orgs = (over: Record<string, unknown> = {}) => ({
    configured: true,
    agentAppSlug: "agent-app",
    agentAppReason: null,
    orgs: [
      {
        id: 1,
        login: "acme",
        lookupAppInstalled: true,
        agentAppInstalled: false,
      },
      {
        id: 2,
        login: "<b>x</b>",
        lookupAppInstalled: false,
        agentAppInstalled: true,
      },
    ],
    ...over,
  });

  test("card lazy-loads the fragment and is gated like the sync card", () => {
    expect(renderGithubInstallCard("agent-123")).toContain(
      "/admin/agents/agent-123/github-orgs",
    );
    expect(page(true, true)).toContain("Install on org");
    expect(page(true, false)).toContain('data-reason="lookup-missing"');
    expect(page(false, true)).not.toContain("Install on org");
  });

  // Install defaults to Selected with nothing ticked and Install disabled, so
  // the admin must choose repos (or All) deliberately; nothing is pre-chosen.
  test("lists orgs with status; not installed gets an Install form that starts disabled", () => {
    const html = renderGithubOrgsFragment("agent-123", orgs());
    expect(html).toContain("acme");
    expect(html).toContain(
      'action="/admin/agents/agent-123/github-orgs/acme/install"',
    );
    expect(html).toContain("Installed");
    expect(html).toContain("Not installed");
    expect(html).not.toContain('name="agentId"');
  });

  test("empty cache: Selected checked, All not, panel shown with refresh prompt, Install disabled", () => {
    const html = renderGithubOrgsFragment("agent-123", orgs());
    expect(html).toContain('value="selected" checked');
    expect(html).not.toContain('value="all" checked');
    expect(html).toContain('value="all"');
    expect(html).not.toContain('name="repositories"');
    expect(html).toContain('<div data-selected-panel style="display:block">');
    expect(html).toContain("0 of 50 selected");
    expect(html).toContain("Refresh the GitHub cache");
    expect(html).toMatch(/disabled>Install<\/button>/);
  });

  test("populated cache: Selected checked, no repo pre-ticked, Install disabled, escaped checklist", () => {
    const html = renderGithubOrgsFragment("agent-123", orgs(), {
      acme: ["api", "<i>web</i>"],
    });
    expect(html).toContain('value="selected" checked');
    expect(html).not.toContain('value="all" checked');
    expect(html).not.toMatch(
      /type="checkbox" name="repositories" value="[^"]*" checked/,
    );
    expect(html).toContain(
      '<input type="checkbox" name="repositories" value="api">',
    );
    expect(html).toContain("&lt;i&gt;web&lt;/i&gt;");
    expect(html).not.toContain("<i>web</i>");
    expect(html).toContain('<div data-selected-panel style="display:block">');
    expect(html).toContain("0 of 50 selected");
    expect(html).toMatch(/disabled>Install<\/button>/);
  });

  test("the 50 cap: none pre-ticked for 60 cached repos, JS enforces 1..50", () => {
    const repos = Array.from({ length: 60 }, (_, i) => `r${i}`);
    const html = renderGithubOrgsFragment("agent-123", orgs(), { acme: repos });
    expect(html.match(/name="repositories"[^>]* checked>/g)).toBeNull();
    expect(html.match(/name="repositories"/g)?.length).toBe(60);
    expect(html).toContain("0 of 50 selected");
    expect(html).toContain("n&gt;50");
    expect(html).toContain("b.disabled=bad");
  });

  test("INSTALL_FORM_JS in onchange still enforces 1..50 bounds and keeps All enabled", () => {
    const html = renderGithubOrgsFragment("agent-123", orgs(), {
      acme: ["api"],
    });
    const attr = /onchange="([^"]*)"/.exec(html)?.[1] ?? "";
    const js = attr
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&gt;/g, ">")
      .replace(/&lt;/g, "<")
      .replace(/&amp;/g, "&");
    // Execute the handler against a fake form: bounds drive the button state.
    const run = (selection: string, ticked: number, locked = false) => {
      const button = {
        disabled: true,
        hasAttribute: (a: string) => locked && a === "data-locked",
      };
      const count = { textContent: "", style: { color: "" } };
      const panel = { style: { display: "" } };
      const form = {
        querySelector: (q: string) =>
          q.includes("repositorySelection")
            ? { value: selection }
            : q.includes("submit")
              ? button
              : q === "[data-count]"
                ? count
                : panel,
        querySelectorAll: () => new Array(ticked),
      };
      new Function(js).call(form);
      return { disabled: button.disabled, text: count.textContent };
    };
    expect(run("selected", 0).disabled).toBe(true);
    expect(run("selected", 1).disabled).toBe(false);
    expect(run("selected", 50).disabled).toBe(false);
    expect(run("selected", 51).disabled).toBe(true);
    expect(run("selected", 1, true).disabled).toBe(true);
    expect(run("all", 0).disabled).toBe(false);
    expect(run("selected", 3).text).toBe("3 of 50 selected");
  });

  test("installed org shows Uninstall, not installed keeps Install", () => {
    const html = renderGithubOrgsFragment("agent-123", orgs());
    expect(html.match(/>Uninstall<\/button>/g)?.length).toBe(1);
    expect(html).toContain(
      "/admin/agents/agent-123/github-orgs/%3Cb%3Ex%3C%2Fb%3E/uninstall-confirm",
    );
    expect(html.match(/>Install<\/button>/g)?.length).toBe(1);
  });

  test("Uninstall is disabled when the agent App reason is set", () => {
    const html = renderGithubOrgsFragment(
      "agent-123",
      orgs({ agentAppReason: "nope" }),
    );
    expect(html).toMatch(/data-org="[^"]*" disabled>Uninstall</);
  });

  test("unconfigured installer renders no Uninstall", () => {
    expect(
      renderGithubOrgsFragment("a", { configured: false, orgs: orgs().orgs }),
    ).not.toContain("Uninstall");
  });

  test("uninstall confirm lists repos and open work, escaped", () => {
    const html = renderGithubUninstallConfirm("agent-123", {
      org: "acme",
      repos: ["acme/<r>"],
      openWork: [{ id: "T-1", repo: "acme/<r>", title: "Do it" }],
    });
    expect(html).toContain("acme/&lt;r&gt;");
    expect(html).toContain("T-1");
    expect(html).toContain(
      'action="/admin/agents/agent-123/github-orgs/acme/uninstall"',
    );
    expect(html).not.toContain("confirmRemovals");
  });

  test("uninstall confirm shows empty states when nothing would be removed or blocked", () => {
    const html = renderGithubUninstallConfirm("a", {
      org: "acme",
      repos: [],
      openWork: [],
    });
    expect(html).toContain("No agent repos would be removed.");
    expect(html).toContain("No open tasks or PRs would be blocked.");
  });

  test("uninstall confirm carries confirmRemovals for more than 10 repos", () => {
    const repos = Array.from({ length: 11 }, (_, i) => `acme/r${i}`);
    expect(
      renderGithubUninstallConfirm("a", { org: "acme", repos, openWork: [] }),
    ).toContain('name="confirmRemovals"');
  });

  test("installed org has no Install button; names are escaped", () => {
    const html = renderGithubOrgsFragment("agent-123", orgs());
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html.match(/>Install<\/button>/g)?.length).toBe(1);
  });

  test("agentAppReason is shown and disables Install", () => {
    const html = renderGithubOrgsFragment(
      "agent-123",
      orgs({ agentAppReason: "App <private>" }),
    );
    expect(html).toContain("App &lt;private&gt;");
    expect(html).toContain("disabled");
  });

  test("unconfigured and empty states", () => {
    expect(
      renderGithubOrgsFragment("a", { configured: false, orgs: [] }),
    ).toContain("not configured");
    expect(renderGithubOrgsFragment("a", orgs({ orgs: [] }))).toContain(
      "No installable organizations",
    );
  });
});

describe("GitHub identity surfaces by App state (GFU-2.2)", () => {
  const pageState = (appsState?: "both" | "lookup_only" | "lookup_missing") =>
    renderAgentDetailPage(
      { ...AGENT, githubUsername: "octo" },
      {},
      [],
      [],
      [],
      [],
      [],
      "u@x.com",
      true,
      {
        timezone: "UTC",
        githubApp: {
          appId: "1",
          slug: null,
          clientId: null,
          installationId: null,
        },
        ...(appsState ? { githubAppsState: appsState } : {}),
      },
    );

  test("both: sync button and the install org list", () => {
    const html = pageState("both");
    expect(html).toContain('id="github-sync-btn"');
    expect(html).toContain('id="github-install-result"');
    expect(html).not.toContain('data-reason="lookup-only"');
  });

  test("lookup-only: Sync and Install explain the installer need", () => {
    const html = pageState("lookup_only");
    expect(html).toContain('data-reason="lookup-only"');
    expect(html).not.toContain('id="github-sync-btn"');
    expect(html).not.toContain('id="github-install-result"');
    expect(html).toContain("Install on org");
  });

  test("lookup-missing: Sync, username and removal check are disabled with the reason; Apps list and forms still render", () => {
    const html = pageState("lookup_missing");
    expect(html).toContain('data-reason="lookup-missing"');
    expect(html).toContain('data-reason="github-username-disabled"');
    expect(html).toContain('data-reason="repo-removal-check-disabled"');
    expect(html).not.toContain('id="github-sync-btn"');
    expect(html).toContain("Install on org");
    expect(html).toContain('id="github-apps-add"');
    expect(html).toContain('id="github-repos-link"');
  });

  test("lookup-only: username and removal check enabled; Apps list and forms render", () => {
    const html = pageState("lookup_only");
    expect(html).toContain('id="github-username-form"');
    expect(html).not.toContain('data-reason="github-username-disabled"');
    expect(html).not.toContain('data-reason="repo-removal-check-disabled"');
    expect(html).toContain('id="github-apps-add"');
  });

  test("both: nothing is disabled", () => {
    const html = pageState("both");
    expect(html).not.toContain('data-reason="github-username-disabled"');
    expect(html).not.toContain('data-reason="repo-removal-check-disabled"');
    expect(html).toContain('id="github-apps-add"');
  });

  test("no state for an admin reads as lookup-missing and the card still renders; a non-admin gets no controls", () => {
    expect(pageState()).toContain('id="github-installation-card"');
    expect(pageState()).toContain('data-reason="lookup-missing"');
    expect(page(false, true)).not.toContain('id="github-apps-add"');
    expect(page(false, true)).not.toContain('id="github-installation-card"');
    expect(page(true, true)).toContain('id="github-installation-card"');
    expect(page(true, true)).not.toContain('data-reason="lookup-only"');
  });

  test("install card: lookup-only explains; both lazy-loads; id escaped", () => {
    const only = renderGithubInstallCard('a"><i>', "lookup_only");
    expect(only).toContain('data-reason="lookup-only"');
    expect(only).not.toContain("github-install-result");
    expect(only).not.toContain("<i>");
    expect(renderGithubInstallCard("a", "both")).toBe(
      renderGithubInstallCard("a"),
    );
  });

  test("orgs fragment: installer-unconfigured names the installer and its enterprise need", () => {
    const html = renderGithubOrgsFragment("a", { configured: false, orgs: [] });
    expect(html).toContain("The installer GitHub App is not configured.");
    expect(html).toContain("enterprise installer App");
    expect(html).not.toContain("lookup");
  });
});

describe("renderGithubUsernameRow disabled", () => {
  test("a disabled reason renders the row present but disabled with the reason", () => {
    const html = renderGithubUsernameRow(
      "agent-1",
      "octo",
      "Lookup App missing",
    );
    expect(html).toContain("GitHub username");
    expect(html).toContain('data-reason="github-username-disabled"');
    expect(html).toContain("Lookup App missing");
    expect(html).toContain("disabled");
    expect(html).not.toContain("clear-github-username");
  });

  test("no reason leaves the row enabled", () => {
    const html = renderGithubUsernameRow("agent-1", "octo");
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("github-username-disabled");
  });
});
