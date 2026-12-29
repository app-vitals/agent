/**
 * admin/src/admin-ui-mcp-servers.unit.test.ts
 * Unit tests for the MCP Servers card renderer and form parsing.
 */

import { describe, expect, test } from "bun:test";
import {
  buildHeaderCredentials,
  type McpServerItem,
  parseCredentialLines,
  parseLines,
  parseProbeStep,
  readBuiltinSlackForm,
  readMcpServerForm,
  renderMcpServersCard,
  serializeToolSelection,
} from "./admin-ui-mcp-servers.ts";

const SECRET = "s3cr3t-value-do-not-render";

const stdio: McpServerItem = {
  id: "s1",
  name: "docs",
  transport: "stdio",
  command: "npx",
  args: ["-y", "docs-server"],
  url: null,
  toolAllowlist: ["search"],
  enabled: true,
  credentials: { API_KEY: "***" },
};
const http: McpServerItem = {
  id: "s2",
  name: "remote",
  transport: "http",
  command: null,
  args: [],
  url: "https://mcp.example.com/mcp",
  toolAllowlist: [],
  enabled: false,
  credentials: { Authorization: "***" },
};

describe("renderMcpServersCard", () => {
  test("lists both transports with masked credential names", () => {
    const html = renderMcpServersCard("agent-1", [stdio, http], true);
    expect(html).toContain('data-mcp-server="docs"');
    expect(html).toContain("npx");
    expect(html).toContain("docs-server");
    expect(html).toContain("https://mcp.example.com/mcp");
    expect(html).toContain("API_KEY: ***");
    expect(html).toContain("Authorization: ***");
    expect(html).toContain("disabled");
    expect(html).toContain("Enable");
  });

  test("never renders a credential value, even if one leaks into the item", () => {
    const leaky = { ...stdio, credentials: { API_KEY: SECRET } };
    const html = renderMcpServersCard("agent-1", [leaky], true);
    // The wire shape is masked by serializeAgentMcpServer; the card also
    // ignores the value and prints only the mask.
    expect(html).not.toContain(SECRET);
    expect(html).toContain("API_KEY: ***");
  });

  test("edit form states blank keeps and filled replaces", () => {
    const html = renderMcpServersCard("agent-1", [stdio], true);
    expect(html).toContain("Leave blank to keep the stored credentials");
    expect(html).toContain("replaces the whole set");
  });

  test("escapes names and urls", () => {
    const evil = {
      ...http,
      name: "<script>x</script>",
      url: 'https://a.test/"><img>',
    };
    const html = renderMcpServersCard("agent-1", [evil], true);
    expect(html).not.toContain("<script>x</script>");
    expect(html).not.toContain('"><img>');
  });

  test("without manage rights no forms render", () => {
    const html = renderMcpServersCard("agent-1", [stdio], false);
    expect(html).not.toContain("<form");
    expect(html).toContain("docs");
  });

  test("a blank allowlist renders as inert for http and stdio, names otherwise", () => {
    const blankStdio = { ...stdio, toolAllowlist: [] };
    for (const item of [blankStdio, http]) {
      const html = renderMcpServersCard("agent-1", [item], true);
      expect(html).toContain("inert: no tools exposed");
      expect(html).not.toContain("all tools");
    }
    const listed = renderMcpServersCard("agent-1", [stdio], true);
    expect(listed).toContain("search");
    expect(listed).not.toContain("inert: no tools exposed");
  });

  test("add and edit allowlist placeholders say an allowlist is required", () => {
    const html = renderMcpServersCard("agent-1", [stdio], true);
    expect(html).not.toContain("blank = all tools");
    const placeholder =
      'placeholder="tool allowlist, one per line (required for tools to be exposed)"';
    // two add forms (stdio, http) plus one edit form
    expect(html.split(placeholder).length - 1).toBe(3);
  });

  test("empty list shows an empty state and the add forms", () => {
    const html = renderMcpServersCard("agent-1", [], true);
    expect(html).toContain("No MCP servers.");
    expect(html).toContain('id="add-mcp-stdio-form"');
    expect(html).toContain('id="add-mcp-http-form"');
  });

  test("each add form sits in its own titled group, in order", () => {
    const oauth = {
      callbackUrl: (id: string) => `https://app.example/cb/${id}`,
    };
    const html = renderMcpServersCard("agent-1", [], true, { oauth });
    const titles = [
      "Connect with OAuth",
      "HTTP server with token",
      "Command (stdio)",
      "Built-in Slack",
    ];
    const pos = titles.map((t) => html.indexOf(`>${t}</h3>`));
    for (const p of pos) expect(p).toBeGreaterThan(-1);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
    expect(html.split('role="group"').length - 1).toBe(4);
    const forms = [
      "add-mcp-url-form",
      "add-mcp-http-form",
      "add-mcp-stdio-form",
      "add-mcp-builtin-slack-form",
    ].map((id) => html.indexOf(`id="${id}"`));
    expect([...forms].sort((a, b) => a - b)).toEqual(forms);
    for (let i = 0; i < 4; i++) {
      expect(forms[i]).toBeGreaterThan(pos[i] as number);
    }
  });

  test("each panel carries its one-line use-this-when hint", () => {
    const oauth = {
      callbackUrl: (id: string) => `https://app.example/cb/${id}`,
    };
    const html = renderMcpServersCard("agent-1", [], true, { oauth });
    const panel = (id: string) => {
      const start = html.indexOf(`id="${id}"`);
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf("</section>", start));
    };
    expect(panel("add-mcp-oauth-section")).toContain(
      "Use this when the server signs you in; we check it first.",
    );
    expect(panel("add-mcp-http-section")).toContain(
      "Use this when the server takes an API key or Bearer header.",
    );
    expect(panel("add-mcp-stdio-section")).toContain(
      "Use this for a local command-line server that the agent runs itself.",
    );
    expect(panel("add-mcp-builtin-slack-section")).toContain(
      "no command or URL needed.",
    );
  });

  test("OAuth section only with oauth; Slack section only without Slack", () => {
    const html = renderMcpServersCard("agent-1", [], true);
    expect(html).not.toContain("Connect with OAuth");
    expect(html).toContain("HTTP server with token");
  });

  test("http credentials are labelled with a Bearer example; stdio stays env vars", () => {
    const html = renderMcpServersCard("agent-1", [], true);
    const http = html.slice(
      html.indexOf('id="add-mcp-http-form"'),
      html.indexOf('id="add-mcp-stdio-form"'),
    );
    expect(http).toContain(">Headers (credentials)</label>");
    expect(http).toContain("Name=Bearer &lt;token&gt;");
    expect(http).not.toContain("Environment variables");
    expect(http).toContain('placeholder="Authorization=Bearer &lt;token&gt;"');
    const stdioStart = html.indexOf('id="add-mcp-stdio-form"');
    const stdio = html.slice(stdioStart, html.indexOf("</form>", stdioStart));
    expect(stdio).toContain(">Environment variables</label>");
    expect(stdio).not.toContain("Headers (credentials)");
    expect(stdio).toContain('placeholder="NAME=value"');
  });
});

