/**
 * admin/src/agent-credential-routes-npm.unit.test.ts
 * The `npm` credential route kind: input validation, the template planner's
 * one-enabled-npm-route rule and how the existing screens show one.
 */

import { describe, expect, it } from "bun:test";
import { renderCredentialRoutesCard } from "./admin-ui-credential-routes.ts";
import {
  routeSecretFingerprint,
  validateCredentialRouteInput,
} from "./agent-credential-routes.ts";
import {
  assertOneTemplateNpmRoute,
  type CredentialRouteRowFields,
  type CredentialRouteRowState,
  normalizeTemplateCredentialRoute,
  planTemplateCredentialRoutes,
} from "./agent-template-credential-routes.ts";

const SECRET = "made-up-npm-literal";
const POLICY = { methods: ["GET", "HEAD"], paths: ["/**"] };

const input = (over: Record<string, unknown> = {}) => ({
  name: "packages",
  kind: "npm",
  upstream: "https://registry.example.com",
  credentialSource: "literal",
  credentialValue: SECRET,
  scopes: ["@example-scope"],
  policy: POLICY,
  ...over,
});

describe("npm route validation", () => {
  it("defaults the public registry and de-duplicates scopes", () => {
    const v = validateCredentialRouteInput(
      input({ scopes: ["@example-scope", "@example-scope", "@other"] }),
    );
    expect(v.scopes).toEqual(["@example-scope", "@other"]);
    expect(v.publicUpstream).toBe("https://registry.npmjs.org/");
  });

  it("takes a secret reference", () => {
    const v = validateCredentialRouteInput(
      input({
        credentialSource: "secret:NPM_TOKEN",
        credentialValue: undefined,
      }),
    );
    expect(v.secretName).toBe("NPM_TOKEN");
  });

  it.each([
    [{ scopes: undefined }, "scopes"],
    [{ scopes: [] }, "scopes"],
    [{ scopes: ["example-scope"] }, "scopes"],
    [{ scopes: ["@Example-Scope"] }, "scopes"],
    [{ scopes: ["@a/b"] }, "scopes"],
    [{ scopes: ["@a%2fb"] }, "scopes"],
    [{ upstream: "http://registry.example.com" }, "https"],
    [{ publicUpstream: "http://public.example.org" }, "publicUpstream"],
    [{ publicUpstream: "https://u:p@public.example.org" }, "publicUpstream"],
    [{ policy: { methods: ["GET", "PUT"], paths: ["/**"] } }, "read-only"],
    [{ policy: { methods: ["*"], paths: ["/**"] } }, "read-only"],
    [
      {
        policy: {
          methods: ["GET"],
          paths: ["/**"],
          rules: [{ method: "PUT", path: "/**" }],
        },
      },
      "read-only",
    ],
    [{ credentialSource: "platform:groq", credentialValue: undefined }, "npm"],
    [{ credentialSource: "github-app", credentialValue: undefined }, "npm"],
    [{ urlEnvVar: "WIDGETS_URL" }, "http routes"],
  ])("rejects %j", (over, message) => {
    expect(() => validateCredentialRouteInput(input(over))).toThrow(message);
  });

  it("refuses the npm fields on other kinds", () => {
    for (const over of [
      { scopes: ["@example-scope"] },
      { publicUpstream: "https://public.example.org" },
    ]) {
      expect(() =>
        validateCredentialRouteInput(
          input({ kind: "http", scopes: undefined, ...over }),
        ),
      ).toThrow("only allowed for npm routes");
    }
  });

  it("covers the scopes in a shared secret's approval, for npm only", () => {
    const route = {
      kind: "npm",
      upstream: "https://registry.example.com/",
      policy: POLICY,
      secretName: "NPM_TOKEN",
    };
    expect(
      routeSecretFingerprint("a", { ...route, scopes: ["@one"] }),
    ).not.toBe(
      routeSecretFingerprint("a", { ...route, scopes: ["@one", "@two"] }),
    );
    const http = { ...route, kind: "http" };
    expect(routeSecretFingerprint("a", { ...http, scopes: [] })).toBe(
      routeSecretFingerprint("a", http),
    );
  });
});

