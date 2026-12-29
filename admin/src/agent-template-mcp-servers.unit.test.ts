/**
 * admin/src/agent-template-mcp-servers.unit.test.ts
 * CFGUX-10.3: `mcpServer` template items — validation (the agent API's rules
 * plus the auth type), sealing and masking of header credentials, and the
 * row classification the reconcile pass uses (tombstones and adoption).
 */

import { describe, expect, it } from "bun:test";
import {
  AGENT_TEMPLATE_ITEM_KINDS,
  openTemplateItemPayload,
  sealTemplateItemPayload,
} from "./agent-template-items.ts";
import {
  type McpServerRowFields,
  type McpServerRowState,
  maskMcpServerPayload,
  mcpServerRowFieldsOf,
  normalizeMcpServerTemplateItem,
  planTemplateMcpServers,
  sealMcpCredentialsKeepingMasked,
} from "./agent-template-mcp-servers.ts";
import { normalizeTemplateItem } from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const crypto = makeStrictTokenCrypto("ab".repeat(32));
if (!crypto) throw new Error("test key rejected");

const SECRET = "made-up-header-value";

const item = (key: string, payload: Record<string, unknown>) =>
  normalizeTemplateItem({ kind: "mcpServer", key, payload });

/** Runs `fn` and returns the 422 message (fails when it does not throw one). */
function rejection(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UnprocessableEntityError);
    return (err as Error).message;
  }
  throw new Error("expected a 422");
}

describe("mcpServer item validation", () => {
  it("is a template item kind", () => {
    expect(AGENT_TEMPLATE_ITEM_KINDS).toContain("mcpServer");
  });

  it("normalizes a stdio server with defaults", () => {
    expect(
      item("files", { transport: "stdio", command: " npx ", args: ["a", "a"] })
        .payload,
    ).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["a"],
      url: null,
      toolAllowlist: [],
      authType: "none",
      enabled: true,
    });
  });

  it("infers header auth from credentials and keeps them", () => {
    expect(
      item("docs", {
        transport: "http",
        url: "https://mcp.example.com/mcp",
        credentials: { Authorization: SECRET },
      }).payload,
    ).toMatchObject({
      transport: "http",
      url: "https://mcp.example.com/mcp",
      authType: "header",
      credentials: { Authorization: SECRET },
    });
  });

  it("accepts http none, header and oauth", () => {
    for (const authType of ["none", "header", "oauth"]) {
      expect(
        item("docs", {
          transport: "http",
          url: "https://mcp.example.com/mcp",
          authType,
        }).payload.authType,
      ).toBe(authType);
    }
  });

  it("accepts the built-in Slack entry with its allowlist and settings", () => {
    expect(
      item("slack", {
        transport: "builtin",
        toolAllowlist: ["post_message"],
        settings: { allowChannels: ["c0123"] },
      }).payload,
    ).toEqual({
      transport: "builtin",
      command: null,
      args: [],
      url: null,
      toolAllowlist: ["post_message"],
      authType: "none",
      enabled: true,
      settings: {
        allowChannels: ["C0123"],
        denyChannels: [],
        allowBroadcast: false,
        rateLimitPerMin: null,
      },
    });
  });

  it("rejects invalid definitions with a 422", () => {
    const http = { transport: "http", url: "https://mcp.example.com/mcp" };
    const slack = { transport: "builtin", toolAllowlist: ["post_message"] };
    const cases: [string, Record<string, unknown>][] = [
      ["docs", { transport: "ftp", url: "https://x.example.com" }],
      ["docs", { transport: "http" }],
      ["docs", { transport: "stdio" }],
      ["docs", { ...http, command: "npx" }],
      ["bad name!", http],
      ["docs", { ...http, authType: "magic" }],
      ["docs", { ...http, authType: "oauth", credentials: { A: "b" } }],
      ["docs", { ...http, authType: "none", credentials: { A: "b" } }],
      ["files", { transport: "stdio", command: "npx", authType: "oauth" }],
      ["docs", { ...http, settings: {} }],
      ["docs", { ...http, extra: true }],
      ["other", slack],
      ["slack", { ...slack, command: "npx" }],
      ["slack", { ...slack, url: "https://x.example.com" }],
      ["slack", { ...slack, credentials: { A: "b" } }],
      ["slack", { ...slack, authType: "header" }],
      ["slack", { ...slack, toolAllowlist: ["delete_everything"] }],
      ["slack", { transport: "builtin" }],
      ["slack", { ...slack, settings: { unknownSetting: true } }],
    ];
    for (const [key, payload] of cases) {
      rejection(() => item(key, payload));
    }
  });

  it("names a credential in a message, never its value", () => {
    const message = rejection(() =>
      normalizeMcpServerTemplateItem("docs", {
        transport: "http",
        url: "https://mcp.example.com/mcp",
        authType: "none",
        credentials: { Authorization: SECRET },
      }),
    );
    expect(message).not.toContain(SECRET);
  });
});

