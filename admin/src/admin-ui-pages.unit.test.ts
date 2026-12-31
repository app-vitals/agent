/**
 * agent/src/admin-ui-pages.unit.test.ts
 * Pure unit tests for all render functions in admin-ui-pages.ts.
 *
 * Strategy: call render functions directly, assert on returned HTML strings.
 * No I/O, no Hono, no HTTP — pure string → string.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { renderZeroQuotaNotice } from "./admin-ui-account-pages.ts";
import { getHelpEntry, INLINE_HELP } from "./admin-ui-help-catalogue.ts";
import {
  AGENT_SECTIONS,
  type AgentDetail,
  type AgentListItem,
  type AgentSection,
  agentSectionPath,
  type CronJobItem,
  chatRetryBodies,
  deriveAgentSetupSteps,
  ERROR_KIND_LABELS,
  type MemberItem,
  type PluginItem,
  renderAddAnotherOrgAction,
  renderAgentDetailPage as renderAgentDetailSection,
  renderAgentsPage,
  renderChatMessageBubble,
  renderChatPage,
  renderChatThreadPage,
  renderGithubAppInstalledPage,
  renderGithubAppInstallPage,
  renderGithubAppManifestRedirectPage,
  renderLoginPage,
  renderNewLocalAgentPage,
  renderProvisionCompletePage,
  renderProvisionXappTokenPage,
  renderTemplateSyncPage,
  settingsRedirectSection,
  type TokenItem,
  type ToolItem,
} from "./admin-ui-pages.ts";
import { baseStyles, renderAdminToolbar } from "./admin-ui-styles.ts";
import type { SlackAppDetailsView } from "./agent-slack-app.ts";
import type { TemplateReconcilePreview } from "./agent-template-reconcile.ts";
import type { ChatMessage, ChatThread } from "./http-chat-client.ts";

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

// ─── Shared fixtures ──────────────────────────────────────────────────────────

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

const AGENT_LIST_ITEM: AgentListItem = {
  id: "agent-123",
  name: "Test Agent",
  slackId: "U12345",
  createdAt: new Date("2024-01-01T00:00:00Z"),
};

const ENV_VARS: Record<string, string> = {
  API_KEY: "secret-value",
  DB_HOST: "localhost",
};

const SYSTEM_CRON: CronJobItem = {
  id: "cron-sys-1",
  schedule: "0 * * * *",
  prompt: "System health check",
  channel: "C123",
  user: null,
  enabled: true,
  name: "health-check",
  system: true,
  parentCronId: null,
  preCheck: "shipwright:check-dev-task.ts",
  createdAt: new Date("2024-02-01T00:00:00Z"),
};

const CUSTOM_CRON: CronJobItem = {
  id: "cron-custom-1",
  schedule: "30 8 * * *",
  prompt: "Daily standup prompt",
  channel: null,
  user: "U99",
  enabled: false,
  name: null,
  system: false,
  parentCronId: null,
  createdAt: new Date("2024-02-15T00:00:00Z"),
};

const TOOL_ENABLED: ToolItem = {
  id: "tool-1",
  pattern: "Bash(git:*)",
  enabled: true,
  createdAt: new Date("2024-03-05T00:00:00Z"),
};

const TOOL_DISABLED: ToolItem = {
  id: "tool-2",
  pattern: "Read(**)",
  enabled: false,
  createdAt: new Date("2024-03-06T00:00:00Z"),
};

const TOKEN_ACTIVE: TokenItem = {
  id: "tok-1",
  label: "CI token",
  createdAt: new Date("2024-03-01T00:00:00Z"),
  revokedAt: null,
};

const TOKEN_REVOKED: TokenItem = {
  id: "tok-2",
  label: "old token",
  createdAt: new Date("2024-01-15T00:00:00Z"),
  revokedAt: new Date("2024-02-01T00:00:00Z"),
};

const PLUGIN_ENABLED: PluginItem = {
  id: "plug-1",
  name: "shipwright",
  version: "1.2.3",
  enabled: true,
  createdAt: new Date("2024-04-01T00:00:00Z"),
};

const PLUGIN_DISABLED: PluginItem = {
  id: "plug-2",
  name: "entropy-patrol",
  version: null,
  enabled: false,
  createdAt: new Date("2024-04-02T00:00:00Z"),
};

const USER_NAME = "alice";

// ─── renderLoginPage ──────────────────────────────────────────────────────────

describe("renderLoginPage", () => {
  test("returns a valid HTML document", () => {
    const html = renderLoginPage();
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<html");
    expect(html).toContain("</html>");
  });

  test("includes the page title", () => {
    const html = renderLoginPage();
    expect(html).toContain("Admin Login");
  });

  test("includes Sign in with Google link pointing at /admin/auth/google", () => {
    const html = renderLoginPage();
    expect(html).toContain("Sign in with Google");
    expect(html).toContain('href="/admin/auth/google"');
  });

  test("no error div when no error provided", () => {
    const html = renderLoginPage();
    expect(html).not.toContain('class="alert alert-error"');
  });

  test("no error div when called with empty opts", () => {
    const html = renderLoginPage({});
    expect(html).not.toContain('class="alert alert-error"');
  });

  test("renders error div when error string provided", () => {
    const html = renderLoginPage({ error: "Invalid password" });
    expect(html).toContain('class="alert alert-error"');
    expect(html).toContain("Invalid password");
  });

  test("XSS: error string is escaped", () => {
    const html = renderLoginPage({ error: '<script>alert("xss")</script>' });
    // The page shell carries its own theme script, so assert on the payload.
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain('alert("xss")');
    expect(html).toContain("&lt;script&gt;");
  });

  test("does not show Sign in with Okta when oktaEnabled is not provided", () => {
    const html = renderLoginPage();
    expect(html).not.toContain("Sign in with Okta");
    expect(html).not.toContain('href="/admin/auth/okta"');
  });

  test("does not show Sign in with Okta when oktaEnabled is false", () => {
    const html = renderLoginPage({ oktaEnabled: false });
    expect(html).not.toContain("Sign in with Okta");
    expect(html).not.toContain('href="/admin/auth/okta"');
  });

  test("shows Sign in with Okta when oktaEnabled is true", () => {
    const html = renderLoginPage({ oktaEnabled: true });
    expect(html).toContain("Sign in with Okta");
    expect(html).toContain('href="/admin/auth/okta"');
  });

  test("includes returnTo query param in Okta href when provided", () => {
    const html = renderLoginPage({
      oktaEnabled: true,
      returnTo: "/admin/agents",
    });
    expect(html).toContain(
      'href="/admin/auth/okta?returnTo=%2Fadmin%2Fagents"',
    );
  });

  test("google off + okta on shows only the Okta button", () => {
    const html = renderLoginPage({ googleEnabled: false, oktaEnabled: true });
    expect(html).toContain("Sign in with Okta");
    expect(html).not.toContain("Sign in with Google");
    expect(html).not.toContain("No sign-in provider is configured");
  });

  test("both providers on shows both buttons", () => {
    const html = renderLoginPage({ googleEnabled: true, oktaEnabled: true });
    expect(html).toContain("Sign in with Google");
    expect(html).toContain("Sign in with Okta");
    expect(html).not.toContain("No sign-in provider is configured");
  });

  test("neither provider on shows the misconfiguration notice and no buttons", () => {
    const html = renderLoginPage({ googleEnabled: false, oktaEnabled: false });
    expect(html).toContain("No sign-in provider is configured");
    expect(html).toContain("alert-error");
    expect(html).not.toContain("Sign in with Google");
    expect(html).not.toContain("Sign in with Okta");
  });

  test("returnTo is preserved on each rendered button", () => {
    const returnTo = "/admin/agents";
    const both = renderLoginPage({
      googleEnabled: true,
      oktaEnabled: true,
      returnTo,
    });
    expect(both).toContain(
      'href="/admin/auth/google?returnTo=%2Fadmin%2Fagents"',
    );
    expect(both).toContain(
      'href="/admin/auth/okta?returnTo=%2Fadmin%2Fagents"',
    );
    const googleOnly = renderLoginPage({ googleEnabled: true, returnTo });
    expect(googleOnly).toContain(
      'href="/admin/auth/google?returnTo=%2Fadmin%2Fagents"',
    );
    const oktaOnly = renderLoginPage({
      googleEnabled: false,
      oktaEnabled: true,
      returnTo,
    });
    expect(oktaOnly).toContain(
      'href="/admin/auth/okta?returnTo=%2Fadmin%2Fagents"',
    );
  });
});

// ─── renderAgentsPage ─────────────────────────────────────────────────────────

describe("renderAgentsPage", () => {
  test("returns a valid HTML document", () => {
    const html = renderAgentsPage([], USER_NAME, true, "UTC");
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<html");
    expect(html).toContain("</html>");
  });

  test("empty agents array shows 'No agents yet' empty state", () => {
    const html = renderAgentsPage([], USER_NAME, true, "UTC");
    expect(html).toContain("No agents yet");
  });

  test("empty state links to /admin/agents/new (not the Slack wizard)", () => {
    const html = renderAgentsPage([], USER_NAME, true, "UTC");
    expect(html).toContain('href="/admin/agents/new"');
    expect(html).toContain("Create one");
  });

  test("admin: primary CTA is '+ New agent' → /admin/agents/new", () => {
    const html = renderAgentsPage([AGENT_LIST_ITEM], USER_NAME, true, "UTC");
    expect(html).toContain("+ New agent");
    expect(html).toContain('href="/admin/agents/new"');
  });

  test("admin: only one CTA (no secondary Slack button)", () => {
    const html = renderAgentsPage([AGENT_LIST_ITEM], USER_NAME, true, "UTC");
    // Should NOT have the secondary Slack app button in the page header
    expect(html).not.toContain("Connect Slack app");
    // Should have exactly one btn-primary (the + New agent button)
    const btnMatches = html.match(/class="btn btn-primary"/g);
    expect(btnMatches).toHaveLength(1);
  });

  test("agent name appears as a link", () => {
    const html = renderAgentsPage([AGENT_LIST_ITEM], USER_NAME, true, "UTC");
    expect(html).toContain("Test Agent");
    expect(html).toContain('href="/admin/agents/agent-123"');
  });

  test("Manage button links to agent detail page", () => {
    const html = renderAgentsPage([AGENT_LIST_ITEM], USER_NAME, true, "UTC");
    expect(html).toContain("Manage");
    expect(html).toContain(`/admin/agents/${AGENT_LIST_ITEM.id}`);
  });

  test("XSS: agent name is escaped", () => {
    const xssAgent: AgentListItem = {
      ...AGENT_LIST_ITEM,
      name: '<script>alert("xss")</script>',
    };
    const html = renderAgentsPage([xssAgent], USER_NAME, true, "UTC");
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain("&lt;script&gt;");
  });

  test("XSS: agent id used in href is escaped", () => {
    const xssAgent: AgentListItem = {
      ...AGENT_LIST_ITEM,
      id: 'agent-"><script>',
    };
    const html = renderAgentsPage([xssAgent], USER_NAME, true, "UTC");
    expect(html).not.toContain('"><script>');
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
  });

  test("multiple agents are all rendered", () => {
    const second: AgentListItem = {
      ...AGENT_LIST_ITEM,
      id: "agent-456",
      name: "Second Agent",
    };
    const html = renderAgentsPage(
      [AGENT_LIST_ITEM, second],
      USER_NAME,
      true,
      "UTC",
    );
    expect(html).toContain("Test Agent");
    expect(html).toContain("Second Agent");
  });

  test("no empty-state message when agents present", () => {
    const html = renderAgentsPage([AGENT_LIST_ITEM], USER_NAME, true, "UTC");
    expect(html).not.toContain("No agents yet");
  });

  test("non-admin: create buttons are hidden", () => {
    const html = renderAgentsPage([AGENT_LIST_ITEM], USER_NAME, false, "UTC");
    expect(html).not.toContain("+ New agent");
    expect(html).not.toContain("Connect Slack app");
  });

  test("non-admin: empty state shows 'No agents.' without a create link", () => {
    const html = renderAgentsPage([], USER_NAME, false, "UTC");
    expect(html).toContain("No agents.");
    expect(html).not.toContain("Create one");
  });

  test("createdAt date uses the provided timezone", () => {
    // 2025-01-15T20:00:00Z = Jan 15 in UTC but also Jan 15 in America/Los_Angeles (UTC-8)
    // However this specific UTC time is 12:00 PM Pacific — still Jan 15 in both.
    // Use a time that's Jan 15 in UTC but Jan 14 in Pacific: e.g. 2025-01-15T05:00:00Z = Jan 14 in Pacific (UTC-8)
    const agent: AgentListItem = {
      ...AGENT_LIST_ITEM,
      createdAt: new Date("2025-01-15T05:00:00Z"), // Jan 14 Pacific, Jan 15 UTC
    };
    const htmlUTC = renderAgentsPage([agent], USER_NAME, true, "UTC");
    const htmlPacific = renderAgentsPage(
      [agent],
      USER_NAME,
      true,
      "America/Los_Angeles",
    );
    // In UTC: 1/15/2025; in Pacific (UTC-8): 1/14/2025
    expect(htmlUTC).toContain("1/15/2025");
    expect(htmlPacific).toContain("1/14/2025");
  });
});

// ─── renderAgentDetailPage — members section ─────────────────────────────────

describe("renderAgentDetailPage — members section", () => {
  const MEMBER: MemberItem = {
    id: "m1",
    email: "member@example.com",
    createdAt: new Date("2025-01-15T00:00:00Z"),
  };

  test("admin sees the Members section", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    expect(html).toContain("Members");
  });

  test("non-admin does not see the Members section", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      false,
      { timezone: "UTC" },
    );
    expect(html).not.toContain('action="/admin/agents/agent-123/members"');
    expect(html).not.toContain(">Members</div>");
  });

  test("member email appears in the members table", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [MEMBER],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    expect(html).toContain("member@example.com");
  });

  test("member added date appears in the members table", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [MEMBER],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    // With timezone-aware formatting (UTC), 2025-01-15T00:00:00Z renders as 1/15/2025
    expect(html).toContain("1/15/2025");
  });

  test("member remove button posts to the delete route with memberId", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [MEMBER],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    expect(html).toContain(`/admin/agents/${AGENT.id}/members/delete`);
    expect(html).toContain('name="memberId"');
    expect(html).toContain(`value="${MEMBER.id}"`);
  });

  test("empty members list shows 'No members yet'", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    expect(html).toContain("No members yet");
  });

  test("Members table is wrapped in .data-table-wrapper", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [MEMBER],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>Email<\/th>/,
    );
  });

  test("XSS: member email is escaped", () => {
    const xssMember: MemberItem = {
      id: "m-xss",
      email: '<script>alert("xss")</script>',
      createdAt: new Date("2025-01-01"),
    };
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [xssMember],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    // The raw XSS payload must not appear unescaped in the output
    expect(html).not.toContain('alert("xss")');
    // The email content must be HTML-escaped
    expect(html).toContain("&lt;script&gt;");
  });
});

// ─── renderAgentDetailPage — overview ────────────────────────────────────────

describe("renderAgentDetailPage — overview", () => {
  function render(opts?: Parameters<typeof renderAgentDetailPage>[9]): string {
    return renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC", ...opts },
    );
  }

  test("returns a valid HTML document", () => {
    const html = render();
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<html");
    expect(html).toContain("</html>");
  });

  test("page title includes agent name", () => {
    const html = render();
    expect(html).toContain("Test Agent");
  });

  test("XSS: agent name in title is escaped", () => {
    const xssAgent: AgentDetail = {
      ...AGENT,
      name: '<script>alert("xss")</script>',
    };
    const html = renderAgentDetailPage(
      xssAgent,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    // The raw XSS payload must not appear unescaped in the output
    expect(html).not.toContain('alert("xss")');
    // The agent name must be HTML-escaped wherever it appears
    expect(html).toContain("&lt;script&gt;");
  });

  test("no error alert when no error", () => {
    const html = render();
    expect(html).not.toContain('class="alert alert-error"');
  });

  test("error alert shown when opts.error set", () => {
    const html = render({ error: "Something went wrong" });
    expect(html).toContain('class="alert alert-error"');
    expect(html).toContain("Something went wrong");
  });

  test("XSS: error message is escaped", () => {
    const html = render({ error: "<script>bad()</script>" });
    // The opening script tag must not appear unescaped (would allow execution)
    expect(html).not.toContain("<script>bad()");
    expect(html).toContain("&lt;script&gt;");
  });

  test("no new-token alert when newToken not set", () => {
    const html = render();
    expect(html).not.toContain("Token created.");
  });

  test("new token alert shown when opts.newToken set", () => {
    const html = render({ newToken: "test-token-value" });
    expect(html).toContain("Token created.");
    expect(html).toContain("test-token-value");
  });

  test("XSS: new token value is escaped", () => {
    const html = render({ newToken: '<script>alert("xss")</script>' });
    // The raw XSS payload must not appear unescaped in the output
    expect(html).not.toContain('alert("xss")');
    expect(html).toContain("&lt;script&gt;");
  });

  test("back link to /admin/agents present", () => {
    const html = render();
    expect(html).toContain('href="/admin/agents"');
  });

  test("specialty name is displayed", () => {
    const html = render();
    expect(html).toContain("coding");
  });

  test("XSS: specialty name is escaped", () => {
    const xssAgent: AgentDetail = {
      ...AGENT,
      specialty: '<script>alert("xss")</script>',
    };
    const html = renderAgentDetailPage(
      xssAgent,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    expect(html).not.toContain('alert("xss")');
    expect(html).toContain("&lt;script&gt;");
  });

  test("danger zone: delete form uses data-agent-name attribute (XSS-safe)", () => {
    const xssAgent: AgentDetail = {
      ...AGENT,
      name: "O'Brien",
    };
    const html = renderAgentDetailPage(
      xssAgent,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    // Agent name stored as a data attribute; single quotes are encoded as &#39; for defense-in-depth
    expect(html).toContain('data-agent-name="O&#39;Brien"');
    // No inline onsubmit with unescaped single quotes
    expect(html).not.toContain("onsubmit");
  });

  test("danger zone: delete form absent for non-admins", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      false,
      { timezone: "UTC" },
    );
    expect(html).not.toContain("Danger Zone");
    expect(html).not.toContain("delete-agent-form");
  });

  test("renders the Restrict Slack help tip next to the access checkbox, default unchanged", () => {
    const html = render();
    expect(html.split('id="help-restrict-slack-to-members"').length - 1).toBe(
      1,
    );
    expect(html).toContain("anyone in the connected Slack workspace");
    const match = html.match(/<input[^>]*name="restrictSlackToMembers"[^>]*>/);
    expect(match?.[0]).not.toContain("checked");
  });

  test("renders a restrictSlackToMembers checkbox, unchecked when false", () => {
    const html = render();
    expect(html).toMatch(
      /<input[^>]*name="restrictSlackToMembers"[^>]*type="checkbox"[^>]*>/,
    );
    // AGENT fixture has restrictSlackToMembers: false — the input must not carry "checked"
    const match = html.match(/<input[^>]*name="restrictSlackToMembers"[^>]*>/);
    expect(match?.[0]).not.toContain("checked");
  });

  test("renders the restrictSlackToMembers checkbox checked when the agent has it enabled", () => {
    const restrictedAgent: AgentDetail = {
      ...AGENT,
      restrictSlackToMembers: true,
    };
    const html = renderAgentDetailPage(
      restrictedAgent,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    const match = html.match(/<input[^>]*name="restrictSlackToMembers"[^>]*>/);
    expect(match?.[0]).toContain("checked");
  });

  test("renders a warning banner when opts.warning is set", () => {
    const html = render({ warning: "this agent has no members" });
    expect(html).toContain('class="alert alert-warning"');
    expect(html).toContain("this agent has no members");
  });

  test("renders no warning banner when opts.warning is absent", () => {
    const html = render();
    expect(html).not.toContain("this agent has no members");
  });
});

// ─── renderNewLocalAgentPage ──────────────────────────────────────────────────

describe("renderNewLocalAgentPage", () => {
  const CODING_TYPE = { name: "coding", displayName: "Coding Agent" };

  test("returns a valid HTML document", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<html");
    expect(html).toContain("</html>");
  });

  test("renders a required select[name=type]", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(
      /<select[^>]*name="type"[^>]*required[^>]*>|<select[^>]*required[^>]*name="type"[^>]*>/,
    );
  });

  test("renders selected on the default option only", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [
      { name: "specialist", displayName: "Specialist Agent" },
      { ...CODING_TYPE, isDefault: true },
    ]);
    expect(html).toContain(
      '<option value="coding" selected>Coding Agent</option>',
    );
    expect(html).toContain(
      '<option value="specialist">Specialist Agent</option>',
    );
  });

  test("renders no selected type option when none is marked default", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).not.toContain('<option value="coding" selected>');
  });

  test("renders exactly one option per registry type, value=name label=displayName", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toContain('<option value="coding">Coding Agent</option>');
    const typeSelect = html.match(/<select id="type"[\s\S]*?<\/select>/)?.[0];
    expect(typeSelect?.match(/<option /g)).toHaveLength(1);
  });

  test("renders multiple options when the registry has multiple types", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [
      CODING_TYPE,
      { name: "research", displayName: "Research Agent" },
    ]);
    expect(html).toContain('<option value="coding">Coding Agent</option>');
    expect(html).toContain('<option value="research">Research Agent</option>');
  });

  test("XSS: type name/displayName are escaped", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [
      { name: "coding", displayName: '<script>alert("xss")</script>' },
    ]);
    expect(html).not.toContain('alert("xss")');
    expect(html).toContain("&lt;script&gt;");
  });

  test("no error alert when no error", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).not.toContain('class="alert alert-error"');
  });

  test("error alert shown when error is passed", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      error: "Something went wrong",
    });
    expect(html).toContain('class="alert alert-error"');
    expect(html).toContain("Something went wrong");
  });

  test("renders an authorAllowlist textarea", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(/<textarea[^>]*name="authorAllowlist"[^>]*>/);
  });

  test("author allowlist label reads 'Author allowlist (review)'", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toContain(
      '<label class="form-label" for="authorAllowlist">Author allowlist (review) (optional, one GitHub login per line)</label>',
    );
  });

  test("renders a patchAuthorAllowlist textarea", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(/<textarea[^>]*name="patchAuthorAllowlist"[^>]*>/);
  });

  test("patch author allowlist label reads 'Patch author allowlist'", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toContain(
      '<label class="form-label" for="patchAuthorAllowlist">Patch author allowlist (optional, one GitHub login per line)</label>',
    );
  });

  test("renders a restrictSlackToMembers checkbox", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(
      /<input[^>]*name="restrictSlackToMembers"[^>]*type="checkbox"[^>]*>/,
    );
  });

  test("renders both runtime radios", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: true,
    });
    expect(html).toMatch(
      /<input[^>]*name="runtime"[^>]*value="in-cluster"[^>]*>/,
    );
    expect(html).toMatch(
      /<input[^>]*name="runtime"[^>]*value="self-hosted"[^>]*>/,
    );
  });

  test("canProvision: true preselects in-cluster and leaves it enabled", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: true,
    });
    const inCluster = html.match(
      /<input[^>]*value="in-cluster"[^>]*\/>/,
    )?.[0] as string;
    expect(inCluster).toContain("checked");
    expect(inCluster).not.toContain("disabled");
    const selfHosted = html.match(
      /<input[^>]*value="self-hosted"[^>]*\/>/,
    )?.[0] as string;
    expect(selfHosted).not.toContain("checked");
  });

  test("canProvision: false disables in-cluster, preselects self-hosted, and explains why", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: false,
    });
    const inCluster = html.match(
      /<input[^>]*value="in-cluster"[^>]*\/>/,
    )?.[0] as string;
    expect(inCluster).toContain("disabled");
    expect(inCluster).not.toContain("checked");
    const selfHosted = html.match(
      /<input[^>]*value="self-hosted"[^>]*\/>/,
    )?.[0] as string;
    expect(selfHosted).toContain("checked");
    expect(html).toContain("SHIPWRIGHT_K8S_PROVISIONING");
  });

  test("omitted canProvision defaults to unavailable", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const inCluster = html.match(
      /<input[^>]*value="in-cluster"[^>]*\/>/,
    )?.[0] as string;
    expect(inCluster).toContain("disabled");
  });

  test("renders one sign-in setting in place of separate credential fields", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html.match(/name="modelSignIn"/g)).toHaveLength(1);
    expect(html).toContain('data-sign-in-fields="claude_subscription"');
    expect(html).not.toContain('name="claudeCodeOauthToken"');
    expect(html).not.toContain('name="anthropicApiKey"');
    expect(html).not.toContain('name="codexApiKey"');
  });

  test("points at the chat UI for agent conversation", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: true,
    });
    expect(html).toContain("/admin/chat");
  });

  test("renders a Connect Slack checkbox", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(
      /<input[^>]*name="connectSlack"[^>]*type="checkbox"[^>]*>/,
    );
  });

  test("renders an xoxpToken field inside a slack-fields block hidden by default", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(/<input[^>]*name="xoxpToken"[^>]*>/);
    // The xoxpToken field lives inside a container hidden until the
    // connectSlack checkbox is toggled on (progressive disclosure).
    const slackBlock = html.match(
      /<div id="slack-fields"[^>]*style="display:none[^>]*>[\s\S]*?xoxpToken/,
    );
    expect(slackBlock).not.toBeNull();
  });

  test("connectSlack checkbox onchange toggles the slack-fields block's display", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const checkbox = html.match(
      /<input[^>]*name="connectSlack"[^>]*>/,
    )?.[0] as string;
    expect(checkbox).toContain("onchange");
    expect(checkbox).toContain("slack-fields");
  });

  test("renders a GitHub auth radio group with skip/pat/app options", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(/<input[^>]*name="ghAuthMode"[^>]*value="skip"[^>]*>/);
    expect(html).toMatch(/<input[^>]*name="ghAuthMode"[^>]*value="pat"[^>]*>/);
    expect(html).toMatch(/<input[^>]*name="ghAuthMode"[^>]*value="app"[^>]*>/);
    // UAP-5.3: two ghAuthMode="app" radios now exist (Create GitHub App /
    // Use existing GitHub App), disambiguated by a shared hidden ghAppMode
    // field the radios' onchange handlers set to "auto"/"manual".
    expect(html).toMatch(/id="ghAppMode"/);
    const appRadios = html.match(
      /<input[^>]*name="ghAuthMode"[^>]*value="app"[^>]*>/g,
    );
    expect(appRadios?.length).toBe(2);
  });

  // ── UAP-5.3: "Use existing GitHub App" as a 4th ghAuthMode option ─────────

  test("renders a 4th 'Use existing GitHub App' radio revealing App ID, Installation ID, and a PEM file upload", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toContain("Use existing GitHub App");
    const manualBlock = html.match(
      /<div id="gh-app-manual-fields"[^>]*style="display:none"[\s\S]*?<\/div>\s*<\/div>/,
    )?.[0] as string;
    expect(manualBlock).toBeDefined();
    expect(manualBlock).toMatch(/<input[^>]*name="ghAppId"[^>]*>/);
    expect(manualBlock).toMatch(/<input[^>]*name="ghAppInstallationId"[^>]*>/);
    expect(manualBlock).toMatch(
      /<input[^>]*name="ghAppPrivateKeyFile"[^>]*type="file"[^>]*accept="\.pem"[^>]*>/,
    );
  });

  test("the 'Use existing GitHub App' radio's onchange sets the hidden ghAppMode input to 'manual' and shows the manual fields block; 'Create GitHub App' sets it to 'auto'", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const appRadios = html.match(
      /<input[^>]*name="ghAuthMode"[^>]*value="app"[^>]*\/>/g,
    ) as string[];
    expect(appRadios).toHaveLength(2);
    const [autoRadio, manualRadio] = appRadios;
    expect(autoRadio).toContain("ghAppMode').value='auto'");
    expect(manualRadio).toContain("ghAppMode').value='manual'");
    expect(manualRadio).toContain("gh-app-manual-fields");
  });

  test("the hidden ghAppMode input defaults to 'auto'", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const hidden = html.match(
      /<input[^>]*type="hidden"[^>]*id="ghAppMode"[^>]*>/,
    )?.[0] as string;
    expect(hidden).toBeDefined();
    expect(hidden).toContain('name="ghAppMode"');
    expect(hidden).toContain('value="auto"');
  });

  test("the New Agent form gains enctype=multipart/form-data now that it contains a file input", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const formTag = html.match(
      /<form method="POST" action="\/admin\/agents"[^>]*>/,
    )?.[0] as string;
    expect(formTag).toBeDefined();
    expect(formTag).toContain('enctype="multipart/form-data"');
  });

  test("skip is the default checked GitHub auth mode", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const skipRadio = html.match(
      /<input[^>]*name="ghAuthMode"[^>]*value="skip"[^>]*\/>/,
    )?.[0] as string;
    expect(skipRadio).toContain("checked");
  });

  test("renders a ghPat field inside a gh-pat-fields block hidden by default", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(/<input[^>]*name="ghPat"[^>]*type="password"[^>]*>/);
    const patBlock = html.match(
      /<div id="gh-pat-fields"[^>]*style="display:none"[\s\S]*?ghPat/,
    );
    expect(patBlock).not.toBeNull();
  });

  test("renders a githubOrg field inside a gh-app-fields block hidden by default", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(/<input[^>]*name="githubOrg"[^>]*>/);
    const appBlock = html.match(
      /<div id="gh-app-fields"[^>]*style="display:none"[\s\S]*?githubOrg/,
    );
    expect(appBlock).not.toBeNull();
  });

  test("ghAuthMode radios toggle the pat/app field blocks via onchange", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const patRadio = html.match(
      /<input[^>]*name="ghAuthMode"[^>]*value="pat"[^>]*>/,
    )?.[0] as string;
    expect(patRadio).toContain("onchange");
    expect(patRadio).toContain("gh-pat-fields");
    const appRadio = html.match(
      /<input[^>]*name="ghAuthMode"[^>]*value="app"[^>]*>/,
    )?.[0] as string;
    expect(appRadio).toContain("onchange");
    expect(appRadio).toContain("gh-app-fields");
  });

  // ── UAP-5.1: gate Slack/GitHub sections behind runtime=in-cluster ─────────

  test("canProvision: false (self-hosted preselected) hides the restrictSlackToMembers group, Slack fieldset, and GitHub Authentication fieldset", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: false,
    });
    const restrictGroup = html.match(
      /<div id="restrict-slack-group"[^>]*>/,
    )?.[0] as string;
    expect(restrictGroup).toContain("display:none");
    const slackSection = html.match(
      /<fieldset id="slack-section"[^>]*>/,
    )?.[0] as string;
    expect(slackSection).toContain("display:none");
    const githubSection = html.match(
      /<fieldset id="github-section"[^>]*>/,
    )?.[0] as string;
    expect(githubSection).toContain("display:none");
  });

  test("canProvision: true (in-cluster preselected) shows the restrictSlackToMembers group, Slack fieldset, and GitHub Authentication fieldset", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: true,
    });
    const restrictGroup = html.match(
      /<div id="restrict-slack-group"[^>]*>/,
    )?.[0] as string;
    expect(restrictGroup).not.toContain("display:none");
    const slackSection = html.match(
      /<fieldset id="slack-section"[^>]*>/,
    )?.[0] as string;
    expect(slackSection).not.toContain("display:none");
    const githubSection = html.match(
      /<fieldset id="github-section"[^>]*>/,
    )?.[0] as string;
    expect(githubSection).not.toContain("display:none");
  });

  test("omitted canProvision defaults to hidden Slack/GitHub sections (self-hosted preselected)", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const slackSection = html.match(
      /<fieldset id="slack-section"[^>]*>/,
    )?.[0] as string;
    expect(slackSection).toContain("display:none");
    const githubSection = html.match(
      /<fieldset id="github-section"[^>]*>/,
    )?.[0] as string;
    expect(githubSection).toContain("display:none");
  });

  test("both runtime radios carry an onchange handler that toggles the restrict-slack-group, slack-section, and github-section ids", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: true,
    });
    const inClusterRadio = html.match(
      /<input[^>]*name="runtime"[^>]*value="in-cluster"[^>]*\/>/,
    )?.[0] as string;
    expect(inClusterRadio).toContain("onchange");
    expect(inClusterRadio).toContain("restrict-slack-group");
    expect(inClusterRadio).toContain("slack-section");
    expect(inClusterRadio).toContain("github-section");

    const selfHostedRadio = html.match(
      /<input[^>]*name="runtime"[^>]*value="self-hosted"[^>]*\/>/,
    )?.[0] as string;
    expect(selfHostedRadio).toContain("onchange");
    expect(selfHostedRadio).toContain("restrict-slack-group");
    expect(selfHostedRadio).toContain("slack-section");
    expect(selfHostedRadio).toContain("github-section");
  });

  // ── UAP-5.2: inline member-email textarea for restrictSlackToMembers ──────

  test("renders a memberEmails textarea inside a member-emails-fields block hidden by default", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).toMatch(/<textarea[^>]*name="memberEmails"[^>]*>/);
    const memberEmailsBlock = html.match(
      /<div id="member-emails-fields"[^>]*style="display:none[^>]*>[\s\S]*?memberEmails/,
    );
    expect(memberEmailsBlock).not.toBeNull();
  });

  test("restrictSlackToMembers checkbox onchange toggles the member-emails-fields block's display", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    const checkbox = html.match(
      /<input[^>]*name="restrictSlackToMembers"[^>]*>/,
    )?.[0] as string;
    expect(checkbox).toContain("onchange");
    expect(checkbox).toContain("member-emails-fields");
  });
});

// ─── renderAgentDetailPage — connect-later actions (UAP-2.3 / UAP-5.4) ───────

describe("renderAgentDetailPage — connect-later actions", () => {
  const GITHUB_APP = {
    appId: "12345",
    slug: null,
    clientId: null,
    installationId: null,
  };
  function render(
    envVars: Record<string, string>,
    hasApp = false,
    runtimeCredentialNames: string[] = [],
  ): string {
    return renderAgentDetailPage(
      AGENT,
      envVars,
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      {
        timezone: "UTC",
        runtimeCredentialNames,
        ...(hasApp ? { githubApp: GITHUB_APP } : {}),
      },
    );
  }

  test("Connect Slack action renders exactly one field (single-input backward compat)", () => {
    const html = render({});
    expect(html).toContain("Connect Slack");
    const slackForm = html.match(
      /action="\/admin\/agents\/agent-123\/connect-slack"[\s\S]*?<\/form>/,
    )?.[0] as string;
    expect(slackForm).toBeDefined();
    const inputCount = (slackForm.match(/<input\b/g) ?? []).length;
    expect(inputCount).toBe(1);
    expect(slackForm).toMatch(/name="xoxpToken"[^>]*type="password"/);
  });

  test("Connect Slack xoxpToken field is required without a stored token and optional (with a hint) with one", () => {
    const field = (html: string) =>
      html.match(
        /action="\/admin\/agents\/agent-123\/connect-slack"[\s\S]*?<\/form>/,
      )?.[0] as string;
    expect(field(render({}))).toMatch(/name="xoxpToken"[\s\S]*?required/);
    const stored = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC", slackConfigTokenStored: true },
    );
    expect(field(stored)).not.toMatch(/required/);
    expect(stored).toContain(
      "Leave blank to use the stored Slack config token",
    );
    expect(stored).toContain("xoxe.xoxp-... (optional override)");
  });

  test("new-agent form hint says the token is optional when a stored token resolves", () => {
    const CODING_TYPE = { name: "coding", displayName: "Coding Agent" };
    const withStored = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: true,
      slackConfigTokenStored: true,
    });
    expect(withStored).toContain(
      "Slack App Configuration Token (override, optional)",
    );
    expect(withStored).toContain(
      'placeholder="xoxe.xoxp-... (optional override)"',
    );
    expect(withStored).toContain(
      "Leave blank to use the stored Slack config token",
    );
    expect(withStored).toContain("different Slack workspace");
    const without = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      canProvision: true,
    });
    expect(without).not.toContain(
      "Leave blank to use the stored Slack config token",
    );
    expect(without).not.toContain("override, optional");
    expect(without).toContain('placeholder="xoxe.xoxp-..."');
  });

  test("Sync Manifest uses the override copy when stored, required copy otherwise", () => {
    const sync = (stored: boolean) =>
      renderAgentDetailPage(
        { ...AGENT, slackId: "U123" },
        {},
        [],
        [],
        [],
        [],
        [],
        USER_NAME,
        true,
        { timezone: "UTC", slackConfigTokenStored: stored },
      ).match(
        /action="\/admin\/agents\/agent-123\/sync-manifest"[\s\S]*?<\/form>/,
      )?.[0] as string;
    expect(sync(true)).toContain(
      'placeholder="xoxe.xoxp-... (optional override)"',
    );
    expect(sync(true)).not.toMatch(/required/);
    expect(sync(false)).toContain('placeholder="xoxe.xoxp-..."');
    expect(sync(false)).toMatch(/required/);
  });

  describe("Slack app details form without a slackId", () => {
    const NOTHING_STORED: SlackAppDetailsView = {
      appId: null,
      clientId: null,
      hasClientSecret: false,
      hasSigningSecret: false,
    };
    const overview = (
      slackApp: SlackAppDetailsView,
      runtimeCredentialNames: string[],
    ): string =>
      renderAgentDetailPage(
        { ...AGENT, slackId: null },
        {},
        [],
        [],
        [],
        [],
        [],
        USER_NAME,
        true,
        {
          timezone: "UTC",
          section: "general",
          slackApp,
          runtimeCredentialNames,
        },
      );
    const formInputs = (html: string): string[] => {
      const form = html.match(
        /<form method="POST" action="\/admin\/agents\/agent-123\/slack-app"[\s\S]*?<\/form>/,
      )?.[0];
      return [...(form ?? "").matchAll(/<input name="([^"]+)"/g)].map(
        (m) => m[1] as string,
      );
    };
    const storedText = (html: string): string =>
      (html.match(/<p data-slack-app-details[\s\S]*?<\/p>/)?.[0] ?? "").replace(
        /<[^>]+>/g,
        " ",
      );
    const ALL_INPUTS = ["appId", "clientId", "clientSecret", "signingSecret"];

    test("shows with only a bot token record, every detail not stored", () => {
      const html = overview(NOTHING_STORED, ["SLACK_BOT_TOKEN"]);
      expect(formInputs(html)).toEqual(ALL_INPUTS);
      const text = storedText(html);
      expect(text).toMatch(/App ID:\s+not stored/);
      expect(text).toMatch(/Client ID:\s+not stored/);
      expect(text).toContain("Client secret: not stored.");
      expect(text).toContain("Signing secret: not stored.");
    });

    test("shows with only a stored app id", () => {
      const html = overview({ ...NOTHING_STORED, appId: "A0MADEUP1" }, []);
      expect(formInputs(html)).toEqual(ALL_INPUTS);
      const text = storedText(html);
      expect(text).toMatch(/App ID:\s+A0MADEUP1/);
      expect(text).toMatch(/Client ID:\s+not stored/);
      expect(text).toContain("Client secret: not stored.");
      expect(text).toContain("Signing secret: not stored.");
    });

    test("is hidden with neither", () => {
      const html = overview(NOTHING_STORED, []);
      expect(html).not.toContain("/slack-app");
      expect(html).not.toContain("Sync Manifest");
    });
  });

  test("Connect-later copy differs for stored vs not stored", () => {
    const stored = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      {
        timezone: "UTC",
        slackConfigTokenStored: true,
      },
    );
    expect(stored).toContain(
      "Leave blank to use the stored Slack config token",
    );
    expect(render({})).toContain("Requires a Slack app configuration token");
  });

  test("Connect Slack action is hidden once the record holds both Slack tokens", () => {
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      {
        timezone: "UTC",
        runtimeCredentialNames: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
      },
    );
    expect(html).not.toContain("Connect Slack<");
  });

  test("Connect Slack action stays visible with only a bundle SLACK_APP_TOKEN (the runtime ignores it)", () => {
    const html = render({ SLACK_APP_TOKEN: "xapp-abc" });
    expect(html).toContain("Connect Slack<");
  });

  test("GitHub card holds the connect-github forms; Slack card holds connect-slack and the restrict form but no GitHub actions", () => {
    const html = render({});
    const slackStart = html.indexOf('<div class="card-title">Slack</div>');
    const githubStart = html.indexOf('<div class="card-title">GitHub</div>');
    expect(slackStart).toBeGreaterThan(-1);
    expect(githubStart).toBeGreaterThan(-1);
    const cardEnd = (from: number) => {
      const next = html.indexOf('<div class="card">', from);
      return next === -1 ? html.length : next;
    };
    const slackCard = html.slice(slackStart, cardEnd(slackStart));
    const githubCard = html.slice(githubStart, cardEnd(githubStart));
    expect(slackCard).toContain("/connect-slack");
    expect(slackCard).toContain("Restrict Slack to members");
    expect(slackCard).not.toContain("connect-github");
    expect(slackCard).not.toContain("Set up GitHub App");
    expect(githubCard).toContain("Set up GitHub App");
    expect(githubCard).toContain("Use existing GitHub App");
    expect(githubCard).toContain("Add GitHub PAT");
    expect(githubCard).toContain("/connect-github");
    expect(githubCard).not.toContain("connect-slack");
    expect(githubCard).not.toContain("Restrict Slack");
    expect(html).not.toContain('<div class="card-title">Slack access</div>');
  });

  test("Set up GitHub App (auto) action renders githubOrg plus the public-App checkbox", () => {
    const html = render({});
    const forms = html.match(
      /action="\/admin\/agents\/agent-123\/connect-github"[\s\S]*?<\/form>/g,
    ) as string[];
    const autoForm = forms.find((f) => f.includes('value="auto"')) as string;
    expect(autoForm).toBeDefined();
    const inputCount = (autoForm.match(/<input\b/g) ?? []).length;
    // 2 hidden fields (ghAuthMode, ghAppMode) + githubOrg + ghAppPublic checkbox.
    expect(inputCount).toBe(4);
    expect(autoForm).toMatch(/name="githubOrg"[^>]*type="text"/);
    expect(autoForm).toMatch(/name="ghAppPublic" type="checkbox"/);
  });

  test("Add GitHub PAT action renders exactly one field (single-input backward compat)", () => {
    const html = render({});
    const forms = html.match(
      /action="\/admin\/agents\/agent-123\/connect-github"[\s\S]*?<\/form>/g,
    ) as string[];
    const patForm = forms.find((f) => f.includes('name="ghPat"')) as string;
    expect(patForm).toBeDefined();
    // 1 hidden field (ghAuthMode=pat) + 1 visible ghPat field.
    const inputCount = (patForm.match(/<input\b/g) ?? []).length;
    expect(inputCount).toBe(2);
    expect(patForm).toMatch(/name="ghPat"[^>]*type="password"/);
  });

  test("Set up GitHub App and Add GitHub PAT are both hidden once an App row/GH_TOKEN exist", () => {
    expect(render({}, true)).not.toContain("Set up GitHub App<");
    expect(render({}, false, ["GH_TOKEN"])).not.toContain("Add GitHub PAT<");
    // A bundle-only GH_TOKEN is ignored by the runtime, so it can be connected.
    expect(render({ GH_TOKEN: "ghp_abc" })).toContain("Add GitHub PAT<");
  });

  test("'Use existing GitHub App' action appears when the agent has no App", () => {
    const html = render({});
    expect(html).toContain("Use existing GitHub App");
  });

  test("'Use existing GitHub App' action is hidden once an App row exists (same gate as auto flow)", () => {
    const html = render({}, true);
    expect(html).not.toContain("Use existing GitHub App");
  });

  test("'Use existing GitHub App' action posts to connect-github with hidden ghAuthMode=app/ghAppMode=manual", () => {
    const html = render({});
    const forms = html.match(
      /action="\/admin\/agents\/agent-123\/connect-github"[\s\S]*?<\/form>/g,
    ) as string[];
    const manualForm = forms.find(
      (f) => f.includes('value="manual"') && f.includes("ghAppId"),
    ) as string;
    expect(manualForm).toBeDefined();
    expect(manualForm).toMatch(
      /<input[^>]*type="hidden"[^>]*name="ghAuthMode"[^>]*value="app"[^>]*>/,
    );
    expect(manualForm).toMatch(
      /<input[^>]*type="hidden"[^>]*name="ghAppMode"[^>]*value="manual"[^>]*>/,
    );
  });

  test("'Use existing GitHub App' action renders three fields: App ID text, Installation ID text, Private Key file", () => {
    const html = render({});
    const forms = html.match(
      /action="\/admin\/agents\/agent-123\/connect-github"[\s\S]*?<\/form>/g,
    ) as string[];
    const manualForm = forms.find(
      (f) => f.includes('value="manual"') && f.includes("ghAppId"),
    ) as string;
    expect(manualForm).toMatch(/name="ghAppId"[^>]*type="text"/);
    expect(manualForm).toMatch(/name="ghAppInstallationId"[^>]*type="text"/);
    expect(manualForm).toMatch(/name="ghAppPrivateKeyFile"[^>]*type="file"/);
    // The <form> itself must allow file uploads.
    expect(manualForm).toContain('enctype="multipart/form-data"');
  });
});

// ─── renderAgentDetailPage — env vars section ────────────────────────────────

describe("renderAgentDetailPage — env vars", () => {
  function render(envVars: Record<string, string>): string {
    return renderAgentDetailPage(
      AGENT,
      envVars,
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("empty envVars shows 'No env vars set.' empty state", () => {
    const html = render({});
    expect(html).toContain("No env vars set.");
  });

  test("env key is rendered", () => {
    const html = render(ENV_VARS);
    expect(html).toContain("API_KEY");
    expect(html).toContain("DB_HOST");
  });

  test("env value is masked — shows •••••••• not the raw value", () => {
    const html = render({ SHORT: "abc" });
    expect(html).toContain("••••••••");
    expect(html).not.toContain("abc");
  });

  test("long env value is masked — not shown even when long", () => {
    const longVal = "x".repeat(45);
    const html = render({ LONG: longVal });
    expect(html).toContain("••••••••");
    expect(html).not.toContain(longVal.slice(0, 40));
  });

  test("delete form action points to /admin/agents/{agentId}/envs/delete", () => {
    const html = render(ENV_VARS);
    expect(html).toContain(`action="/admin/agents/${AGENT.id}/envs/delete"`);
  });

  test("delete form contains hidden key input", () => {
    const html = render({ MY_KEY: "myval" });
    expect(html).toContain('name="key"');
    expect(html).toContain('value="MY_KEY"');
  });

  test("add env var form action points to /admin/agents/{agentId}/envs", () => {
    const html = render({});
    expect(html).toContain(`action="/admin/agents/${AGENT.id}/envs"`);
  });

  test("XSS: env key is escaped", () => {
    const html = render({ "<script>": "val" });
    // The raw XSS payload must not appear as a live tag in the output
    expect(html).not.toContain("<script>val");
    expect(html).toContain("&lt;script&gt;");
  });

  test("XSS: env value is masked — raw value never reaches HTML", () => {
    const html = render({ SAFE_KEY: "<img src=x onerror=alert(1)>" });
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("onerror=alert");
    expect(html).toContain("••••••••");
  });

  test("Env Vars table is wrapped in .data-table-wrapper", () => {
    const html = render(ENV_VARS);
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>Key<\/th>/,
    );
  });
});

// ─── renderAgentDetailPage — missingRequiredEnv badge (ATS-4.2) ──────────────

describe("renderAgentDetailPage — missingRequiredEnv badge", () => {
  function render(missingRequiredEnv: string[]): string {
    const agent: AgentDetail = { ...AGENT, missingRequiredEnv };
    return renderAgentDetailPage(
      agent,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("missing required env key renders a badge/callout referencing the key name", () => {
    const html = render(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(html).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(html).toContain('class="badge badge-warning"');
    expect(html).toContain('class="alert alert-warning"');
  });

  test("says where to set a missing name that is managed elsewhere", () => {
    for (const missing of [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY",
    ]) {
      expect(render([missing])).toContain("Set it with Model sign-in");
    }
    expect(render(["SOME_VAR"])).not.toContain("cannot be set as a variable");
  });

  test("badge links to the env editor card", () => {
    const html = render(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(html).toContain('id="env-vars"');
    expect(html).toContain('href="#env-vars"');
  });

  test("multiple missing keys are all listed", () => {
    const html = render(["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"]);
    expect(html).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(html).toContain("GH_TOKEN");
  });

  test("a Codex agent missing its key names CODEX_API_KEY in the banner and counts one", () => {
    const html = render(["CODEX_API_KEY"]);
    expect(html).toContain("Missing required env var:");
    expect(html).toContain("CODEX_API_KEY");
    // Scope to the alert: the env editor card always carries a Claude token form.
    const banner =
      html.match(
        /<div class="alert alert-warning">\s*Missing required[\s\S]*?<\/div>/,
      )?.[0] ?? "";
    expect(banner).toContain("CODEX_API_KEY");
    expect(banner).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  test("an any-of group renders as one 'A or B' badge and counts once", () => {
    const html = render(["CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY"]);
    expect(html).toContain("Missing required env var:");
    expect(html).not.toContain("Missing required env vars:");
    expect(html).toContain("CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY");
  });

  test("a satisfied Claude or Codex agent (empty list) shows no warning", () => {
    expect(render([])).not.toContain("Missing required env var");
  });

  test("empty missingRequiredEnv renders no badge/callout", () => {
    const html = render([]);
    expect(html).not.toContain('class="badge badge-warning"');
    expect(html).not.toContain("Missing required env var");
  });

  test("no env values ever appear alongside the badge — key names only", () => {
    const html = render(["CLAUDE_CODE_OAUTH_TOKEN"]);
    // The rendered badge must carry only the key name, never a value —
    // there is no value to render here since AgentDetail.missingRequiredEnv
    // is string[] of key names (secrets_in_logs).
    expect(html).not.toContain("secret-value");
  });

  test("XSS: missing env key names are escaped", () => {
    const html = render(['<script>alert("xss")</script>']);
    expect(html).not.toContain('alert("xss")</script>');
    expect(html).toContain("&lt;script&gt;");
  });
});

// ─── renderAgentDetailPage — crons section ───────────────────────────────────

describe("renderAgentDetailPage — crons", () => {
  function render(crons: CronJobItem[]): string {
    return renderAgentDetailPage(
      AGENT,
      {},
      crons,
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("empty crons: 'No system crons configured.' shown", () => {
    const html = render([]);
    expect(html).toContain("No system crons configured.");
  });

  test("empty crons: 'No custom crons yet.' shown", () => {
    const html = render([]);
    expect(html).toContain("No custom crons yet.");
  });

  test("system cron: toggle form action present", () => {
    const html = render([SYSTEM_CRON]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/crons/${SYSTEM_CRON.id}/toggle"`,
    );
  });

  test("system cron: NO delete form (system crons cannot be deleted)", () => {
    const html = render([SYSTEM_CRON]);
    expect(html).not.toContain(
      `action="/admin/agents/${AGENT.id}/crons/${SYSTEM_CRON.id}/delete"`,
    );
  });

  test("custom cron: toggle form action present", () => {
    const html = render([CUSTOM_CRON]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/crons/${CUSTOM_CRON.id}/toggle"`,
    );
  });

  test("custom cron: delete form action present", () => {
    const html = render([CUSTOM_CRON]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/crons/${CUSTOM_CRON.id}/delete"`,
    );
  });

  test("custom cron: full edit form posts to /update with prefilled fields", () => {
    const html = render([CUSTOM_CRON]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/crons/${CUSTOM_CRON.id}/update"`,
    );
    // full edit — schedule, prompt, channel, preCheck all editable
    expect(html).toContain('name="schedule"');
    expect(html).toContain('name="prompt"');
    expect(html).toContain('name="channel"');
    expect(html).toContain('name="preCheck"');
  });

  test("system cron: NO edit form (contents owned by reconcile)", () => {
    const html = render([SYSTEM_CRON]);
    expect(html).not.toContain(
      `action="/admin/agents/${AGENT.id}/crons/${SYSTEM_CRON.id}/update"`,
    );
  });

  test("cron: preCheck column header + value rendered (system cron, read-only)", () => {
    const html = render([SYSTEM_CRON]);
    expect(html).toContain("Pre-check");
    expect(html).toContain("shipwright:check-dev-task.ts");
  });

  test("enabled cron: badge-green and 'enabled' text shown", () => {
    const html = render([SYSTEM_CRON]); // SYSTEM_CRON is enabled
    expect(html).toContain("badge-green");
    expect(html).toContain(">enabled<");
  });

  test("disabled cron: badge-gray and 'disabled' text shown", () => {
    const html = render([CUSTOM_CRON]); // CUSTOM_CRON is disabled
    expect(html).toContain("badge-gray");
    expect(html).toContain(">disabled<");
  });

  test("cron create form action points to /admin/agents/{agentId}/crons", () => {
    const html = render([]);
    expect(html).toContain(`action="/admin/agents/${AGENT.id}/crons"`);
  });

  test("cron schedule is rendered", () => {
    const html = render([CUSTOM_CRON]);
    expect(html).toContain("30 8 * * *");
  });

  test("cron prompt is rendered", () => {
    const html = render([CUSTOM_CRON]);
    expect(html).toContain("Daily standup prompt");
  });

  test("named system cron renders name prefix in prompt cell", () => {
    const html = render([SYSTEM_CRON]);
    expect(html).toContain("health-check:");
    expect(html).toContain("System health check");
  });

  test("XSS: cron schedule is escaped", () => {
    const xssCron: CronJobItem = {
      ...CUSTOM_CRON,
      schedule: "<script>bad()</script>",
    };
    const html = render([xssCron]);
    // The raw XSS payload must not appear unescaped in the output
    expect(html).not.toContain(">bad()<");
    expect(html).toContain("&lt;script&gt;");
  });

  test("XSS: cron prompt is escaped", () => {
    const xssCron: CronJobItem = {
      ...CUSTOM_CRON,
      prompt: "<img src=x onerror=bad()>",
    };
    const html = render([xssCron]);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });

  test("renderCronRow with lastRun: shows relative time and outcome badge", () => {
    // Use a fixed reference time so the test is deterministic at any wall-clock instant.
    const fixedNow = new Date("2024-06-01T12:00:00Z");
    const twoHoursAgo = new Date(fixedNow.getTime() - 2 * 3600 * 1000);
    const cronWithLastRun: CronJobItem = {
      ...CUSTOM_CRON,
      lastRun: {
        startedAt: twoHoursAgo,
        completedAt: new Date(twoHoursAgo.getTime() + 60000),
        skipped: false,
        outcome: "posted",
      },
      runCountToday: 3,
    };
    // Pass now via opts so relativeTime uses a fixed reference — deterministic at any wall-clock instant.
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [cronWithLastRun],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { now: fixedNow, timezone: "UTC" },
    );
    expect(html).toContain("hours ago");
    expect(html).toContain("posted");
    expect(html).toContain("3 runs");
  });

  test("renderCronRow without lastRun: shows 'never'", () => {
    const html = render([CUSTOM_CRON]);
    expect(html).toContain("never");
  });

  test("renderCronRow today count: 1 run (singular)", () => {
    const fixedNow = new Date("2024-06-01T12:00:00Z");
    const twoHoursAgo = new Date(fixedNow.getTime() - 2 * 3600 * 1000);
    const cronWithOneRun: CronJobItem = {
      ...CUSTOM_CRON,
      lastRun: {
        startedAt: twoHoursAgo,
        completedAt: new Date(twoHoursAgo.getTime() + 60000),
        skipped: false,
        outcome: "posted",
      },
      runCountToday: 1,
    };
    // Pass now via opts so relativeTime uses a fixed reference — deterministic at any wall-clock instant.
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [cronWithOneRun],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { now: fixedNow, timezone: "UTC" },
    );
    expect(html).toContain("1 run");
  });

  test("renderCronRow with lastRun skipped: shows 'skipped' badge (not 'unknown')", () => {
    const fixedNow = new Date("2024-06-01T12:00:00Z");
    const twoHoursAgo = new Date(fixedNow.getTime() - 2 * 3600 * 1000);
    const cronWithSkippedRun: CronJobItem = {
      ...CUSTOM_CRON,
      lastRun: {
        startedAt: twoHoursAgo,
        completedAt: new Date(twoHoursAgo.getTime() + 1000),
        skipped: true,
        outcome: null,
      },
      runCountToday: 0,
    };
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [cronWithSkippedRun],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { now: fixedNow, timezone: "UTC" },
    );
    expect(html).toContain(">skipped<");
    expect(html).not.toContain(">unknown<");
  });

  test("System Crons table is wrapped in .data-table-wrapper", () => {
    const html = render([SYSTEM_CRON]);
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>Schedule<\/th>/,
    );
  });

  test("Custom Crons table is wrapped in .data-table-wrapper", () => {
    const html = render([CUSTOM_CRON]);
    // Both System and Custom crons tables share the same header shape —
    // assert there are two independent wrapper+table+Schedule occurrences.
    const matches = html.match(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>Schedule<\/th>/g,
    );
    expect(matches?.length).toBe(2);
  });

  test("System/Custom Crons table has a 'Created' column header", () => {
    const html = render([SYSTEM_CRON]);
    const createdHeaderCount = (
      html.match(/<th class="col-created">Created<\/th>/g) ?? []
    ).length;
    expect(createdHeaderCount).toBeGreaterThanOrEqual(2);
  });

  test("System/Custom Crons table still has 'Last run' column header alongside Created", () => {
    const html = render([SYSTEM_CRON]);
    expect(html).toContain("<th>Last run</th>");
    expect(html).toContain('<th class="col-created">Created</th>');
  });

  test("cron createdAt renders in the Created column", () => {
    const html = render([SYSTEM_CRON]);
    // SYSTEM_CRON.createdAt = 2024-02-01T00:00:00Z formatted en-US/UTC
    expect(html).toContain(
      new Date(SYSTEM_CRON.createdAt).toLocaleDateString("en-US", {
        timeZone: "UTC",
      }),
    );
  });
});

// ─── renderAgentDetailPage — tools section ───────────────────────────────────

describe("renderAgentDetailPage — tools", () => {
  function render(tools: ToolItem[]): string {
    return renderAgentDetailPage(
      AGENT,
      {},
      [],
      tools,
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("empty tools: 'No tools configured.' empty state", () => {
    const html = render([]);
    expect(html).toContain("No tools configured.");
  });

  test("tool pattern is rendered", () => {
    const html = render([TOOL_ENABLED]);
    expect(html).toContain("Bash(git:*)");
  });

  test("toggle form action: /admin/agents/{agentId}/tools/{toolId}/toggle", () => {
    const html = render([TOOL_ENABLED]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/tools/${TOOL_ENABLED.id}/toggle"`,
    );
  });

  test("delete form action: /admin/agents/{agentId}/tools/{toolId}/delete", () => {
    const html = render([TOOL_ENABLED]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/tools/${TOOL_ENABLED.id}/delete"`,
    );
  });

  test("enabled tool: badge-green and 'enabled' text", () => {
    const html = render([TOOL_ENABLED]);
    expect(html).toContain("badge-green");
    expect(html).toContain(">enabled<");
  });

  test("disabled tool: badge-gray and 'disabled' text", () => {
    const html = render([TOOL_DISABLED]);
    expect(html).toContain("badge-gray");
    expect(html).toContain(">disabled<");
  });

  test("add tool form action: /admin/agents/{agentId}/tools", () => {
    const html = render([]);
    expect(html).toContain(`action="/admin/agents/${AGENT.id}/tools"`);
  });

  test("XSS: tool pattern is escaped", () => {
    const xssTool: ToolItem = {
      ...TOOL_ENABLED,
      pattern: "<script>alert(1)</script>",
    };
    const html = render([xssTool]);
    // The raw XSS payload must not appear unescaped in the output
    expect(html).not.toContain(">alert(1)<");
    expect(html).toContain("&lt;script&gt;");
  });

  test("Tools table is wrapped in .data-table-wrapper", () => {
    const html = render([TOOL_ENABLED]);
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>Pattern<\/th>/,
    );
  });

  test("Tools table has a 'Created' column header", () => {
    const html = render([TOOL_ENABLED]);
    expect(html).toContain("<th>Created</th>");
  });

  test("tool createdAt renders in the Created column", () => {
    const html = render([TOOL_ENABLED]);
    expect(html).toContain(
      new Date(TOOL_ENABLED.createdAt).toLocaleDateString("en-US", {
        timeZone: "UTC",
      }),
    );
  });
});

// ─── renderAgentDetailPage — tokens section ──────────────────────────────────

describe("renderAgentDetailPage — tokens", () => {
  function render(tokens: TokenItem[]): string {
    return renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      tokens,
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("empty tokens: 'No tokens created.' empty state", () => {
    const html = render([]);
    expect(html).toContain("No tokens created.");
  });

  test("active token: badge-green and 'Active' shown", () => {
    const html = render([TOKEN_ACTIVE]);
    expect(html).toContain("badge-green");
    expect(html).toContain(">Active<");
  });

  test("token list shows each token's kind (runtime when unset)", () => {
    const html = render([
      { ...TOKEN_ACTIVE, kind: "tools" },
      { ...TOKEN_REVOKED, kind: undefined },
    ]);
    expect(html).toContain("<th>Kind</th>");
    expect(html).toContain("<td>tools</td>");
    expect(html).toContain("<td>runtime</td>");
  });

  test("active token: Revoke form present", () => {
    const html = render([TOKEN_ACTIVE]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/tokens/${TOKEN_ACTIVE.id}/revoke"`,
    );
  });

  test("revoked token: badge-gray and 'Revoked' shown", () => {
    const html = render([TOKEN_REVOKED]);
    expect(html).toContain("badge-gray");
    expect(html).toContain("Revoked");
  });

  test("revoked token: NO revoke form", () => {
    const html = render([TOKEN_REVOKED]);
    expect(html).not.toContain(
      `action="/admin/agents/${AGENT.id}/tokens/${TOKEN_REVOKED.id}/revoke"`,
    );
  });

  test("token create form action: /admin/agents/{agentId}/tokens", () => {
    const html = render([]);
    expect(html).toContain(`action="/admin/agents/${AGENT.id}/tokens"`);
  });

  test("revoke form action: /admin/agents/{agentId}/tokens/{tokenId}/revoke", () => {
    const html = render([TOKEN_ACTIVE]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/tokens/${TOKEN_ACTIVE.id}/revoke"`,
    );
  });

  test("token label is rendered", () => {
    const html = render([TOKEN_ACTIVE]);
    expect(html).toContain("CI token");
  });

  test("null label renders dash placeholder", () => {
    const noLabel: TokenItem = { ...TOKEN_ACTIVE, label: null };
    const html = render([noLabel]);
    // The template renders a grey dash span when label is null
    expect(html).toContain("color:var(--vos-text-faint)");
  });

  test("XSS: token label is escaped", () => {
    const xssToken: TokenItem = {
      ...TOKEN_ACTIVE,
      label: "<script>steal()</script>",
    };
    const html = render([xssToken]);
    // The raw XSS payload must not appear unescaped in the output
    expect(html).not.toContain(">steal()<");
    expect(html).toContain("&lt;script&gt;");
  });

  test("Task Store Tokens table is wrapped in .data-table-wrapper", () => {
    const html = render([TOKEN_ACTIVE]);
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>Label<\/th>/,
    );
  });
});

// ─── renderAgentDetailPage — plugins section ─────────────────────────────────

describe("renderAgentDetailPage — plugins", () => {
  function render(plugins: PluginItem[]): string {
    return renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      plugins,
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("empty plugins: 'No plugins installed.' empty state", () => {
    const html = render([]);
    expect(html).toContain("No plugins installed.");
  });

  test("plugin name is rendered", () => {
    const html = render([PLUGIN_ENABLED]);
    expect(html).toContain("shipwright");
  });

  test("plugin version is rendered when present", () => {
    const html = render([PLUGIN_ENABLED]);
    expect(html).toContain("1.2.3");
  });

  test("null version renders 'latest'", () => {
    const html = render([PLUGIN_DISABLED]); // PLUGIN_DISABLED has version: null
    expect(html).toContain("latest");
  });

  test("enabled plugin: badge-green and 'enabled' text", () => {
    const html = render([PLUGIN_ENABLED]);
    expect(html).toContain("badge-green");
    expect(html).toContain(">enabled<");
  });

  test("disabled plugin: badge-gray and 'disabled' text", () => {
    const html = render([PLUGIN_DISABLED]);
    expect(html).toContain("badge-gray");
    expect(html).toContain(">disabled<");
  });

  test("XSS: plugin name is escaped", () => {
    const xssPlugin: PluginItem = {
      ...PLUGIN_ENABLED,
      name: "<script>bad()</script>",
    };
    const html = render([xssPlugin]);
    // The raw XSS payload must not appear unescaped in the output
    expect(html).not.toContain(">bad()<");
    expect(html).toContain("&lt;script&gt;");
  });

  test("Plugins table is wrapped in .data-table-wrapper", () => {
    const html = render([PLUGIN_ENABLED]);
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table"[^>]*>\s*<thead>\s*<tr>\s*<th>Package<\/th>/,
    );
  });

  test("Plugins table has a 'Created' column header", () => {
    const html = render([PLUGIN_ENABLED]);
    expect(html).toContain("<th>Created</th>");
  });

  test("plugin createdAt renders in the Created column", () => {
    const html = render([PLUGIN_ENABLED]);
    expect(html).toContain(
      new Date(PLUGIN_ENABLED.createdAt).toLocaleDateString("en-US", {
        timeZone: "UTC",
      }),
    );
  });
});

// ─── renderProvisionCompletePage ─────────────────────────────────────────────

describe("renderProvisionCompletePage", () => {
  test("returns a valid HTML document", () => {
    const html = renderProvisionCompletePage(USER_NAME, { success: true });
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<html");
    expect(html).toContain("</html>");
  });

  test("success: shows success alert", () => {
    const html = renderProvisionCompletePage(USER_NAME, {
      success: true,
      agentId: "agent-new",
    });
    expect(html).toContain('class="alert alert-success"');
  });

  test("success: 'View Agent' link includes agentId", () => {
    const html = renderProvisionCompletePage(USER_NAME, {
      success: true,
      agentId: "agent-new",
    });
    expect(html).toContain("View Agent");
    expect(html).toContain("/admin/agents/agent-new");
  });

  test("success without agentId: no 'View Agent' link", () => {
    const html = renderProvisionCompletePage(USER_NAME, { success: true });
    expect(html).not.toContain("View Agent");
  });

  test("failure: shows error alert", () => {
    const html = renderProvisionCompletePage(USER_NAME, {
      success: false,
      error: "Provisioning failed: bad token",
    });
    expect(html).toContain('class="alert alert-error"');
    expect(html).toContain("Provisioning failed: bad token");
  });

  test("failure: shows 'Try again' link", () => {
    const html = renderProvisionCompletePage(USER_NAME, { success: false });
    expect(html).toContain("Try again");
    expect(html).toContain("/admin/provision");
  });

  test("failure with no error: shows default 'Provisioning failed.' message", () => {
    const html = renderProvisionCompletePage(USER_NAME, { success: false });
    expect(html).toContain("Provisioning failed.");
  });

  test("XSS: error message is escaped", () => {
    const html = renderProvisionCompletePage(USER_NAME, {
      success: false,
      error: "<script>steal()</script>",
    });
    expect(html).not.toContain("<script>steal()</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  test("XSS: agentId in View Agent link is escaped", () => {
    const html = renderProvisionCompletePage(USER_NAME, {
      success: true,
      agentId: '"><script>xss()</script>',
    });
    expect(html).not.toContain('"><script>xss()</script>');
    expect(html).toContain("&lt;script&gt;");
  });
});

// ─── renderAgentDetailPage — repos section ───────────────────────────────────

describe("renderAgentDetailPage — repos", () => {
  function render(repos: string[]): string {
    const agent: AgentDetail = { ...AGENT, repos };
    return renderAgentDetailPage(
      agent,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("renders empty repos state", () => {
    const html = render([]);
    expect(html).toContain("No repos configured.");
  });

  test("renders repos list", () => {
    const html = render(["my-org/my-repo"]);
    expect(html).toContain("my-org/my-repo");
  });

  test("repos section has add form", () => {
    const html = render([]);
    expect(html).toContain(`action="/admin/agents/${AGENT.id}/repos/add"`);
    expect(html).toContain('name="repo"');
  });

  test("repos section has remove button for existing repo", () => {
    const html = render(["my-org/my-repo"]);
    expect(html).toContain(`action="/admin/agents/${AGENT.id}/repos/delete"`);
    expect(html).toContain('value="my-org/my-repo"');
  });

  test("Repos table is wrapped in .data-table-wrapper", () => {
    const html = render(["my-org/my-repo"]);
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>Repo<\/th>/,
    );
  });
});

// ─── renderAgentDetailPage — author allowlist section ────────────────────────

describe("renderAgentDetailPage — author allowlist", () => {
  function render(authorAllowlist: string[]): string {
    const agent: AgentDetail = { ...AGENT, authorAllowlist };
    return renderAgentDetailPage(
      agent,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("renders empty author allowlist state", () => {
    const html = render([]);
    expect(html).toContain("No author allowlist entries configured.");
  });

  test("renders author allowlist list", () => {
    const html = render(["octocat"]);
    expect(html).toContain("octocat");
  });

  test("card title reads 'Author allowlist (review)'", () => {
    const html = render([]);
    expect(html).toContain(
      '<div class="card-title">Author allowlist (review)</div>',
    );
  });

  test("author allowlist section has add form", () => {
    const html = render([]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/review-author-allowlist/add"`,
    );
    expect(html).toContain('name="login"');
  });

  test("author allowlist section has remove button for existing login", () => {
    const html = render(["octocat"]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/review-author-allowlist/delete"`,
    );
    expect(html).toContain('value="octocat"');
  });

  test("Author allowlist table is wrapped in .data-table-wrapper", () => {
    const html = render(["octocat"]);
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>GitHub login<\/th>/,
    );
  });
});

// ─── renderAgentDetailPage — patch author allowlist section ──────────────────

describe("renderAgentDetailPage — patch author allowlist", () => {
  function render(patchAuthorAllowlist: string[]): string {
    const agent: AgentDetail = { ...AGENT, patchAuthorAllowlist };
    return renderAgentDetailPage(
      agent,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
  }

  test("renders empty patch author allowlist state", () => {
    const html = render([]);
    expect(html).toContain("No patch author allowlist entries configured.");
  });

  test("renders patch author allowlist list", () => {
    const html = render(["octocat"]);
    expect(html).toContain("octocat");
  });

  test("card title reads 'Author allowlist (patch)'", () => {
    const html = render([]);
    expect(html).toContain(
      '<div class="card-title">Author allowlist (patch)</div>',
    );
  });

  test("patch author allowlist section has add form", () => {
    const html = render([]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/patch-author-allowlist/add"`,
    );
    expect(html).toContain('name="login"');
  });

  test("patch author allowlist section has remove button for existing login", () => {
    const html = render(["octocat"]);
    expect(html).toContain(
      `action="/admin/agents/${AGENT.id}/patch-author-allowlist/delete"`,
    );
    expect(html).toContain('value="octocat"');
  });

  test("patch author allowlist table is wrapped in .data-table-wrapper", () => {
    const html = render(["octocat"]);
    expect(html).toMatch(
      /<div class="data-table-wrapper">\s*<table class="data-table">\s*<thead>\s*<tr>\s*<th>GitHub login<\/th>/,
    );
  });
});

// ─── renderAgentDetailPage — per-section pages (SGL-1.2) ─────────────────────

describe("renderAgentDetailPage — sections", () => {
  function render(
    section: (typeof AGENT_SECTIONS)[number] | undefined,
    opts?: Parameters<typeof renderAgentDetailPage>[9],
    isAdmin = true,
  ): string {
    return renderAgentDetailSection(
      AGENT,
      {},
      [SYSTEM_CRON, CUSTOM_CRON],
      [TOOL_ENABLED, TOOL_DISABLED],
      [TOKEN_ACTIVE, TOKEN_REVOKED],
      [PLUGIN_ENABLED, PLUGIN_DISABLED],
      [
        {
          id: "m1",
          email: "member@example.com",
          createdAt: new Date("2025-01-01"),
        },
      ],
      USER_NAME,
      isAdmin,
      {
        timezone: "UTC",
        extensionCardsHtml: ['<div id="ext-header">H</div>'],
        sectionCardsHtml: { environment: ['<div id="ext-config">C</div>'] },
        ...(section ? { section } : {}),
        ...opts,
      },
    );
  }

  test("agentSectionPath: general is the bare agent path, others append the section", () => {
    expect(agentSectionPath("a b")).toBe("/admin/agents/a%20b");
    expect(agentSectionPath("a1", "general")).toBe("/admin/agents/a1");
    expect(agentSectionPath("a1", "automation")).toBe(
      "/admin/agents/a1/automation",
    );
  });

  test("agentSectionPath: appends encoded query params and skips undefined", () => {
    expect(agentSectionPath("a1", "general", { error: "x y" })).toBe(
      "/admin/agents/a1?error=x%20y",
    );
    expect(
      agentSectionPath("a1", "connections", {
        success: "ok",
        warning: "a&b=c",
      }),
    ).toBe("/admin/agents/a1/connections?success=ok&warning=a%26b%3Dc");
    expect(agentSectionPath("a1", "tools", { error: undefined })).toBe(
      "/admin/agents/a1/tools",
    );
    expect(agentSectionPath("a1", "automation", {})).toBe(
      "/admin/agents/a1/automation",
    );
  });

  test("settingsRedirectSection: Slack form goes to connections, policy form to policy", () => {
    const slack = new FormData();
    slack.set("restrictSlackToMembers", "false");
    expect(settingsRedirectSection(slack)).toBe("connections");
    const policy = new FormData();
    policy.set("minConfidence", "70");
    expect(settingsRedirectSection(policy)).toBe("policy");
  });

  test("defaults to Overview", () => {
    expect(render(undefined)).toBe(render("general"));
  });

  test("Overview: header info, Sync Manifest, stat strip, header extension cards, Danger zone", () => {
    const html = render("general");
    expect(html).toContain("Sync Manifest");
    expect(html).toContain('class="stat-strip"');
    expect(html).toContain('id="ext-header"');
    expect(html).toContain('class="settings-danger-zone"');
    expect(html).toContain("Danger Zone");
    expect(html).not.toContain("Cron Jobs");
    expect(html).not.toContain('id="env-vars"');
    expect(html).not.toContain('id="ext-config"');
    expect(html).not.toContain("Agent Policy");
    expect(html).toContain("Runtime:");
    expect(html).toContain("Type:");
  });

  test("Overview: Runtime shows self-hosted or in-cluster from agent.selfHosted", () => {
    const runtimeOf = (selfHosted: boolean): string | undefined => {
      const html = renderAgentDetailSection(
        { ...AGENT, selfHosted },
        {},
        [],
        [],
        [],
        [],
        [],
        USER_NAME,
        true,
        { timezone: "UTC", section: "general" },
      );
      return html.match(
        /<span data-agent-runtime[^>]*>Runtime: <span class="mono">([^<]*)<\/span>/,
      )?.[1];
    };
    expect(runtimeOf(true)).toBe("self-hosted");
    expect(runtimeOf(false)).toBe("in-cluster");
  });

  test("Overview: Danger zone is last, after the stat strip", () => {
    const html = render("general");
    expect(html.indexOf("Danger Zone")).toBeGreaterThan(
      html.indexOf('class="stat-strip"'),
    );
  });

  test("Overview: Danger zone hidden when canManage is false", () => {
    const html = render("general", { canManage: false }, false);
    expect(html).not.toContain("Danger Zone");
  });

  test("Automation renders only the cron jobs card", () => {
    const html = render("automation");
    expect(html).toContain('<div class="card-title">Cron Jobs');
    expect(html).toContain('action="/admin/agents/agent-123/crons"');
    expect(html).not.toContain('class="stat-strip"');
    expect(html).not.toContain("Danger Zone");
    expect(html).not.toContain('id="env-vars"');
    expect(html).not.toContain("Agent Policy");
  });

  test("Environment & repos renders env vars, repos and config extension cards, no policy", () => {
    const html = render("environment");
    const idx = [
      'id="env-vars"',
      '<div class="card-title">Repos',
      'id="ext-config"',
    ].map((m) => html.indexOf(m));
    expect(idx.every((i) => i > -1)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    expect(html).not.toContain("Cron Jobs");
    expect(html).not.toContain('class="stat-strip"');
    expect(html).not.toContain("Danger Zone");
    expect(html).not.toContain('id="ext-header"');
    expect(html).not.toContain('<div class="card-title">Agent Policy');
    expect(html).not.toContain('<div class="card-title">Tools');
  });

  test("Policy renders only the Agent Policy card", () => {
    const html = render("policy");
    expect(html).toContain('<div class="card-title">Agent Policy');
    expect(html).toContain('action="/admin/agents/agent-123/settings"');
    expect(html).not.toContain('id="env-vars"');
    expect(html).not.toContain("Danger Zone");
    expect(html).not.toContain("Task Store Tokens");
  });

  test("Overview holds the Agent template card, no other tab does", () => {
    const withTpl = { template: { detached: false } };
    for (const section of AGENT_SECTIONS) {
      const html = render(section, withTpl);
      const has = html.includes("template/detach");
      expect(has).toBe(section === "general");
    }
  });

  test("no tab names a retired section", () => {
    for (const section of AGENT_SECTIONS) {
      const html = render(section);
      expect(html).not.toContain("Configuration tab");
      expect(html).not.toContain("Extensions tab");
      expect(html).not.toContain("/agent-123/configuration");
      expect(html).not.toContain("/agent-123/extensions");
    }
  });

  test("section list and labels", () => {
    expect([...AGENT_SECTIONS]).toEqual([
      "general",
      "automation",
      "connections",
      "environment",
      "tools",
      "policy",
    ]);
  });

  test("Overview renders the People card and the task store tokens", () => {
    const html = render("general");
    expect(html).toContain('<div class="card-title">People');
    expect(html).toContain("Owner email");
    expect(html).toContain("member@example.com");
    expect(html).toContain('action="/admin/agents/agent-123/members"');
    expect(html).toContain("Task Store Tokens");
    expect(html).toContain('action="/admin/agents/agent-123/tokens"');
    expect(html).not.toContain('<div class="card-title">Slack</div>');
  });

  test("Connections renders Slack and GitHub", () => {
    const html = render("connections");
    expect(html).toContain('<div class="card-title">Slack</div>');
    expect(html).toContain('<div class="card-title">GitHub</div>');
    expect(html).not.toContain('<div class="card-title">Slack access</div>');
    expect(html).not.toContain("Task Store Tokens");
    expect(html).not.toContain('<div class="card-title">Tools');
    expect(html).not.toContain("Cron Jobs");
  });

  test("Policy renders the agent policy and both author allowlists", () => {
    const html = render("policy");
    expect(html).toContain('<div class="card-title">Agent Policy');
    expect(html).toContain(
      'action="/admin/agents/agent-123/review-author-allowlist/add"',
    );
    expect(html).toContain(
      'action="/admin/agents/agent-123/patch-author-allowlist/add"',
    );
  });

  test("members and connections are hidden when canManage is false", () => {
    const overview = render("general", { canManage: false }, false);
    expect(overview).not.toContain('action="/admin/agents/agent-123/members"');
    expect(overview).not.toContain("member@example.com");
    expect(overview).toContain("Task Store Tokens");
    const connections = render("connections", { canManage: false }, false);
    expect(connections).not.toContain('<div class="card-title">Slack</div>');
    expect(connections).not.toContain('<div class="card-title">GitHub</div>');
    expect(connections).not.toContain("connect-github");
  });

  test("Tools & plugins renders tools, plugins, marketplaces and no MCP card", () => {
    const html = render("tools", { mcpServers: [] });
    expect(html).toContain('action="/admin/agents/agent-123/tools"');
    expect(html).toContain('action="/admin/agents/agent-123/plugins"');
    expect(html).toContain('action="/admin/agents/agent-123/marketplaces"');
    expect(html).toContain('<div class="card-title">Tools');
    expect(html).toContain('<div class="card-title">Plugins');
    expect(html).toContain('<div class="card-title">Marketplaces</div>');
    expect(html).not.toContain('id="mcp-servers-card"');
    expect(html).not.toContain("Task Store Tokens");
  });

  test("a retired section option renders the tab that now holds its cards", () => {
    for (const [retired, now] of [
      ["access", "connections"],
      ["integrations", "tools"],
    ] as const) {
      const html = renderAgentDetailSection(
        AGENT,
        {},
        [],
        [],
        [],
        [],
        [],
        USER_NAME,
        true,
        { section: retired },
      );
      expect(html).toContain(
        `href="${agentSectionPath("agent-123", now)}" aria-current="page"`,
      );
    }
  });

  test("sidebar lists all six sections with the current one active", () => {
    for (const section of AGENT_SECTIONS) {
      const html = render(section);
      for (const label of [
        "Overview",
        "Automation",
        "Environment &amp; repos",
        "Connections",
        "Tools &amp; plugins",
        "Policy",
      ]) {
        expect(html).toContain(`>${label}</a>`);
      }
      const active = html.match(
        /<a class="settings-nav-link" href="([^"]*)" aria-current="page"/,
      );
      expect(active?.[1]).toBe(agentSectionPath("agent-123", section));
    }
  });

  test("alerts render on every section", () => {
    for (const section of AGENT_SECTIONS) {
      expect(render(section, { error: "boom" })).toContain("boom");
    }
  });
});

// ─── renderAgentDetailPage — stat strip (AGA-1.2) ────────────────────────────

describe("renderAgentDetailPage — stat strip", () => {
  function render(opts?: Parameters<typeof renderAgentDetailPage>[9]): string {
    return renderAgentDetailPage(
      AGENT,
      {},
      [SYSTEM_CRON, CUSTOM_CRON],
      [TOOL_ENABLED, TOOL_DISABLED],
      [TOKEN_ACTIVE, TOKEN_REVOKED],
      [PLUGIN_ENABLED, PLUGIN_DISABLED],
      [
        {
          id: "m1",
          email: "member@example.com",
          createdAt: new Date("2025-01-01"),
        },
      ],
      USER_NAME,
      true,
      { timezone: "UTC", ...opts },
    );
  }

  test("stat strip renders exactly 4 stat tiles", () => {
    const html = render();
    const tiles = html.match(/<div class="stat-tile"[^>]*>/g) ?? [];
    expect(tiles).toHaveLength(4);
  });

  test("stat tiles appear in order: crons active, missing env vars, members, repos", () => {
    const html = render();
    const cronsIndex = html.indexOf(
      '<div class="stat-tile-label">crons active</div>',
    );
    const envIndex = html.indexOf(
      '<div class="stat-tile-label">missing env vars</div>',
    );
    const membersIndex = html.indexOf(
      '<div class="stat-tile-label">members</div>',
    );
    const reposIndex = html.indexOf('<div class="stat-tile-label">repos</div>');

    expect(cronsIndex).toBeGreaterThan(-1);
    expect(envIndex).toBeGreaterThan(-1);
    expect(membersIndex).toBeGreaterThan(-1);
    expect(reposIndex).toBeGreaterThan(-1);
    expect(cronsIndex < envIndex).toBe(true);
    expect(envIndex < membersIndex).toBe(true);
    expect(membersIndex < reposIndex).toBe(true);
  });

  test("crons-active count equals enabled rows across system and custom cron tables", () => {
    // SYSTEM_CRON is enabled: true, CUSTOM_CRON is enabled: false
    // So 1 enabled total
    const html = render();
    expect(html).toMatch(
      /<div class="stat-tile"[^>]*>[\s\S]*?crons active[\s\S]*?<span[^>]*>\s*1\s*<\/span>/,
    );
  });

  test("crons-active count correctly reflects enabled crons from different configurations", () => {
    // Test with multiple enabled/disabled crons
    const enabledCron: CronJobItem = {
      ...SYSTEM_CRON,
      id: "cron-sys-2",
      enabled: true,
    };
    const disabledCron: CronJobItem = {
      ...CUSTOM_CRON,
      id: "cron-custom-2",
      enabled: false,
    };
    const html = renderAgentDetailPage(
      AGENT,
      {},
      [SYSTEM_CRON, enabledCron, CUSTOM_CRON, disabledCron],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    // Should have 2 enabled crons (SYSTEM_CRON and enabledCron)
    expect(html).toMatch(
      /<div class="stat-tile"[^>]*>[\s\S]*?crons active[\s\S]*?<span[^>]*>\s*2\s*<\/span>/,
    );
  });

  test("missing-env-vars count equals agent.missingRequiredEnv.length", () => {
    const html = render();
    // AGENT fixture has missingRequiredEnv: []
    expect(html).toMatch(
      /<div class="stat-tile"[^>]*>[\s\S]*?missing env vars[\s\S]*?<span[^>]*>\s*0\s*<\/span>/,
    );
  });

  test("missing-env-vars count shows correct value when missingRequiredEnv is non-empty", () => {
    const agent: AgentDetail = {
      ...AGENT,
      missingRequiredEnv: ["GH_TOKEN", "SLACK_APP_TOKEN"],
    };
    const html = renderAgentDetailPage(
      agent,
      {},
      [SYSTEM_CRON, CUSTOM_CRON],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    expect(html).toMatch(
      /<div class="stat-tile"[^>]*>[\s\S]*?missing env vars[\s\S]*?<span[^>]*>\s*2\s*<\/span>/,
    );
  });

  test.each([
    ["codex missing its key", ["CODEX_API_KEY"], 1],
    [
      "claude missing the any-of group",
      ["CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY"],
      1,
    ],
    ["codex or claude satisfied", [], 0],
  ])(
    "missing-env-vars count under each runtime: %s",
    (_name, missing, count) => {
      const html = renderAgentDetailPage(
        { ...AGENT, missingRequiredEnv: missing },
        {},
        [],
        [],
        [],
        [],
        [],
        USER_NAME,
        true,
        { timezone: "UTC" },
      );
      expect(html).toMatch(
        new RegExp(
          `<div class="stat-tile[^"]*"[^>]*>[\\s\\S]*?missing env vars[\\s\\S]*?<span[^>]*>\\s*${count}\\s*</span>`,
        ),
      );
    },
  );

  test("members count equals members array length", () => {
    const html = render();
    // render() passes 1 member
    expect(html).toMatch(
      /<div class="stat-tile"[^>]*>[\s\S]*?members[\s\S]*?<span[^>]*>\s*1\s*<\/span>/,
    );
  });

  test("repos count equals agent.repos.length", () => {
    const agent: AgentDetail = {
      ...AGENT,
      repos: ["owner/repo1", "owner/repo2", "owner/repo3"],
    };
    const html = renderAgentDetailPage(
      agent,
      {},
      [SYSTEM_CRON, CUSTOM_CRON],
      [],
      [],
      [],
      [
        {
          id: "m1",
          email: "member@example.com",
          createdAt: new Date("2025-01-01"),
        },
      ],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    expect(html).toMatch(
      /<div class="stat-tile"[^>]*>[\s\S]*?repos[\s\S]*?<span[^>]*>\s*3\s*<\/span>/,
    );
  });

  test("missing-env-vars tile has warning styling when count > 0", () => {
    const agent: AgentDetail = {
      ...AGENT,
      missingRequiredEnv: ["GH_TOKEN"],
    };
    const html = renderAgentDetailPage(
      agent,
      {},
      [SYSTEM_CRON, CUSTOM_CRON],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC" },
    );
    // Should contain warning class styling
    expect(html).toMatch(/stat-tile-warning[\s\S]*?missing env vars/);
  });

  test("missing-env-vars tile has default styling when count is 0", () => {
    const html = render();
    // AGENT fixture has empty missingRequiredEnv
    const tileSectionMatch = html.match(
      /<div class="stat-tile"[^>]*>[\s\S]*?missing env vars[\s\S]*?<\/div>\s*<\/div>/,
    );
    expect(tileSectionMatch).not.toBeNull();
    // Should NOT have stat-tile-warning class
    const tileSection = tileSectionMatch?.[0] ?? "";
    expect(tileSection).not.toContain("stat-tile-warning");
  });

  test("CSS: .stat-strip and .stat-tile classes exist in baseStyles", () => {
    const styles = baseStyles();
    expect(styles).toContain(".stat-strip");
    expect(styles).toContain(".stat-tile");
  });

  test("CSS: .stat-tile-warning class exists for warning styling", () => {
    const styles = baseStyles();
    expect(styles).toContain(".stat-tile-warning");
  });
});

// ─── renderAdminToolbar — active nav highlight ────────────────────────────────

describe("renderAdminToolbar — active nav highlight", () => {
  test("activePath /admin/agents: Agents link is active", () => {
    const html = renderAdminToolbar(USER_NAME, "/admin/agents");
    expect(html).toContain('href="/admin/agents" class="vos-nav-link active"');
  });

  test("activePath sub-path /admin/agents/agent-id: Agents link is still active (startsWith)", () => {
    const html = renderAdminToolbar(USER_NAME, "/admin/agents/agent-id");
    expect(html).toContain('href="/admin/agents" class="vos-nav-link active"');
  });

  test("activePath '' (default): neither link is active", () => {
    const html = renderAdminToolbar(USER_NAME);
    expect(html).not.toContain('class="vos-nav-link active"');
    expect(html).toContain('href="/admin/agents" class="vos-nav-link"');
  });
});

// ─── renderChatPage ───────────────────────────────────────────────────────────

describe("renderChatPage", () => {
  const AGENTS = [
    { id: "agent-1", name: "Agent One" },
    { id: "agent-2", name: "Agent Two" },
  ];

  const THREADS: ChatThread[] = [
    {
      id: "thread-1",
      agentId: "agent-1",
      title: "First Thread",
      memberId: null,
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
    },
  ];

  test("renders agent selector", () => {
    const html = renderChatPage(AGENTS, undefined, null, "alice");
    expect(html).toContain("Agent One");
    expect(html).toContain("Agent Two");
  });

  test("degraded mode: renders not-configured notice when threads is null", () => {
    const html = renderChatPage(AGENTS, "agent-1", null, "alice");
    expect(html).toContain("SHIPWRIGHT_CHAT_SERVICE_URL");
  });

  test("renders thread list when threads are provided", () => {
    const html = renderChatPage(AGENTS, "agent-1", THREADS, "alice");
    expect(html).toContain("First Thread");
  });

  test("responsive: page includes a @media CSS rule for mobile", () => {
    const html = renderChatPage(AGENTS, "agent-1", THREADS, "alice");
    expect(html).toContain("@media");
  });

  test("responsive: layout wrapper has chat-list-layout class", () => {
    const html = renderChatPage(AGENTS, "agent-1", THREADS, "alice");
    expect(html).toContain("chat-list-layout");
  });
});

// ─── Chat authorship rendering (Feature 3) ───────────────────────────────────

describe("chat authorship rendering", () => {
  const BASE: ChatMessage = {
    id: "msg-a",
    threadId: "thread-a",
    role: "user",
    body: "is the release blocked?",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  test("an MCP message shows the author name and the via MCP marker", () => {
    const html = renderChatMessageBubble({
      ...BASE,
      authorName: "Sam Lee",
      authorEmail: "sam@example.com",
      origin: "mcp",
    });
    expect(html).toContain("chat-bubble-author");
    expect(html).toContain("Sam Lee");
    expect(html).toContain("chat-origin-marker");
    expect(html).toContain("via MCP");
  });

  test("HTML in an author name is escaped", () => {
    const html = renderChatMessageBubble({
      ...BASE,
      authorName: '<img src=x onerror="alert(1)">',
      origin: "mcp",
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  test("a console message shows the author email when no name is stored, without the MCP marker", () => {
    const html = renderChatMessageBubble({
      ...BASE,
      authorEmail: "sam@example.com",
      origin: "console",
    });
    expect(html).toContain("sam@example.com");
    expect(html).not.toContain("via MCP");
  });

  test("an unauthored message renders no author or origin marker", () => {
    const html = renderChatMessageBubble(BASE);
    expect(html).not.toContain("chat-bubble-author");
    expect(html).not.toContain("chat-origin-marker");
  });

  const THREAD: ChatThread = {
    id: "thread-a",
    agentId: "agent-1",
    title: "Release",
    memberId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    lastActivityAt: "2024-01-02T03:04:05.000Z",
    createdByEmail: "<b>sam</b>@example.com",
    origin: "mcp",
  };

  test("the thread list shows creator, origin and last activity, escaped", () => {
    const html = renderChatPage(
      [{ id: "agent-1", name: "Agent One" }],
      "agent-1",
      [THREAD],
      "alice",
    );
    expect(html).toContain("thread-pane-meta");
    expect(html).toContain("by &lt;b&gt;sam&lt;/b&gt;@example.com");
    expect(html).not.toContain("<b>sam</b>");
    expect(html).toContain("via MCP");
    expect(html).toContain(
      escapeForTest(new Date("2024-01-02T03:04:05.000Z").toLocaleString()),
    );
  });

  test("the thread-page sidebar shows the same creator and activity line", () => {
    const html = renderChatThreadPage(
      "agent-1",
      THREAD,
      [BASE],
      [THREAD],
      "alice",
    );
    expect(html).toContain("thread-pane-meta");
    expect(html).toContain("by &lt;b&gt;sam&lt;/b&gt;@example.com");
  });

  test("a thread without creator or activity renders no meta line", () => {
    const html = renderChatPage(
      [{ id: "agent-1", name: "Agent One" }],
      "agent-1",
      [{ ...THREAD, createdByEmail: null, origin: null, lastActivityAt: null }],
      "alice",
    );
    expect(html).not.toContain("thread-pane-meta");
  });
});

function escapeForTest(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── renderChatThreadPage ─────────────────────────────────────────────────────

describe("renderChatThreadPage", () => {
  const THREAD: ChatThread = {
    id: "thread-abc",
    agentId: "agent-xyz",
    title: "My Test Thread",
    memberId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };

  const USER_MSG: ChatMessage = {
    id: "msg-1",
    threadId: "thread-abc",
    role: "user",
    body: "Hello, agent!",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  const ASSISTANT_MSG: ChatMessage = {
    id: "msg-2",
    threadId: "thread-abc",
    role: "assistant",
    body: "Here is **bold text** and `inline code`.",
    createdAt: "2024-01-01T00:01:00.000Z",
    claimedBy: null,
    repliedAt: "2024-01-01T00:01:05.000Z",
    tokens: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    costUsd: 0.001,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  const ERROR_MSG: ChatMessage = {
    id: "msg-3",
    threadId: "thread-abc",
    role: "assistant",
    body: "",
    createdAt: "2024-01-01T00:02:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: "rate-limited",
    attachmentFilename: null,
    attachmentSize: null,
  };

  test("degraded mode: renders not-configured notice when thread is null", () => {
    const html = renderChatThreadPage("agent-xyz", null, null, "alice");
    expect(html.toLowerCase()).toMatch(/not configured|unavailable|degraded/);
  });

  test("ids cannot close the inline script element", () => {
    const hostile = "</script><script>alert(1)</script>";
    const html = renderChatThreadPage(
      hostile,
      { ...THREAD, id: hostile },
      [USER_MSG],
      "alice",
    );
    expect(html).not.toContain("<script>alert(1)");
    const escaped = JSON.stringify(hostile).replaceAll("<", "\\u003c");
    expect(html).toContain(`var agentId = ${escaped};`);
    expect(html).toContain(`var threadId = ${escaped};`);
  });

  test("renders thread title in page", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    expect(html).toContain("My Test Thread");
  });

  test("renders user message body", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    expect(html).toContain("Hello, agent!");
  });

  test("user messages are right-aligned with indigo/blue background", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    // right-aligned and indigo/blue background (#eef2ff)
    expect(html).toContain("#eef2ff");
    expect(html).toContain("flex-end");
  });

  test("assistant messages are left-aligned with green background", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [ASSISTANT_MSG],
      "alice",
    );
    expect(html).toContain("var(--vos-success-bg)");
    expect(html).toContain("flex-start");
  });

  test("assistant messages render markdown: bold text becomes <strong>", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [ASSISTANT_MSG],
      "alice",
    );
    expect(html).toContain("<strong>bold text</strong>");
  });

  test("assistant messages render markdown: inline code becomes <code>", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [ASSISTANT_MSG],
      "alice",
    );
    expect(html).toContain("<code>inline code</code>");
  });

  test("errorKind rate-limited shows human-readable error state", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [ERROR_MSG],
      "alice",
    );
    expect(html).toContain("Rate limited");
  });

  test("errorKind message renders a red/error badge or indicator", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [ERROR_MSG],
      "alice",
    );
    // should have some red / error styling
    expect(html.toLowerCase()).toMatch(/error|#ef4444|#fee2e2|#b91c1c|#dc2626/);
  });

  test("errorKind cancelled renders a human-readable 'Cancelled' badge", () => {
    const msg: ChatMessage = { ...ERROR_MSG, errorKind: "cancelled" };
    const html = renderChatThreadPage("agent-xyz", THREAD, [msg], "alice");
    expect(html).toContain("Cancelled");
  });

  test("errorKind incomplete renders a human-readable 'Incomplete' badge", () => {
    const msg: ChatMessage = { ...ERROR_MSG, errorKind: "incomplete" };
    const html = renderChatThreadPage("agent-xyz", THREAD, [msg], "alice");
    expect(html).toContain("Incomplete");
  });

  test("errorKind stalled renders a human-readable 'Stalled' badge", () => {
    const msg: ChatMessage = { ...ERROR_MSG, errorKind: "stalled" };
    const html = renderChatThreadPage("agent-xyz", THREAD, [msg], "alice");
    expect(html).toContain("Stalled");
  });

  test("cancelled/incomplete/stalled errorKinds render a Retry action wired to resend the originating user message", () => {
    for (const kind of ["cancelled", "incomplete", "stalled"]) {
      const errMsg: ChatMessage = { ...ERROR_MSG, errorKind: kind };
      const html = renderChatThreadPage(
        "agent-xyz",
        THREAD,
        [USER_MSG, errMsg],
        "alice",
      );
      expect(html).toContain("Retry");
      expect(html).toContain('class="chat-retry-btn"');
      expect(html).toContain(`data-retry-body="${USER_MSG.body}"`);
    }
  });

  test("Retry action is omitted when there is no preceding user message to resend", () => {
    const errMsg: ChatMessage = { ...ERROR_MSG, errorKind: "cancelled" };
    const html = renderChatThreadPage("agent-xyz", THREAD, [errMsg], "alice");
    // The inline JS statically wires up any '.chat-retry-btn' elements that
    // exist, so it always contains the class name — assert no button element
    // with that class was actually rendered into the message markup instead.
    expect(html).not.toContain('class="chat-retry-btn"');
  });

  test("Retry click handler resends the button's data-retry-body via the shared send path", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG, { ...ERROR_MSG, errorKind: "stalled" }],
      "alice",
    );
    expect(html).toContain("querySelectorAll('.chat-retry-btn')");
    expect(html).toContain("getAttribute('data-retry-body')");
    expect(html).toContain("sendText(body, null)");
  });

  test("empty thread shows empty state message", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [], "alice");
    expect(html).toContain("No messages");
  });

  test("page includes messages-container element for JS polling", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    expect(html).toContain("messages-container");
  });

  test("page includes the live status bubble id in the inline JS", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    expect(html).toContain("live-status-bubble");
  });

  test("page includes send-btn id for send button", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    expect(html).toContain("send-btn");
  });

  test("page includes messages.json polling endpoint reference in JS", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    expect(html).toContain("messages.json");
  });

  test("page's poll loop uses the CFB-2.3 stall/absolute-max model, not the old poll-count timeouts", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    // The new millisecond-based model replaces the old poll-count constants.
    expect(html).toContain("STALL_WARN_AFTER_MS");
    expect(html).toContain("ABSOLUTE_MAX_MS");
    expect(html).not.toContain("IDLE_TIMEOUT_POLLS");
    expect(html).not.toContain("ABSOLUTE_MAX_POLLS");
  });

  test("XSS: user message body is escaped", () => {
    const xssMsg: ChatMessage = {
      ...USER_MSG,
      body: '<script>alert("xss")</script>',
    };
    const html = renderChatThreadPage("agent-xyz", THREAD, [xssMsg], "alice");
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain("&lt;script&gt;");
  });

  test("renders [upload:/path/file] marker as artifact badge with filename", () => {
    const msgWithUpload: ChatMessage = {
      ...ASSISTANT_MSG,
      body: "Here is the report [upload:/tmp/report.pdf]",
    };
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [msgWithUpload],
      "alice",
    );
    // [upload:...] should be stripped from body text
    expect(html).not.toContain("[upload:");
    // Filename "report.pdf" should appear (not the full path)
    expect(html).toContain("report.pdf");
    // Should show as a badge (check for artifact/attachment styling)
    expect(html).toContain("📎");
  });

  test("renders [plan:url] marker as clickable link", () => {
    const msgWithPlan: ChatMessage = {
      ...ASSISTANT_MSG,
      body: "See the plan [plan:https://example.com/plan]",
    };
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [msgWithPlan],
      "alice",
    );
    // [plan:...] should be stripped from body text
    expect(html).not.toContain("[plan:");
    // Should render as a link
    expect(html).toContain("href=");
    expect(html).toContain("https://example.com/plan");
    // Should show link text
    expect(html).toContain("View plan");
  });

  test("strips [silent] marker from displayed text", () => {
    const msgWithSilent: ChatMessage = {
      ...ASSISTANT_MSG,
      body: "All done [silent]",
    };
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [msgWithSilent],
      "alice",
    );
    expect(html).not.toContain("[silent]");
    expect(html).toContain("All done");
  });

  test("strips [react:emoji] marker from displayed text", () => {
    const msgWithReact: ChatMessage = {
      ...ASSISTANT_MSG,
      body: "Great work [react:thumbsup]",
    };
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [msgWithReact],
      "alice",
    );
    expect(html).not.toContain("[react:");
    expect(html).not.toContain("thumbsup");
    expect(html).toContain("Great work");
  });

  test("strips [speak:text] marker from displayed text", () => {
    const msgWithSpeak: ChatMessage = {
      ...ASSISTANT_MSG,
      body: "Done with the task [speak:all work complete]",
    };
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [msgWithSpeak],
      "alice",
    );
    expect(html).not.toContain("[speak:");
    expect(html).not.toContain("all work complete");
    expect(html).toContain("Done with the task");
  });

  test("HTML-escapes marker content (XSS protection on paths/URLs)", () => {
    const msgWithXss: ChatMessage = {
      ...ASSISTANT_MSG,
      body: "File saved [upload:/tmp/file<script>.pdf]",
    };
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [msgWithXss],
      "alice",
    );
    // The raw XSS payload must not appear verbatim
    expect(html).not.toContain("file<script>.pdf");
    // Should still show the filename (escaped)
    expect(html).toContain("&lt;script&gt;");
  });

  test("handles multiple markers in one message", () => {
    const msgWithMultiple: ChatMessage = {
      ...ASSISTANT_MSG,
      body: "Report: [upload:/tmp/report.pdf] Plan: [plan:https://example.com/plan] [react:eyes] [silent]",
    };
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [msgWithMultiple],
      "alice",
    );
    // All markers should be stripped
    expect(html).not.toContain("[upload:");
    expect(html).not.toContain("[plan:");
    expect(html).not.toContain("[react:");
    expect(html).not.toContain("[silent]");
    // But content should be present
    expect(html).toContain("report.pdf");
    expect(html).toContain("https://example.com/plan");
    expect(html).toContain("Report:");
    expect(html).toContain("Plan:");
  });

  test("renders multiple uploads and plans from one message", () => {
    const msgWithMultipleMarkers: ChatMessage = {
      ...ASSISTANT_MSG,
      body: "[upload:/a.pdf] [upload:/b.pdf] [plan:http://x] [plan:http://y]",
    };
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [msgWithMultipleMarkers],
      "alice",
    );
    // Should render both filenames
    expect(html).toContain("a.pdf");
    expect(html).toContain("b.pdf");
    // Should render both links
    expect(html).toContain("http://x");
    expect(html).toContain("http://y");
  });

  test("responsive: page includes a @media CSS rule for mobile", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    expect(html).toContain("@media");
  });

  test("responsive: thread sidebar has chat-thread-sidebar class", () => {
    const THREADS_LIST: ChatThread[] = [
      {
        id: "thread-other",
        agentId: "agent-xyz",
        title: "Other Thread",
        memberId: null,
        createdAt: "2024-01-01T00:00:00.000Z",
        updatedAt: "2024-01-01T00:00:00.000Z",
      },
    ];
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG],
      THREADS_LIST,
      "alice",
    );
    expect(html).toContain("chat-thread-sidebar");
  });

  describe("signed-out handling (ASX-1.2)", () => {
    const page = () =>
      renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");

    test("renders the hidden signed-out banner linking to login with this thread as returnTo", () => {
      const html = page();
      expect(html).toContain('id="signed-out-banner"');
      expect(html).toContain("You're signed out. Tap to sign in.");
      expect(html).toContain(
        `href="/admin/login?returnTo=${encodeURIComponent("/admin/chat/agent-xyz/threads/thread-abc")}"`,
      );
    });

    test("probes /admin/session.json on visibilitychange, focus and pageshow", () => {
      const html = page();
      expect(html).toContain("/admin/session.json");
      expect(html).toContain("'visibilitychange'");
      expect(html).toContain("'focus'");
      expect(html).toContain("'pageshow'");
    });

    test("poll and upload 401 paths call showSignedOut instead of redirecting", () => {
      const html = page();
      expect(html).toContain("function showSignedOut()");
      expect(html.match(/r\.status === 401/g)?.length).toBe(3);
      expect(html).not.toContain("window.location.href = '/admin/login");
    });

    test("persists the draft per agent+thread in localStorage", () => {
      const html = page();
      expect(html).toContain("'chat-draft:' + agentId + ':' + threadId");
      expect(html).toContain("localStorage.setItem(draftKey");
      expect(html).toContain("clearDraft()");
    });
  });

  describe("held voice notes (ASX-1.3)", () => {
    const page = () =>
      renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");

    test("includes the IndexedDB held-upload store keyed by agent+thread", () => {
      const html = page();
      expect(html).toContain("indexedDB.open(HELD_DB");
      expect(html).toContain("var heldKey = agentId + ':' + threadId");
      expect(html).toContain("function holdUpload(");
      expect(html).toContain("function loadHeld(");
      expect(html).toContain("function deleteHeld(");
    });

    test("holds the file on a 401 before showing the signed-out banner", () => {
      const html = page();
      expect(html).toContain("if (file) holdUpload(file, showSignedOut);");
    });

    test("renders a hidden Resend/Discard prompt that never auto-sends", () => {
      const html = page();
      expect(html).toContain('id="held-upload-prompt"');
      expect(html).toContain("You have an unsent voice note.");
      expect(html).toContain('id="held-upload-resend"');
      expect(html).toContain('id="held-upload-discard"');
      expect(html).toContain("sendText('', rec.file)");
      // Only the resend click handler sends a held file.
      expect(html.match(/sendText\('', rec\.file\)/g)?.length).toBe(1);
    });

    test("every IndexedDB access is guarded so failures are silent", () => {
      const html = page();
      expect(html).toContain("if (!window.indexedDB)");
      expect(html).toContain("req.onerror = function() { cb(null); }");
    });
  });
});

// ─── renderChatThreadPage — inline styles moved to classes (CFB-1.3) ────────
// Migrated elements must carry the new classes and no longer carry a `style=`
// attribute of their own (background/text styling on nested badges etc. is
// out of scope and untouched).

describe("renderChatThreadPage — CFB-1.3 class migration", () => {
  const THREAD: ChatThread = {
    id: "thread-abc",
    agentId: "agent-xyz",
    title: "My Test Thread",
    memberId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };

  const USER_MSG: ChatMessage = {
    id: "msg-1",
    threadId: "thread-abc",
    role: "user",
    body: "Hello, agent!",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  const SYSTEM_MSG: ChatMessage = {
    id: "msg-sys",
    threadId: "thread-abc",
    role: "system",
    body: "System notice",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  test("page wrapper (.vos-page) carries no inline style attribute", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    const match = html.match(/<div class="vos-page[^"]*"[^>]*>/);
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain("style=");
    expect(match?.[0]).toContain("chat-thread-page");
  });

  test("header (.page-header) carries no inline style attribute", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    const match = html.match(/<div class="page-header[^"]*"[^>]*>/);
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain("style=");
  });

  test("messages container carries no inline style attribute", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    const match = html.match(/<div id="messages-container"[^>]*>/);
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain("style=");
  });

  test("bubble wrapper carries chat-bubble + chat-bubble--user classes, no inline style", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    const match = html.match(
      /<div class="chat-bubble chat-bubble--user"[^>]*>/,
    );
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain("style=");
  });

  test("bubble wrapper for assistant role carries chat-bubble--assistant class", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [{ ...USER_MSG, id: "msg-a", role: "assistant" }],
      "alice",
    );
    const match = html.match(
      /<div class="chat-bubble chat-bubble--assistant"[^>]*>/,
    );
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain("style=");
  });

  test("bubble wrapper for system role carries chat-bubble--system class", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [SYSTEM_MSG],
      "alice",
    );
    const match = html.match(
      /<div class="chat-bubble chat-bubble--system"[^>]*>/,
    );
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain("style=");
  });

  test("bubble inner carries chat-bubble-inner class and no inline max-width", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    const match = html.match(/<div class="chat-bubble-inner[^"]*"[^>]*>/);
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain("max-width");
  });

  test("no inline max-width appears in any server-rendered bubble wrapper/inner", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG, SYSTEM_MSG],
      "alice",
    );
    const bubbleMatches = html.match(/<div class="chat-bubble[^>]*>/g) ?? [];
    expect(bubbleMatches.length).toBeGreaterThan(0);
    for (const bubbleTag of bubbleMatches) {
      expect(bubbleTag).not.toContain("max-width");
    }
  });

  test("composer form and row carry no inline style attribute", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    const formMatch = html.match(/<form id="send-form"[^>]*>/);
    expect(formMatch).not.toBeNull();
    expect(formMatch?.[0]).not.toContain("style=");
  });

  test("message input carries no inline style attribute", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    const match = html.match(/<textarea[^>]*id="message-input"[^>]*>/);
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain("style=");
  });

  test("attach and send buttons carry no inline style attribute", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    const attachMatch = html.match(/<button[^>]*id="attach-btn"[^>]*>/);
    const sendMatch = html.match(/<button[^>]*id="send-btn"[^>]*>/);
    expect(attachMatch).not.toBeNull();
    expect(sendMatch).not.toBeNull();
    expect(attachMatch?.[0]).not.toContain("style=");
    expect(sendMatch?.[0]).not.toContain("style=");
  });

  test("chatThreadStyles is included in extraStyles and defines chat-bubble rules", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    expect(html).toContain(".chat-bubble--user");
    expect(html).toContain(".chat-bubble--assistant");
    expect(html).toContain("justify-content:flex-end");
    expect(html).toContain("justify-content:flex-start");
  });

  test("inline JS optimistic user bubble uses the same chat-bubble class constants as the server renderer", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    // The class names baked into server-rendered HTML must also appear inside
    // the inline <script> block, proving both come from the same source.
    expect(html).toContain(
      "bubble.className = 'chat-bubble chat-bubble--user';",
    );
    expect(html).toContain('class="chat-bubble-inner"');
    expect(html).not.toContain("bubble.style.cssText");
  });
});

// ─── VM-3.1 — mic-record button + SSR audio-player rendering ────────────────

describe("renderChatThreadPage — mic input + audio playback (VM-3.1)", () => {
  const THREAD: ChatThread = {
    id: "thread-vm31",
    agentId: "agent-vm31",
    title: "Voice Thread",
    memberId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };

  const USER_MSG: ChatMessage = {
    id: "msg-1",
    threadId: "thread-vm31",
    role: "user",
    body: "Hello, agent!",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  test("renders a mic-record button beside the hidden file input", () => {
    const html = renderChatThreadPage(
      "agent-vm31",
      THREAD,
      [USER_MSG],
      "alice",
    );
    expect(html).toContain('id="mic-btn"');
    const fileInputIdx = html.indexOf('id="file-input"');
    const micBtnIdx = html.indexOf('id="mic-btn"');
    const sendFormEndIdx = html.indexOf('id="send-form"');
    expect(fileInputIdx).toBeGreaterThan(-1);
    expect(micBtnIdx).toBeGreaterThan(fileInputIdx);
    expect(sendFormEndIdx).toBeGreaterThan(-1);
  });

  test("mic handler offers audio/mp4, uses .m4a, and normalizes non-audio types (VMF-1.1)", () => {
    const html = renderChatThreadPage(
      "agent-vm31",
      THREAD,
      [USER_MSG],
      "alice",
    );
    expect(html).toContain("'audio/mp4'");
    expect(html).toContain("'m4a'");
    expect(html).toContain("rawType.replace(");
  });

  test("inline script references MediaRecorder / getUserMedia for the mic flow", () => {
    const html = renderChatThreadPage(
      "agent-vm31",
      THREAD,
      [USER_MSG],
      "alice",
    );
    expect(html).toContain("MediaRecorder");
    expect(html).toContain("getUserMedia");
  });

  test("SSR-rendered bubble for a user message with an audio attachment uses the attachment-proxy URL for this agent/thread", () => {
    const html = renderChatThreadPage(
      "agent-vm31",
      THREAD,
      [{ ...USER_MSG, attachmentFilename: "recording-123.webm" }],
      "alice",
    );
    expect(html).toContain("<audio");
    expect(html).toContain(
      "/admin/chat/agent-vm31/threads/thread-vm31/messages/msg-1/attachment",
    );
  });

  test("SSR-rendered bubble for a non-audio attachment still uses the filename badge", () => {
    const html = renderChatThreadPage(
      "agent-vm31",
      THREAD,
      [{ ...USER_MSG, attachmentFilename: "report.pdf" }],
      "alice",
    );
    // The page's own inline <script> legitimately contains the literal
    // "<audio" (the mic-recording preview markup) regardless of this
    // message's attachment — so assert on the rendered message bubble
    // specifically, not page-wide absence.
    const bubbleMatch = html.match(
      /<div class="chat-bubble[^>]*data-message-id="msg-1"[\s\S]*?<\/div>\s*<\/div>/,
    );
    expect(bubbleMatch).not.toBeNull();
    expect(bubbleMatch?.[0]).toContain("📎 report.pdf");
    expect(bubbleMatch?.[0]).not.toContain("<audio");
  });
});

// ─── CFB-2.3 — live progress, elapsed timer, stall state ─────────────────────

describe("renderChatMessageBubble (hoisted module-level renderer)", () => {
  const BASE_MSG: ChatMessage = {
    id: "msg-cfb23-1",
    threadId: "thread-abc",
    role: "assistant",
    body: "Here is **bold** and `code`.",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: "2024-01-01T00:00:05.000Z",
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  test("renders a data-message-id attribute for id-based dedupe", () => {
    const html = renderChatMessageBubble(BASE_MSG);
    expect(html).toContain('data-message-id="msg-cfb23-1"');
  });

  test("an assistant non-audio attachment renders as a download link", () => {
    const html = renderChatMessageBubble(
      { ...BASE_MSG, attachmentFilename: "report.txt" },
      null,
      "agent-1",
    );
    expect(html).toContain(
      '<a download href="/admin/chat/agent-1/threads/thread-abc/messages/msg-cfb23-1/attachment"',
    );
    expect(html).toContain("📎 report.txt</a>");
  });

  test("assistant markdown is rendered (bold → <strong>, code → <code>)", () => {
    const html = renderChatMessageBubble(BASE_MSG);
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
  });

  test("user body is escaped, not markdown-rendered", () => {
    const html = renderChatMessageBubble({
      ...BASE_MSG,
      role: "user",
      body: "<script>alert(1)</script> **not bold**",
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
    // user bodies are plain-text/pre-wrap — no markdown conversion
    expect(html).not.toContain("<strong>not bold</strong>");
  });

  test("errorKind uses the shared ERROR_KIND_LABELS mapping", () => {
    for (const [kind, label] of Object.entries(ERROR_KIND_LABELS)) {
      const html = renderChatMessageBubble({ ...BASE_MSG, errorKind: kind });
      expect(html).toContain(label);
    }
  });

  test("unknown errorKind falls back to the default label", () => {
    const html = renderChatMessageBubble({
      ...BASE_MSG,
      errorKind: "something-weird",
    });
    expect(html).toContain("Error");
  });
});

// ─── VM-3.1 — mic input + audio playback: audio-vs-badge rendering branch ────
// renderChatMessageBubble is the single hoisted renderer shared by BOTH the
// SSR thread-detail page (renderChatThreadPage) and the polled bubbleHtml
// path (messages.json, in admin-ui.ts) — see the module comment above this
// function. Testing it directly therefore covers both render paths at once;
// renderChatThreadPage is also exercised below to confirm the SSR call site
// actually threads agentId through.

describe("renderChatMessageBubble — audio attachment vs. filename badge (VM-3.1)", () => {
  const BASE_MSG: ChatMessage = {
    id: "msg-vm31-1",
    threadId: "thread-vm31",
    role: "user",
    body: "voice note",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  test("a .webm attachment (mic recording) renders an inline <audio> player, not a badge", () => {
    const html = renderChatMessageBubble(
      { ...BASE_MSG, attachmentFilename: "recording-123.webm" },
      null,
      "agent-1",
    );
    expect(html).toContain("<audio");
    expect(html).toContain("controls");
    expect(html).not.toContain("📎");
  });

  test("a .ogg attachment renders an inline <audio> player", () => {
    const html = renderChatMessageBubble(
      { ...BASE_MSG, attachmentFilename: "recording-123.ogg" },
      null,
      "agent-1",
    );
    expect(html).toContain("<audio");
  });

  test("a .wav assistant-reply attachment (VM-2.1 TTS) renders an inline <audio> player", () => {
    const html = renderChatMessageBubble(
      {
        ...BASE_MSG,
        role: "assistant",
        attachmentFilename: "1700000000000-response.wav",
      },
      null,
      "agent-1",
    );
    expect(html).toContain("<audio");
    expect(html).not.toContain("📎");
  });

  test("the <audio> src points at the per-message attachment proxy route, using agentId + threadId + id", () => {
    const html = renderChatMessageBubble(
      { ...BASE_MSG, attachmentFilename: "recording-123.webm" },
      null,
      "agent-1",
    );
    expect(html).toContain(
      "/admin/chat/agent-1/threads/thread-vm31/messages/msg-vm31-1/attachment",
    );
  });

  test("a non-audio attachment (e.g. a PDF) still renders as the plain filename badge", () => {
    const html = renderChatMessageBubble(
      { ...BASE_MSG, attachmentFilename: "report.pdf" },
      null,
      "agent-1",
    );
    expect(html).toContain("📎 report.pdf");
    expect(html).not.toContain("<audio");
  });

  test("no attachment renders neither an audio player nor a badge", () => {
    const html = renderChatMessageBubble(BASE_MSG, null, "agent-1");
    expect(html).not.toContain("<audio");
    expect(html).not.toContain("📎");
  });

  test("works without an agentId argument (back-compat with existing call sites/tests)", () => {
    expect(() => renderChatMessageBubble(BASE_MSG)).not.toThrow();
  });
});

describe("renderChatMessageBubble — voice reply play control (COS-63.1)", () => {
  const MSG: ChatMessage = {
    id: "msg-63",
    threadId: "thread-63",
    role: "assistant",
    body: "hello there",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: "1700000000000-response.wav",
    attachmentSize: 10,
  };
  const URL63 =
    "/admin/chat/agent-1/threads/thread-63/messages/msg-63/attachment";

  test("assistant audio renders a 56px labelled play button, time, progress and a hidden audio", () => {
    const html = renderChatMessageBubble(MSG, null, "agent-1");
    expect(html).toContain("chat-voice-play");
    expect(html).toContain('aria-label="Play"');
    expect(html).toContain("chat-voice-time");
    expect(html).toContain("chat-voice-progress");
    expect(html).toMatch(/<audio[^>]*hidden[^>]*>/);
    expect(html).not.toMatch(/<audio[^>]*controls/);
    expect(html).toContain(URL63);
  });

  test("assistant transcript body is still rendered above the control", () => {
    const html = renderChatMessageBubble(MSG, null, "agent-1");
    expect(html.indexOf("hello there")).toBeLessThan(
      html.indexOf("chat-voice-play"),
    );
  });

  test("includes an error fallback with a download link and message", () => {
    const html = renderChatMessageBubble(MSG, null, "agent-1");
    expect(html).toContain("Could not play this reply");
    expect(html).toMatch(
      new RegExp(
        `<a[^>]*download[^>]*href="${URL63}"|<a[^>]*href="${URL63}"[^>]*download`,
      ),
    );
  });

  test("user audio keeps native controls and no custom control", () => {
    const html = renderChatMessageBubble(
      { ...MSG, role: "user" },
      null,
      "agent-1",
    );
    expect(html).toMatch(/<audio[^>]*controls/);
    expect(html).not.toContain("chat-voice-play");
  });

  test("thread page ships the 56px CSS and delegated click handler", () => {
    const html = renderChatThreadPage(
      "agent-1",
      { id: "thread-63", title: "t" } as never,
      [MSG],
      "alice",
    );
    expect(html).toMatch(/\.chat-voice-play\s*\{[^}]*width:56px/);
    expect(html).toContain("chat-voice-play");
  });

  test("chat stylesheet has no orphaned comment text before .chat-voice", () => {
    const html = renderChatThreadPage(
      "agent-1",
      { id: "thread-63", title: "t" } as never,
      [MSG],
      "alice",
    );
    // A stray comment tail would swallow the next rule's selector.
    expect(html).not.toContain("will speak on their own");
    expect(html).toMatch(
      /\}\s*\/\*[^*]*\*\/\s*\.chat-voice\s*\{[^}]*display:flex/,
    );
  });
});

describe("renderChatThreadPage — CFB-3.2 mobile drawer", () => {
  const THREAD: ChatThread = {
    id: "thread-abc",
    agentId: "agent-xyz",
    title: "Drawer Thread",
    memberId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };

  const USER_MSG: ChatMessage = {
    id: "msg-1",
    threadId: "thread-abc",
    role: "user",
    body: "Hello",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  const THREADS_LIST: ChatThread[] = [
    {
      id: "thread-other",
      agentId: "agent-xyz",
      title: "Other Thread",
      memberId: null,
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
    },
  ];

  // Criterion #2: DOM order is load-bearing — the ~ sibling combinator that
  // reveals the drawer off its :checked state requires the checkbox to appear
  // BEFORE the sidebar in source order.
  test("drawer checkbox appears before the sidebar in DOM order", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG],
      THREADS_LIST,
      "alice",
    );
    const checkboxIndex = html.indexOf('id="chat-drawer-toggle"');
    // Match the sidebar's rendered markup, not the class name in the <style>
    // block (which always appears earlier). The sidebar div carries both the
    // `card` and `chat-thread-sidebar` classes in the body.
    const sidebarIndex = html.indexOf('class="card chat-thread-sidebar"');
    expect(checkboxIndex).toBeGreaterThanOrEqual(0);
    expect(sidebarIndex).toBeGreaterThanOrEqual(0);
    expect(checkboxIndex).toBeLessThan(sidebarIndex);
  });

  test("renders a scrim label bound to the drawer toggle", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG],
      THREADS_LIST,
      "alice",
    );
    // The scrim is a <label> in the body bound to the toggle; assert on the
    // rendered element, not the class name that also appears in the <style>.
    expect(html).toContain('class="chat-drawer-scrim"');
    expect(html).toContain('for="chat-drawer-toggle"');
  });

  test("mobile media block no longer hides the sidebar with display:none", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG],
      THREADS_LIST,
      "alice",
    );
    expect(html).not.toContain(".chat-thread-sidebar { display:none }");
  });

  test("emits a standalone keyboard-inset script separate from the progress IIFE", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG],
      THREADS_LIST,
      "alice",
    );
    // The visualViewport listener sets a --kb-inset custom property and must
    // guard on visualViewport absence exactly as the brief specifies.
    expect(html).toContain("--kb-inset");
    expect(html).toContain("window.visualViewport");
  });

  test("composer applies sticky positioning and safe-area padding", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG],
      THREADS_LIST,
      "alice",
    );
    expect(html).toContain("position:sticky");
    expect(html).toContain("env(safe-area-inset-bottom)");
  });

  test("bubble inner wraps long words and code fences scroll horizontally", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [USER_MSG],
      THREADS_LIST,
      "alice",
    );
    expect(html).toContain("overflow-wrap:anywhere");
    expect(html).toContain("overflow-x:auto");
  });

  // Degraded/no-threads mode: sidebar ternary yields "" — the drawer chrome
  // (checkbox/scrim/hamburger) must not render orphaned without a sidebar.
  test("omits drawer chrome when there is no thread list", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [USER_MSG], "alice");
    // The drawer input/scrim/hamburger elements must not render without a
    // sidebar (the class names still appear in the always-emitted <style>).
    expect(html).not.toContain('id="chat-drawer-toggle"');
    expect(html).not.toContain('class="chat-drawer-scrim"');
    expect(html).not.toContain('class="chat-drawer-hamburger"');
  });
});

describe("renderChatThreadPage — CFB-2.3 live progress inline JS + status bubble", () => {
  const THREAD: ChatThread = {
    id: "thread-abc",
    agentId: "agent-xyz",
    title: "Live Progress Thread",
    memberId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };

  const PENDING_USER_MSG: ChatMessage = {
    id: "msg-pending-1",
    threadId: "thread-abc",
    role: "user",
    body: "do a thing",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: "agent-xyz",
    claimedAt: "2024-01-01T00:00:01.000Z",
    heartbeatAt: "2024-01-01T00:00:02.000Z",
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
    progressPhase: "reading",
    progressSeq: 3,
    cancelRequestedAt: null,
  };

  const REPLIED_MSG: ChatMessage = {
    ...PENDING_USER_MSG,
    id: "msg-replied-1",
    repliedAt: "2024-01-01T00:00:10.000Z",
  };

  test("simpleMarkdown is deleted from the inline JS", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [REPLIED_MSG], "u");
    expect(html).not.toContain("simpleMarkdown");
  });

  test("inline JS contains a 1s ticker (setInterval(..., 1000)) for the elapsed timer", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [REPLIED_MSG], "u");
    expect(html).toContain("setInterval(tick, 1000)");
  });

  test("inline JS uses an id-based renderedIds dedupe set", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [REPLIED_MSG], "u");
    expect(html).toContain("renderedIds");
    expect(html).toContain("data-message-id");
  });

  test("inline JS seeds renderedIds from the upload response", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [REPLIED_MSG], "u");
    // The success branch of the fetch handler should parse JSON and seed renderedIds
    // from data.message.id to prevent duplicate rendering.
    expect(html).toContain("renderedIds[data.message.id]");
  });

  test("inline JS renders every new server message, not just the last", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [REPLIED_MSG], "u");
    // renderServerBubble is called in a loop over all msgs (the old code took
    // replies[replies.length - 1]).
    expect(html).toContain("renderServerBubble");
    expect(html).not.toContain("replies[replies.length - 1]");
  });

  test("inline JS serializes ERROR_KIND_LABELS from the shared source", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [REPLIED_MSG], "u");
    expect(html).toContain("var ERROR_KIND_LABELS =");
    expect(html).toContain(JSON.stringify(ERROR_KIND_LABELS));
  });

  test("STALL_WARN_AFTER_MS defaults to 120000 and ABSOLUTE_MAX_MS to 3900000", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [REPLIED_MSG], "u");
    expect(html).toContain("var STALL_WARN_AFTER_MS = 120000");
    expect(html).toContain("var ABSOLUTE_MAX_MS = 3900000");
  });

  test("stallWarnAfterMs override is threaded into the inline JS", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [REPLIED_MSG],
      null,
      "u",
      null,
      { stallWarnAfterMs: 500 },
    );
    expect(html).toContain("var STALL_WARN_AFTER_MS = 500");
  });

  test("server-renders the live status bubble when the last user message is unreplied", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [PENDING_USER_MSG],
      "u",
    );
    expect(html).toContain('id="live-status-bubble"');
    // milestone from the progressPhase label + elapsed seed
    expect(html).toContain("Reading files");
    expect(html).toContain('id="live-status-elapsed"');
    // data-created-at drives the zero-network ticker
    expect(html).toContain("data-created-at=");
    expect(html).toContain("data-progress-seq=");
  });

  test("no live status bubble when the last message is already replied", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [REPLIED_MSG], "u");
    expect(html).not.toContain('id="live-status-bubble"');
  });

  test("pending message with null progressPhase renders elapsed but no milestone text", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [{ ...PENDING_USER_MSG, progressPhase: null }],
      "u",
    );
    expect(html).toContain('id="live-status-bubble"');
    expect(html).toContain('id="live-status-elapsed"');
    // milestone span present but empty
    expect(html).toContain('id="live-status-milestone"></span>');
  });

  test("stall CSS honors prefers-reduced-motion", () => {
    const html = renderChatThreadPage(
      "agent-xyz",
      THREAD,
      [PENDING_USER_MSG],
      "u",
    );
    expect(html).toContain("prefers-reduced-motion: reduce");
    expect(html).toContain("chat-stall-indicator");
  });
});

// ─── Drawer/scrim z-index vs sticky toolbar (DNZ-1.1) ─────────────────────────
//
// Drawers and their scrims must render above the sticky toolbar (z-index: 100)
// so they're never obscured by the sticky top nav. Each drawer's scrim should
// render below the drawer itself (z-index: scrim < drawer), but both must be
// above the toolbar (z-index > 100). Toolbar z-index is 100 per lib/web/toolbar.ts.

describe("drawer z-index above sticky toolbar (DNZ-1.1)", () => {
  const TOOLBAR_ZINDEX = 100;

  const THREAD: ChatThread = {
    id: "thread-dnz-1",
    agentId: "agent-xyz",
    title: "DNZ-1 Thread",
    memberId: null,
    createdAt: "2026-06-01T09:00:00Z",
    updatedAt: "2026-06-01T09:00:00Z",
  };

  const MSG: ChatMessage = {
    id: "msg-dnz-1",
    threadId: "thread-dnz-1",
    role: "user",
    body: "test",
    createdAt: "2026-06-01T09:00:00Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  test("chat thread sidebar and scrim z-indexes are above toolbar (> 100) with scrim < sidebar", () => {
    const html = renderChatThreadPage("agent-xyz", THREAD, [MSG], USER_NAME);

    const sidebarMatch = html.match(
      /\.chat-thread-sidebar\s*\{[^}]*z-index:(\d+)/,
    );
    const scrimMatch = html.match(/\.chat-drawer-scrim\s*\{[^}]*z-index:(\d+)/);

    expect(sidebarMatch).not.toBeNull();
    expect(scrimMatch).not.toBeNull();

    const sidebarZIndex = sidebarMatch
      ? Number.parseInt(sidebarMatch[1], 10)
      : 0;
    const scrimZIndex = scrimMatch ? Number.parseInt(scrimMatch[1], 10) : 0;

    expect(sidebarZIndex).toBeGreaterThan(TOOLBAR_ZINDEX);
    expect(scrimZIndex).toBeGreaterThan(TOOLBAR_ZINDEX);
    expect(scrimZIndex).toBeLessThan(sidebarZIndex);
  });
});

// ─── All page renderers — shared head via renderAdminPage (CFB-1.2) ─────────
//
// Every render*Page-style function in this file builds its <!DOCTYPE html>
// head via the shared admin-ui-layout.ts#renderAdminPage() helper. This loop
// calls each of the platform render sites (renderChatThreadPage has two
// distinct DOCTYPE blocks: its degraded early-return and its main return;
// the coding pages' sites are covered in coding/admin-ui-work-item-pages.unit.test.ts)
// with minimal valid fixtures and asserts each output has exactly one
// DOCTYPE and exactly one viewport meta tag, guarding against any call site
// drifting back to a hand-rolled head or double-wrapping.

describe("all page renderers — single DOCTYPE and viewport meta (CFB-1.2)", () => {
  const MINIMAL_THREAD: ChatThread = {
    id: "thread-loop-1",
    agentId: "agent-123",
    title: "Loop thread",
    memberId: null,
    createdAt: "2026-06-01T09:00:00Z",
    updatedAt: "2026-06-01T09:00:00Z",
  };

  const MINIMAL_MSG: ChatMessage = {
    id: "msg-loop-1",
    threadId: "thread-loop-1",
    role: "user",
    body: "hello",
    createdAt: "2026-06-01T09:00:00Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    attachmentFilename: null,
    attachmentSize: null,
  };

  const renderers: Array<[string, () => string]> = [
    ["renderLoginPage", () => renderLoginPage()],
    ["renderAgentsPage", () => renderAgentsPage([], USER_NAME, true, "UTC")],
    [
      "renderNewLocalAgentPage",
      () =>
        renderNewLocalAgentPage(USER_NAME, [
          { name: "coding", displayName: "Coding Agent" },
        ]),
    ],
    [
      "renderAgentDetailPage",
      () =>
        renderAgentDetailPage(AGENT, {}, [], [], [], [], [], USER_NAME, true, {
          timezone: "UTC",
          section: "general",
        }),
    ],
    [
      "renderGithubAppManifestRedirectPage",
      () =>
        renderGithubAppManifestRedirectPage(USER_NAME, {
          githubOrg: "acme",
          manifest: { name: "shipwright" },
        }),
    ],
    [
      "renderGithubAppInstallPage",
      () =>
        renderGithubAppInstallPage(USER_NAME, {
          installUrl: "https://github.com/apps/shipwright/installations/new",
        }),
    ],
    [
      "renderGithubAppInstalledPage",
      () => renderGithubAppInstalledPage(USER_NAME, { success: true }),
    ],
    [
      "renderProvisionXappTokenPage",
      () => renderProvisionXappTokenPage(USER_NAME, { agentId: "agent-123" }),
    ],
    [
      "renderProvisionCompletePage",
      () => renderProvisionCompletePage(USER_NAME, { success: true }),
    ],
    ["renderChatPage", () => renderChatPage([], undefined, null, USER_NAME)],
    [
      "renderChatThreadPage (degraded — thread/messages null)",
      () => renderChatThreadPage("agent-123", null, null, USER_NAME),
    ],
    [
      "renderChatThreadPage (main)",
      () =>
        renderChatThreadPage(
          "agent-123",
          MINIMAL_THREAD,
          [MINIMAL_MSG],
          USER_NAME,
        ),
    ],
  ];

  test("all 12 render sites are covered by this loop", () => {
    expect(renderers.length).toBe(12);
  });

  for (const [name, render] of renderers) {
    test(`${name}: exactly one DOCTYPE and one viewport meta tag`, () => {
      const html = render();
      const doctypeMatches = html.match(/<!DOCTYPE html>/g) ?? [];
      const viewportMatches = html.match(/<meta name="viewport"/g) ?? [];
      expect(doctypeMatches.length).toBe(1);
      expect(viewportMatches.length).toBe(1);
      expect(html).toContain(
        'content="width=device-width, initial-scale=1, viewport-fit=cover"',
      );
    });
  }
});

describe("renderAddAnotherOrgAction", () => {
  const app = {
    appId: "1",
    slug: null as string | null,
    clientId: null,
    installationId: null,
  };

  test("links to the add-org route when the App slug is set", () => {
    const out = renderAddAnotherOrgAction("a1", { ...app, slug: "my-app" });
    expect(out).toContain("/admin/agents/a1/connect-github/add-org");
    expect(out).toContain("Add another org");
  });

  test("points at the docs when the App slug is absent", () => {
    const out = renderAddAnotherOrgAction("a1", app);
    expect(out).not.toContain("connect-github/add-org");
    expect(out).toContain("configuration-agent.md");
  });

  test("renders nothing without a GitHub App", () => {
    expect(renderAddAnotherOrgAction("a1", null)).toBe("");
  });
});

describe("renderChatThreadPage — poll auto-scroll (CSR-1.1)", () => {
  const THREAD: ChatThread = {
    id: "thread-abc",
    agentId: "agent-xyz",
    title: "T",
    memberId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };

  // Runs the page's inline script against an injected stub DOM/fetch (no
  // global overrides) and returns the messages container plus the first poll.
  function boot(scrollTop: number) {
    const html = renderChatThreadPage("agent-xyz", THREAD, [], "alice");
    const script = html.match(
      /<script>\n\(function\(\) \{[\s\S]*?\n<\/script>/,
    );
    if (!script) throw new Error("inline chat script not found");
    const code = script[0].replace(/^<script>/, "").replace(/<\/script>$/, "");

    const makeEl = (): Record<string, unknown> => ({
      style: {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {},
      setAttribute() {},
      getAttribute: () => null,
      appendChild() {},
      insertBefore() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    });
    const container = {
      ...makeEl(),
      scrollTop,
      scrollHeight: 1000,
      clientHeight: 400,
    };
    const document = {
      getElementById: (id: string) =>
        id === "messages-container"
          ? container
          : id === "live-status-bubble"
            ? null
            : makeEl(),
      createElement: makeEl,
      querySelectorAll: () => [],
      addEventListener() {},
    };
    const fetchStub = () =>
      Promise.resolve({ json: () => Promise.resolve({ messages: [] }) });
    const timers: Array<() => void> = [];
    new Function(
      "document",
      "fetch",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "window",
      code,
    )(
      document,
      fetchStub,
      (fn: () => void) => {
        timers.push(fn);
        return timers.length;
      },
      () => {},
      () => 0,
      () => {},
      { addEventListener() {} },
    );
    return { container, timers };
  }

  test("user scrolled up -> poll leaves scrollTop unchanged", async () => {
    const { container, timers } = boot(100);
    container.scrollTop = 100; // user scrolled up (900 - 100 gap > 80px)
    timers[timers.length - 1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(container.scrollTop).toBe(100);
  });

  test("near bottom -> poll scrolls to bottom", async () => {
    const { container, timers } = boot(0);
    container.scrollTop = 560; // 1000 - 560 - 400 = 40px from bottom
    timers[timers.length - 1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(container.scrollTop).toBe(1000);
  });

  test("initial page load still scrolls to the bottom unconditionally", () => {
    const { container } = boot(0);
    expect(container.scrollTop).toBe(1000);
  });
});

describe("renderAgentDetailPage — canManage gating (SSP-4.3)", () => {
  const render = (
    isAdmin: boolean,
    opts?: Parameters<typeof renderAgentDetailPage>[9],
  ) =>
    renderAgentDetailPage(
      AGENT,
      { env: {}, secretKeys: [] },
      [],
      [],
      [],
      [],
      [],
      "user@example.com",
      isAdmin,
      opts,
    );

  test("non-admin without canManage: no Danger Zone / Slack access / Members cards", () => {
    const html = render(false);
    expect(html).not.toContain("Danger Zone");
    expect(html).not.toContain('<div class="card-title">Slack</div>');
    expect(html).not.toContain("/members");
  });

  test("non-admin with canManage: management cards render, Danger Zone does not", () => {
    const html = render(false, { canManage: true });
    expect(html).not.toContain("Danger Zone");
    expect(html).toContain('<div class="card-title">Slack</div>');
    expect(html).toContain(`/admin/agents/${AGENT.id}/members`);
  });

  test("admin defaults to canManage and canAdminister", () => {
    expect(render(true)).toContain("Danger Zone");
  });

  test("canAdminister alone gates the Danger Zone", () => {
    expect(render(false, { canManage: true, canAdminister: true })).toContain(
      "Danger Zone",
    );
    expect(
      render(false, { canManage: true, canAdminister: false }),
    ).not.toContain("Danger Zone");
    expect(render(true, { canAdminister: false })).not.toContain("Danger Zone");
  });

  test("member (canManage, no canAdminister) sees MCP add form and no delete-agent form", () => {
    const html = render(false, {
      canManage: true,
      section: "connections",
      mcpServers: [],
    });
    expect(html).toMatch(
      /<form[^>]*action="\/admin\/agents\/[^"]*mcp-servers"/i,
    );
    expect(html).not.toContain(`/admin/agents/${AGENT.id}/delete`);
  });

  test("without canManage no section renders a POST form; with it they do", () => {
    const sections = [
      "general",
      "automation",
      "connections",
      "environment",
      "tools",
      "policy",
    ] as const;
    for (const section of sections) {
      const member = render(false, { section });
      expect(member).not.toMatch(/<form[^>]*action="\/admin\/agents\/[^"]*"/i);
      expect(member).not.toContain("repo-removal-preview-btn");
    }
    const owner = render(false, { canManage: true, section: "connections" });
    expect(owner).toMatch(/<form[^>]*action="\/admin\/agents\/[^"]*"/i);
  });
});

describe("renderNewLocalAgentPage — self-serve account user (SSP-4.2)", () => {
  const CODING_TYPE = { name: "coding", displayName: "Coding Agent" };
  const selfServe = { remaining: 2, max: 3 };

  test("shows remaining quota and the credential prerequisites", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      selfServe,
    });
    expect(html).toContain("2 of 3");
    expect(html).toContain("A Slack App Configuration Token</li>");
    expect(html).toContain("GitHub");
    expect(html).toContain("Claude API key");
  });

  test("checklist drops the Slack token item when a stored token resolves", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      selfServe,
      slackConfigTokenStored: true,
    });
    expect(html).not.toContain("A Slack App Configuration Token</li>");
    expect(html).toContain("Claude API key");
  });

  describe("hidden type input", () => {
    const saved = process.env.SHIPWRIGHT_DEFAULT_AGENT_TYPE;
    afterEach(() => {
      if (saved === undefined) delete process.env.SHIPWRIGHT_DEFAULT_AGENT_TYPE;
      else process.env.SHIPWRIGHT_DEFAULT_AGENT_TYPE = saved;
    });

    test("carries the deployment default type instead of a type select", () => {
      process.env.SHIPWRIGHT_DEFAULT_AGENT_TYPE = "base";
      const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
        selfServe,
      });
      expect(html).toContain('<input type="hidden" name="type" value="base"');
      expect(html).not.toMatch(/<select[^>]*name="type"/);
    });

    test("falls back to specialist when the default is unset", () => {
      delete process.env.SHIPWRIGHT_DEFAULT_AGENT_TYPE;
      const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
        selfServe,
      });
      expect(html).toContain(
        '<input type="hidden" name="type" value="specialist"',
      );
    });
  });

  test("at zero remaining, explains the limit without a contact address", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      selfServe: { ...selfServe, remaining: 0 },
    });
    expect(html).toContain("agent limit");
    expect(html).not.toContain("mailto:");
  });

  test("admin form offers an account select only when choices are given", () => {
    const withChoices = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      accountChoices: [
        { id: "a1", name: "Alpha" },
        { id: "a2", name: "Beta" },
      ],
    });
    expect(withChoices).toMatch(/<select[^>]*name="accountId"/);
    expect(withChoices).toContain('value="a2">Beta');
    expect(renderNewLocalAgentPage(USER_NAME, [CODING_TYPE])).not.toContain(
      'name="accountId"',
    );
  });

  test("admin form (no selfServe opt) is unchanged", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).not.toContain("Agent quota");
    expect(html).toMatch(/<select[^>]*name="type"/);
  });
});

describe("renderAgentsPage zero-quota notice (SSP-3.2)", () => {
  test("replaces the create CTA with the notice and no button", () => {
    const html = renderAgentsPage([], "u@x.com", false, "UTC", {
      zeroQuotaNotice: renderZeroQuotaNotice(),
    });
    expect(html).toContain("This account has reached its agent limit.");
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("+ New agent");
    expect(html).not.toContain("Create one");
  });
});

describe("renderAgentsPage create button per viewer (config-ux-2.6)", () => {
  const NEW =
    '<a href="/admin/agents/new" class="btn btn-primary">+ New agent</a>';
  const LIMIT = "This account has reached its agent limit.";
  const agent = {
    id: "a1",
    name: "Agent One",
    slackId: null,
    createdAt: new Date("2024-01-01"),
  } as never;

  test("platform admin always sees the button", () => {
    const html = renderAgentsPage([agent], "u@x.com", true, "UTC");
    expect(html).toContain(NEW);
    expect(html).not.toContain(LIMIT);
  });

  test("owner below the limit sees the button", () => {
    const html = renderAgentsPage([agent], "u@x.com", false, "UTC", {
      canCreateAgent: true,
    });
    expect(html).toContain(NEW);
    expect(html).not.toContain(LIMIT);
  });

  test("owner at the limit sees the notice and no button", () => {
    const html = renderAgentsPage([agent], "u@x.com", false, "UTC", {
      canCreateAgent: false,
      zeroQuotaNotice: renderZeroQuotaNotice(),
    });
    expect(html).toContain(LIMIT);
    expect(html).not.toContain("+ New agent");
  });

  test("owner at zero with no agents sees the notice, no button, no create link", () => {
    const html = renderAgentsPage([], "u@x.com", false, "UTC", {
      canCreateAgent: false,
      zeroQuotaNotice: renderZeroQuotaNotice(),
    });
    expect(html).toContain(LIMIT);
    expect(html).not.toContain("+ New agent");
    expect(html).not.toContain("Create one");
  });

  test("member never sees the button, notice or create link", () => {
    const html = renderAgentsPage([], "u@x.com", false, "UTC", {
      canCreateAgent: false,
    });
    expect(html).not.toContain("+ New agent");
    expect(html).not.toContain(LIMIT);
    expect(html).not.toContain("Create one");
  });

  test("empty state offers Create one only to viewers who can create", () => {
    expect(
      renderAgentsPage([], "u@x.com", false, "UTC", { canCreateAgent: true }),
    ).toContain("Create one");
  });
});

describe("renderNewLocalAgentPage — Anthropic federation (WIF-2.1)", () => {
  const types = [{ name: "coding", displayName: "Coding Agent" }];

  test("offers the Claude credential methods by default", () => {
    const html = renderNewLocalAgentPage(USER_NAME, types);
    expect(html).toContain('<option value="claude_subscription"');
    expect(html).toContain('<option value="claude_api_key"');
    expect(html).not.toContain('<option value="workload_identity"');
  });

  test("offers a runtime selector defaulting to claude with Codex fields", () => {
    const html = renderNewLocalAgentPage(USER_NAME, types);
    expect(html).toMatch(
      /<input type="radio" name="agentRuntime" value="claude" checked/,
    );
    expect(html).toMatch(
      /<input type="radio" name="agentRuntime" value="codex"/,
    );
    expect(html).toContain('<option value="codex_api_key"');
    expect(html).toContain('name="codexModel"');
  });

  test("federation hides Claude fields but keeps the Codex ones", () => {
    const html = renderNewLocalAgentPage(USER_NAME, types, {
      anthropicFederationEnabled: true,
    });
    expect(html).toContain('<option value="codex_api_key"');
    expect(html).toContain('<option value="workload_identity"');
  });

  test("prerequisites name the credential for each runtime", () => {
    const html = renderNewLocalAgentPage(USER_NAME, types, {
      selfServe: { remaining: 1, max: 2 },
    });
    expect(html).toContain("Claude API key or OAuth token");
    expect(html).toContain("Codex API key");
  });

  test("omits the Claude credential methods when federation is enabled", () => {
    const html = renderNewLocalAgentPage(USER_NAME, types, {
      anthropicFederationEnabled: true,
    });
    expect(html).not.toContain('<option value="claude_subscription"');
    expect(html).not.toContain('<option value="claude_api_key"');
  });
});

// ─── renderAgentDetailPage — extension card slots (AEP-2.1) ──────────────────

describe("renderAgentDetailPage — extension card slots", () => {
  const render = (extensionCardsHtml?: string[]) =>
    renderAgentDetailPage(AGENT, {}, [], [], [], [], [], USER_NAME, true, {
      timezone: "UTC",
      now: new Date("2025-01-15T00:00:00Z"),
      ...(extensionCardsHtml ? { extensionCardsHtml } : {}),
    });

  test("no or empty extension cards renders the page byte-identically", () => {
    expect(render([])).toBe(render());
  });

  test("extension cards render in order", () => {
    const html = render([
      '<div class="card">ext-one</div>',
      '<div class="card">ext-two</div>',
    ]);
    expect(html).toContain("ext-one");
    expect(html.indexOf("ext-one")).toBeLessThan(html.indexOf("ext-two"));
  });
});

// ─── renderAgentDetailPage — platform-only page + configuration slots (AEP-3.2)

describe("renderAgentDetailPage — platform-only page (no extension cards)", () => {
  const html = renderAgentDetailPage(
    AGENT,
    {},
    [],
    [],
    [],
    [],
    [],
    USER_NAME,
    true,
    { timezone: "UTC", now: new Date("2025-01-15T00:00:00Z") },
  );

  test("renders without the coding extension's cards", () => {
    expect(html).not.toContain("Phase Methodology");
    expect(html).not.toContain("GitHub Installations");
    expect(html).not.toContain("Recent Verification Activity");
  });

  test("still renders every platform section nav entry", () => {
    for (const group of [
      "Overview",
      "Automation",
      "Environment &amp; repos",
      "Connections",
      "Tools &amp; plugins",
      "Policy",
    ]) {
      expect(html).toContain(`>${group}</a>`);
    }
  });
});

describe("renderAgentDetailPage — configuration card slots", () => {
  const render = (environment?: string[]) =>
    renderAgentDetailPage(AGENT, {}, [], [], [], [], [], USER_NAME, true, {
      timezone: "UTC",
      now: new Date("2025-01-15T00:00:00Z"),
      ...(environment ? { sectionCardsHtml: { environment } } : {}),
    });

  test("no or empty configuration cards renders the page byte-identically", () => {
    expect(render([])).toBe(render());
  });

  test("configuration cards render in order between Repos and Agent Policy", () => {
    const html = render([
      '<div class="card">cfg-one</div>',
      '<div class="card">cfg-two</div>',
    ]);
    const repos = html.indexOf('<div class="card-title">Repos');
    const one = html.indexOf("cfg-one");
    const two = html.indexOf("cfg-two");
    const policy = html.indexOf('<div class="card-title">Agent Policy');
    expect(repos).toBeGreaterThan(-1);
    expect(repos).toBeLessThan(one);
    expect(one).toBeLessThan(two);
    expect(two).toBeLessThan(policy);
  });

  test("header cards render above the stat strip, configuration cards only on the Configuration section", () => {
    const html = renderAgentDetailSection(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      {
        timezone: "UTC",
        extensionCardsHtml: ['<div class="card">hdr</div>'],
        sectionCardsHtml: { environment: ['<div class="card">cfg</div>'] },
      },
    );
    // Header cards live on General; config cards render only on Configuration.
    const statStrip = html.indexOf('<div class="stat-strip">');
    expect(html.indexOf("hdr")).toBeGreaterThan(-1);
    expect(html.indexOf("hdr")).toBeLessThan(statStrip);
    expect(html).not.toContain(">cfg<");
  });
});

describe("renderAgentDetailSection — deprecated configurationCardsHtml", () => {
  const env = (extra: Record<string, unknown>) =>
    renderAgentDetailSection(AGENT, {}, [], [], [], [], [], USER_NAME, true, {
      timezone: "UTC",
      section: "environment",
      ...extra,
    });

  test("legacy cards still render in the environment section", () => {
    const html = env({
      configurationCardsHtml: ['<div id="legacy-cfg">L</div>'],
    });
    expect(html).toContain('id="legacy-cfg"');
  });

  test("renders after sectionCardsHtml.environment when both are given", () => {
    const html = env({
      sectionCardsHtml: { environment: ['<div id="new-env">N</div>'] },
      configurationCardsHtml: ['<div id="legacy-cfg">L</div>'],
    });
    expect(html.indexOf('id="new-env"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="legacy-cfg"')).toBeGreaterThan(
      html.indexOf('id="new-env"'),
    );
  });
});

describe("renderAgentDetailSection — extension cards per section", () => {
  const section = (s: AgentSection) =>
    renderAgentDetailSection(AGENT, {}, [], [], [], [], [], USER_NAME, true, {
      timezone: "UTC",
      section: s,
      sectionCardsHtml: {
        environment: ['<div id="x-env">e</div>'],
        integrations: ['<div id="x-int">i</div>'],
        access: ['<div id="x-acc">a</div>'],
        policy: ['<div id="x-pol">p</div>'],
      },
    });
  const ids = ["x-env", "x-int", "x-acc", "x-pol"];

  for (const [s, own] of [
    ["environment", "x-env"],
    ["tools", "x-int"],
    ["connections", "x-acc"],
    ["policy", "x-pol"],
  ] as const) {
    test(`${s}: renders its own card at the end and no other section's`, () => {
      const html = section(s);
      expect(html).toContain(`id="${own}"`);
      for (const id of ids.filter((i) => i !== own)) {
        expect(html).not.toContain(`id="${id}"`);
      }
      expect(html.indexOf(`id="${own}"`)).toBeGreaterThan(
        html.lastIndexOf('class="card"'),
      );
    });
  }
});

describe("queue-activity links (AEP-3.6)", () => {
  const listHtml = (queueActivityLinks?: boolean) =>
    renderAgentsPage([AGENT_LIST_ITEM], USER_NAME, true, "UTC", {
      queueActivityLinks,
    });
  const detailHtml = (queueActivityLinks?: boolean) =>
    renderAgentDetailPage(
      AGENT,
      {},
      [CUSTOM_CRON],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC", queueActivityLinks },
    );

  test("agents list omits the Queue & Activity button without the coding extension", () => {
    const html = listHtml();
    expect(html).not.toContain(`/agents/${AGENT_LIST_ITEM.id}/queue-activity`);
    expect(html).toContain(">Manage</a>");
  });

  test("agents list renders the Queue & Activity button with the coding extension", () => {
    const html = listHtml(true);
    expect(html).toContain(
      `/admin/agents/${AGENT_LIST_ITEM.id}/queue-activity`,
    );
    expect(html).toContain('margin-left:4px">Queue &amp; Activity</a>');
  });

  test("agent detail omits the cron Logs link without the coding extension", () => {
    const html = detailHtml();
    expect(html).not.toContain(`/agents/${AGENT.id}/queue-activity`);
    expect(html).not.toContain(">Logs</a>");
    expect(html).toContain(`/crons/${CUSTOM_CRON.id}/toggle`);
  });

  test("agent detail renders the cron Logs link with the coding extension", () => {
    const html = detailHtml(true);
    expect(html).toContain(
      `/agents/${AGENT.id}/queue-activity?cronId=${CUSTOM_CRON.id}`,
    );
    expect(html).toContain(">Logs</a>");
  });
});

describe("renderAgentDetailPage — signed commits toggle", () => {
  const render = (envVars: Record<string, string>, hasApp = false) =>
    renderAgentDetailPage(AGENT, envVars, [], [], [], [], [], USER_NAME, true, {
      timezone: "UTC",
      ...(hasApp
        ? {
            githubApp: {
              appId: "123",
              slug: null,
              clientId: null,
              installationId: null,
            },
          }
        : {}),
    });

  test("hidden when the agent has no GitHub App", () => {
    expect(render({ SHIPWRIGHT_SIGNED_COMMITS: "1" })).not.toContain(
      'name="signedCommits"',
    );
  });

  test("shown unchecked when the agent has an App and no env row", () => {
    const html = render({}, true);
    expect(html).toContain('id="signedCommits"');
    expect(html).toContain("Signed commits");
    const checkbox = html.match(/<input\s[^>]*id="signedCommits"[^>]*>/s)?.[0];
    expect(checkbox).not.toContain("checked");
  });

  test("shown checked when SHIPWRIGHT_SIGNED_COMMITS=1", () => {
    const html = render({ SHIPWRIGHT_SIGNED_COMMITS: "1" }, true);
    const checkbox = html.match(/<input\s[^>]*id="signedCommits"[^>]*>/s)?.[0];
    expect(checkbox).toContain("checked");
  });
});

describe("renderAgentDetailPage — marketplaces section (PMK-1.5)", () => {
  const render = (
    marketplaces: Array<{
      id: string;
      name: string;
      source: string;
      ref: string | null;
      createdAt: Date;
    }>,
    bakedMarketplaces?: string[],
  ) =>
    renderAgentDetailPage(
      { ...AGENT, bakedMarketplaces },
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC", marketplaces },
    );
  const remote = {
    id: "mk1",
    name: "shipwright",
    source: "app-vitals/shipwright",
    ref: "v1",
    createdAt: new Date("2024-01-01"),
  };

  test("remote rows carry a remove form; the add form is present", () => {
    const html = render([remote]);
    expect(html).toContain("app-vitals/shipwright");
    expect(html).toContain(`/admin/agents/${AGENT.id}/marketplaces/delete`);
    expect(html).toContain('name="marketplaceId" value="mk1"');
    expect(html).toContain(`/admin/agents/${AGENT.id}/marketplaces"`);
  });

  test("baked rows are labelled from image and have no form or button", () => {
    const html = render([], ["baked-one"]);
    const row = html.match(
      /<tr data-baked-marketplace="baked-one">.*?<\/tr>/s,
    )?.[0];
    expect(row).toContain("from image");
    expect(row).not.toMatch(/<form|<button|<input/);
  });

  test("shows the empty state with no remote or baked rows", () => {
    expect(render([])).toContain("No marketplaces.");
  });

  test("escapes marketplace values", () => {
    const html = render([{ ...remote, name: "<b>x</b>" }]);
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});

describe("renderAgentDetailPage — plugins add/remove (PUI-1.2)", () => {
  const render = (
    plugins: Array<{
      id: string;
      name: string;
      version: string | null;
      enabled: boolean;
      createdAt: Date;
    }>,
    marketplaces: Array<{
      id: string;
      name: string;
      source: string;
      ref: string | null;
      createdAt: Date;
    }> = [],
    bakedMarketplaces?: string[],
  ) =>
    renderAgentDetailPage(
      { ...AGENT, bakedMarketplaces },
      {},
      [],
      [],
      [],
      plugins,
      [],
      USER_NAME,
      true,
      { timezone: "UTC", marketplaces },
    );
  const plugin = {
    id: "pl1",
    name: "shipwright@shipwright",
    version: null,
    enabled: true,
    createdAt: new Date("2024-01-01"),
  };

  test("rows carry a remove form posting pluginId", () => {
    const html = render([plugin]);
    expect(html).toContain(`/admin/agents/${AGENT.id}/plugins/delete`);
    expect(html).toContain('name="pluginId" value="pl1"');
  });

  test("add form posts a spec with a datalist of marketplace names", () => {
    const html = render(
      [],
      [
        {
          id: "mk1",
          name: "remote-one",
          source: "a/b",
          ref: null,
          createdAt: new Date(),
        },
      ],
      ["baked-one"],
    );
    const form = html.match(/<form[^>]*id="add-plugin-form".*?<\/form>/s)?.[0];
    expect(form).toContain(`action="/admin/agents/${AGENT.id}/plugins"`);
    expect(form).toContain('name="spec"');
    expect(form).toContain("Add plugin");
    expect(html).toMatch(
      /<datalist id="plugin-marketplaces">.*remote-one.*baked-one.*<\/datalist>/s,
    );
  });

  test("escapes plugin names", () => {
    const html = render([{ ...plugin, name: "<b>x</b>" }]);
    expect(html).not.toContain("<b>x</b>");
  });
});

describe("GitHub App install pages (SWI-16.1)", () => {
  test("install page shows the auto-install warning only when provided", () => {
    const url = "https://github.com/apps/x/installations/new";
    expect(
      renderGithubAppInstallPage(USER_NAME, { installUrl: url }),
    ).not.toContain("Automatic installation failed");
    const html = renderGithubAppInstallPage(USER_NAME, {
      installUrl: url,
      autoInstallWarning: "Automatic installation failed <b>",
    });
    expect(html).toContain("Automatic installation failed &lt;b&gt;");
    expect(html).toContain(url);
  });

  test("installed page renders already-installed when orgAlreadyInstalled", () => {
    expect(
      renderGithubAppInstalledPage(USER_NAME, {
        success: true,
        orgAlreadyInstalled: true,
      }),
    ).toContain("already installed");
  });

  test("installed page links to setup on success only when agentId given", () => {
    const ok = renderGithubAppInstalledPage(USER_NAME, {
      success: true,
      agentId: "a<1>",
    });
    expect(ok).toContain('href="/admin/agents/a&lt;1&gt;/setup"');
    expect(
      renderGithubAppInstalledPage(USER_NAME, { success: true }),
    ).toContain("Back to Provisioning");
    expect(
      renderGithubAppInstalledPage(USER_NAME, {
        success: false,
        error: "x",
        agentId: "a1",
      }),
    ).not.toContain("/setup");
  });
});

describe("deriveAgentSetupSteps with the GitHub App table (multi-github-apps 1.5)", () => {
  const github = (steps: ReturnType<typeof deriveAgentSetupSteps>) =>
    steps.find((st) => st.id === "github")?.connected;

  test("a table row counts as connected", () => {
    const row = {
      appId: "1",
      slug: null,
      clientId: null,
      installationId: null,
    };
    expect(github(deriveAgentSetupSteps("a1", {}, row))).toBe(true);
  });

  test("no row is not connected, and a legacy env key no longer counts", () => {
    expect(github(deriveAgentSetupSteps("a1", {}, null))).toBe(false);
    expect(
      github(deriveAgentSetupSteps("a1", { LEGACY_APP_KEY: "1" }, null)),
    ).toBe(false);
  });
});

describe("deriveAgentSetupSteps with the runtime credential record", () => {
  const slack = (steps: ReturnType<typeof deriveAgentSetupSteps>) =>
    steps.find((st) => st.id === "slack")?.connected;

  test("both Slack tokens in the record count as connected", () => {
    expect(
      slack(
        deriveAgentSetupSteps("a1", {}, null, [
          "SLACK_BOT_TOKEN",
          "SLACK_APP_TOKEN",
        ]),
      ),
    ).toBe(true);
    expect(
      slack(deriveAgentSetupSteps("a1", {}, null, ["SLACK_APP_TOKEN"])),
    ).toBe(false);
  });

  test("a bundle-only key does not count (the runtime ignores it), and neither is not connected", () => {
    expect(
      slack(deriveAgentSetupSteps("a1", { SLACK_APP_TOKEN: "***" }, null, [])),
    ).toBe(false);
    expect(
      slack(deriveAgentSetupSteps("a1", { SLACK_APP_TOKEN: "***" }, null)),
    ).toBe(false);
    expect(
      slack(deriveAgentSetupSteps("a1", {}, null, ["SLACK_BOT_TOKEN"])),
    ).toBe(false);
  });
});

// ─── renderAgentDetailPage — per-cron help tooltips ──────────────────────────

describe("renderAgentDetailPage — cron help tooltips", () => {
  const HELP = {
    summary: "Checks health <once> an hour.",
    docsHref: "https://shipwrightharness.com/docs/widgets#health-check",
  };
  const PHASE_HELP = {
    summary: "Runs the build phase.",
    docsHref: "https://shipwrightharness.com/docs/widgets#build-phase",
  };
  const PHASE: CronJobItem = {
    ...SYSTEM_CRON,
    id: "cron-phase-1",
    name: "build-phase",
    prompt: "/run build",
    parentCronId: SYSTEM_CRON.id,
  };
  const lookup = (name: string) =>
    ({ "health-check": HELP, "build-phase": PHASE_HELP })[name];

  function render(
    crons: CronJobItem[],
    cronHelp?: (name: string) => typeof HELP | undefined,
  ): string {
    return renderAgentDetailSection(
      AGENT,
      {},
      crons,
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      { timezone: "UTC", section: "automation", cronHelp },
    );
  }
  const tipCount = (html: string) => html.split('id="cron-help-').length - 1;

  test("a system row and a phase row each get exactly one tooltip", () => {
    const html = render([SYSTEM_CRON, PHASE], lookup);
    expect(tipCount(html)).toBe(2);
    expect(html).toContain('aria-label="About health-check"');
    expect(html).toContain('id="cron-help-cron-sys-1"');
    expect(html).toContain("Checks health &lt;once&gt; an hour.");
    expect(html).toContain(
      `<a href="${HELP.docsHref}" target="_blank" rel="noopener">Learn more →</a>`,
    );
    expect(html).toContain('aria-label="About build-phase"');
    expect(html).toContain('id="cron-help-cron-phase-1"');
    expect(html).toContain(PHASE_HELP.docsHref);
  });

  test("no lookup leaves the rows without tooltips", () => {
    expect(tipCount(render([SYSTEM_CRON, PHASE]))).toBe(0);
  });

  test("a cron with no entry gets no tooltip", () => {
    const html = render([{ ...SYSTEM_CRON, name: "other-cron" }], lookup);
    expect(tipCount(html)).toBe(0);
  });

  test("a custom cron never borrows a system cron's help", () => {
    const html = render(
      [{ ...CUSTOM_CRON, name: "health-check", source: "custom" }],
      lookup,
    );
    expect(tipCount(html)).toBe(0);
  });
});

// ─── renderAgentDetailPage — help tooltips (9.3) ─────────────────────────────

describe("renderAgentDetailPage — help tooltips", () => {
  const renderSection = (section: (typeof AGENT_SECTIONS)[number]) =>
    renderAgentDetailSection(
      AGENT,
      {},
      [SYSTEM_CRON, CUSTOM_CRON],
      [TOOL_ENABLED],
      [TOKEN_ACTIVE],
      [PLUGIN_ENABLED],
      [],
      USER_NAME,
      true,
      { timezone: "UTC", template: { detached: false }, section },
    );
  const count = (html: string, needle: string) => html.split(needle).length - 1;
  const EXPECTED: Record<(typeof AGENT_SECTIONS)[number], string[]> = {
    general: [
      "template-following-detached",
      "template-row-source",
      "owner-identities",
      "task-store-tokens",
    ],
    automation: [
      "cron-system-vs-custom",
      "cron-schedule",
      "cron-precheck",
      "cron-target",
    ],
    environment: ["repo-uncovered"],
    connections: [],
    policy: ["agent-policy"],
    tools: [
      "tools-pattern",
      "plugins",
      "marketplace-ref",
      "marketplace-origin",
    ],
  };

  for (const section of AGENT_SECTIONS) {
    for (const id of EXPECTED[section]) {
      test(`${section} renders help-${id} once`, () => {
        expect(count(renderSection(section), `id="help-${id}"`)).toBe(1);
      });
    }
  }

  test("tools section tools-pattern tip carries the unscoped Bash warning", () => {
    const html = renderSection("tools");
    expect(html).toContain("Unscoped Bash and the web tools");
  });

  test("no help tip renders inside a scrolling table wrapper", () => {
    const html = AGENT_SECTIONS.map(renderSection).join("");
    const wrappers =
      html.match(/<div class="data-table-wrapper">[\s\S]*?<\/table>/g) ?? [];
    expect(wrappers.length).toBeGreaterThan(0);
    for (const w of wrappers) expect(w).not.toContain('id="help-');
  });

  test("repeated badges carry no per-badge title", () => {
    const html = AGENT_SECTIONS.map(renderSection).join("");
    for (const t of [
      "Inherited from the agent template",
      "Set on this agent; overrides the template",
      "Comes from the agent image",
      "Removed from this agent; the template no longer re-adds it",
    ]) {
      expect(html).not.toContain(`title="${t}`);
    }
  });
});

// ─── renderAgentDetailSection: template setting drift ────────────────────────

describe("renderAgentDetailSection: template setting drift", () => {
  const render = (template: {
    detached: boolean;
    settingDrift?: {
      key: "restrictSlackToMembers";
      action: "apply" | "leave" | "adopt" | "unchanged";
      agentValue: boolean;
      templateValue: boolean;
    }[];
  }) =>
    renderAgentDetailSection(AGENT, {}, [], [], [], [], [], USER_NAME, true, {
      timezone: "UTC",
      template: { detached: template.detached },
      templateSettingDrift: template.settingDrift,
      section: "general",
    });
  const DRIFT = [
    {
      key: "restrictSlackToMembers" as const,
      action: "apply" as const,
      agentValue: false,
      templateValue: true,
    },
  ];

  test("drift shows the note and the Sync link, never an apply button", () => {
    const html = render({ detached: false, settingDrift: DRIFT });
    expect(html).toContain('id="template-setting-drift"');
    expect(html).toContain("Restrict Slack to members");
    expect(html).toContain(`href="/admin/agents/${AGENT.id}/template/sync"`);
    expect(html).not.toContain("apply-settings");
    expect(html).not.toContain("Apply template settings");
  });

  test("a setting customized on the agent does not show the apply note", () => {
    const html = render({
      detached: false,
      settingDrift: DRIFT.map((d) => ({ ...d, action: "leave" as const })),
    });
    expect(html).not.toContain("template-setting-drift");
  });

  test("following shows Sync, Reset and Stop following", () => {
    const html = render({ detached: false, settingDrift: [] });
    expect(html).toContain("Sync with template");
    expect(html).toContain(`href="/admin/agents/${AGENT.id}/template/reset"`);
    expect(html).toContain("Stop following template");
    expect(html).not.toContain("Detach from template");
    expect(html).not.toContain("Reset all to template");
  });

  test("no drift hides the note", () => {
    const html = render({ detached: false, settingDrift: [] });
    expect(html).not.toContain("template-setting-drift");
    expect(html).not.toContain("apply-settings");
  });

  test("detached hides the note, offers Sync and Follow again", () => {
    const html = render({ detached: true, settingDrift: DRIFT });
    expect(html).not.toContain("template-setting-drift");
    expect(html).not.toContain("apply-settings");
    expect(html).toContain("Sync with template");
    expect(html).toContain("Follow template again");
    expect(html).not.toContain("Stop following template");
    expect(html).not.toContain(`/template/reset"`);
  });

  test("an entry without an action counts as apply", () => {
    const html = render({
      detached: false,
      settingDrift: DRIFT.map(({ action: _a, ...d }) => d) as never,
    });
    expect(html).toContain('id="template-setting-drift"');
  });
});

// ─── renderTemplateSyncPage: MCP servers (CFGUX-10.3) ─────────────────────────

describe("renderTemplateSyncPage: MCP servers", () => {
  const zero = { created: 0, updated: 0, adopted: 0, deleted: 0 };
  const render = (
    preview: Partial<TemplateReconcilePreview>,
    detached = false,
  ) =>
    renderTemplateSyncPage(USER_NAME, {
      agent: { id: AGENT.id, name: AGENT.name },
      detached,
      preview: {
        agentId: AGENT.id,
        status: "reconciled",
        counts: { env: zero, tool: zero, plugin: zero, cron: zero },
        systemCrons: { created: 0, updated: 0, deleted: 0 },
        conflicts: [],
        toolsEmptyGuarded: false,
        settings: [],
        leftAlone: { env: 0, tool: 0, plugin: 0, cron: 0, marketplace: 0 },
        ...preview,
      } as TemplateReconcilePreview,
    });

  test("shows the MCP server row when the preview reports it", () => {
    const html = render({
      counts: {
        env: zero,
        tool: zero,
        plugin: zero,
        cron: zero,
        mcpServer: { created: 2, updated: 1, adopted: 0, deleted: 1 },
      },
      leftAlone: {
        env: 0,
        tool: 0,
        plugin: 0,
        cron: 0,
        marketplace: 0,
        mcpServer: 3,
      },
    });
    expect(html).toContain('data-kind="mcpServer" data-left-alone="3"');
    expect(html).toContain("<td>MCP servers</td>");
    expect(html).toContain("<td>2</td><td>1</td><td>0</td><td>1</td>");
  });

  test("omits the row for a result without MCP server counts", () => {
    expect(render({})).not.toContain('data-kind="mcpServer"');
  });

  test("shows the credential route row and names a rotation, never a value (CFGUX-10.5)", () => {
    const html = render({
      counts: {
        env: zero,
        tool: zero,
        plugin: zero,
        cron: zero,
        credentialRoute: { created: 1, updated: 2, adopted: 0, deleted: 0 },
      },
      leftAlone: {
        env: 0,
        tool: 0,
        plugin: 0,
        cron: 0,
        marketplace: 0,
        credentialRoute: 1,
      },
      rotated: [{ kind: "credentialRoute", key: "widgets" }],
    });
    expect(html).toContain('data-kind="credentialRoute" data-left-alone="1"');
    expect(html).toContain("<td>Credential routes</td>");
    expect(html).toContain('id="template-sync-rotated"');
    expect(html).toContain('data-key="widgets"');
    expect(html).toContain("credential rotated");
  });

  test("names only the missing secrets, and says a detached agent's items are skipped", () => {
    const item = { kind: "credentialRoute", scope: "shared" } as const;
    const secrets: TemplateReconcilePreview["secrets"] = [
      { ...item, key: "widgets", name: "WIDGET_TOKEN", status: "missing" },
      { ...item, key: "gadgets", name: "GADGET_TOKEN", status: "shared" },
    ];
    const html = render({ secrets, incomplete: true }, true);
    expect(html).toContain('id="template-sync-missing-secrets"');
    expect(html).toContain("WIDGET_TOKEN");
    expect(html).not.toContain("GADGET_TOKEN");
    expect(html).toContain("These items are skipped");
    expect(render({ secrets, incomplete: true })).not.toContain(
      "These items are skipped",
    );
    expect(render({})).not.toContain("template-sync-missing-secrets");
  });

  test("omits the credential route row and rotations when not reported", () => {
    const html = render({});
    expect(html).not.toContain('data-kind="credentialRoute"');
    expect(html).not.toContain("template-sync-rotated");
  });
});

// ─── renderTemplateSyncPage: settings ─────────────────────────────────────────

describe("renderTemplateSyncPage: settings", () => {
  const zero = { created: 0, updated: 0, adopted: 0, deleted: 0 };
  const render = (settings: TemplateReconcilePreview["settings"]) =>
    renderTemplateSyncPage(USER_NAME, {
      agent: { id: AGENT.id, name: AGENT.name },
      detached: false,
      preview: {
        agentId: AGENT.id,
        status: "reconciled",
        counts: { env: zero, tool: zero, plugin: zero, cron: zero },
        systemCrons: { created: 0, updated: 0, deleted: 0 },
        conflicts: [],
        toolsEmptyGuarded: false,
        settings,
        leftAlone: { env: 0, tool: 0, plugin: 0, cron: 0, marketplace: 0 },
      },
    });

  test("shows apply, leave and adopt and hides unchanged", () => {
    const html = render([
      {
        key: "restrictSlackToMembers",
        action: "apply",
        agentValue: false,
        templateValue: true,
      },
      {
        key: "reviewOnRequest",
        action: "leave",
        agentValue: false,
        templateValue: true,
      },
      {
        key: "restrictSlackToMembers",
        action: "adopt",
        agentValue: true,
        templateValue: true,
      },
      {
        key: "reviewOnRequest",
        action: "unchanged",
        agentValue: true,
        templateValue: true,
      },
    ]);
    const items = html.match(/<li data-setting-action="[^"]+">.*?<\/li>/g);
    expect(items?.length).toBe(3);
    expect(items?.[0]).toContain('data-setting-action="apply"');
    expect(items?.[0]).toContain("Restrict Slack to members");
    expect(items?.[0]).toContain("will become");
    expect(items?.[1]).toContain('data-setting-action="leave"');
    expect(items?.[1]).toContain("Review on request");
    expect(items?.[1]).toContain("customized on the agent");
    expect(items?.[1]).toContain("left as is");
    expect(items?.[2]).toContain('data-setting-action="adopt"');
    expect(items?.[2]).toContain("recorded as applied");
    expect(html).not.toContain('data-setting-action="unchanged"');
    expect(html).not.toContain("No settings differ from the template.");
  });

  test("only unchanged settings show the no-difference note", () => {
    const html = render([
      {
        key: "reviewOnRequest",
        action: "unchanged",
        agentValue: true,
        templateValue: true,
      },
    ]);
    expect(html).toContain("No settings differ from the template.");
    expect(html).not.toContain("data-setting-action");
  });
});

// ─── Page-level help (page-help.ts) ──────────────────────────────────────────

describe("page-level help tooltips", () => {
  const PAGE_HELP = {
    summary: "What this <page> is for.",
    docsHref: "https://shipwrightharness.com/docs/widgets#page",
  };
  const CODING_TYPE = { name: "coding", displayName: "Coding Agent" };
  const count = (html: string, needle: string) => html.split(needle).length - 1;
  const detail = (pageHelp?: typeof PAGE_HELP) =>
    renderAgentDetailSection(AGENT, {}, [], [], [], [], [], USER_NAME, true, {
      timezone: "UTC",
      section: "general",
      pageHelp,
    });

  test("the new-agent title shows the tooltip when help is supplied", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE], {
      pageHelp: PAGE_HELP,
    });
    expect(count(html, 'id="page-help-new-agent"')).toBe(1);
    expect(html).toMatch(
      /<h1 class="page-title"[^>]*>New Agent<span class="info-tip">/,
    );
    expect(html).toContain("What this &lt;page&gt; is for.");
    expect(html).toContain(PAGE_HELP.docsHref);
  });

  test("the new-agent page has no page tooltip without help", () => {
    const html = renderNewLocalAgentPage(USER_NAME, [CODING_TYPE]);
    expect(html).not.toContain("page-help-new-agent");
  });

  test("the agent page header shows the tooltip when help is supplied", () => {
    const html = detail(PAGE_HELP);
    expect(count(html, 'id="page-help-agent-detail"')).toBe(1);
    expect(html).toContain('data-page-help="agent-detail"');
    expect(html).toContain(PAGE_HELP.docsHref);
  });

  test("the agent page header has no page tooltip without help", () => {
    expect(detail()).not.toContain("data-page-help");
  });
});

// ─── renderAgentDetailSection — source labels (config-ux 6.3) ────────────────

describe("renderAgentDetailSection — source labels", () => {
  const render = (
    section: (typeof AGENT_SECTIONS)[number],
    layerOf?: (kind: string, key: string) => never,
  ) =>
    renderAgentDetailSection(
      AGENT,
      {},
      [
        SYSTEM_CRON,
        { ...CUSTOM_CRON, name: "tpl-cron", source: "template" },
        { ...CUSTOM_CRON, name: "mine", source: "custom" },
      ],
      [{ ...TOOL_ENABLED, source: "template" }],
      [TOKEN_ACTIVE],
      [{ ...PLUGIN_ENABLED, source: "custom" }],
      [],
      USER_NAME,
      true,
      {
        timezone: "UTC",
        template: { detached: false, ...(layerOf ? { layerOf } : {}) },
        section,
      },
    );

  test("system crons are Default; template and custom crons use the new strings", () => {
    const html = render(
      "automation",
      (kind, key) =>
        (kind === "cron" && key === "tpl-cron"
          ? "account-specialty"
          : undefined) as never,
    );
    expect(html).toContain('data-source="built-in">Default<');
    expect(html).toContain('data-source="template">Template<');
    expect(html).toContain('data-source="custom">Agent<');
    expect(html).not.toContain(">template</span>");
    expect(html).not.toContain(">custom</span>");
  });

  test("a nested phase cron row shows its own label", () => {
    const phase = { ...SYSTEM_CRON, id: "p1", parentCronId: SYSTEM_CRON.id };
    const html = renderAgentDetailSection(
      AGENT,
      {},
      [
        SYSTEM_CRON,
        { ...phase, name: "sys-phase" },
        { ...phase, id: "p2", name: "tpl", system: false, source: "template" },
        { ...phase, id: "p3", name: "dflt", system: false, source: "template" },
        { ...phase, id: "p4", name: "own", system: false, source: "custom" },
      ],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      {
        timezone: "UTC",
        section: "automation",
        template: {
          detached: false,
          layerOf: (kind, key) =>
            kind === "cron" && key === "dflt"
              ? "specialty-default"
              : "account-specialty",
        },
      },
    );
    const phases = html.slice(html.indexOf("Phases of health-check"));
    const labelOf = (name: string) =>
      new RegExp(`>${name}: [^\\n]*?data-source="([\\w-]+)"`).exec(phases)?.[1];
    expect(labelOf("sys-phase")).toBe("built-in");
    expect(labelOf("tpl")).toBe("template");
    expect(labelOf("dflt")).toBe("built-in");
    expect(labelOf("own")).toBe("custom");
  });

  test("the Slack restriction row shows its label on the connections tab", () => {
    const labelFor = (
      restrictSlackToMembers: boolean,
      templateApplied: Record<string, unknown> | null,
    ) => {
      const html = renderAgentDetailSection(
        { ...AGENT, restrictSlackToMembers, templateApplied },
        {},
        [],
        [],
        [],
        [],
        [],
        USER_NAME,
        true,
        {
          timezone: "UTC",
          section: "connections",
          template: { detached: false },
        },
      );
      return /for="restrictSlackToMembers"[^\n]*?data-policy-source="([\w-]+)" data-policy-field="restrictSlackToMembers"/.exec(
        html,
      )?.[1];
    };
    expect(labelFor(false, null)).toBe("built-in");
    expect(labelFor(true, null)).toBe("custom");
    expect(labelFor(true, { restrictSlackToMembers: true })).toBe("template");
  });

  test("a template tool won by the specialist default is Default", () => {
    const html = render(
      "tools",
      (kind) => (kind === "tool" ? "specialty-default" : undefined) as never,
    );
    expect(html).toContain('data-source="built-in">Default<');
  });
});

describe("renderTemplateSyncPage: repos (CFGUX-8.4)", () => {
  const zero = { created: 0, updated: 0, adopted: 0, deleted: 0 };
  const render = (repos?: TemplateReconcilePreview["repos"]) =>
    renderTemplateSyncPage(USER_NAME, {
      agent: { id: AGENT.id, name: AGENT.name },
      detached: false,
      preview: {
        agentId: AGENT.id,
        status: "reconciled",
        counts: { env: zero, tool: zero, plugin: zero, cron: zero },
        systemCrons: { created: 0, updated: 0, deleted: 0 },
        conflicts: [],
        toolsEmptyGuarded: false,
        settings: [],
        ...(repos ? { repos } : {}),
        leftAlone: { env: 0, tool: 0, plugin: 0, cron: 0, marketplace: 0 },
      },
    });

  test("lists added, removed-on-agent and no-longer-in-template repos", () => {
    const html = render({
      add: ["acme/new"],
      removedOnAgent: ["acme/gone"],
      noLongerInTemplate: ["acme/old"],
      nextApplied: [],
    });
    expect(html).toMatch(
      /data-repo-action="add"[^>]*>.*acme\/new.*will be added/,
    );
    expect(html).toContain("left alone (removed on the agent)");
    expect(html).toContain("no longer in template; remove it manually");
  });

  test("renders no Repos section when nothing applies", () => {
    expect(render()).not.toContain("template-sync-repos");
    expect(
      render({
        add: [],
        removedOnAgent: [],
        noLongerInTemplate: [],
        nextApplied: [],
      }),
    ).not.toContain("template-sync-repos");
  });
});

describe("renderTemplateSyncPage: members (CFGUX-10.2)", () => {
  const zero = { created: 0, updated: 0, adopted: 0, deleted: 0 };
  const render = (members?: TemplateReconcilePreview["members"]) =>
    renderTemplateSyncPage(USER_NAME, {
      agent: { id: AGENT.id, name: AGENT.name },
      detached: false,
      preview: {
        agentId: AGENT.id,
        status: "reconciled",
        counts: { env: zero, tool: zero, plugin: zero, cron: zero },
        systemCrons: { created: 0, updated: 0, deleted: 0 },
        conflicts: [],
        toolsEmptyGuarded: false,
        settings: [],
        ...(members ? { members } : {}),
        leftAlone: { env: 0, tool: 0, plugin: 0, cron: 0, marketplace: 0 },
      },
    });

  test("lists added, cannot-add, removed-on-agent and no-longer-in-template members", () => {
    const html = render({
      add: ["new@example.com"],
      cannotAdd: ["stranger@example.com"],
      removedOnAgent: ["gone@example.com"],
      noLongerInTemplate: ["old@example.com"],
      nextApplied: [],
    });
    expect(html).toContain('id="template-sync-members"');
    expect(html).toMatch(
      /data-member-action="add"[^>]*>.*new@example\.com.*will be added/,
    );
    expect(html).toMatch(
      /data-member-action="cannot-add"[^>]*>.*stranger@example\.com.*cannot be added \(no account membership\); not applied/,
    );
    expect(html).toMatch(
      /data-member-action="removed-on-agent"[^>]*>.*gone@example\.com.*left alone \(removed on the agent\)/,
    );
    expect(html).toMatch(
      /data-member-action="no-longer-in-template"[^>]*>.*old@example\.com.*no longer in template; remove manually/,
    );
  });

  test("escapes member emails", () => {
    const html = render({
      add: ["<b>x@example.com"],
      cannotAdd: [],
      removedOnAgent: [],
      noLongerInTemplate: [],
      nextApplied: [],
    });
    expect(html).toContain("&lt;b&gt;x@example.com");
    expect(html).not.toContain("<b>x@example.com");
  });

  test("renders no Members section when nothing applies", () => {
    expect(render()).not.toContain("template-sync-members");
    expect(
      render({
        add: [],
        cannotAdd: [],
        removedOnAgent: [],
        noLongerInTemplate: [],
        nextApplied: [],
      }),
    ).not.toContain("template-sync-members");
  });
});

describe("renderAgentDetailPage — inline help sentences", () => {
  const html = renderAgentDetailPage(
    AGENT,
    {},
    [],
    [],
    [],
    [],
    [],
    USER_NAME,
    true,
    {
      timezone: "UTC",
      githubApp: {
        appId: "123",
        slug: null,
        clientId: null,
        installationId: null,
      },
    },
  );
  const inlineIds = [
    "restrict-slack-to-members",
    "review-author-allowlist",
    "patch-author-allowlist",
    "policy-auto-post-reviews",
    "policy-allow-self-review",
    "policy-cleanup-merged-worktrees",
    "policy-review-on-request",
    "policy-min-confidence",
    "policy-max-findings",
    "policy-cleanup-after-days",
    "policy-review-retention-days",
    "policy-signed-commits",
  ] as const;

  for (const id of inlineIds) {
    test(`shows the inline sentence for ${id}`, () => {
      expect(html).toContain(`data-inline-help="${id}"`);
      expect(html).toContain(INLINE_HELP[id]);
    });
  }

  test("tooltips still render beside the inline sentences", () => {
    for (const id of ["restrict-slack-to-members", "agent-policy"] as const) {
      expect(html).toContain(`id="help-${id}"`);
    }
  });

  test("the allowlist sentences state the empty-list behaviour found in code", () => {
    expect(INLINE_HELP["review-author-allowlist"]).toContain("empty list");
    expect(INLINE_HELP["patch-author-allowlist"]).toContain("only its own");
    expect(getHelpEntry("review-author-allowlist")?.summary).toContain(
      "empty list means every author",
    );
    expect(getHelpEntry("patch-author-allowlist")?.summary).not.toContain(
      "never patched",
    );
  });
});

// ─── renderAgentDetailPage — Codex runtime ───────────────────────────────────

describe("renderAgentDetailPage — Codex runtime", () => {
  const CUSTOM_TOOL: ToolItem = {
    id: "t1",
    pattern: "Bash(git:*)",
    enabled: true,
    source: "custom",
    createdAt: new Date("2025-01-15T00:00:00Z"),
  };
  const TEMPLATE_TOOL: ToolItem = {
    ...CUSTOM_TOOL,
    id: "t2",
    source: "template",
  };
  const render = (env: Record<string, string>, tools: ToolItem[]): string =>
    renderAgentDetailPage(AGENT, env, [], tools, [], [], [], USER_NAME, true, {
      timezone: "UTC",
    });

  test("shows the runtime selector with the current runtime selected", () => {
    const html = render({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }, []);
    expect(html).toContain('id="agent-runtime-select"');
    expect(html).toContain('<option value="codex" selected>');
  });

  test("Plugins card carries a runtime caveat on codex but not claude", () => {
    const codex = render({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }, []);
    expect(codex).toContain('data-plugin-runtime-caveat="codex"');
    expect(render({ SHIPWRIGHT_AGENT_RUNTIME: "claude" }, [])).not.toContain(
      "data-plugin-runtime-caveat",
    );
    expect(render({}, [])).not.toContain("data-plugin-runtime-caveat");
  });

  test("shows a Codex model input and no credential row", () => {
    const html = render(
      {
        SHIPWRIGHT_AGENT_RUNTIME: "codex",
        CODEX_MODEL: "codex-model-x",
        CODEX_API_KEY: "***",
      },
      [],
    );
    expect(html).toContain(
      '<input type="hidden" name="key" value="CODEX_MODEL" />\n        <input type="hidden" name="secret" value="false" />',
    );
    expect(html).toMatch(
      /id="agent-codex-model" name="value" type="text"[^>]*value="codex-model-x"/,
    );
    expect(html).not.toContain('id="agent-codex-api-key"');
  });

  test("shows the selected runtime's group and tucks the other away", () => {
    const codex = render({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }, []);
    expect(codex).toContain(
      'id="runtime-fields-codex" data-runtime-group="codex" style="display:"',
    );
    expect(codex).toContain(
      'id="runtime-fields-claude" data-runtime-group="claude" style="display:none"',
    );
    const claude = render({}, []);
    expect(claude).toContain(
      'id="runtime-fields-claude" data-runtime-group="claude" style="display:"',
    );
    expect(claude).toContain(
      'id="runtime-fields-codex" data-runtime-group="codex" style="display:none"',
    );
    expect(claude).toContain("data-runtime-group");
    expect(claude).toMatch(/id="agent-runtime-select"[^>]*onchange=/);
  });

  test("shows the Claude settings and no credential rows", () => {
    const html = render(
      {
        ANTHROPIC_MODEL: "model-a",
        ANTHROPIC_FALLBACK_MODEL: "model-b",
        ANTHROPIC_EFFORT_LEVEL: "high",
        ANTHROPIC_API_KEY: "***",
      },
      [],
    );
    expect(html).toMatch(/id="agent-claude-model"[^>]*value="model-a"/);
    expect(html).toMatch(
      /id="agent-claude-fallback-model"[^>]*value="model-b"/,
    );
    expect(html).toMatch(/id="agent-claude-effort"[^>]*value="high"/);
    expect(html).not.toContain('id="agent-claude-api-key"');
    expect(html).not.toContain('id="agent-claude-oauth-token"');
  });

  test("warns for runtime codex with a custom tool row", () => {
    const html = render({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }, [CUSTOM_TOOL]);
    expect(html).toContain('id="codex-tool-rule-warning"');
    expect(html).toContain("the container is the boundary");
  });

  test("no warning for runtime claude, or when unset", () => {
    expect(
      render({ SHIPWRIGHT_AGENT_RUNTIME: "claude" }, [CUSTOM_TOOL]),
    ).not.toContain("codex-tool-rule-warning");
    expect(render({}, [CUSTOM_TOOL])).not.toContain("codex-tool-rule-warning");
  });

  test("no warning for runtime codex with no custom tool rows", () => {
    expect(render({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }, [])).not.toContain(
      "codex-tool-rule-warning",
    );
    expect(
      render({ SHIPWRIGHT_AGENT_RUNTIME: "codex" }, [TEMPLATE_TOOL]),
    ).not.toContain("codex-tool-rule-warning");
  });
});

// ─── Console chat paging, search and per-message status (Feature 7) ──────────

describe("console chat — paging, search and per-message status", () => {
  const THREAD: ChatThread = {
    id: "thread-p",
    agentId: "agent-p",
    title: "Paged",
    memberId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
  const USER: ChatMessage = {
    id: "u-1",
    threadId: "thread-p",
    role: "user",
    body: "first question",
    createdAt: "2024-01-01T00:00:00.000Z",
    claimedBy: null,
    repliedAt: null,
    tokens: null,
    costUsd: null,
    errorKind: null,
    attachmentFilename: null,
    attachmentSize: null,
  };
  const USER_2: ChatMessage = {
    ...USER,
    id: "u-2",
    body: "second question",
    createdAt: "2024-01-01T00:01:00.000Z",
  };
  const REPLY: ChatMessage = {
    ...USER,
    id: "a-1",
    role: "assistant",
    body: "answer",
    createdAt: "2024-01-01T00:02:00.000Z",
    repliedAt: "2024-01-01T00:02:00.000Z",
  };

  test("an unanswered user message carries its own status; answered and assistant messages do not", () => {
    expect(renderChatMessageBubble(USER)).toContain(
      'class="chat-message-status" data-status-for="u-1"',
    );
    expect(renderChatMessageBubble(USER)).toContain("Waiting for reply…");
    expect(
      renderChatMessageBubble({ ...USER, repliedAt: REPLY.createdAt }),
    ).not.toContain("chat-message-status");
    expect(renderChatMessageBubble(REPLY)).not.toContain("chat-message-status");
  });

  test("the status shows the milestone once claimed and cancelling once a cancel was requested", () => {
    const claimed = { ...USER, claimedBy: "agent-p", progressPhase: "reading" };
    expect(renderChatMessageBubble(claimed)).toContain("Reading files…");
    expect(
      renderChatMessageBubble({ ...claimed, progressPhase: null }),
    ).toContain("Working…");
    expect(
      renderChatMessageBubble({
        ...claimed,
        cancelRequestedAt: "2024-01-01T00:00:05.000Z",
      }),
    ).toContain("Cancelling…");
  });

  test("two unanswered messages render two status indicators", () => {
    const html = renderChatThreadPage(
      "agent-p",
      THREAD,
      [USER, USER_2],
      "alice",
    );
    expect(html.match(/class="chat-message-status"/g)?.length).toBe(2);
  });

  test("the live status bubble follows the newest unanswered message even when a reply is last", () => {
    const html = renderChatThreadPage(
      "agent-p",
      THREAD,
      [
        { ...USER, repliedAt: REPLY.createdAt },
        USER_2,
        { ...REPLY, inReplyToMessageId: "u-1" },
      ],
      "alice",
    );
    expect(html).toContain('id="live-status-bubble"');
    expect(html).toContain(
      `data-created-at="${new Date(USER_2.createdAt).getTime()}"`,
    );
  });

  test("retry text follows the reply link, not the nearest user message", () => {
    const cancelled: ChatMessage = {
      ...REPLY,
      id: "a-2",
      body: "",
      errorKind: "cancelled",
      inReplyToMessageId: "u-1",
    };
    const bodies = chatRetryBodies([USER, USER_2, cancelled]);
    expect(bodies.get("a-2")).toBe("first question");
    const html = renderChatThreadPage(
      "agent-p",
      THREAD,
      [USER, USER_2, cancelled],
      "alice",
    );
    expect(html).toContain('data-retry-body="first question"');
    expect(html).not.toContain('data-retry-body="second question"');
  });

  test("a reply whose answered message is not loaded gets no retry text", () => {
    const cancelled: ChatMessage = {
      ...REPLY,
      id: "a-2",
      errorKind: "cancelled",
      inReplyToMessageId: "outside-page",
    };
    expect(chatRetryBodies([USER_2, cancelled]).get("a-2")).toBeNull();
  });

  test("a reply without a reply link falls back to the preceding user message", () => {
    expect(chatRetryBodies([USER, USER_2, REPLY]).get("a-1")).toBe(
      "second question",
    );
  });

  test("a load-older control renders with the older cursor, and not on the first page", () => {
    const withOlder = renderChatThreadPage(
      "agent-p",
      THREAD,
      [REPLY],
      null,
      "alice",
      null,
      { olderMessagesCursor: 'c"1' },
    );
    expect(withOlder).toContain('id="load-older-btn"');
    expect(withOlder).toContain('data-before="c&quot;1"');
    const firstPage = renderChatThreadPage("agent-p", THREAD, [REPLY], "alice");
    expect(firstPage).not.toContain('id="load-older-btn"');
  });

  test("the list page links older and newest pages, carrying agent and search", () => {
    const html = renderChatPage(
      [{ id: "agent-p", name: "Agent P" }],
      "agent-p",
      [THREAD],
      "alice",
      "deploy",
      undefined,
      { cursor: "c1", nextCursor: "c2" },
    );
    expect(html).toContain(
      'href="/admin/chat?agentId=agent-p&amp;q=deploy&amp;cursor=c2"',
    );
    expect(html).toContain('href="/admin/chat?agentId=agent-p&amp;q=deploy"');
  });

  test("the archived view lists archived threads and keeps the filter in search and paging", () => {
    const html = renderChatPage(
      [{ id: "agent-p", name: "Agent P" }],
      "agent-p",
      [THREAD],
      "alice",
      "deploy",
      undefined,
      { nextCursor: "c2" },
      { archived: true },
    );
    expect(html).toContain("Archived threads");
    expect(html).toContain('name="archived" value="1"');
    expect(html).toContain(
      'href="/admin/chat?agentId=agent-p&amp;archived=1&amp;q=deploy&amp;cursor=c2"',
    );
    expect(html).toContain('href="/admin/chat?agentId=agent-p"');
    // No new-thread form inside the archived list.
    expect(html).not.toContain('action="/admin/chat/agent-p/threads"');
  });

  test("the default view links the archived filter", () => {
    const html = renderChatPage(
      [{ id: "agent-p", name: "Agent P" }],
      "agent-p",
      [THREAD],
      "alice",
    );
    expect(html).toContain('href="/admin/chat?agentId=agent-p&amp;archived=1"');
    expect(html).not.toContain('name="archived"');
    expect(html).toContain('action="/admin/chat/agent-p/threads"');
  });

  test("the thread page disables Archive while a reply is pending", () => {
    const pending = renderChatThreadPage(
      "agent-p",
      THREAD,
      [{ ...REPLY, role: "user", repliedAt: null }],
      "alice",
    );
    expect(pending).toMatch(/\/archive"[^>]*>\s*<button[^>]*disabled/);
    const idle = renderChatThreadPage("agent-p", THREAD, [REPLY], "alice");
    expect(idle).not.toMatch(/\/archive"[^>]*>\s*<button[^>]*disabled/);
  });

  test("no pager on a single page of threads", () => {
    const html = renderChatPage(
      [{ id: "agent-p", name: "Agent P" }],
      "agent-p",
      [THREAD],
      "alice",
      undefined,
      undefined,
      { nextCursor: null },
    );
    expect(html).not.toContain("chat-thread-pager");
  });

  test("the thread-page sidebar searches and pages on the thread URL", () => {
    const html = renderChatThreadPage(
      "agent-p",
      THREAD,
      [REPLY],
      [THREAD],
      "alice",
      null,
      { threadsQuery: "<x>", threadsPaging: { nextCursor: "c2" } },
    );
    expect(html).toContain('action="/admin/chat/agent-p/threads/thread-p"');
    expect(html).toContain('value="&lt;x&gt;"');
    expect(html).toContain(
      'href="/admin/chat/agent-p/threads/thread-p?q=%3Cx%3E&amp;cursor=c2"',
    );
  });

  test("the poll script syncs per-message status and follows the newest pending message", () => {
    const html = renderChatThreadPage("agent-p", THREAD, [USER], "alice");
    expect(html).toContain("syncMessageStatus(msgs[i])");
    expect(html).toContain(
      "if (msgs[j].role === 'user' && !msgs[j].repliedAt) { pending = msgs[j]; break; }",
    );
    expect(html).toContain("var STATUS_LABELS =");
  });
});