describe("npm route templates", () => {
  it("keeps the npm fields of an item", () => {
    const { name: _n, credentialSource: _s, ...payload } = input();
    expect(normalizeTemplateCredentialRoute("packages", payload)).toMatchObject(
      {
        kind: "npm",
        scopes: ["@example-scope"],
        publicUpstream: "https://registry.npmjs.org/",
      },
    );
  });

  it("keeps the npm fields of an item that names a secret", () => {
    const { name: _name, credentialValue: _value, ...payload } = input();
    const normalized = normalizeTemplateCredentialRoute("packages", {
      ...payload,
      credentialSource: "secret:NPM_TOKEN",
      secretScope: "shared",
      publicUpstream: "https://mirror.example.com/",
    });
    expect(normalized).toMatchObject({
      kind: "npm",
      credentialSource: "secret:NPM_TOKEN",
      secretScope: "shared",
      scopes: ["@example-scope"],
      publicUpstream: "https://mirror.example.com/",
    });
    expect("credentialValue" in normalized).toBe(false);
  });

  it("holds one enabled npm route", () => {
    const item = (key: string, enabled = true) => ({
      kind: "credentialRoute",
      key,
      payload: { kind: "npm", enabled },
    });
    expect(() => assertOneTemplateNpmRoute([item("a"), item("b")])).toThrow(
      "only one npm route",
    );
    assertOneTemplateNpmRoute([item("a"), item("b", false)]);
  });

  const want: CredentialRouteRowFields = {
    kind: "npm",
    upstream: "https://registry.example.com/",
    policy: POLICY,
    enabled: true,
    literal: SECRET,
    scopes: ["@example-scope"],
    publicUpstream: "https://registry.npmjs.org",
  };
  const row = (
    name: string,
    over: Partial<CredentialRouteRowState> = {},
  ): CredentialRouteRowState => ({
    ...want,
    id: name,
    name,
    source: "template",
    sourceKind: "literal",
    literalReadable: true,
    ...over,
  });
  const plan = (names: string[], rows: CredentialRouteRowState[]) =>
    planTemplateCredentialRoutes({
      template: new Map(names.map((n) => [n, want])),
      rows,
    });

  it("lets a hand-added npm route win over the template's", () => {
    const p = plan(["packages"], [row("mine", { source: "custom" })]);
    expect(p.create).toEqual([]);
    expect(p.npmBlocked).toEqual(["packages"]);
  });

  it("applies the template's once the hand-added one is disabled", () => {
    const p = plan(
      ["packages"],
      [row("mine", { source: "custom", enabled: false })],
    );
    expect(p.create.map((c) => c.name)).toEqual(["packages"]);
    expect(p.npmBlocked).toBeUndefined();
  });

  it("applies one of two, keeping the one the agent has", () => {
    expect(plan(["b", "a"], []).create.map((c) => c.name)).toEqual(["a"]);
    const kept = plan(["a", "b"], [row("b")]);
    expect(kept.create).toEqual([]);
    expect(kept.npmBlocked).toEqual(["a"]);
  });

  it("renames without blocking itself", () => {
    const p = plan(["new-name"], [row("old-name")]);
    expect(p.create.map((c) => c.name)).toEqual(["new-name"]);
    expect(p.remove.map((r) => r.name)).toEqual(["old-name"]);
  });

  it("updates the row when the scopes or public registry change", () => {
    for (const over of [
      { scopes: ["@old"] },
      { publicUpstream: "https://old.example.org/" },
    ]) {
      expect(plan(["a"], [row("a", over)]).update).toHaveLength(1);
    }
    expect(plan(["a"], [row("a")]).update).toHaveLength(0);
  });
});

describe("credential routes card with an npm route", () => {
  const html = renderCredentialRoutesCard(
    [
      {
        id: "r1",
        name: "packages",
        kind: "npm",
        upstream: "https://registry.example.com/",
        credentialSource: "literal",
        generated: false,
        available: true,
        methods: ["GET", "HEAD"],
        paths: ["/**"],
        scopes: ["@example-scope"],
        publicUpstream: "https://registry.npmjs.org",
      },
    ],
    true,
    { agentId: "agent1", canManage: true },
  );

  it("shows its settings and offers delete but no edit form", () => {
    expect(html).toContain("@example-scope");
    expect(html).toContain("https://registry.npmjs.org");
    expect(html).toContain("/credential-routes/r1/delete");
    expect(html).not.toContain("/credential-routes/r1/update");
    expect(html).not.toContain('<option value="npm"');
  });
});