describe("mcpServer credential sealing and masking", () => {
  const plain = {
    transport: "http",
    url: "https://mcp.example.com/mcp",
    authType: "header",
    credentials: { Authorization: SECRET, "X-Team": "made-up-team" },
  };

  it("encrypts each credential value and opens it back", () => {
    const sealed = sealTemplateItemPayload("mcpServer", plain, crypto);
    const creds = sealed.credentials as Record<string, string>;
    expect(Object.keys(creds)).toEqual(["Authorization", "X-Team"]);
    expect(JSON.stringify(sealed)).not.toContain(SECRET);
    expect(creds.Authorization?.split(":")).toHaveLength(3);
    expect(openTemplateItemPayload("mcpServer", sealed, crypto)).toEqual(plain);
  });

  it("passes a payload without credentials through", () => {
    const p = { transport: "http", url: "https://x.example.com" };
    expect(sealTemplateItemPayload("mcpServer", p, crypto)).toBe(p);
    expect(openTemplateItemPayload("mcpServer", p, crypto)).toBe(p);
  });

  it("masks every credential value", () => {
    const sealed = sealTemplateItemPayload("mcpServer", plain, crypto);
    expect(maskMcpServerPayload(sealed).credentials).toEqual({
      Authorization: "***",
      "X-Team": "***",
    });
    expect(maskMcpServerPayload({ transport: "stdio" })).toEqual({
      transport: "stdio",
    });
  });

  it("keeps the stored value of a credential sent as the mask", () => {
    const prior = sealTemplateItemPayload("mcpServer", plain, crypto);
    const next = sealMcpCredentialsKeepingMasked(
      "docs",
      { Authorization: "***", "X-Team": "made-up-next" },
      prior,
      crypto,
    );
    expect(next.Authorization).toBe(
      (prior.credentials as Record<string, string>).Authorization as string,
    );
    expect(crypto.decrypt(next["X-Team"] as string)).toBe("made-up-next");
  });

  it("rejects the mask with nothing stored, without echoing a value", () => {
    const message = rejection(() =>
      sealMcpCredentialsKeepingMasked(
        "docs",
        { Authorization: "***" },
        undefined,
        crypto,
      ),
    );
    expect(message).toContain("Authorization");
  });
});

// ─── Row classification ───────────────────────────────────────────────────────

const HTTP: McpServerRowFields = mcpServerRowFieldsOf({
  transport: "http",
  command: null,
  args: [],
  url: "https://mcp.example.com/mcp",
  toolAllowlist: [],
  authType: "header",
  enabled: true,
  credentials: { Authorization: SECRET },
});

const row = (
  name: string,
  source: string,
  over: Partial<McpServerRowState> = {},
): McpServerRowState => ({
  ...HTTP,
  id: `id-${name}`,
  name,
  source,
  credentialsReadable: true,
  ...over,
});

const plan = (rows: McpServerRowState[], template = { docs: HTTP }) =>
  planTemplateMcpServers({
    template: new Map(Object.entries(template)),
    rows,
  });

