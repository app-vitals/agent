import { describe, expect, it } from "bun:test";
import {
  allowlistsRow,
  buildConfiguredRows,
  type ConfiguredCardInput,
  configuredHeading,
  countAttention,
  cronsRow,
  envRow,
  imageServicesRow,
  mcpNeedsAuthorization,
  mcpRow,
  membersRow,
  renderConfiguredCard,
  reposRow,
  setupStepRow,
  templateRow,
  toolsRow,
} from "./admin-ui-agent-configured.ts";
import { agentSectionPath } from "./admin-ui-pages.ts";
import { escapeHtml as escapeHtmlForTest } from "./admin-ui-styles.ts";

const href = (s: Parameters<typeof agentSectionPath>[1]) =>
  agentSectionPath("a1", s);

function fullInput(
  over: Partial<ConfiguredCardInput> = {},
): ConfiguredCardInput {
  return {
    href,
    template: { detached: false, differingFields: [] },
    setupSteps: [
      { id: "slack", connected: true, href: href("connections") },
      { id: "github", connected: true, href: href("connections") },
    ],
    reposCount: 2,
    envCount: 3,
    missingRequiredEnv: [],
    imageId: "img-1",
    servicesCount: 1,
    cronsActive: 2,
    cronsTotal: 3,
    toolsCount: 1,
    pluginsCount: 1,
    mcpServers: [
      {
        enabled: true,
        transport: "http",
        authType: "oauth",
        oauthStatus: "connected",
      },
    ],
    mcpOAuthEnabled: true,
    membersCount: 2,
    reviewAllowlistSet: true,
    patchAllowlistSet: true,
    ...over,
  };
}

describe("templateRow", () => {
  it("following with no drift is ok", () => {
    expect(templateRow({ detached: false, differingFields: [] }, href)).toEqual(
      {
        label: "Template",
        text: "Following its template",
        status: "ok",
        href: "/admin/agents/a1",
      },
    );
  });
  it("detached is neutral", () => {
    const r = templateRow({ detached: true, differingFields: ["X"] }, href);
    expect(r.status).toBe("neutral");
    expect(r.text).toContain("Detached");
  });
  it("differing fields need attention and name the count", () => {
    const r = templateRow(
      { detached: false, differingFields: ["Max findings", "Services"] },
      href,
    );
    expect(r.status).toBe("attention");
    expect(r.text).toContain("2 fields differ");
    expect(r.text).toContain("Max findings, Services");
  });
  it("singular for one field", () => {
    expect(
      templateRow({ detached: false, differingFields: ["A"] }, href).text,
    ).toContain("1 field differ");
  });
});

describe("setupStepRow", () => {
  it("connected is ok, unconnected needs attention, linked to the step href", () => {
    expect(setupStepRow({ id: "slack", connected: true, href: "/h" })).toEqual({
      label: "Slack",
      text: "Connected",
      status: "ok",
      href: "/h",
    });
    expect(
      setupStepRow({ id: "github", connected: false, href: "/h" }),
    ).toEqual({
      label: "GitHub",
      text: "Not connected",
      status: "attention",
      href: "/h",
    });
  });
});

describe("reposRow / envRow / cronsRow / imageServicesRow / membersRow / allowlistsRow", () => {
  it("repos", () => {
    expect(reposRow(0, href)).toMatchObject({
      text: "No repos",
      status: "neutral",
      href: "/admin/agents/a1/environment",
    });
    expect(reposRow(1, href)).toMatchObject({ text: "1 repo", status: "ok" });
    expect(reposRow(3, href).text).toBe("3 repos");
  });
  it("env flags missing required keys", () => {
    expect(envRow(2, [], href)).toMatchObject({
      text: "2 set",
      status: "ok",
    });
    expect(envRow(0, [], href).status).toBe("neutral");
    const r = envRow(1, ["A_KEY", "B_KEY"], href);
    expect(r.status).toBe("attention");
    expect(r.text).toBe("1 set; missing required: A_KEY, B_KEY");
    expect(r.href).toBe("/admin/agents/a1/environment");
  });
  it("image and services", () => {
    expect(imageServicesRow(null, 0, href).text).toBe(
      "Platform default image; no services",
    );
    expect(imageServicesRow("i", 2, href).text).toBe(
      "Custom image; 2 services",
    );
    expect(imageServicesRow(undefined, 1, href).status).toBe("neutral");
  });
  it("crons", () => {
    expect(cronsRow(2, 3, href)).toMatchObject({
      text: "2 of 3 active",
      status: "ok",
      href: "/admin/agents/a1/automation",
    });
    expect(cronsRow(0, 3, href).status).toBe("neutral");
    expect(cronsRow(0, 0, href).text).toBe("No crons");
  });
  it("members link to the People card on Overview", () => {
    expect(membersRow(1, href)).toEqual({
      label: "Members",
      text: "1 member",
      status: "neutral",
      href: "/admin/agents/a1#people",
    });
  });
  it("author allowlists link to Policy", () => {
    expect(allowlistsRow(true, false, href)).toEqual({
      label: "Author allowlists",
      text: "review set, patch not set",
      status: "neutral",
      href: "/admin/agents/a1/policy",
    });
  });
});