describe("renderMcpServersCard states and labels (CFGUX-10.4)", () => {
  const oauth = { callbackUrl: (id: string) => `https://app.example/cb/${id}` };
  const unconnected: McpServerItem = {
    ...http,
    id: "o1",
    name: "oauth-docs",
    enabled: true,
    credentials: {},
    source: "template",
    authType: "oauth",
  };

  test("a template-seeded OAuth server with no connection is not connected with Connect ready", () => {
    const html = renderMcpServersCard("a1", [unconnected], true, { oauth });
    expect(html).toContain('data-oauth-status="not_connected"');
    expect(html).toContain("not connected");
    expect(html).toContain("data-connect-ready");
    expect(html).toContain("/mcp-servers/o1/oauth/start");
    expect(html).toContain("Connect with OAuth");
    expect(html).not.toContain("/mcp-servers/o1/oauth/disconnect");
  });

  test("not connected needs the OAuth feature, an oauth http server and no connection", () => {
    expect(renderMcpServersCard("a1", [unconnected], true)).not.toContain(
      "not_connected",
    );
    expect(renderMcpServersCard("a1", [stdio], true, { oauth })).not.toContain(
      "not_connected",
    );
    expect(renderMcpServersCard("a1", [http], true, { oauth })).not.toContain(
      "not_connected",
    );
    const pending = { ...unconnected, oauthStatus: "pending" as const };
    const html = renderMcpServersCard("a1", [pending], true, { oauth });
    expect(html).not.toContain("not_connected");
    expect(html).toContain('data-oauth-status="pending"');
  });

  test("not connected needs authType oauth: a credential-less none or header http server is never not connected", () => {
    for (const authType of ["none", "header"] as const) {
      const html = renderMcpServersCard(
        "a1",
        [{ ...unconnected, authType }],
        true,
        { oauth },
      );
      expect(html).not.toContain("not_connected");
      expect(html).not.toContain("data-connect-ready");
    }
    // An absent authType reads as header (the column default).
    const { authType: _omit, ...legacy } = unconnected;
    expect(renderMcpServersCard("a1", [legacy], true, { oauth })).not.toContain(
      "not_connected",
    );
  });

  test("a custom oauth http server with no connection is not connected too", () => {
    const custom = { ...unconnected, source: "custom" as const };
    const html = renderMcpServersCard("a1", [custom], true, { oauth });
    expect(html).toContain('data-oauth-status="not_connected"');
    expect(html).toContain("data-connect-ready");
  });

  test("a credential-less stdio row and the Slack built-in are never not connected", () => {
    const bareStdio: McpServerItem = {
      ...stdio,
      id: "s9",
      name: "bare",
      credentials: {},
      authType: "oauth",
    };
    const slackBuiltin: McpServerItem = {
      id: "b1",
      name: "slack",
      transport: "builtin",
      command: null,
      args: [],
      url: null,
      toolAllowlist: ["post_message"],
      enabled: true,
      credentials: {},
      builtin: "slack",
      authType: "oauth",
    };
    const html = renderMcpServersCard("a1", [bareStdio, slackBuiltin], true, {
      oauth,
    });
    expect(html).toContain('data-mcp-server="bare"');
    expect(html).toContain('data-mcp-server="slack"');
    expect(html).not.toContain("not_connected");
    expect(html).not.toContain("data-connect-ready");
  });

  test("connected shows Reconnect and no ready form", () => {
    const connected = { ...unconnected, oauthStatus: "connected" as const };
    const html = renderMcpServersCard("a1", [connected], true, { oauth });
    expect(html).toContain('data-oauth-status="connected"');
    expect(html).not.toContain("not_connected");
    expect(html).not.toContain("data-connect-ready");
    expect(html).toContain("Reconnect");
  });

  test("each row is labelled Template or Agent, absent source reading as agent", () => {
    const html = renderMcpServersCard(
      "a1",
      [unconnected, { ...stdio, source: "custom" }, http],
      false,
    );
    expect(html.split('data-source="template"').length - 1).toBe(1);
    expect(html.split('data-source="custom"').length - 1).toBe(2);
    expect(html).toContain(">Template<");
    expect(html).toContain(">Agent<");
  });
});

