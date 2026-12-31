/**
 * admin/src/agent-template-credential-routes.unit.test.ts
 * CFGUX-10.5: `credentialRoute` template items — validation (the agent API's
 * route rules, literal sources only, no platform-generated names), sealing
 * and masking of the literal, and the row classification the reconcile pass
 * uses (tombstones, adoption and rotation).
 */

import { describe, expect, it } from "bun:test";
import {
  type CredentialRouteRowFields,
  type CredentialRouteRowState,
  credentialRouteRowFieldsOf,
  isPlatformCredentialRouteName,
  maskCredentialRoutePayload,
  normalizeCredentialRouteTemplateItem,
  PLATFORM_CREDENTIAL_ROUTE_NAMES,
  planTemplateCredentialRoutes,
  sealCredentialRouteLiteralKeepingMasked,
} from "./agent-template-credential-routes.ts";
import {
  AGENT_TEMPLATE_ITEM_KINDS,
  openTemplateItemPayload,
  sealTemplateItemPayload,
} from "./agent-template-items.ts";
import { normalizeTemplateItem } from "./agent-templates.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { makeStrictTokenCrypto } from "./token-crypto.ts";

const crypto = makeStrictTokenCrypto("ab".repeat(32));
if (!crypto) throw new Error("test key rejected");

const SECRET = "made-up-route-literal-1";
const POLICY = { methods: ["GET"], paths: ["/v1/**"] };
const BASE = {
  kind: "http",
  upstream: "https://api.example.com",
  policy: POLICY,
  credentialValue: SECRET,
};

const item = (key: string, payload: Record<string, unknown>) =>
  normalizeTemplateItem({ kind: "credentialRoute", key, payload });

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

describe("credentialRoute item validation", () => {
  it("is a template item kind", () => {
    expect(AGENT_TEMPLATE_ITEM_KINDS).toContain("credentialRoute");
  });

  it("normalizes a literal route with defaults", () => {
    expect(
      item("widgets", {
        ...BASE,
        policy: { methods: ["get", "GET"], paths: ["/v1/**"] },
      }).payload,
    ).toEqual({
      kind: "http",
      upstream: "https://api.example.com/",
      policy: { methods: ["GET"], paths: ["/v1/**"] },
      enabled: true,
      credentialValue: SECRET,
    });
  });

  it("accepts an explicit literal source, a git route and enabled false", () => {
    expect(
      item("repo-mirror", {
        kind: "git",
        upstream: "https://git.example.com",
        credentialSource: "literal",
        credentialValue: SECRET,
        policy: { methods: ["*"], paths: ["/**"] },
        enabled: false,
      }).payload,
    ).toMatchObject({ kind: "git", enabled: false, credentialValue: SECRET });
  });

  it("rejects agent-env and github-app sources with a 422", () => {
    expect(
      rejection(() =>
        item("widgets", { ...BASE, credentialSource: "agent-env:WIDGET_KEY" }),
      ),
    ).toContain("agent-env");
    expect(
      rejection(() =>
        item("mirror", {
          ...BASE,
          kind: "git",
          credentialSource: "github-app",
          credentialValue: undefined,
        }),
      ),
    ).toContain("github-app");
    rejection(() =>
      item("widgets", { ...BASE, credentialSource: "platform:slack-bot" }),
    );
  });

  it("names the secret reference to use when it rejects a source", () => {
    for (const credentialSource of ["agent-env:WIDGET_KEY", "vault"]) {
      const message = rejection(() =>
        item("widgets", { ...BASE, credentialSource }),
      );
      expect(message).toContain("secret:NAME");
      expect(message).toContain("secretScope shared or agent");
      expect(message).not.toContain("literal");
    }
  });

  it("rejects every platform-generated route name, in any case", () => {
    expect(PLATFORM_CREDENTIAL_ROUTE_NAMES).toEqual(
      expect.arrayContaining(["task-store", "admin", "chat", "git", "gh"]),
    );
    for (const name of [...PLATFORM_CREDENTIAL_ROUTE_NAMES, "GH", "Admin"]) {
      expect(isPlatformCredentialRouteName(name)).toBe(true);
      expect(rejection(() => item(name, BASE))).toContain("platform");
    }
    expect(isPlatformCredentialRouteName("widgets")).toBe(false);
  });

  it("rejects an invalid name, upstream or policy with a 422", () => {
    rejection(() => item("bad name", BASE));
    rejection(() => item("widgets", { ...BASE, upstream: "not a url" }));
    rejection(() =>
      item("widgets", { ...BASE, upstream: "ftp://api.example.com" }),
    );
    rejection(() =>
      item("widgets", {
        ...BASE,
        upstream: "https://user:pw@api.example.com",
      }),
    );
    rejection(() =>
      item("widgets", { ...BASE, policy: { methods: [], paths: ["/"] } }),
    );
    rejection(() =>
      item("widgets", { ...BASE, policy: { methods: ["GET"], paths: ["x"] } }),
    );
    rejection(() =>
      item("widgets", {
        ...BASE,
        policy: { methods: ["BREW"], paths: ["/"] },
      }),
    );
    rejection(() => item("widgets", { ...BASE, kind: "ftp" }));
    rejection(() => item("widgets", { ...BASE, credentialValue: "" }));
    rejection(() =>
      item("widgets", { ...BASE, credentialValue: undefined as never }),
    );
    rejection(() => item("widgets", { ...BASE, extra: 1 }));
  });

  it("never echoes the literal in a validation message", () => {
    const messages = [
      rejection(() => item("admin", BASE)),
      rejection(() => item("widgets", { ...BASE, upstream: SECRET })),
      rejection(() =>
        item("widgets", { ...BASE, credentialSource: `agent-env:${SECRET}` }),
      ),
      rejection(() =>
        normalizeCredentialRouteTemplateItem("widgets", {
          ...BASE,
          policy: { methods: [SECRET], paths: ["/"] },
        }),
      ),
    ];
    for (const m of messages) expect(m).not.toContain(SECRET);
  });
});