describe("toolsRow / mcpRow", () => {
  const http = { enabled: true, transport: "http" } as const;
  it.each([
    [{ ...http, authType: "oauth", oauthStatus: "connected" }, true, false],
    [{ ...http, authType: "oauth", oauthStatus: "pending" }, true, true],
    [
      { ...http, authType: "oauth", oauthStatus: "reconnect_needed" },
      true,
      true,
    ],
    [{ ...http, authType: "oauth", oauthStatus: null }, true, true],
    [{ ...http, authType: "header", oauthStatus: null }, true, false],
    [{ enabled: true }, true, false],
    [
      {
        enabled: false,
        transport: "http",
        authType: "oauth",
        oauthStatus: "pending",
      },
      true,
      false,
    ],
    // Same rule as the Connections tab's "not connected": no OAuth set up,
    // or a non-http transport, means no Connect action, so no warning.
    [{ ...http, authType: "oauth", oauthStatus: null }, false, false],
    [
      {
        enabled: true,
        transport: "stdio",
        authType: "oauth",
        oauthStatus: null,
      },
      true,
      false,
    ],
    [{ enabled: true, authType: "oauth", oauthStatus: null }, true, false],
  ] as const)(
    "%j (oauth enabled: %p) needs authorization: %p",
    (server, oauthEnabled, expected) => {
      expect(mcpNeedsAuthorization(server, oauthEnabled)).toBe(expected);
    },
  );

  it("does not flag an unconnected oauth server when OAuth is not set up", () => {
    const r = mcpRow(
      [{ ...http, authType: "oauth", oauthStatus: null }],
      false,
      href,
    );
    expect(r.status).toBe("ok");
    expect(r.text).toBe("1 MCP server");
  });

  it("flags servers needing authorization and links to Connections", () => {
    const r = mcpRow(
      [
        { ...http, authType: "oauth", oauthStatus: "pending" },
        { ...http, authType: "oauth", oauthStatus: "connected" },
      ],
      true,
      href,
    );
    expect(r.status).toBe("attention");
    expect(r.text).toBe("2 MCP servers; 1 server to authorize");
    expect(r.href).toBe("/admin/agents/a1/connections");
  });

  it("tools and plugins link to Tools & plugins", () => {
    expect(toolsRow(2, 1, href)).toEqual({
      label: "Tools & plugins",
      text: "2 tools, 1 plugin",
      status: "ok",
      href: "/admin/agents/a1/tools",
    });
  });

  it("ok when something is set, neutral when empty", () => {
    expect(toolsRow(1, 0, href).status).toBe("ok");
    expect(toolsRow(0, 0, href).status).toBe("neutral");
    expect(mcpRow([], true, href).status).toBe("neutral");
  });
});

describe("buildConfiguredRows and heading", () => {
  it("fully set up agent has no attention rows", () => {
    const rows = buildConfiguredRows(fullInput());
    expect(rows.map((r) => r.label)).toEqual([
      "Template",
      "Slack",
      "GitHub",
      "Repos",
      "Environment variables",
      "Image and services",
      "Crons",
      "Tools & plugins",
      "MCP servers",
      "Members",
      "Author allowlists",
    ]);
    expect(countAttention(rows)).toBe(0);
    expect(configuredHeading(0)).toBe("Configured: nothing needs attention");
  });
  it("omits the template row when templates are unavailable", () => {
    const { template: _t, ...rest } = fullInput();
    expect(buildConfiguredRows(rest).map((r) => r.label)).not.toContain(
      "Template",
    );
  });
  it("counts each problem state", () => {
    const rows = buildConfiguredRows(
      fullInput({
        setupSteps: [
          { id: "slack", connected: false, href: href("connections") },
          { id: "github", connected: true, href: href("connections") },
        ],
        missingRequiredEnv: ["K"],
        mcpServers: [
          {
            enabled: true,
            transport: "http",
            authType: "oauth",
            oauthStatus: null,
          },
        ],
        template: { detached: false, differingFields: ["Services"] },
      }),
    );
    expect(countAttention(rows)).toBe(4);
    expect(configuredHeading(4)).toBe("Configured: 4 areas need attention");
    expect(configuredHeading(1)).toBe("Configured: 1 area needs attention");
  });
});

describe("renderConfiguredCard", () => {
  it("renders rows with status, escaped text and links", () => {
    const html = renderConfiguredCard(
      [
        {
          label: "A<b>",
          text: "x & y",
          status: "attention",
          href: "/p?a=1&b=2",
        },
        { label: "B", text: "ok", status: "ok", href: "/q" },
      ],
      escapeHtmlForTest,
    );
    expect(html).toContain('id="configured"');
    expect(html).toContain('data-attention="1"');
    expect(html).toContain("A&lt;b&gt;");
    expect(html).toContain("x &amp; y");
    expect(html).toContain('href="/p?a=1&amp;b=2"');
    expect(html).toContain('data-status="ok"');
  });
});