describe("planTemplateMcpServers", () => {
  it("creates a missing server", () => {
    expect(plan([]).create).toEqual([{ name: "docs", want: HTTP }]);
  });

  it("leaves an equal template row alone and updates a changed one", () => {
    expect(plan([row("docs", "template")])).toEqual({
      create: [],
      update: [],
      adopt: [],
      remove: [],
      leftAlone: [],
    });
    const rotated = plan([
      row("docs", "template", { credentials: { Authorization: "old" } }),
    ]);
    expect(rotated.update).toEqual([
      { id: "id-docs", name: "docs", want: HTTP },
    ]);
    expect(
      plan([row("docs", "template", { enabled: false })]).update,
    ).toHaveLength(1);
    expect(
      plan([row("docs", "template", { authType: "oauth" })]).update,
    ).toHaveLength(1);
    expect(
      plan([row("docs", "template", { credentialsReadable: false })]).update,
    ).toHaveLength(1);
  });

  it("adopts an equal custom row, but never one that references secrets", () => {
    expect(plan([row("docs", "custom")]).adopt).toHaveLength(1);
    const referencing = plan([
      row("docs", "custom", { hasSecretHeaders: true }),
    ]);
    expect(referencing.adopt).toEqual([]);
    expect(referencing.leftAlone).toEqual(["docs"]);
  });

  it("removes a template row the template no longer defines", () => {
    expect(plan([row("old", "template")]).remove).toEqual([
      { id: "id-old", name: "old" },
    ]);
  });

  it("never removes the row of a template item that failed validation", () => {
    const p = planTemplateMcpServers({
      template: new Map(),
      rows: [row("broken", "template"), row("old", "template")],
      invalid: new Set(["broken"]),
    });
    expect(p.remove).toEqual([{ id: "id-old", name: "old" }]);
  });

  it("keeps oauth on a connected template row and reverts it once disconnected", () => {
    const connected = row("docs", "template", {
      authType: "oauth",
      oauthConnected: true,
    });
    expect(plan([connected]).update).toEqual([]);
    const moved = plan([
      { ...connected, url: "https://moved.example.com/mcp" },
    ]).update;
    expect(moved).toHaveLength(1);
    expect(moved[0]?.want.authType).toBe("oauth");
    expect(
      plan([row("docs", "template", { authType: "oauth" })]).update[0]?.want
        .authType,
    ).toBe("header");
  });

  it("never touches a custom row, edited or not in the template", () => {
    const p = plan([
      row("docs", "custom", { url: "https://other.example.com/mcp" }),
      row("mine", "custom"),
    ]);
    expect(p.update).toEqual([]);
    expect(p.remove).toEqual([]);
    expect(p.adopt).toEqual([]);
    expect(p.create).toEqual([]);
    expect(p.leftAlone).toEqual(["docs"]);
  });

  it("never re-adds or adopts a tombstone", () => {
    const p = plan([row("docs", "custom", { enabled: false })]);
    expect(p.create).toEqual([]);
    expect(p.adopt).toEqual([]);
    expect(p.leftAlone).toEqual(["docs"]);
  });

  it("adopts an enabled custom row equal to the template", () => {
    expect(plan([row("docs", "custom")]).adopt).toEqual([
      { id: "id-docs", name: "docs" },
    ]);
  });

  it("adopts a header row with no credentials for a none template", () => {
    const none = { ...HTTP, authType: "none" as const, credentials: {} };
    expect(
      plan([row("docs", "custom", { credentials: {} })], { docs: none }).adopt,
    ).toHaveLength(1);
    // but a template row tracks the auth type exactly
    expect(
      plan([row("docs", "template", { credentials: {} })], { docs: none })
        .update,
    ).toHaveLength(1);
  });

  it("does not adopt a custom row whose credentials differ or do not decrypt", () => {
    expect(
      plan([row("docs", "custom", { credentials: { Authorization: "x" } })])
        .adopt,
    ).toEqual([]);
    expect(
      plan([row("docs", "custom", { credentialsReadable: false })]).adopt,
    ).toEqual([]);
  });

  it("maps a builtin and an oauth payload to row fields without credentials", () => {
    expect(
      mcpServerRowFieldsOf({
        transport: "builtin",
        toolAllowlist: ["post_message"],
        authType: "none",
        enabled: true,
        settings: { allowChannels: [] },
      }),
    ).toMatchObject({ builtin: "slack", credentials: {}, url: null });
    expect(
      mcpServerRowFieldsOf({
        transport: "http",
        url: "https://mcp.example.com/mcp",
        authType: "oauth",
        credentials: { Authorization: SECRET },
      }).credentials,
    ).toEqual({});
  });
});
