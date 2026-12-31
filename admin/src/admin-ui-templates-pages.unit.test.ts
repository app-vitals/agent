/**
 * admin/src/admin-ui-templates-pages.unit.test.ts
 * Unit tests for renderTemplatesPage (ATP-2.3).
 */

import { describe, expect, it } from "bun:test";
import { renderAgentImageCard } from "./admin-ui-images-pages.ts";
import {
  AGENT_SECTION_LABELS,
  AGENT_SECTIONS,
  renderAgentDetailPage,
} from "./admin-ui-pages.ts";
import {
  credentialRoutePayloadFromForm,
  mcpServerPayloadFromForm,
  phaseMethodologyPayloadFromForm,
} from "./admin-ui-templates.ts";
import {
  managedByBadge,
  parseTemplateSection,
  renderNotInTemplatesNote,
  renderTemplatesPage,
  type TemplateItemRow,
  type TemplatesPageOpts,
} from "./admin-ui-templates-pages.ts";
import type { TemplateCoverageEntry } from "./agent-template-coverage.ts";
import { TEMPLATE_SETTING_KEYS } from "./agent-template-items.ts";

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
  specialtyOptions: [{ value: "specialist", label: "Specialist" }],
  accountId: "acct-1",
  specialty: "specialist",
  items: [],
  templateExists: false,
};

/** Every tab's page, joined, for tests that do not care which tab a card is on. */
const renderAllTabs = (o: TemplatesPageOpts): string =>
  AGENT_SECTIONS.map((section) => renderTemplatesPage({ ...o, section })).join(
    "\n",
  );

/** The table row of an item, up to its end. */
const rowOf = (html: string, kind: string, key: string): string => {
  const at = html.indexOf(
    `<tr class="template-row" data-kind="${kind}" data-key="${key}"`,
  );
  expect(at).toBeGreaterThan(-1);
  return html.slice(at, html.indexOf("</tr>", at));
};

/** One setting's block: its form, badge and help. */
const settingOf = (html: string, key: string): string => {
  const at = html.indexOf(`data-setting="${key}"`);
  expect(at).toBeGreaterThan(-1);
  const next = html.indexOf('class="template-setting"', at);
  return html.slice(at, next === -1 ? undefined : next);
};

