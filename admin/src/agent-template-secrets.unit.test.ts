/**
 * admin/src/agent-template-secrets.unit.test.ts
 * Template items that reference secrets: payload validation, the row planners
 * and the per-agent status.
 */

import { describe, expect, it } from "bun:test";
import {
  type CredentialRouteRowFields,
  type CredentialRouteRowState,
  credentialRouteRowFieldsOf,
  normalizeTemplateCredentialRoute,
  planTemplateCredentialRoutes,
} from "./agent-template-credential-routes.ts";
import {
  type McpServerRowFields,
  type McpServerRowState,
  mcpServerRowFieldsOf,
  normalizeMcpServerTemplateItem,
  planTemplateMcpServers,
} from "./agent-template-mcp-servers.ts";
import {
  summarizeTemplateSecrets,
  type TemplateSecretRequirement,
  templateSecretRefs,
} from "./agent-template-secrets.ts";
import type { EffectiveSecret } from "./secret-store.ts";

const route = (over: Record<string, unknown> = {}) => ({
  kind: "http",
  upstream: "https://api.example.com",
  policy: { methods: ["GET"], paths: ["/v1/**"] },
  credentialSource: "secret:WIDGET_TOKEN",
  secretScope: "shared",
  ...over,
});

const server = (over: Record<string, unknown> = {}) => ({
  transport: "http",
  url: "https://mcp.example.com/mcp",
  secretHeaders: {
    Authorization: { secret: "WIDGET_TOKEN", scheme: "Bearer" },
  },
  secretScope: "agent",
  ...over,
});

describe("secret credential route items", () => {
  it("normalizes a reference, with no credential value", () => {
    const payload = normalizeTemplateCredentialRoute("widgets", route());
    expect(payload).toMatchObject({
      credentialSource: "secret:WIDGET_TOKEN",
      secretScope: "shared",
    });
    expect("credentialValue" in payload).toBe(false);
  });

  it.each([
    ["a credential value", { credentialValue: "made-up-value" }],
    ["the mask", { credentialValue: "***" }],
    ["no secretScope", { secretScope: undefined }],
    ["an unknown secretScope", { secretScope: "everyone" }],
    ["a gh route", { kind: "gh", upstream: "https://github.com" }],
    ["a bad name", { credentialSource: "secret:lower-case" }],
  ])("rejects %s", (_label, over) => {
    expect(() =>
      normalizeTemplateCredentialRoute("widgets", route(over)),
    ).toThrow();
  });

  it("rejects secretScope on a literal route", () => {
    expect(() =>
      normalizeTemplateCredentialRoute(
        "widgets",
        route({
          credentialSource: "literal",
          credentialValue: "made-up-value",
        }),
      ),
    ).toThrow(/secretScope/);
  });

  it("still normalizes a literal route", () => {
    const {
      credentialSource: _source,
      secretScope: _scope,
      ...literal
    } = route();
    expect(
      normalizeTemplateCredentialRoute("widgets", {
        ...literal,
        credentialValue: "made-up-value",
      }),
    ).toMatchObject({ credentialValue: "made-up-value" });
  });
});

describe("planTemplateCredentialRoutes with references", () => {
  const want = (
    over: Partial<CredentialRouteRowFields> = {},
  ): CredentialRouteRowFields => ({
    ...credentialRouteRowFieldsOf(
      normalizeTemplateCredentialRoute("widgets", route()) as unknown as Record<
        string,
        unknown
      >,
    ),
    secretApproval: "approval-1",
    ...over,
  });
  const row = (
    over: Partial<CredentialRouteRowState> = {},
  ): CredentialRouteRowState => ({
    ...want(),
    id: "r1",
    name: "widgets",
    source: "template",
    sourceKind: "secret",
    literalReadable: false,
    ...over,
  });
  const plan = (r: CredentialRouteRowState, w = want()) =>
    planTemplateCredentialRoutes({
      template: new Map([["widgets", w]]),
      rows: [r],
    });

  it("leaves an up-to-date row alone", () => {
    const p = plan(row());
    expect(p.update).toEqual([]);
    expect(p.rotated).toEqual([]);
  });

  it.each([
    ["another secret", { secretName: "OTHER_TOKEN" }],
    ["another approval", { secretApproval: null }],
    ["a literal row", { sourceKind: "literal", literal: "x" }],
  ])("updates a template row with %s, not as a rotation", (_label, over) => {
    const p = plan(row(over));
    expect(p.update.map((u) => u.name)).toEqual(["widgets"]);
    expect(p.rotated).toEqual([]);
  });

  it("never adopts a custom row", () => {
    const p = plan(row({ source: "custom" }));
    expect(p.adopt).toEqual([]);
    expect(p.leftAlone).toEqual(["widgets"]);
  });
});