describe("credentialRoute literal sealing and masking", () => {
  it("encrypts the literal and opens it back", () => {
    const sealed = sealTemplateItemPayload(
      "credentialRoute",
      { ...item("widgets", BASE).payload } as never,
      crypto,
    );
    expect(sealed.credentialValue).not.toBe(SECRET);
    expect(JSON.stringify(sealed)).not.toContain(SECRET);
    expect(
      openTemplateItemPayload("credentialRoute", sealed, crypto)
        .credentialValue,
    ).toBe(SECRET);
  });

  it("masks the literal on reads", () => {
    expect(
      maskCredentialRoutePayload({ kind: "http", credentialValue: "x:y:z" }),
    ).toEqual({ kind: "http", credentialValue: "***" });
    expect(maskCredentialRoutePayload({ kind: "http" })).toEqual({
      kind: "http",
    });
  });

  it("keeps the stored literal when the mask is sent back", () => {
    const stored = crypto.encrypt(SECRET);
    expect(
      sealCredentialRouteLiteralKeepingMasked(
        "widgets",
        "***",
        { credentialValue: stored },
        crypto,
      ),
    ).toBe(stored);
    const fresh = sealCredentialRouteLiteralKeepingMasked(
      "widgets",
      "made-up-route-literal-2",
      { credentialValue: stored },
      crypto,
    );
    expect(crypto.decrypt(fresh)).toBe("made-up-route-literal-2");
  });

  it("rejects the mask with nothing stored, naming the item only", () => {
    const m = rejection(() =>
      sealCredentialRouteLiteralKeepingMasked("widgets", "***", {}, crypto),
    );
    expect(m).toContain("widgets");
  });
});

const want = (
  over: Partial<CredentialRouteRowFields> = {},
): CredentialRouteRowFields => ({
  kind: "http",
  upstream: "https://api.example.com/",
  policy: POLICY,
  enabled: true,
  literal: SECRET,
  ...over,
});

const row = (
  name: string,
  over: Partial<CredentialRouteRowState> = {},
): CredentialRouteRowState => ({
  id: `id-${name}`,
  name,
  source: "template",
  sourceKind: "literal",
  literalReadable: true,
  ...want(),
  ...over,
});

const plan = (
  template: Record<string, CredentialRouteRowFields>,
  rows: CredentialRouteRowState[],
  invalid?: string[],
) =>
  planTemplateCredentialRoutes({
    template: new Map(Object.entries(template)),
    rows,
    ...(invalid ? { invalid: new Set(invalid) } : {}),
  });

