/**
 * admin/src/admin-ui-templates-pages.unit.test.ts
 * Unit tests for renderTemplatesPage (ATP-2.3).
 */

import { describe, expect, it } from "bun:test";
import type { AgentSection } from "./admin-ui-pages.ts";
import {
  credentialRoutePayloadFromForm,
  mcpServerPayloadFromForm,
  phaseMethodologyPayloadFromForm,
} from "./admin-ui-templates.ts";
import {
  isTemplateSectionOpen,
  managedByBadge,
  parseTemplateSection,
  renderNotInTemplatesNote,
  renderTemplatesPage,
  summarizeTemplateSection,
  type TemplateItemRow,
  type TemplatesPageOpts,
} from "./admin-ui-templates-pages.ts";
import type { TemplateCoverageEntry } from "./agent-template-coverage.ts";

describe("managedByBadge (TMK-3.2)", () => {
  it('renders "from Helm values" for helm-managed items only', () => {
    expect(managedByBadge({ managedBy: "helm" })).toContain("from Helm values");
    expect(managedByBadge({})).toBe("");
    expect(managedByBadge({ managedBy: "other" })).toBe("");
  });
});

const TEMPLATE_SECTION_IDS: AgentSection[] = [
  "general",
  "automation",
  "connections",
  "environment",
  "tools",
  "policy",
];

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

  it("shows the ownerOnly GitHub Enterprise item to owners and admins", () => {
    const owner = renderTemplatesPage(base);
    expect(owner).toContain(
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

describe("renderTemplatesPage reviewOnRequest setting", () => {
  it("shows the key with its label under Policy", () => {
    const html = renderTemplatesPage({
      ...base,
      templateExists: true,
      items: [
        { kind: "setting", key: "reviewOnRequest", payload: { value: false } },
      ],
    });
    expect(html).toContain('data-key="reviewOnRequest"');
    expect(html).toContain("Review on request");
    const policy = html.slice(html.indexOf('id="template-section-policy"'));
    expect(policy).toContain('data-key="reviewOnRequest"');
    expect(html).not.toMatch(/name="value"[^>]*value="true"[^>]* checked/);
  });
});

describe("renderTemplatesPage policy settings card (CFGUX-8.3)", () => {
  const html = renderTemplatesPage({
    ...base,
    templateExists: true,
    items: [
      { kind: "setting", key: "autoPostReviews", payload: { value: false } },
      { kind: "setting", key: "minConfidence", payload: { value: 80 } },
    ],
  });
  const card = html.slice(html.indexOf('id="template-setting-policy"'));

  it("renders under Policy with a checkbox for booleans and a number input for integers", () => {
    const policy = html.slice(html.indexOf('id="template-section-policy"'));
    expect(policy).toContain('id="template-setting-policy"');
    expect(card).toContain('data-key="autoPostReviews"');
    expect(card).toContain('data-key="minConfidence"');
    expect(card).toMatch(/type="number"[^>]*name="value"[^>]*value="80"/);
    expect(card).not.toMatch(/id="setting-autoPostReviews"[^>]* checked/);
  });

  it("offers every policy field in the add form", () => {
    for (const key of [
      "autoPostReviews",
      "allowSelfReview",
      "cleanupMergedWorktrees",
      "minConfidence",
      "maxFindings",
      "cleanupAfterDays",
      "reviewRetentionDays",
    ]) {
      expect(card).toContain(`<option value="${key}">`);
    }
  });
});

describe("renderTemplatesPage GitHub App permissions group", () => {
  const HEADING =
    "GitHub App permissions (used when a GitHub App is created for an agent)";

  it("renders its own heading and checkbox label, apart from the split setting cards", () => {
    const html = renderTemplatesPage(base);
    expect(html).toContain(HEADING);
    expect(html).not.toContain("Agent settings (applied at creation");
    expect(html).toContain('id="template-github-app-permissions"');
    expect(html).toContain('id="template-setting-restrict-slack"');
    expect(html).toContain('id="template-setting-review-on-request"');
  });

  it("places each setting key only in its own card", () => {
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
        { kind: "setting", key: "reviewOnRequest", payload: { value: true } },
      ],
    });
    const card = (id: string): string => {
      const start = html.indexOf(`id="${id}"`);
      const next = html.indexOf('<div class="card"', start);
      return html.slice(start, next === -1 ? undefined : next);
    };
    const slack = card("template-setting-restrict-slack");
    const review = card("template-setting-review-on-request");
    const app = card("template-github-app-permissions");
    expect(slack).toContain('data-key="restrictSlackToMembers"');
    expect(slack).not.toContain('data-key="reviewOnRequest"');
    expect(slack).not.toContain('data-key="githubAppWorkflows"');
    expect(slack).toContain('placeholder="restrictSlackToMembers"');
    expect(review).toContain('data-key="reviewOnRequest"');
    expect(review).not.toContain('data-key="restrictSlackToMembers"');
    expect(review).toContain('placeholder="reviewOnRequest"');
    expect(app).toContain('data-key="githubAppWorkflows"');
    expect(app).toContain("Allow the GitHub App to edit workflow files");
    expect(app).not.toContain('data-key="restrictSlackToMembers"');
    expect(app).not.toContain('data-key="reviewOnRequest"');
    expect(app).toContain(
      '<select name="key" class="form-input" data-setting-label-target="setting-new-label" required>',
    );
    expect(app).toContain('<option value="githubAppWorkflows"');
    expect(app).toContain('<option value="githubAppActions"');
    expect(app).not.toContain('placeholder="githubAppWorkflows"');
    expect(app).toContain("Allow the GitHub App to re-run workflow runs");
    for (const c of [slack, review, app]) {
      expect(c).toContain(
        '<input type="hidden" name="kind" value="setting" />',
      );
    }
  });
});