describe("renderMcpServersCard backend status (MCP setup UX 2.1)", () => {
  const reportedAt = "2026-01-01T00:00:00.000Z";
  const tools = Array.from({ length: 12 }, (_, i) => `tool_${i}`);
  const cell = (html: string) =>
    html.match(/<td data-backend-status[^>]*>([\s\S]*?)<\/td>/)?.[1] ?? "";

  test("shows state and tool count for a connected server", () => {
    const html = renderMcpServersCard(
      "agent-1",
      [{ ...stdio, backendStatus: { state: "connected", tools, reportedAt } }],
      false,
    );
    expect(html).toContain('data-backend-state="connected"');
    expect(cell(html)).toContain("connected, 12 tools");
    expect(cell(html)).toContain("tool_11");
  });

  test("connected with a blank allowlist points out that no tools are exposed", () => {
    const html = renderMcpServersCard(
      "agent-1",
      [
        {
          ...stdio,
          toolAllowlist: [],
          backendStatus: { state: "zero_tools", tools, reportedAt },
        },
      ],
      false,
    );
    expect(html).toContain('data-backend-state="zero_tools"');
    expect(cell(html)).toContain("connected, 12 tools");
    expect(cell(html)).toContain("no tools exposed: the allowlist is blank");
  });

  test("connected but nothing allowlisted is advertised: points at the allowlist", () => {
    const html = renderMcpServersCard(
      "agent-1",
      [
        {
          ...stdio,
          toolAllowlist: ["missing"],
          backendStatus: { state: "zero_tools", tools: ["other"], reportedAt },
        },
      ],
      false,
    );
    expect(cell(html)).toContain("connected, 1 tool");
    expect(cell(html)).toContain(
      "no tools exposed: no advertised tool is on the allowlist",
    );
  });

  test("shows failed to connect and needs reconnect", () => {
    const html = renderMcpServersCard(
      "agent-1",
      [
        { ...stdio, backendStatus: { state: "failed", tools: [], reportedAt } },
        {
          ...stdio,
          id: "s3",
          name: "other",
          backendStatus: { state: "needs_reconnect", tools: [], reportedAt },
        },
      ],
      false,
    );
    expect(html).toContain('data-backend-state="failed"');
    expect(html).toContain("failed to connect");
    expect(html).toContain('data-backend-state="needs_reconnect"');
    expect(html).toContain("needs reconnect");
  });

  test("an enabled server with no report reads as not reported; a disabled one shows nothing", () => {
    const html = renderMcpServersCard("agent-1", [stdio], false);
    expect(html).toContain('data-backend-state="unknown"');
    expect(html).toContain("not reported yet");
    const off = renderMcpServersCard("agent-1", [http], false);
    expect(off).not.toContain("data-backend-state=");
  });

  test("escapes reported tool names", () => {
    const html = renderMcpServersCard(
      "agent-1",
      [
        {
          ...stdio,
          backendStatus: {
            state: "connected",
            tools: ["<script>x</script>"],
            reportedAt,
          },
        },
      ],
      false,
    );
    expect(html).not.toContain("<script>x</script>");
  });
});

