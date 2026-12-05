/**
 * admin/src/admin-ui-mcp-servers.unit.test.ts
 * Unit tests for the MCP Servers card renderer and form parsing.
 */

import { describe, expect, test } from "bun:test";
import {
  type McpServerItem,
  parseCredentialLines,
  parseLines,
  readMcpServerForm,
  renderMcpServersCard,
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

  test("empty list shows an empty state and the add forms", () => {
    const html = renderMcpServersCard("agent-1", [], true);
    expect(html).toContain("No MCP servers.");
    expect(html).toContain('id="add-mcp-stdio-form"');
    expect(html).toContain('id="add-mcp-http-form"');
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
