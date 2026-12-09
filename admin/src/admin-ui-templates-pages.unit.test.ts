/**
 * admin/src/admin-ui-templates-pages.unit.test.ts
 * Unit tests for renderTemplatesPage (ATP-2.3).
 */

import { describe, expect, it } from "bun:test";
import {
  managedByBadge,
  renderTemplatesPage,
  type TemplatesPageOpts,
} from "./admin-ui-templates-pages.ts";

describe("managedByBadge (TMK-3.2)", () => {
  it('renders "from Helm values" for helm-managed items only', () => {
    expect(managedByBadge({ managedBy: "helm" })).toContain("from Helm values");
    expect(managedByBadge({})).toBe("");
    expect(managedByBadge({ managedBy: "other" })).toBe("");
  });
});

const base: TemplatesPageOpts = {
  userEmail: "a@x.com",
  accountOptions: [{ value: "acct-1", label: "Acme" }],
  specialtyOptions: [{ value: "", label: "All agent types" }],
  accountId: "acct-1",
  specialty: "",
  items: [],
  templateExists: false,
};

describe("renderTemplatesPage", () => {
  it("renders a card per kind and an add form each", () => {
    const html = renderTemplatesPage(base);
    for (const k of ["env", "tool", "plugin", "cron"]) {
      expect(html).toContain(`id="template-${k}"`);
    }
    expect(html).toContain("No template exists for this scope yet");
    expect(html).not.toContain("Delete this template");
  });

  it("escapes values and shows the selected scope", () => {
    const html = renderTemplatesPage({
      ...base,
      accountOptions: [{ value: "a1", label: "<b>Acme</b>" }],
      accountId: "a1",
      templateExists: true,
      error: "<script>x</script>",
      items: [
        {
          kind: "env",
          key: "K",
          payload: { value: "***", secret: true },
        },
      ],
    });
    expect(html).toContain("&lt;b&gt;Acme&lt;/b&gt;");
    expect(html).not.toContain('<select name="accountId"');
    expect(html).toContain(
      '<input type="hidden" name="accountId" value="a1" />',
    );
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(html).toContain('value="***"');
    expect(html).toContain("Delete this template");
    expect(html).toMatch(/name="secret" value="1" checked/);
  });
});

describe("renderTemplatesPage settings shell (SGL-2.2)", () => {
  it("renders inside the settings layout with Templates active", () => {
    const html = renderTemplatesPage({ ...base, isAdmin: true });
    expect(html).toContain("settings-sidebar");
    expect(html).toContain(
      'href="/admin/settings/templates" aria-current="page">Templates',
    );
    expect(html).toContain("Agent templates");
  });

  it("hides the adminOnly GitHub Enterprise item from non-admins", () => {
    const member = renderTemplatesPage(base);
    expect(member).not.toContain(
      'class="settings-nav-link" href="/admin/settings/github-enterprise"',
    );
    const admin = renderTemplatesPage({ ...base, isAdmin: true });
    expect(admin).toContain(
      'class="settings-nav-link" href="/admin/settings/github-enterprise"',
    );
  });
});

describe("renderTemplatesPage marketplace kind (TMK-3.1)", () => {
  const html = renderTemplatesPage({
    ...base,
    templateExists: true,
    items: [
      {
        kind: "marketplace",
        key: "acme-plugins",
        payload: { source: "acme/<plugins>", ref: "v1" },
      },
    ],
  });

  it("renders a Marketplaces card with an add form for name, source and ref", () => {
    expect(html).toContain('id="template-marketplace"');
    expect(html).toContain("Add marketplace");
    expect(html).toContain('name="source"');
    expect(html).toContain('name="ref"');
  });

  it("lists an existing item with escaped values and a remove button", () => {
    expect(html).toContain('data-kind="marketplace" data-key="acme-plugins"');
    expect(html).toContain('value="acme/&lt;plugins&gt;"');
    expect(html).toContain('value="v1"');
    expect(html).toContain(
      'formaction="/admin/settings/templates/items/delete"',
    );
  });
});

describe("renderTemplatesPage setting items", () => {
  const withSetting = (value: boolean) =>
    renderTemplatesPage({
      ...base,
      templateExists: true,
      items: [
        { kind: "setting", key: "restrictSlackToMembers", payload: { value } },
      ],
    });

  it("renders the agent page's checkbox and label, checked when on", () => {
    const html = withSetting(true);
    expect(html).toContain("Restrict Slack to members");
    expect(html).toMatch(
      /<input[^>]*type="checkbox"[^>]*name="value"[^>]*value="true"[^>]* checked/,
    );
    // Unchecked fallback so the form can submit "off".
    expect(html).toContain(
      '<input type="hidden" name="value" value="false" />',
    );
  });

  it("is unchecked when the setting is off", () => {
    const html = withSetting(false);
    expect(html).not.toMatch(/name="value"[^>]*value="true"[^>]* checked/);
  });
});

describe("renderTemplatesPage GitHub App permissions group", () => {
  const HEADING =
    "GitHub App permissions (used when a GitHub App is created for an agent)";

  it("renders its own heading and checkbox label, apart from agent settings", () => {
    const html = renderTemplatesPage(base);
    expect(html).toContain(HEADING);
    expect(html).toContain("Agent settings (applied at creation");
    expect(html).toContain('id="template-github-app-permissions"');
  });

  it("shows the key under its group and not under agent settings", () => {
    const html = renderTemplatesPage({
      ...base,
      templateExists: true,
      items: [
        {
          kind: "setting",
          key: "githubAppWorkflows",
          payload: { value: true },
        },
        {
          kind: "setting",
          key: "restrictSlackToMembers",
          payload: { value: false },
        },
      ],
    });
    const [agentPart, appPart] = html.split('id="template-github-app-');
    expect(agentPart).toContain('data-key="restrictSlackToMembers"');
    expect(agentPart).not.toContain('data-key="githubAppWorkflows"');
    expect(appPart).toContain('data-key="githubAppWorkflows"');
    expect(appPart).toContain("Allow the GitHub App to edit workflow files");
    expect(appPart).not.toContain('data-key="restrictSlackToMembers"');
  });
});