describe("form parsing", () => {
  test("parseCredentialLines splits on the first =", () => {
    expect(parseCredentialLines("A=1\n\nB=x=y\r\n")).toEqual({
      ok: true,
      credentials: { A: "1", B: "x=y" },
    });
  });

  test("a malformed line errors without echoing its content", () => {
    const r = parseCredentialLines(`A=1\n${SECRET}`);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(r.ok ? "" : r.error).toContain("line 2");
  });

  test("parseLines trims and drops blanks; commas split when asked", () => {
    expect(parseLines(" a \n\nb")).toEqual(["a", "b"]);
    expect(parseLines("a, b\nc", true)).toEqual(["a", "b", "c"]);
  });

  test("readMcpServerForm clears the other transport's fields", () => {
    const f = new FormData();
    f.set("name", "n");
    f.set("command", "cmd");
    f.set("args", "x\ny");
    f.set("url", "https://ignored.test");
    expect(readMcpServerForm(f, "stdio")).toMatchObject({
      name: "n",
      command: "cmd",
      args: ["x", "y"],
      url: null,
    });
    expect(readMcpServerForm(f, "http")).toMatchObject({
      url: "https://ignored.test",
      command: null,
      args: [],
    });
  });
});

describe("renderMcpServersCard identity (MCP-1.3)", () => {
  const server = {
    id: "s1",
    name: "docs",
    transport: "http" as const,
    command: null,
    args: [],
    url: "https://mcp.example.com/mcp",
    toolAllowlist: [],
    enabled: true,
    credentials: {},
  };
  test("shows 'connected as' and the authorizing user", async () => {
    const html = renderMcpServersCard(
      "a1",
      [{ ...server, identityLabel: "docs-bot", authorizedBy: "o@example.com" }],
      false,
    );
    expect(html).toContain("connected as docs-bot");
    expect(html).toContain("authorized by o@example.com");
  });
  test("escapes the label and shows unknown when unset", async () => {
    const html = renderMcpServersCard(
      "a1",
      [
        { ...server, identityLabel: "<b>x</b>" },
        { ...server, name: "n2" },
      ],
      false,
    );
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("unknown");
  });
});