describe("renderTemplatesPage", () => {
  it("renders a card per kind and an add form each", () => {
    const html = renderAllTabs(base);
    for (const k of ["env", "tool", "plugin", "cron"]) {
      expect(html).toContain(`id="template-${k}"`);
    }
    expect(html).toContain("No template exists for this agent type yet");
    expect(html).not.toContain("Delete this template");
  });

  it("escapes values and shows the selected scope", () => {
    const html = renderAllTabs({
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
    expect(rowOf(html, "env", "K")).toMatch(/name="secret" value="1" checked/);
  });

  it("defaults a new env var to Secret and leaves a plain one unchecked", () => {
    const html = renderTemplatesPage({
      ...base,
      section: "environment",
      items: [
        { kind: "env", key: "PLAIN", payload: { value: "v", secret: false } },
      ],
    });
    const card = html.slice(html.indexOf('id="template-env"'));
    const at = card.indexOf('class="template-add"');
    expect(at).toBeGreaterThan(-1);
    const add = card.slice(at, card.indexOf("</form>", at));
    expect(add).toContain('name="secret" value="1" checked');
    const row = rowOf(html, "env", "PLAIN");
    expect(row).toContain('name="secret" value="1"');
    expect(row).not.toContain('name="secret" value="1" checked');
  });
});

describe("renderTemplatesPage settings shell (SGL-2.2)", () => {
  it("renders inside the settings layout with Templates active", () => {
    const html = renderAllTabs({ ...base, isAdmin: true });
    expect(html).toContain("settings-sidebar");
    expect(html).toContain(
      'href="/admin/settings/templates" aria-current="page">Templates',
    );
    expect(html).toContain("Agent templates");
  });

  it("shows the ownerOnly GitHub Enterprise item to owners and admins", () => {
    const owner = renderAllTabs(base);
    expect(owner).toContain(
      'class="settings-nav-link" href="/admin/settings/github-enterprise"',
    );
    const admin = renderAllTabs({ ...base, isAdmin: true });
    expect(admin).toContain(
      'class="settings-nav-link" href="/admin/settings/github-enterprise"',
    );
  });
});

describe("renderTemplatesPage marketplace kind (TMK-3.1)", () => {
  const html = renderAllTabs({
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
    expect(html).toContain('action="/admin/settings/templates/items/delete"');
  });
});

describe("renderTemplatesPage setting items", () => {
  const withSetting = (value: boolean) =>
    renderAllTabs({
      ...base,
      templateExists: true,
      items: [
        { kind: "setting", key: "restrictSlackToMembers", payload: { value } },
      ],
    });

  it("renders the agent page's checkbox and label, checked when on", () => {
    const html = withSetting(true);
    expect(html).toContain("Restrict Slack to members");
    expect(settingOf(html, "restrictSlackToMembers")).toMatch(
      /<input[^>]*type="checkbox"[^>]*name="value"[^>]*value="true"[^>]* checked/,
    );
    // Unchecked fallback so the form can submit "off".
    expect(html).toContain(
      '<input type="hidden" name="value" value="false" />',
    );
  });

  it("is unchecked when the setting is off", () => {
    const html = withSetting(false);
    expect(settingOf(html, "restrictSlackToMembers")).not.toMatch(
      /name="value"[^>]*value="true"[^>]* checked/,
    );
  });
});

describe("renderTemplatesPage setting rows show Default or Template", () => {
  const policy = (items: TemplateItemRow[]) =>
    renderTemplatesPage({ ...base, items, section: "policy" });

  it("has a row for every policy field, with no items set", () => {
    // Settings edited on another card or tab; every other one is a policy row.
    const ELSEWHERE = [
      "restrictSlackToMembers",
      "imageId",
      "services",
      "modelSignIn",
      "reviewAuthorAllowlist",
      "patchAuthorAllowlist",
    ];
    const keys = [...policy([]).matchAll(/data-setting="([^"]+)"/g)].map(
      (m) => m[1] as string,
    );
    expect(keys).toContain("cleanupMergedWorktrees");
    expect(keys.sort()).toEqual(
      TEMPLATE_SETTING_KEYS.filter((k) => !ELSEWHERE.includes(k)).sort(),
    );
  });

  it("an unset setting shows the agent default, labelled Default", () => {
    const html = policy([]);
    for (const [key, value] of [
      ["minConfidence", "75"],
      ["maxFindings", "5"],
      ["cleanupAfterDays", "14"],
      ["reviewRetentionDays", "30"],
    ] as const) {
      const row = settingOf(html, key);
      expect(row).toContain(`value="${value}"`);
      expect(row).toContain('data-source="built-in">Default<');
      expect(row).not.toContain("Use default");
    }
    expect(settingOf(html, "autoPostReviews")).toContain(
      'value="true" checked',
    );
    expect(settingOf(html, "allowSelfReview")).not.toContain(
      'value="true" checked',
    );
  });

  it("a set setting shows the template value, labelled Template, and can be dropped", () => {
    const html = policy([
      { kind: "setting", key: "autoPostReviews", payload: { value: false } },
      { kind: "setting", key: "minConfidence", payload: { value: 80 } },
      { kind: "setting", key: "reviewOnRequest", payload: { value: false } },
    ]);
    const auto = settingOf(html, "autoPostReviews");
    expect(auto).toContain('data-source="template">Template<');
    expect(auto).toContain("Use default");
    expect(auto).not.toContain('value="true" checked');
    expect(settingOf(html, "minConfidence")).toMatch(
      /type="number"[^>]*name="value"[^>]*value="80"/,
    );
    expect(settingOf(html, "reviewOnRequest")).not.toContain(
      'value="true" checked',
    );
    expect(settingOf(html, "maxFindings")).toContain(">Default<");
  });

  it("GitHub App permissions and the Slack restriction sit on their own cards", () => {
    const html = renderTemplatesPage({
      ...base,
      section: "connections",
      items: [
        {
          kind: "setting",
          key: "githubAppWorkflows",
          payload: { value: true },
        },
      ],
    });
    const github = html.slice(
      html.indexOf('id="template-github-app-permissions"'),
      html.indexOf('id="template-setting-restrict-slack"'),
    );
    const slack = html.slice(
      html.indexOf('id="template-setting-restrict-slack"'),
      html.indexOf('id="template-mcpServer"'),
    );
    expect(github).toContain("Allow the GitHub App to edit workflow files");
    expect(github).toContain("Allow the GitHub App to re-run workflow runs");
    expect(settingOf(github, "githubAppWorkflows")).toContain(">Template<");
    expect(settingOf(github, "githubAppActions")).toContain(">Default<");
    expect(github).not.toContain("restrictSlackToMembers");
    // The restriction is off by default: saving the row as shown must not
    // silently lock Slack to members.
    expect(settingOf(slack, "restrictSlackToMembers")).not.toContain(
      'value="true" checked',
    );
    expect(slack).not.toContain("githubApp");
  });
});

describe("renderTemplatesPage model sign-in card", () => {
  const card = (items: TemplateItemRow[]): string => {
    const html = renderTemplatesPage({
      ...base,
      items,
      section: "connections",
    });
    return html.slice(
      html.indexOf('id="template-setting-model-sign-in"'),
      html.indexOf('id="template-github-app-permissions"'),
    );
  };

  it("offers the method only, not set and labelled Default at first", () => {
    const html = card([]);
    expect(html).toContain('<option value="" selected>Not set</option>');
    expect(html).toContain('data-source="built-in">Default<');
    expect(html).not.toContain('type="password"');
  });

  it("selects the template's method, labelled Template", () => {
    const html = card([
      { kind: "setting", key: "modelSignIn", payload: { value: "gateway" } },
    ]);
    expect(html).toContain('<option value="gateway" selected>');
    expect(html).toContain('data-source="template">Template<');
  });
});

describe("the editor uses the agent page's tabs and rows", () => {
  const DATE = "2026-01-01T00:00:00.000Z";
  /** The agent page on a tab, with every card a manager sees. */
  const agentPage = (section: (typeof AGENT_SECTIONS)[number]): string =>
    renderAgentDetailPage(
      {
        id: "a1",
        name: "Agent",
        slackId: null,
        specialty: "specialist",
        selfHosted: false,
        repos: [],
        authorAllowlist: [],
        patchAuthorAllowlist: [],
        missingRequiredEnv: [],
        restrictSlackToMembers: true,
        createdAt: DATE,
        updatedAt: DATE,
      } as never,
      {} as never,
      [],
      [],
      [],
      [],
      [],
      "u@x.com",
      true,
      {
        section,
        modelSignInForm: true,
        mcpServers: [],
        credentialRoutes: [],
        credentialRoutesCard: { agentId: "a1", canManage: true },
        servicesCard: { text: "" },
        // Same order as admin-ui.ts: the image card follows the repos.
        sectionCardsHtml: {
          environment: [
            renderAgentImageCard({ agentId: "a1", imageId: null, images: [] }),
          ],
        },
      } as never,
    );
  const titles = (html: string): string[] =>
    [...html.matchAll(/<div class="card-title">([^<]*)/g)].map((m) =>
      (m[1] as string).trim(),
    );
  /** Cards an agent has and a type template cannot: runtime state and tokens. */
  const AGENT_ONLY = [
    "Needs setup",
    "Configured",
    "Runtime",
    "Task Store Tokens",
    "Voice",
    "Set by connections",
  ];
  /** The one template card with no agent card: its value has no page yet. */
  const TEMPLATE_ONLY = ["Phase methodology"];

  it("has the agent page's tabs, in order, and marks the open one", () => {
    const html = renderTemplatesPage({ ...base, section: "policy" });
    const nav = html.slice(
      html.indexOf('class="template-tabs"'),
      html.indexOf("</nav>", html.indexOf('class="template-tabs"')),
    );
    const labels = [...nav.matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map((m) => m[1]);
    expect(labels).toEqual(
      AGENT_SECTIONS.map((s) => AGENT_SECTION_LABELS[s].replace(/&/g, "&amp;")),
    );
    expect(nav).toContain(
      "accountId=acct-1&amp;specialty=specialist&amp;section=tools",
    );
    expect(nav.match(/aria-current="page"/g)).toHaveLength(1);
    expect(nav).toMatch(/section=policy" aria-current="page">Policy/);
  });

  for (const section of AGENT_SECTIONS) {
    it(`${section}: the same cards in the same order`, () => {
      const agent = titles(agentPage(section)).filter(
        (t) => !AGENT_ONLY.some((a) => t.startsWith(a)),
      );
      const template = titles(
        renderTemplatesPage({
          ...base,
          section,
          accountImages: [],
        }),
      ).filter((t) => !TEMPLATE_ONLY.includes(t));
      expect(agent.length).toBeGreaterThan(0);
      expect(template).toEqual(agent);
    });
  }

  it("table columns are the agent's, without its runtime-only ones", () => {
    const heads = (html: string): string[] =>
      [...html.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((m) => m[1] as string);
    const RUNTIME_ONLY = [
      "Last run",
      "Created",
      "Added",
      "Origin",
      "Identity",
      "Label",
      "Kind",
    ];
    for (const section of ["general", "environment", "tools"] as const) {
      const agent = new Set(heads(agentPage(section)));
      for (const h of heads(renderTemplatesPage({ ...base, section }))) {
        expect(agent.has(h)).toBe(true);
      }
    }
    const crons = heads(
      renderTemplatesPage({ ...base, section: "automation" }),
    );
    const agentCrons = heads(agentPage("automation"));
    expect(crons).toEqual(
      agentCrons
        .slice(0, agentCrons.length / 2)
        .filter((h) => !RUNTIME_ONLY.includes(h)),
    );
  });

  it("connections: each table's columns are the agent's, but for the listed ones", () => {
    /** Named headings of the first table at or after the element with `id`. */
    const headsOf = (html: string, id: string): string[] => {
      const at = html.indexOf(`id="${id}"`);
      expect(at).toBeGreaterThan(-1);
      const head = html.slice(at, html.indexOf("</thead>", at));
      return [...head.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map(
        (m) => m[1] as string,
      );
    };
    const agent = agentPage("connections");
    const template = renderTemplatesPage({ ...base, section: "connections" });
    const tables = [
      {
        agentId: "mcp-servers-table",
        templateId: "template-mcpServer",
        // Resolved per agent: who can read the credential, sign-in, health.
        agentOnly: ["Access", "Identity", "Status"],
        templateOnly: [],
      },
      {
        agentId: "credential-routes-table",
        templateId: "template-credentialRoute",
        // Resolved per agent.
        agentOnly: ["Access"],
        // The agent page shows these under "Route details" in the Name cell.
        templateOnly: ["Kind", "Upstream", "Source"],
      },
    ];
    for (const t of tables) {
      const agentHeads = headsOf(agent, t.agentId);
      const templateHeads = headsOf(template, t.templateId);
      const shared = agentHeads.filter((h) => templateHeads.includes(h));
      expect(agentHeads.filter((h) => !shared.includes(h))).toEqual(
        t.agentOnly,
      );
      expect(templateHeads.filter((h) => !agentHeads.includes(h))).toEqual(
        t.templateOnly,
      );
      expect(templateHeads.filter((h) => agentHeads.includes(h))).toEqual(
        shared,
      );
    }
  });

  it("renders only the open tab, Overview when none is named", () => {
    const html = renderTemplatesPage(base);
    expect(html).toContain('id="template-section-general"');
    expect(html).not.toContain('id="template-section-policy"');
    expect(html).not.toContain('id="template-env"');
    expect(html).not.toContain("data-template-sections");
  });

  it("puts the open tab in every form, so a save returns to it", () => {
    for (const section of AGENT_SECTIONS) {
      const html = renderTemplatesPage({ ...base, section });
      const forms = [
        ...html.matchAll(
          /<form method="POST" action="\/admin\/settings\/templates[^>]*>([\s\S]*?)<\/form>/g,
        ),
      ];
      expect(forms.length).toBeGreaterThan(0);
      for (const f of forms) {
        expect(f[1]).toContain(
          `<input type="hidden" name="section" value="${section}" />`,
        );
      }
    }
  });

  it("parses section values", () => {
    expect(parseTemplateSection("policy")).toBe("policy");
    expect(parseTemplateSection("nope")).toBeUndefined();
    expect(parseTemplateSection(undefined)).toBeUndefined();
  });
});

describe("renderTemplatesPage phaseMethodology kind", () => {
  const html = renderAllTabs({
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
  const addForm = card.slice(
    card.indexOf('class="template-add"'),
    card.indexOf("</form>"),
  );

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
    expect(addForm).not.toMatch(/<input[^>]*name="key"/);
    expect(addForm).toContain(
      'placeholder="base:code-reviewer,extra:deploy-reviewer@opus"',
    );
  });

  it("keeps the free-text key input for other kinds", () => {
    const tool = html.slice(html.indexOf('id="template-tool"'));
    expect(tool).toMatch(/<input[^>]*name="key"[^>]*required/);
  });

  it("renders an existing row with its reviewers, an edit form and remove", () => {
    const row = rowOf(html, "phaseMethodology", "review");
    expect(row).toContain('<input type="hidden" name="key" value="review" />');
    expect(row).toContain(
      "Reviewers (comma-separated, optional @model suffix)",
    );
    expect(row).toContain('name="subagentType"');
    expect(row).toContain('value="base:code-reviewer@opus"');
    expect(row).toContain(">Save<");
    expect(row).toContain("items/delete");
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

describe("renderTemplatesPage Default rows", () => {
  const builtinDefaults = {
    tools: ["Bash(ls *)"],
    plugins: ["demo@market"],
    crons: [{ name: "digest", schedule: "0 9 * * *", prompt: "Say <hi>" }],
  };

  it("shows no Override without defaults", () => {
    expect(renderAllTabs(base)).not.toContain(">Override<");
  });

  it("lists cron, tool and plugin defaults read-only with Override links", () => {
    const html = renderAllTabs({ ...base, builtinDefaults });
    for (const [kind, key] of [
      ["cron", "digest"],
      ["tool", "Bash(ls *)"],
      ["plugin", "demo@market"],
    ] as const) {
      const row = rowOf(html, kind, key);
      expect(row).toContain('data-source="built-in">Default<');
      expect(row).toContain(">Override<");
      expect(row).not.toContain("Remove");
      expect(row).not.toContain("<form");
    }
    expect(html).toContain("Say &lt;hi&gt;");
    expect(html).not.toContain("Say <hi>");
    expect(html).toContain(
      "specialty=specialist&amp;section=automation&amp;override=cron%3Adigest#template-cron",
    );
  });

  it("keeps template rows editable beside Default rows", () => {
    const html = renderAllTabs({
      ...base,
      builtinDefaults,
      items: [{ kind: "tool", key: "Bash(git *)", payload: { enabled: true } }],
    });
    const row = rowOf(html, "tool", "Bash(git *)");
    expect(row).toContain('data-source="template">Template<');
    expect(row).toContain("Remove");
    expect(row).toContain(">Edit<");
    expect(rowOf(html, "tool", "Bash(ls *)")).toContain(">Default<");
  });

  it("a default the template sets is one Template row that says it replaces it", () => {
    const html = renderTemplatesPage({
      ...base,
      section: "tools",
      builtinDefaults,
      items: [{ kind: "plugin", key: "demo@market", payload: {} }],
    });
    expect(
      html.split('<tr class="template-row" data-kind="plugin"'),
    ).toHaveLength(2);
    const row = rowOf(html, "plugin", "demo@market");
    expect(row).toContain(">Template<");
    expect(row).toContain("data-replaces-default");
    expect(html).not.toContain("override=plugin%3Ademo%40market");
  });

  it("prefills only the add form named by a valid override", () => {
    const html = renderAllTabs({
      ...base,
      builtinDefaults,
      override: "cron:digest",
    });
    expect(html).toContain('placeholder="daily-digest" value="digest"');
    expect(html).toContain('value="0 9 * * *"');
    const bad = renderAllTabs({
      ...base,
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
    const html = renderAllTabs(base);
    expect(html).toContain('id="template-not-included"');
    expect(html).toContain("<code>slackBotToken</code>");
  });
});

describe("renderTemplatesPage mcpServer kind (CFGUX-10.3)", () => {
  const html = renderAllTabs({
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
  const html = renderAllTabs({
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
    const out = renderAllTabs({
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

  it("offers the Slack entry as an add form, and a saved one as a table row", () => {
    const empty = renderAllTabs(base);
    expect(empty).toContain('id="template-mcp-slack"');
    expect(empty).toContain("Add Slack entry");
    expect(empty).toContain("skips the entry");
    expect(empty).toContain("no Slack tool is offered");
    expect(empty).toContain("shared Slack workspace");
    // Every tool starts checked on a new entry.
    expect(empty).toContain(
      'name="toolAllowlist" value="post_message" checked',
    );

    const saved = renderAllTabs({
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
    expect(saved).not.toContain("Add Slack entry");
    const row = rowOf(saved, "mcpServer", "slack");
    expect(row).toContain("C012ABC");
    expect(row).toContain('value="7"');
    expect(row).toContain('name="toolAllowlist" value="post_message" checked');
    expect(row).not.toContain(
      'name="toolAllowlist" value="read_thread" checked',
    );
    expect(row).toContain('name="transport" value="builtin"');
    // One edit form for the entry.
    expect(
      saved.split('class="template-item" data-kind="mcpServer"').length - 1,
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
  const html = renderAllTabs({
    ...base,
    templateExists: true,
    items: [route],
  });

  it("renders the card once, under Connections", () => {
    expect(html.split('id="template-credentialRoute"').length - 1).toBe(1);
    expect(renderTemplatesPage({ ...base, section: "connections" })).toContain(
      'id="template-credentialRoute"',
    );
  });

  it("shows the editable fields of a saved route", () => {
    expect(html).toContain('data-kind="credentialRoute" data-key="widgets"');
    expect(html).toContain('value="https://api.example.com"');
    expect(html).toContain('value="GET,POST"');
    expect(html).toContain("/v1/**\n/health");
    expect(html).toContain('<option value="http" selected>');
    expect(html).toMatch(/name="enabled" value="1" checked/);
  });

  it("never renders a stored literal, keeps it by default and says to move it", () => {
    expect(html).not.toContain(SECRET);
    // No secret store: nothing on the form takes a value.
    expect(html).not.toContain('name="credentialValue"');
    expect(html).toContain('<option value="keep" selected>');
    expect(html).toContain("data-saved-credential");
    expect(html).toContain(
      '<input type="hidden" name="keepCredential" value="1" />',
    );
    expect(html).toContain("Move it to a secret");
  });

  it("shows the sharing and broker notice", () => {
    expect(html).toContain('id="template-route-credential-notice"');
    expect(html).toContain("every agent in this account");
    expect(html).toContain("broker");
    expect(html).toContain("never sees it");
  });

  it("shows an npm route's scopes and edits it with the npm fields", () => {
    const page = renderAllTabs({
      ...base,
      templateExists: true,
      items: [
        {
          ...route,
          key: "packages",
          payload: {
            ...route.payload,
            kind: "npm",
            upstream: "https://registry.example.com/",
            scopes: ["@example-scope", "@other"],
            publicUpstream: "https://registry.npmjs.org/",
          },
        },
      ],
    });
    const start = page.indexOf(
      'data-kind="credentialRoute" data-key="packages"',
    );
    expect(start).toBeGreaterThan(-1);
    const row = page.slice(start, page.indexOf("</tr>", start));
    expect(row).toContain(
      "Scopes @example-scope, @other; everything else from https://registry.npmjs.org/",
    );
    expect(row).toContain('<option value="npm" selected');
    expect(row).toContain('name="scopes"');
    expect(row).toContain('value="@example-scope, @other"');
    expect(row).toContain('name="keepCredential"');
  });

  const npmSecrets: Array<
    [string, Record<string, unknown>, string, string, string]
  > = [
    [
      "a shared secret",
      { credentialSource: "secret:TEAM_TOKEN", secretScope: "shared" },
      "existing",
      "TEAM_TOKEN",
      "",
    ],
    [
      "an agent secret",
      { credentialSource: "secret:OWN_TOKEN", secretScope: "agent" },
      "agent",
      "",
      "OWN_TOKEN",
    ],
    ["a stored value", { credentialValue: "***" }, "keep", "", ""],
  ];
  for (const [what, source, mode, existing, name, kind] of npmSecrets.flatMap(
    (row) => (["npm", "http", "git"] as const).map((k) => [...row, k] as const),
  )) {
    it(`an ${kind} row with ${what} opens on that choice`, () => {
      const page = renderAllTabs({
        ...base,
        templateExists: true,
        accountSecretNames: ["OTHER_TOKEN", "TEAM_TOKEN"],
        items: [
          {
            kind: "credentialRoute",
            key: "packages",
            payload: {
              kind,
              upstream: "https://registry.example.com/",
              ...(kind === "npm"
                ? {
                    scopes: ["@example-scope"],
                    publicUpstream: "https://registry.npmjs.org/",
                  }
                : {}),
              ...source,
            },
          },
        ],
      });
      const row = rowOf(page, "credentialRoute", "packages");
      const selected = (select: string) => {
        const at = row.indexOf(`<select name="${select}"`);
        expect(at).toBeGreaterThan(-1);
        const html = row.slice(at, row.indexOf("</select>", at));
        return [...html.matchAll(/<option value="([^"]*)" selected>/g)].map(
          (m) => m[1],
        );
      };
      expect(selected("secretMode")).toEqual([mode]);
      expect(selected("existingSecret")).toEqual([existing]);
      expect(row).toMatch(new RegExp(`name="secretName"[^>]* value="${name}"`));
    });
  }

  it("the add form offers secrets only, with no stored value to keep", () => {
    const empty = renderAllTabs({ ...base, accountSecretNames: [] });
    expect(empty).toContain('id="template-credentialRoute"');
    expect(empty).toContain("Add credential route");
    expect(empty).not.toContain('name="keepCredential"');
    expect(empty).not.toContain('<option value="keep"');
    expect(empty).toContain('<option value="new" selected>');
    expect(empty).toContain("Value of a new account secret");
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

  it("maps the fields and never puts a typed value in the payload", () => {
    expect(build({ ...fields, credentialValue: "tok" })).toEqual({
      kind: "http",
      upstream: "https://api.example.com",
      policy: { methods: ["GET", "POST"], paths: ["/v1/**", "/health"] },
      enabled: true,
    });
  });

  it("a blank literal with the keep flag sends the mask", () => {
    expect(
      build({ ...fields, credentialValue: "" }, true).credentialValue,
    ).toBe("***");
  });

  it("a secret choice beats the keep flag, for every kind", () => {
    for (const routeKind of ["http", "git", "npm"]) {
      const payload = build(
        { ...fields, routeKind, secretMode: "agent", secretName: "OWN_TOKEN" },
        true,
      );
      expect(payload).toMatchObject({
        kind: routeKind,
        credentialSource: "secret:OWN_TOKEN",
        secretScope: "agent",
      });
      expect(payload).not.toHaveProperty("credentialValue");
    }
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

describe("renderTemplatesPage secret items", () => {
  it("shows items that name secrets read-only, so a save cannot drop them", () => {
    const html = renderAllTabs({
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
      const kind = key === "widgets" ? "credentialRoute" : "mcpServer";
      const row = rowOf(html, kind, key);
      expect(row).toContain("Remove");
      expect(row).not.toContain(">Save<");
      expect(row).not.toContain(">Edit<");
    }
  });

  it("edits an http route's secret when the account secrets are listed", () => {
    const html = renderAllTabs({
      ...base,
      accountSecretNames: ["WIDGET_TOKEN"],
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
      ],
    });
    const row = rowOf(html, "credentialRoute", "widgets");
    expect(row).toContain("<code>WIDGET_TOKEN</code> (shared account secret)");
    expect(row).toContain("Remove");
    expect(row).toContain(">Save<");
    expect(row).toContain('<option value="WIDGET_TOKEN" selected>');
    expect(row).not.toContain(">Edit<");
    expect(row).not.toContain('name="routeKind"');
  });
});