describe("secret MCP server items", () => {
  const normalize = (over: Record<string, unknown> = {}) =>
    normalizeMcpServerTemplateItem("docs", server(over));

  it("normalizes references under header auth", () => {
    expect(normalize()).toMatchObject({
      authType: "header",
      secretScope: "agent",
      secretHeaders: {
        Authorization: { secret: "WIDGET_TOKEN", scheme: "Bearer" },
      },
    });
  });

  it.each([
    ["no secretScope", { secretScope: undefined }],
    ["an unknown secretScope", { secretScope: "everyone" }],
    ["secretScope without a reference", { secretHeaders: undefined }],
    ["authType none", { authType: "none" }],
    ["a value in place of a reference", { secretHeaders: { A: "raw" } }],
  ])("rejects %s", (_label, over) => {
    expect(() => normalize(over)).toThrow();
  });

  const want: McpServerRowFields = {
    ...mcpServerRowFieldsOf({ ...normalize() }),
    secretApproval: null,
  };
  const row = (over: Partial<McpServerRowState> = {}): McpServerRowState => ({
    ...want,
    id: "s1",
    name: "docs",
    source: "template",
    credentialsReadable: true,
    ...over,
  });
  const plan = (r: McpServerRowState) =>
    planTemplateMcpServers({
      template: new Map([["docs", want]]),
      rows: [r],
    });

  it("leaves an up-to-date row alone and updates a drifted one", () => {
    expect(plan(row()).update).toEqual([]);
    expect(plan(row({ secretHeaders: undefined })).update).toHaveLength(1);
    expect(plan(row({ secretApproval: "stale" })).update).toHaveLength(1);
  });

  it("does not adopt a custom row without the references", () => {
    expect(
      plan(row({ source: "custom", secretHeaders: undefined })).adopt,
    ).toEqual([]);
  });
});

describe("templateSecretRefs", () => {
  it("lists the names an item references", () => {
    expect(templateSecretRefs("credentialRoute", route())).toEqual([
      { name: "WIDGET_TOKEN", scope: "shared" },
    ]);
    expect(templateSecretRefs("mcpServer", server())).toEqual([
      { name: "WIDGET_TOKEN", scope: "agent" },
    ]);
    expect(templateSecretRefs("env", { value: "secret:NOPE" })).toEqual([]);
    expect(
      templateSecretRefs("credentialRoute", { credentialValue: "sealed" }),
    ).toEqual([]);
  });
});

describe("summarizeTemplateSecrets", () => {
  const need = (
    scope: "shared" | "agent",
    name = "WIDGET_TOKEN",
  ): TemplateSecretRequirement => ({
    kind: "credentialRoute",
    key: name.toLowerCase(),
    name,
    scope,
  });
  const own: EffectiveSecret = {
    name: "WIDGET_TOKEN",
    source: "agent",
    via: "agent",
    delivery: "broker",
  };
  const account: EffectiveSecret = {
    name: "WIDGET_TOKEN",
    source: "account",
    via: "template",
    delivery: "broker",
  };
  const statusOf = (
    scope: "shared" | "agent",
    effective: EffectiveSecret[],
  ) => {
    const s = summarizeTemplateSecrets([need(scope)], effective);
    return { status: s.secrets[0]?.status, incomplete: s.incomplete };
  };

  it("covers each scope and source", () => {
    expect(statusOf("shared", [account])).toEqual({
      status: "shared",
      incomplete: false,
    });
    expect(statusOf("shared", [])).toEqual({
      status: "missing",
      incomplete: true,
    });
    expect(statusOf("agent", [own])).toEqual({
      status: "agent",
      incomplete: false,
    });
    // An account secret never satisfies a per-agent declaration.
    expect(statusOf("agent", [account])).toEqual({
      status: "missing",
      incomplete: true,
    });
  });

  it("marks an own secret that overrides the shared one", () => {
    const s = summarizeTemplateSecrets(
      [need("shared")],
      [{ ...own, overrides: ["account-secret-id"] }],
    );
    expect(s.secrets[0]).toMatchObject({
      status: "agent",
      overridesShared: true,
    });
  });
});