describe("built-in Slack settings panel", () => {
  const slack: McpServerItem = {
    id: "b1",
    name: "slack",
    transport: "builtin",
    builtin: "slack",
    command: null,
    args: [],
    url: null,
    toolAllowlist: ["post_message"],
    enabled: true,
    credentials: {},
    settings: {
      allowChannels: ["C012ABC"],
      denyChannels: ["G099"],
      allowBroadcast: true,
      rateLimitPerMin: 9,
    },
  };

  test("shows the add form only when no Slack entry exists and the viewer can manage", () => {
    expect(renderMcpServersCard("a1", [], true)).toContain(
      'id="add-mcp-builtin-slack-form"',
    );
    expect(renderMcpServersCard("a1", [slack], true)).not.toContain(
      'id="add-mcp-builtin-slack-form"',
    );
    expect(renderMcpServersCard("a1", [], false)).not.toContain("<form");
  });

  test("the edit panel pre-fills lists, toggle, rate limit and tools, with no credential field", () => {
    const html = renderMcpServersCard("a1", [slack], true);
    expect(html).toContain("built-in slack");
    expect(html).toContain("C012ABC");
    expect(html).toContain("G099");
    expect(html).toContain('name="allowBroadcast" checked');
    expect(html).toContain('value="9"');
    expect(html).toContain('value="post_message" checked');
    expect(html).not.toContain('value="open_dm" checked');
    const edit = html.slice(
      html.indexOf("edit-mcp-server-form"),
      html.indexOf("</form>", html.indexOf("edit-mcp-server-form")),
    );
    expect(edit).not.toContain('name="credentials"');
    expect(edit).not.toContain('name="command"');
  });

  test("the add form allows every tool and has no fields to fill", () => {
    const html = renderMcpServersCard("a1", [], true);
    const form = html.slice(html.indexOf("add-mcp-builtin-slack-form"));
    for (const t of ["post_message", "open_dm", "list_channels"]) {
      expect(form).toContain(`type="hidden" name="toolAllowlist" value="${t}"`);
    }
    expect(form.slice(0, form.indexOf("</form>"))).not.toContain("checkbox");
  });

  test("an existing built-in entry with an empty allowlist is flagged inert", () => {
    const empty = { ...slack, toolAllowlist: [] };
    expect(renderMcpServersCard("a1", [empty], true)).toContain(
      "inert: no tools allowed",
    );
    expect(renderMcpServersCard("a1", [slack], true)).not.toContain(
      "inert: no tools allowed",
    );
  });

  test("hides the edit panel without manage rights", () => {
    const html = renderMcpServersCard("a1", [slack], false);
    expect(html).not.toContain("data-builtin-settings");
    expect(html).toContain('data-mcp-server="slack"');
  });

  test("readBuiltinSlackForm parses lists, toggle, rate limit and tools", () => {
    const f = new FormData();
    f.set("allowChannels", "c01a, c01b\nc01c");
    f.set("denyChannels", "");
    f.set("allowBroadcast", "on");
    f.set("rateLimitPerMin", " 20 ");
    f.append("toolAllowlist", "post_message");
    f.append("toolAllowlist", "open_dm");
    expect(readBuiltinSlackForm(f)).toEqual({
      toolAllowlist: ["post_message", "open_dm"],
      identityLabel: null,
      settings: {
        allowChannels: ["c01a", "c01b", "c01c"],
        denyChannels: [],
        allowBroadcast: true,
        rateLimitPerMin: 20,
      },
    });
    const blank = readBuiltinSlackForm(new FormData());
    expect(blank.settings).toMatchObject({
      allowBroadcast: false,
      rateLimitPerMin: null,
    });
  });
});