describe("renderTemplatesPage section grouping (config-ux 6.4)", () => {
  const html = renderTemplatesPage(base);
  const at = (needle: string): number => {
    const i = html.indexOf(needle);
    expect(i).toBeGreaterThan(-1);
    return i;
  };

  it("has the agent section headings in tab order", () => {
    const heads = TEMPLATE_SECTION_IDS.map((k) =>
      at(`id="template-section-${k}"`),
    );
    expect(heads).toEqual([...heads].sort((a, b) => a - b));
    expect(html).toContain("<span>Automation</span>");
    expect(html).toContain("<span>Environment &amp; repos</span>");
    expect(html).toContain("<span>Overview</span>");
    expect(html).toContain("<span>Connections</span>");
    expect(html).toContain("<span>Tools &amp; plugins</span>");
    expect(html).toContain("<span>Policy</span>");
  });

  it("orders the cards under their sections", () => {
    const order = [
      "template-section-general",
      "template-member",
      "template-section-automation",
      "template-cron",
      "template-section-connections",
      "template-github-app-permissions",
      "template-setting-restrict-slack",
      "template-mcpServer",
      "template-credentialRoute",
      "template-section-environment",
      "template-env",
      "template-section-tools",
      "template-tool",
      "template-plugin",
      "template-marketplace",
      "template-section-policy",
      "template-setting-review-on-request",
      "template-phaseMethodology",
      "template-setting-allowlists",
    ].map((id) => at(`id="${id}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("renders every card exactly once", () => {
    for (const id of [
      "template-cron",
      "template-env",
      "template-tool",
      "template-plugin",
      "template-marketplace",
      "template-mcpServer",
      "template-credentialRoute",
      "template-github-app-permissions",
      "template-setting-restrict-slack",
      "template-setting-review-on-request",
      "template-phaseMethodology",
    ]) {
      expect(html.split(`id="${id}"`).length - 1).toBe(1);
    }
  });
});

describe("renderTemplatesPage phaseMethodology kind", () => {
  const html = renderTemplatesPage({
    ...base,
    templateExists: true,
    items: [
      {
        kind: "phaseMethodology",
        key: "review",
        payload: { subagentType: "base:code-reviewer@opus" },
      },
    ],
  });
  const card = html.slice(html.indexOf('id="template-phaseMethodology"'));
  const addForm = card.slice(card.indexOf('class="template-add"'));

  it("uses a select of the six phases for the add form key", () => {
    expect(addForm).toMatch(/<select[^>]*name="key"/);
    for (const p of [
      "prd",
      "plan-session",
      "review",
      "patch",
      "deploy",
      "dev-task",
    ]) {
      expect(addForm).toContain(`<option value="${p}">${p}</option>`);
    }
    expect(addForm.slice(0, addForm.indexOf("</form>"))).not.toMatch(
      /<input[^>]*name="key"/,
    );
  });

  it("keeps the free-text key input for other kinds", () => {
    const tool = html.slice(html.indexOf('id="template-tool"'));
    expect(tool).toMatch(/<input[^>]*name="key"[^>]*required/);
  });

  it("renders an existing row with hidden key, name, labelled reviewer field, save and remove", () => {
    const row = card.slice(0, card.indexOf('class="template-add"'));
    expect(row).toContain('data-kind="phaseMethodology" data-key="review"');
    expect(row).toContain('<input type="hidden" name="key" value="review" />');
    expect(row).toContain("<strong>review");
    expect(row).toContain(
      "Reviewers (comma-separated, optional @model suffix)",
    );
    expect(row).toContain('name="subagentType"');
    expect(row).toContain('value="base:code-reviewer@opus"');
    expect(row).toContain(">Save<");
    expect(row).toContain("items/delete");
    expect(addForm).toContain(
      'placeholder="base:code-reviewer,extra:deploy-reviewer@opus"',
    );
  });
});

describe("phaseMethodologyPayloadFromForm", () => {
  it("maps and trims the reviewer list", () => {
    const form = new FormData();
    form.set("subagentType", "  base:code-reviewer@opus ");
    expect(phaseMethodologyPayloadFromForm(form)).toEqual({
      subagentType: "base:code-reviewer@opus",
    });
  });

  it("maps a missing field to an empty string", () => {
    expect(phaseMethodologyPayloadFromForm(new FormData())).toEqual({
      subagentType: "",
    });
  });
});

describe("renderTemplatesPage Built-in rows", () => {
  const builtinDefaults = {
    tools: ["Bash(ls *)"],
    plugins: ["demo@market"],
    crons: [{ name: "digest", schedule: "0 9 * * *", prompt: "Say <hi>" }],
  };
  const typed: TemplatesPageOpts = { ...base, specialty: "specialist" };

  it("shows no Built-in rows without defaults (no type selected)", () => {
    const html = renderTemplatesPage(base);
    expect(html).not.toContain("template-builtin");
    expect(html).not.toContain(">Override<");
  });

  it("lists cron, tool and plugin defaults read-only with Override links", () => {
    const html = renderTemplatesPage({ ...typed, builtinDefaults });
    expect(html.match(/class="template-builtin"/g)?.length).toBe(3);
    expect(html).toContain("Say &lt;hi&gt;");
    expect(html).not.toContain("Say <hi>");
    expect(html).toContain(
      "specialty=specialist&amp;override=cron%3Adigest#template-cron",
    );
    const row = html.slice(html.indexOf('class="template-builtin"'));
    expect(row.slice(0, row.indexOf("</div>"))).not.toContain("Remove");
    expect(html).not.toContain('data-key="digest" style="display:grid');
  });

  it("keeps account rows editable beside Built-in rows", () => {
    const html = renderTemplatesPage({
      ...typed,
      builtinDefaults,
      items: [{ kind: "tool", key: "Bash(git *)", payload: { enabled: true } }],
    });
    expect(html).toContain('class="template-item" data-kind="tool"');
    expect(html).toContain("Remove");
    expect(html.indexOf("template-builtin")).toBeLessThan(
      html.indexOf('class="template-item"'),
    );
  });

  it("marks an already-overridden default and drops its Override link", () => {
    const html = renderTemplatesPage({
      ...typed,
      builtinDefaults,
      items: [{ kind: "plugin", key: "demo@market", payload: {} }],
    });
    expect(html).toContain("Overridden");
    expect(html).not.toContain("override=plugin%3Ademo%40market");
  });

  it("prefills only the add form named by a valid override", () => {
    const html = renderTemplatesPage({
      ...typed,
      builtinDefaults,
      override: "cron:digest",
    });
    expect(html).toContain('placeholder="daily-digest" value="digest"');
    expect(html).toContain('value="0 9 * * *"');
    const bad = renderTemplatesPage({
      ...typed,
      builtinDefaults,
      override: "cron:missing",
    });
    expect(bad).not.toContain('value="missing"');
  });
});

describe("renderNotInTemplatesNote (CFGUX-8.2)", () => {
  const manifest: TemplateCoverageEntry[] = [
    {
      name: "slackId",
      kind: "column",
      status: "excluded",
      tab: "general",
      reason: "Agent <identity>",
    },
    {
      name: "tokens",
      kind: "relation",
      status: "excluded",
      tab: "connections",
      reason: "Per-agent credentials",
    },
    {
      name: "snap",
      kind: "relation",
      status: "excluded",
      tab: "none",
      reason: "Runtime state",
    },
    { name: "repos", kind: "column", status: "planned", tab: "environment" },
    {
      name: "tools",
      kind: "relation",
      status: "template",
      tab: "tools",
      itemKind: "tool",
    },
  ];

  it("renders a collapsed details with excluded entries grouped by tab", () => {
    const html = renderNotInTemplatesNote(manifest);
    expect(html).toContain("<details");
    expect(html).not.toContain("<details open");
    expect(html).toContain("Not in templates, and why");
    expect(html.indexOf("Overview")).toBeLessThan(html.indexOf("Connections"));
    expect(html.indexOf("Connections")).toBeLessThan(
      html.indexOf("Not on a tab"),
    );
    expect(html).toContain("<code>slackId</code>: Agent &lt;identity&gt;");
    expect(html).toContain("Runtime state");
  });

  it("lists neither planned nor template entries, nor empty tabs", () => {
    const html = renderNotInTemplatesNote(manifest);
    expect(html).not.toContain("repos");
    expect(html).not.toContain("tools");
    expect(html).not.toContain("Policy");
  });

  it("renders nothing when nothing is excluded", () => {
    expect(renderNotInTemplatesNote([])).toBe("");
  });

  it("is on the template page, from the real manifest", () => {
    const html = renderTemplatesPage(base);
    expect(html).toContain('id="template-not-included"');
    expect(html).toContain("<code>slackBotToken</code>");
  });
});

describe("renderTemplatesPage mcpServer kind (CFGUX-10.3)", () => {
  const html = renderTemplatesPage({
    ...base,
    templateExists: true,
    items: [
      {
        kind: "mcpServer",
        key: "docs",
        payload: {
          transport: "http",
          url: "https://mcp.example.com/mcp",
          toolAllowlist: ["search"],
          authType: "header",
          enabled: true,
          credentials: { Authorization: "***" },
        },
      },
    ],
  });

  it("renders the item with its fields and masked credentials", () => {
    expect(html).toContain('data-kind="mcpServer" data-key="docs"');
    expect(html).toContain("https://mcp.example.com/mcp");
    expect(html).toContain('<option value="header" selected>');
    expect(html).toContain("Add http server");
    expect(html).toContain("Add stdio server");
  });
});

describe("renderTemplatesPage MCP editor (CFGUX-10.4)", () => {
  const SECRET = "unit-header-secret-4d2c";
  const server = {
    kind: "mcpServer" as const,
    key: "docs",
    payload: {
      transport: "http",
      url: "https://mcp.example.com/mcp",
      toolAllowlist: [],
      authType: "header",
      enabled: true,
      // The service masks every value; a leaked real value must not render.
      credentials: { Authorization: SECRET, "X-Team": "***" },
    },
  };
  const html = renderTemplatesPage({
    ...base,
    templateExists: true,
    items: [server],
  });

  it("lists saved credential names only and never prefills the field", () => {
    expect(html).toContain("data-saved-credentials");
    expect(html).toContain("<code>Authorization</code>");
    expect(html).toContain("<code>X-Team</code>");
    expect(html).not.toContain(SECRET);
    expect(html).not.toContain("Authorization=");
    expect(html).toMatch(/<textarea name="credentials"[^>]*><\/textarea>/);
    expect(html).toContain(
      '<input type="hidden" name="keepCredential" value="Authorization" />',
    );
  });

  it("shows the sharing notice and keep-when-blank wording", () => {
    expect(html).toContain('id="template-mcp-credential-notice"');
    expect(html).toContain("every agent in this account");
    expect(html).toContain("Leave blank to keep the saved credentials");
  });

  it("renders a stdio server with command and args, no url", () => {
    const out = renderTemplatesPage({
      ...base,
      templateExists: true,
      items: [
        {
          kind: "mcpServer",
          key: "local",
          payload: { transport: "stdio", command: "npx", args: ["-y", "srv"] },
        },
      ],
    });
    expect(out).toContain('data-kind="mcpServer" data-key="local"');
    expect(out).toContain('name="command"');
    expect(out).toContain("-y\nsrv");
  });

  it("renders the Slack entry as its own form with the verified note", () => {
    const empty = renderTemplatesPage(base);
    expect(empty).toContain('id="template-mcp-slack"');
    expect(empty).toContain("Add Slack entry");
    expect(empty).not.toContain("Save Slack entry");
    expect(empty).toContain("skips the entry");
    expect(empty).toContain("no Slack tool is offered");
    expect(empty).toContain("shared Slack workspace");
    // Every tool starts checked on a new entry.
    expect(empty).toContain(
      'name="toolAllowlist" value="post_message" checked',
    );

    const saved = renderTemplatesPage({
      ...base,
      templateExists: true,
      items: [
        {
          kind: "mcpServer",
          key: "slack",
          payload: {
            transport: "builtin",
            toolAllowlist: ["post_message"],
            enabled: true,
            settings: {
              allowChannels: ["C012ABC"],
              denyChannels: [],
              allowBroadcast: true,
              rateLimitPerMin: 7,
            },
          },
        },
      ],
    });
    expect(saved).toContain("Save Slack entry");
    expect(saved).toContain("C012ABC");
    expect(saved).toContain('value="7"');
    expect(saved).toContain(
      'name="toolAllowlist" value="post_message" checked',
    );
    expect(saved).not.toContain(
      'name="toolAllowlist" value="read_thread" checked',
    );
    // The Slack entry is not duplicated in the generic list.
    expect(
      saved.split('data-kind="mcpServer" data-key="slack"').length - 1,
    ).toBe(1);
  });
});

describe("mcpServerPayloadFromForm credentials (CFGUX-10.4)", () => {
  const base = {
    transport: "http",
    url: "https://m.example.com",
    authType: "header",
  };
  const build = (fields: Record<string, string>, keep: string[] = []) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ ...base, ...fields })) f.set(k, v);
    for (const n of keep) f.append("keepCredential", n);
    return mcpServerPayloadFromForm(f);
  };

  it("blank credentials keep every saved name via the mask", () => {
    expect(build({ credentials: "" }, ["A", "B"]).credentials).toEqual({
      A: "***",
      B: "***",
    });
  });

  it("any text replaces the whole set", () => {
    expect(build({ credentials: "C=new" }, ["A", "B"]).credentials).toEqual({
      C: "new",
    });
  });

  it("builtin maps structured Slack fields", () => {
    const f = new FormData();
    f.set("transport", "builtin");
    f.append("toolAllowlist", "post_message");
    f.append("toolAllowlist", "read_thread");
    f.set("allowChannels", "C012ABC, C099XYZ");
    f.set("denyChannels", "");
    f.set("allowBroadcast", "1");
    f.set("rateLimitPerMin", "");
    expect(mcpServerPayloadFromForm(f)).toEqual({
      transport: "builtin",
      toolAllowlist: ["post_message", "read_thread"],
      settings: {
        allowChannels: ["C012ABC", "C099XYZ"],
        denyChannels: [],
        allowBroadcast: true,
        rateLimitPerMin: null,
      },
      enabled: false,
    });
  });
});

describe("mcpServerPayloadFromForm", () => {
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };

  it("maps an http header server, splitting credentials at the first =", () => {
    expect(
      mcpServerPayloadFromForm(
        form({
          transport: "http",
          url: " https://mcp.example.com/mcp ",
          command: "ignored",
          toolAllowlist: "search\n\nfetch",
          authType: "header",
          credentials: "Authorization=Bearer a=b\nX-Team=***",
          enabled: "1",
        }),
      ),
    ).toEqual({
      transport: "http",
      url: "https://mcp.example.com/mcp",
      toolAllowlist: ["search", "fetch"],
      authType: "header",
      credentials: { Authorization: "Bearer a=b", "X-Team": "***" },
      enabled: true,
    });
  });

  it("maps a stdio server and drops credentials for other auth types", () => {
    expect(
      mcpServerPayloadFromForm(
        form({
          transport: "stdio",
          command: "npx",
          args: "-y\nserver",
          authType: "none",
          credentials: "A=b",
        }),
      ),
    ).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["-y", "server"],
      toolAllowlist: [],
      authType: "none",
      enabled: false,
    });
  });

  it("maps a builtin entry with JSON settings and rejects bad JSON", () => {
    expect(
      mcpServerPayloadFromForm(
        form({
          transport: "builtin",
          toolAllowlist: "post_message",
          settings: '{"allowBroadcast":true}',
          enabled: "1",
        }),
      ),
    ).toEqual({
      transport: "builtin",
      toolAllowlist: ["post_message"],
      settings: { allowBroadcast: true },
      enabled: true,
    });
    expect(() =>
      mcpServerPayloadFromForm(
        form({ transport: "builtin", settings: "{nope" }),
      ),
    ).toThrow("settings must be a JSON object");
  });
});

describe("renderTemplatesPage credential route editor (CFGUX-10.6)", () => {
  const SECRET = "unit-route-literal-5e1a";
  const route = {
    kind: "credentialRoute" as const,
    key: "widgets",
    payload: {
      kind: "http",
      upstream: "https://api.example.com",
      policy: { methods: ["GET", "POST"], paths: ["/v1/**", "/health"] },
      enabled: true,
      // The service masks the literal; a leaked real value must not render.
      credentialValue: SECRET,
    },
  };
  const html = renderTemplatesPage({
    ...base,
    templateExists: true,
    items: [route],
  });

  it("renders the card once, under Connections", () => {
    expect(html.split('id="template-credentialRoute"').length - 1).toBe(1);
    const env = html.indexOf('id="template-section-connections"');
    const card = html.indexOf('id="template-credentialRoute"');
    const next = html.indexOf('id="template-section-environment"');
    expect(card).toBeGreaterThan(env);
    expect(card).toBeLessThan(next);
  });

  it("shows the editable fields of a saved route", () => {
    expect(html).toContain('data-kind="credentialRoute" data-key="widgets"');
    expect(html).toContain('value="https://api.example.com"');
    expect(html).toContain('value="GET,POST"');
    expect(html).toContain("/v1/**\n/health");
    expect(html).toContain('<option value="http" selected>');
    expect(html).toMatch(/name="enabled" value="1" checked/);
  });

  it("never renders or prefills the literal, and keeps it when blank", () => {
    expect(html).not.toContain(SECRET);
    expect(html).toMatch(/<input[^>]*name="credentialValue"[^>]*>/);
    expect(html).not.toMatch(/name="credentialValue"[^>]*value=/);
    expect(html).toContain("data-saved-credential");
    expect(html).toContain(
      '<input type="hidden" name="keepCredential" value="1" />',
    );
    expect(html).toContain("Leave blank to keep the saved credential");
  });

  it("shows the sharing and broker notice", () => {
    expect(html).toContain('id="template-route-credential-notice"');
    expect(html).toContain("every agent in this account");
    expect(html).toContain("broker");
    expect(html).toContain("never sees it");
  });

  it("the add form has no keep flag and takes a new literal", () => {
    const empty = renderTemplatesPage(base);
    expect(empty).toContain('id="template-credentialRoute"');
    expect(empty).toContain("Add credential route");
    expect(empty).not.toContain('name="keepCredential"');
    expect(empty).toContain('name="credentialValue"');
  });
});

describe("credentialRoutePayloadFromForm (CFGUX-10.6)", () => {
  const build = (fields: Record<string, string>, keep = false) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    if (keep) f.set("keepCredential", "1");
    return credentialRoutePayloadFromForm(f);
  };
  const fields = {
    routeKind: "http",
    upstream: " https://api.example.com ",
    methods: "GET, POST",
    paths: "/v1/**\r\n/health\n",
    enabled: "1",
  };

  it("maps the fields and a typed literal", () => {
    expect(build({ ...fields, credentialValue: "tok" })).toEqual({
      kind: "http",
      upstream: "https://api.example.com",
      policy: { methods: ["GET", "POST"], paths: ["/v1/**", "/health"] },
      enabled: true,
      credentialValue: "tok",
    });
  });

  it("a blank literal with the keep flag sends the mask", () => {
    expect(
      build({ ...fields, credentialValue: "" }, true).credentialValue,
    ).toBe("***");
  });

  it("typed text beats the keep flag", () => {
    expect(
      build({ ...fields, credentialValue: "new" }, true).credentialValue,
    ).toBe("new");
  });

  it("a blank literal without the flag omits it (the service answers 422)", () => {
    expect("credentialValue" in build({ ...fields, credentialValue: "" })).toBe(
      false,
    );
  });

  it("an unchecked enabled box is false", () => {
    const { enabled: _e, ...rest } = fields;
    expect(build(rest).enabled).toBe(false);
  });
});

describe("summarizeTemplateSection (config-ux 13.4)", () => {
  const item = (
    kind: TemplateItemRow["kind"],
    key: string,
    payload: Record<string, unknown> = {},
  ): TemplateItemRow => ({ kind, key, payload });

  it("says empty when nothing is set", () => {
    for (const s of TEMPLATE_SECTION_IDS) {
      expect(summarizeTemplateSection(s, [])).toBe("empty");
    }
  });

  it("counts env vars and repos and flags image and services", () => {
    const items = [
      item("env", "A"),
      item("env", "B"),
      item("env", "C"),
      item("env", "D"),
      item("repo", "o/a"),
      item("repo", "o/b"),
      item("setting", "imageId", { value: "i1" }),
      item("setting", "services", { value: "x" }),
    ];
    expect(summarizeTemplateSection("environment", items)).toBe(
      "4 env vars, 2 repos, image set, services set",
    );
  });

  it("uses singular nouns and ignores other sections' items", () => {
    const items = [item("cron", "a"), item("env", "A")];
    expect(summarizeTemplateSection("automation", items)).toBe("1 cron");
    expect(summarizeTemplateSection("environment", items)).toBe("1 env var");
    expect(summarizeTemplateSection("policy", items)).toBe("empty");
  });

  it("summarizes overview, connections, tools and policy", () => {
    const items = [
      item("tool", "Bash(git *)"),
      item("plugin", "p"),
      item("marketplace", "m"),
      item("mcpServer", "docs"),
      item("member", "a@x.com"),
      item("setting", "restrictSlackToMembers", { value: true }),
      item("setting", "reviewAuthorAllowlist", { value: ["a"] }),
      item("setting", "reviewOnRequest", { value: true }),
      item("setting", "minConfidence", { value: 50 }),
      item("phaseMethodology", "review"),
    ];
    expect(summarizeTemplateSection("general", items)).toBe("1 member");
    expect(summarizeTemplateSection("connections", items)).toBe(
      "Slack restriction set, 1 MCP server",
    );
    expect(summarizeTemplateSection("tools", items)).toBe(
      "1 tool, 1 plugin, 1 marketplace",
    );
    expect(summarizeTemplateSection("policy", items)).toBe(
      "review on request set, 1 policy setting, 1 phase methodology, 1 author allowlist",
    );
  });
});

describe("collapsible template sections (config-ux 13.4)", () => {
  it("renders every section as a collapsed details with a summary line", () => {
    const html = renderTemplatesPage({
      ...base,
      items: [{ kind: "env", key: "A", payload: { value: "1" } }],
    });
    for (const s of TEMPLATE_SECTION_IDS) {
      expect(html).toMatch(
        new RegExp(
          `<details id="template-section-${s}" class="settings-section template-section">`,
        ),
      );
    }
    expect(html).not.toMatch(/<h2[^>]*template-section/);
    expect(html).toContain(">1 env var</span>");
    expect(html).toContain(">empty</span>");
    expect(html).toContain('data-template-sections="expand"');
    expect(html).toContain('data-template-sections="collapse"');
  });

  it("opens only the section named by openSection", () => {
    expect(isTemplateSectionOpen("policy", { openSection: "policy" })).toBe(
      true,
    );
    expect(isTemplateSectionOpen("tools", { openSection: "policy" })).toBe(
      false,
    );
    expect(isTemplateSectionOpen("tools", {})).toBe(false);
    const html = renderTemplatesPage({
      ...base,
      error: "boom",
      openSection: "connections",
    });
    expect(html).toContain(
      'id="template-section-connections" class="settings-section template-section" open',
    );
    expect((html.match(/template-section" open/g) ?? []).length).toBe(1);
  });

  it("puts the section in every card form and keeps the scope picker outside", () => {
    const html = renderTemplatesPage(base);
    const posts =
      html.match(/<form method="POST"[^>]*template-(item|add)/g) ?? [];
    const hidden =
      html.match(/<input type="hidden" name="section" value="\w+" \/>/g) ?? [];
    expect(hidden.length).toBe(posts.length);
    expect(html.indexOf('class="template-scope"')).toBeLessThan(
      html.indexOf('id="template-section-automation"'),
    );
  });

  it("parses section values", () => {
    expect(parseTemplateSection("policy")).toBe("policy");
    expect(parseTemplateSection("nope")).toBeUndefined();
    expect(parseTemplateSection(undefined)).toBeUndefined();
  });
});

describe("renderTemplatesPage secret items", () => {
  it("shows items that name secrets read-only, so a save cannot drop them", () => {
    const html = renderTemplatesPage({
      ...base,
      items: [
        {
          kind: "credentialRoute",
          key: "widgets",
          payload: {
            kind: "http",
            upstream: "https://api.example.com",
            credentialSource: "secret:WIDGET_TOKEN",
            secretScope: "shared",
          },
        },
        {
          kind: "mcpServer",
          key: "docs",
          payload: {
            transport: "http",
            url: "https://mcp.example.com/mcp",
            secretHeaders: { Authorization: { secret: "DOCS_TOKEN" } },
            secretScope: "agent",
          },
        },
      ],
    });
    expect(html).toContain("<code>WIDGET_TOKEN</code> (shared account secret)");
    expect(html).toContain("<code>DOCS_TOKEN</code> (each agent supplies");
    for (const key of ["widgets", "docs"]) {
      const form = html.split(`data-key="${key}"`)[1]?.split("</form>")[0];
      expect(form).toContain("Remove");
      expect(form).not.toContain(">Save<");
    }
  });
});