describe("planTemplateCredentialRoutes", () => {
  it("creates a missing route", () => {
    const p = plan({ widgets: want() }, []);
    expect(p.create).toEqual([{ name: "widgets", want: want() }]);
    expect(p.rotated).toEqual([]);
  });

  it("leaves an equal template row alone and updates a changed one", () => {
    expect(plan({ widgets: want() }, [row("widgets")]).update).toEqual([]);
    const p = plan({ widgets: want({ upstream: "https://b.example.com/" }) }, [
      row("widgets"),
    ]);
    expect(p.update.map((u) => u.name)).toEqual(["widgets"]);
    expect(p.rotated).toEqual([]);
  });

  it("updates and reports a rotated literal by name only", () => {
    const p = plan({ widgets: want({ literal: "made-up-route-literal-2" }) }, [
      row("widgets"),
    ]);
    expect(p.update.map((u) => u.name)).toEqual(["widgets"]);
    expect(p.rotated).toEqual(["widgets"]);
    expect(JSON.stringify(p.rotated)).not.toContain(SECRET);
  });

  it("treats a policy with reordered keys as equal", () => {
    const p = plan(
      { widgets: want({ policy: { paths: ["/v1/**"], methods: ["GET"] } }) },
      [row("widgets")],
    );
    expect(p.update).toEqual([]);
  });

  it("updates a template row whose literal does not decrypt", () => {
    const p = plan({ widgets: want() }, [
      row("widgets", { literal: null, literalReadable: false }),
    ]);
    expect(p.update.map((u) => u.name)).toEqual(["widgets"]);
  });

  it("removes a template row the template no longer defines", () => {
    const p = plan({}, [row("widgets"), row("mine", { source: "custom" })]);
    expect(p.remove).toEqual([{ id: "id-widgets", name: "widgets" }]);
  });

  it("never removes the row of a template item that failed validation", () => {
    expect(plan({}, [row("widgets")], ["widgets"]).remove).toEqual([]);
  });

  it("never touches a custom row that differs from the template", () => {
    const p = plan({ widgets: want() }, [
      row("widgets", { source: "custom", literal: "made-up-own-literal" }),
    ]);
    expect(p.leftAlone).toEqual(["widgets"]);
    expect(p.update).toEqual([]);
    expect(p.adopt).toEqual([]);
  });

  it("never re-adds or adopts a tombstone", () => {
    const p = plan({ widgets: want() }, [
      row("widgets", { source: "custom", enabled: false, literal: null }),
    ]);
    expect(p.create).toEqual([]);
    expect(p.adopt).toEqual([]);
    expect(p.leftAlone).toEqual(["widgets"]);
  });

  it("adopts an enabled custom row equal to the template", () => {
    const p = plan({ widgets: want() }, [row("widgets", { source: "custom" })]);
    expect(p.adopt).toEqual([{ id: "id-widgets", name: "widgets" }]);
  });

  it("never adopts a custom row with a non-literal source", () => {
    const p = plan({ widgets: want() }, [
      row("widgets", {
        source: "custom",
        sourceKind: "platform",
        literal: null,
      }),
    ]);
    expect(p.adopt).toEqual([]);
    expect(p.leftAlone).toEqual(["widgets"]);
  });

  it("never creates, updates or removes a platform-named row", () => {
    const p = plan({ gh: want() }, [row("admin")]);
    expect(p.create).toEqual([]);
    expect(p.remove).toEqual([]);
  });

  it("maps an opened payload to row fields", () => {
    expect(
      credentialRouteRowFieldsOf({
        kind: "http",
        upstream: "https://api.example.com/",
        policy: POLICY,
        enabled: false,
        credentialValue: SECRET,
      }),
    ).toEqual(want({ enabled: false }));
  });
});

describe("credentialRoute env variable names", () => {
  const names = { urlEnvVar: "WIDGET_URL", tokenEnvVar: "WIDGET_TOKEN" };

  it("keeps the names, an explicit clear, and neither when omitted", () => {
    expect(item("widgets", { ...BASE, ...names }).payload).toMatchObject(names);
    expect(
      item("widgets", { ...BASE, urlEnvVar: null, tokenEnvVar: null }).payload,
    ).toMatchObject({ urlEnvVar: null, tokenEnvVar: null });
    const plain = item("widgets", BASE).payload;
    expect("urlEnvVar" in plain).toBe(false);
    expect("tokenEnvVar" in plain).toBe(false);
  });

  it("applies the route rules to the names", () => {
    expect(
      rejection(() => item("widgets", { ...BASE, urlEnvVar: "PATH" })),
    ).toContain("urlEnvVar");
    expect(
      rejection(() => item("widgets", { ...BASE, tokenEnvVar: "W_TOKEN" })),
    ).toContain("urlEnvVar");
  });

  it("copies the names onto rows and updates a row when they change", () => {
    const fields = credentialRouteRowFieldsOf(
      item("widgets", { ...BASE, ...names }).payload,
    );
    expect(fields).toMatchObject(names);
    expect(plan({ widgets: fields }, [row("widgets")]).update).toHaveLength(1);
    expect(
      plan({ widgets: want() }, [row("widgets", names)]).update,
    ).toHaveLength(1);
    const same = plan({ widgets: fields }, [row("widgets", names)]);
    expect(same.update).toEqual([]);
    // A custom row is adopted only when the names match too.
    expect(
      plan({ widgets: fields }, [row("widgets", { source: "custom" })])
        .leftAlone,
    ).toEqual(["widgets"]);
  });
});