describe("MCP OAuth connect card (MCP-1.3)", () => {
  const server: McpServerItem = {
    id: "srv 1",
    name: "docs",
    transport: "http",
    command: null,
    args: [],
    url: "https://mcp.example.com/mcp",
    toolAllowlist: [],
    enabled: true,
    credentials: {},
  };
  const oauth = {
    callbackUrl: (id: string) =>
      `https://admin.example.test/admin/agents/a1/mcp-servers/${id}/oauth/callback`,
  };
  const card = (
    servers: McpServerItem[],
    probe?: Parameters<typeof renderMcpServersCard>[3] extends infer O
      ? O extends { probe?: infer P }
        ? P
        : never
      : never,
  ) => renderMcpServersCard("a1", servers, true, { oauth, probe });

  test("no probe form without the OAuth service", () => {
    expect(renderMcpServersCard("a1", [], true)).not.toContain(
      "add-mcp-url-form",
    );
    expect(card([])).toContain("add-mcp-url-form");
  });

  test("oauth probe: Connect plus Advanced with the exact callback URL", () => {
    const html = card([server], {
      authType: "oauth",
      name: "docs",
      url: "https://mcp.example.com/mcp",
      serverId: "srv 1",
      issuer: "https://auth.example.test",
      supportsAutoRegistration: true,
    });
    const step = html.slice(html.indexOf('id="mcp-probe-step"'));
    expect(step).toContain('data-probe="oauth"');
    expect(step).toContain(
      'value="https://admin.example.test/admin/agents/a1/mcp-servers/srv 1/oauth/callback"',
    );
    expect(step).toContain('name="clientId"');
    expect(step).toContain('name="clientSecret" type="password"');
    expect(step).toContain(">Connect</button>");
  });

  test("oauth probe without auto registration opens Advanced", () => {
    const html = card([server], {
      authType: "oauth",
      name: "docs",
      url: "https://mcp.example.com/mcp",
      serverId: "srv 1",
      supportsAutoRegistration: false,
    });
    expect(html).toContain("<details open data-advanced>");
  });

  test("header probe: masked password token field, name defaults to Authorization", () => {
    const html = card([], {
      authType: "header",
      name: "docs",
      url: "https://mcp.example.com/mcp",
    });
    const step = html.slice(html.indexOf('id="mcp-probe-step"'));
    expect(step).toContain('data-probe="header"');
    expect(step).toMatch(/name="headerToken" type="password"/);
    expect(step).toContain(
      'name="headerName" type="text" class="form-input mono" value="Authorization"',
    );
    expect(step).not.toContain("data-callback-url");
  });

  test("none probe: plain save, no token field, no Connect", () => {
    const html = card([], {
      authType: "none",
      name: "docs",
      url: "https://mcp.example.com/mcp",
    });
    const step = html.slice(html.indexOf('id="mcp-probe-step"'));
    expect(step).toContain('data-probe="none"');
    expect(step).not.toContain('type="password"');
    expect(step).not.toContain("Connect");
    expect(step).toContain("Save server");
  });

  test("probe values are escaped", () => {
    const html = card([], {
      authType: "none",
      name: '"><script>x</script>',
      url: "https://mcp.example.com/mcp",
    });
    expect(html).not.toContain("<script>x</script>");
  });

  test("list badges: connected, needs reconnect, and who", () => {
    const html = card([
      {
        ...server,
        oauthStatus: "connected",
        authorizedBy: "o@example.com",
        identityLabel: "docs-bot",
      },
      { ...server, id: "s2", name: "b", oauthStatus: "reconnect_needed" },
    ]);
    expect(html).toContain('data-oauth-status="connected"');
    expect(html).toContain("authorized by o@example.com");
    expect(html).toContain("connected as docs-bot");
    expect(html).toContain('data-oauth-status="reconnect_needed"');
    expect(html).toContain("needs reconnect");
    expect(html).toContain("Reconnect");
    expect(html).toContain("/oauth/disconnect");
  });

  test("the secret input never carries a value", () => {
    const html = card([{ ...server, oauthStatus: "connected" }]);
    expect(html).not.toMatch(/name="clientSecret"[^>]*value=/);
  });

  test("parseProbeStep reads whitelisted values only", () => {
    const q = (m: Record<string, string>) => (k: string) => m[k];
    expect(
      parseProbeStep(q({ mcpProbe: "header", mcpName: "n", mcpUrl: "u" })),
    ).toMatchObject({ authType: "header", name: "n", url: "u" });
    expect(
      parseProbeStep(q({ mcpProbe: "evil", mcpName: "n", mcpUrl: "u" })),
    ).toBeUndefined();
    expect(parseProbeStep(q({ mcpProbe: "none" }))).toBeUndefined();
  });

  test("buildHeaderCredentials adds Bearer to a bare Authorization token", () => {
    expect(buildHeaderCredentials("Authorization", "tok")).toEqual({
      ok: true,
      credentials: { Authorization: "Bearer tok" },
    });
    expect(buildHeaderCredentials("Authorization", "Token abc")).toEqual({
      ok: true,
      credentials: { Authorization: "Token abc" },
    });
    expect(buildHeaderCredentials("X-Api-Key", "k")).toEqual({
      ok: true,
      credentials: { "X-Api-Key": "k" },
    });
    expect(buildHeaderCredentials(" ", "k").ok).toBe(false);
    expect(buildHeaderCredentials("X", "").ok).toBe(false);
  });
});

describe("load-tools picker", () => {
  const reported: McpServerItem = {
    ...stdio,
    backendStatus: {
      state: "connected",
      tools: ["search_docs", "get_page", 'odd"<name'],
      reportedAt: "2026-12-22T00:00:00.000Z",
    },
  };
  const editForm = (html: string) => {
    const start = html.indexOf('class="edit-mcp-server-form"');
    return html.slice(start, html.indexOf("</form>", start));
  };

  test("edit form lists reported tools as unchecked, unnamed checkboxes", () => {
    const form = editForm(renderMcpServersCard("agent-1", [reported], true));
    expect(form).toContain("data-load-tools");
    expect(form).toContain('value="search_docs"');
    expect(form).toContain('value="get_page"');
    expect(form).toContain("data-apply-tools");
    const boxes = form.match(/<input type="checkbox" data-tool-option[^>]*>/g);
    expect(boxes).toHaveLength(3);
    for (const box of boxes ?? []) {
      expect(box).not.toContain("checked");
      expect(box).not.toContain("name=");
    }
  });

  test("tool names are escaped", () => {
    const html = renderMcpServersCard("agent-1", [reported], true);
    expect(html).toContain('value="odd&quot;&lt;name"');
    expect(html).not.toContain('value="odd"<name"');
  });

  test("no status yet explains that status must report first", () => {
    const form = editForm(renderMcpServersCard("agent-1", [stdio], true));
    expect(form).toContain("data-tool-picker-empty");
    expect(form).toContain("Status must report first");
    expect(form).not.toContain("data-tool-option");
    expect(form).not.toContain("data-apply-tools");
  });

  test("reported state with no tools also explains instead of listing", () => {
    const failed: McpServerItem = {
      ...stdio,
      backendStatus: { state: "failed", tools: [], reportedAt: "x" },
    };
    const html = renderMcpServersCard("agent-1", [failed], true);
    expect(editForm(html)).toContain("data-tool-picker-empty");
  });

  test("add forms carry the picker with the explanation", () => {
    const html = renderMcpServersCard("agent-1", [], true);
    const add = html.slice(html.indexOf('id="add-mcp-http-form"'));
    expect(add).toContain("data-load-tools");
    expect(add).toContain("data-tool-picker-empty");
  });

  test("read-only card renders no picker or script", () => {
    const html = renderMcpServersCard("agent-1", [reported], false);
    expect(html).not.toContain("data-load-tools");
    expect(html).not.toContain("data-apply-tools");
  });

  test("selection serializes one name per line, matching the allowlist parser", () => {
    const text = serializeToolSelection(["a", "b"]);
    expect(text).toBe("a\nb");
    expect(parseLines(text, true)).toEqual(["a", "b"]);
    expect(serializeToolSelection([])).toBe("");
  });
});
