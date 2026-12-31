/**
 * admin/src/connection-rows.unit.test.ts
 * Row, status and needs-setup derivation of the Connections tab (pure).
 */

import { describe, expect, it } from "bun:test";
import {
  buildNeedsSetup,
  githubAccess,
  mcpAccess,
  type RouteAccessInput,
  routeAccess,
  slackAccess,
  standaloneSecrets,
  suggestRouteNames,
  unsuppliedEnv,
} from "./connection-rows.ts";
import type { EffectiveSecret } from "./secret-store.ts";

const own = (name: string, over: Partial<EffectiveSecret> = {}) =>
  ({
    name,
    source: "agent",
    via: "agent",
    delivery: "broker",
    agentSecretId: `own-${name}`,
    ...over,
  }) as EffectiveSecret;

const shared = (name: string, over: Partial<EffectiveSecret> = {}) =>
  ({
    name,
    source: "account",
    via: "agent",
    delivery: "broker",
    secretId: `s-${name}`,
    attachmentId: `a-${name}`,
    ...over,
  }) as EffectiveSecret;

const secrets = (...list: EffectiveSecret[]) =>
  new Map(list.map((s) => [s.name, s]));

const route = (over: Partial<RouteAccessInput> = {}): RouteAccessInput => ({
  credentialSource: "secret:WIDGETS_TOKEN",
  generated: false,
  source: "custom",
  available: true,
  secrets: secrets(own("WIDGETS_TOKEN")),
  envKeys: new Set(),
  ...over,
});

describe("routeAccess", () => {
  it("an own brokered secret: broker reads it, ready, from the agent", () => {
    const a = routeAccess(route());
    expect(a.delivery).toBe("broker");
    expect(a.source).toBe("agent");
    expect(a.state).toBe("ready");
    expect(a.reader).toContain("Credential broker only");
    expect(a.origin).toBe("Agent secret WIDGETS_TOKEN");
    expect(a.secrets).toEqual([{ name: "WIDGETS_TOKEN", owner: "agent" }]);
  });

  it("an exposed secret says the agent can read it", () => {
    const a = routeAccess(
      route({
        secrets: secrets(own("WIDGETS_TOKEN", { delivery: "exposed" })),
      }),
    );
    expect(a.delivery).toBe("exposed");
    expect(a.reader).toContain("The agent can read it");
  });

  it("an exposed record-only secret stays with the broker", () => {
    const a = routeAccess(
      route({
        credentialSource: "secret:GH_TOKEN",
        secrets: secrets(own("GH_TOKEN", { delivery: "exposed" })),
      }),
    );
    expect(a.delivery).toBe("broker");
    expect(a.reader).toContain("Credential broker only");
  });

  it("a shared secret names its attachment or template", () => {
    expect(
      routeAccess(route({ secrets: secrets(shared("WIDGETS_TOKEN")) })).origin,
    ).toBe("Shared account secret WIDGETS_TOKEN, attached to this agent");
    expect(
      routeAccess(
        route({
          source: "template",
          secrets: secrets(shared("WIDGETS_TOKEN", { via: "template" })),
        }),
      ),
    ).toMatchObject({
      source: "template",
      origin: "Shared account secret WIDGETS_TOKEN, from the template",
      secrets: [{ name: "WIDGETS_TOKEN", owner: "account" }],
    });
  });

  it("a missing secret needs setup", () => {
    const a = routeAccess(route({ available: false, secrets: secrets() }));
    expect(a.state).toBe("needs-setup");
    expect(a.status).toBe("Secret WIDGETS_TOKEN has no value");
    expect(a.secrets).toEqual([{ name: "WIDGETS_TOKEN", owner: "missing" }]);
  });

  it("an unapproved shared secret waits for the owner", () => {
    const a = routeAccess(
      route({
        available: false,
        secrets: secrets(shared("WIDGETS_TOKEN")),
      }),
    );
    expect(a.state).toBe("needs-setup");
    expect(a.status).toContain("account owner");
  });

  it("a disabled route is off, never needs setup", () => {
    expect(routeAccess(route({ enabled: false, available: false })).state).toBe(
      "off",
    );
  });

  it("reports a hand-set variable that overrides a route variable", () => {
    const a = routeAccess(
      route({
        urlEnvVar: "WIDGETS_URL",
        envKeys: new Set(["WIDGETS_URL"]),
      }),
    );
    expect(a.status).toContain("WIDGETS_URL is set by hand");
  });

  it("a value stored on the route works and says to move it to a secret", () => {
    const literal = route({ credentialSource: "literal", available: true });
    expect(routeAccess(literal)).toMatchObject({
      state: "ready",
      status:
        "Ready; the credential is stored on this route and should be moved to a secret",
    });
    expect(routeAccess({ ...literal, available: false }).status).toBe(
      "No credential stored",
    );
  });

  it("literal, platform, github-app and generated routes", () => {
    expect(routeAccess(route({ credentialSource: "literal" })).origin).toBe(
      "Stored on this route",
    );
    expect(
      routeAccess(route({ credentialSource: "platform:groq" })).origin,
    ).toBe("Platform-held credential groq");
    expect(routeAccess(route({ credentialSource: "github-app" })).origin).toBe(
      "GitHub App or token",
    );
    expect(
      routeAccess(route({ generated: true, credentialSource: "platform:chat" }))
        .source,
    ).toBe("default");
  });
});

describe("mcpAccess", () => {
  const base = {
    transport: "http" as const,
    enabled: true,
    source: "custom" as const,
    credentialNames: [] as string[],
    secretHeaders: {},
    oauthStatus: null,
    authType: "header" as const,
    oauthEnabled: true,
    secrets: secrets(),
  };

  it("stored credentials go to the MCP proxy only", () => {
    const a = mcpAccess({ ...base, credentialNames: ["Authorization"] });
    expect(a.delivery).toBe("proxy");
    expect(a.reader).toContain("MCP proxy only");
    expect(a.origin).toBe("Stored on this server");
    expect(a.state).toBe("ready");
  });

  it("the built-in entry stores none", () => {
    const a = mcpAccess({ ...base, transport: "builtin" });
    expect(a.delivery).toBe("platform");
    expect(a.origin).toBe("Platform Slack connection");
  });

  it("a referenced secret: missing, unapproved, then ready", () => {
    const secretHeaders = { Authorization: { secret: "DOCS_TOKEN" } };
    expect(mcpAccess({ ...base, secretHeaders }).status).toBe(
      "Secret DOCS_TOKEN has no value",
    );
    const s = secrets(shared("DOCS_TOKEN"));
    expect(
      mcpAccess({ ...base, secretHeaders, secrets: s, approved: false }).state,
    ).toBe("needs-setup");
    const ok = mcpAccess({
      ...base,
      secretHeaders,
      secrets: s,
      approved: true,
    });
    expect(ok.state).toBe("ready");
    expect(ok.secrets).toEqual([
      { name: "DOCS_TOKEN", owner: "account", header: "Authorization" },
    ]);
  });

  it("an exposed secret is readable by the agent, a record-only one is not", () => {
    const delivery = (name: string) =>
      mcpAccess({
        ...base,
        secretHeaders: { Authorization: { secret: name } },
        secrets: secrets(own(name, { delivery: "exposed" })),
      }).delivery;
    expect(delivery("DOCS_TOKEN")).toBe("exposed");
    expect(delivery("GH_TOKEN")).toBe("proxy");
  });

  it("an OAuth server that is not signed in needs setup", () => {
    const a = mcpAccess({ ...base, authType: "oauth" });
    expect(a.state).toBe("needs-setup");
    expect(a.status).toBe("Not signed in");
    expect(a.origin).toBe("OAuth sign-in");
  });
});

describe("GitHub and Slack", () => {
  it("states delivery, source, status and reader", () => {
    expect(githubAccess({ hasApp: true, hasPat: false })).toMatchObject({
      delivery: "broker",
      source: "agent",
      state: "ready",
      origin: "GitHub App (tokens minted by the platform)",
    });
    expect(githubAccess({ hasApp: false, hasPat: true }).origin).toBe(
      "Personal access token stored for this agent",
    );
    expect(githubAccess({ hasApp: false, hasPat: false })).toMatchObject({
      source: "default",
      state: "needs-setup",
    });
    expect(slackAccess({ connected: true })).toMatchObject({
      delivery: "platform",
      state: "ready",
    });
    expect(slackAccess({ connected: false }).state).toBe("needs-setup");
  });
});

describe("standaloneSecrets", () => {
  it("lists effective secrets no connection references", () => {
    const list = standaloneSecrets({
      effective: [
        own("USED_TOKEN"),
        own("FREE_TOKEN", { overrides: ["s-1"] }),
        shared("ORG_KEY", { delivery: "exposed" }),
      ],
      referenced: new Set(["USED_TOKEN"]),
      envKeys: new Set(["ORG_KEY"]),
    });
    expect(list.map((s) => s.name)).toEqual(["FREE_TOKEN", "ORG_KEY"]);
    expect(list[0]).toMatchObject({
      owner: "agent",
      origin: "Agent secret (overrides a shared secret of the same name)",
    });
    expect(list[1]).toMatchObject({ owner: "account" });
    expect(list[1]?.status).toContain("env variable of the same name");
  });

  it("an exposed record-only secret reads as not delivered", () => {
    const [gh, key] = standaloneSecrets({
      effective: [
        own("GH_TOKEN", { delivery: "exposed" }),
        own("API_KEY", { delivery: "exposed" }),
      ],
      referenced: new Set(),
      envKeys: new Set(),
    });
    expect(gh).toMatchObject({
      delivery: "exposed",
      effectiveDelivery: "undelivered",
    });
    expect(gh?.status).toContain("Not delivered");
    expect(gh?.reader).toContain("Not readable by the agent");
    expect(key?.effectiveDelivery).toBe("exposed");
    expect(key?.reader).toContain("The agent can read it");
  });
});

describe("names the agent never receives", () => {
  const name = "CODEX_API_KEY";
  const exposed = own(name, { delivery: "exposed" });
  const unreadableNames = new Set([name]);

  it("no row says the agent can read an exposed secret of that name", () => {
    expect(
      routeAccess(
        route({
          credentialSource: `secret:${name}`,
          secrets: secrets(exposed),
          unreadableNames,
        }),
      ).delivery,
    ).toBe("broker");
    expect(
      mcpAccess({
        transport: "http",
        enabled: true,
        credentialNames: [],
        secretHeaders: { Authorization: { secret: name } },
        oauthEnabled: false,
        secrets: secrets(exposed),
        unreadableNames,
      }).delivery,
    ).toBe("proxy");
    const [row] = standaloneSecrets({
      effective: [exposed],
      referenced: new Set(),
      envKeys: new Set(),
      unreadableNames,
    });
    expect(row?.effectiveDelivery).toBe("undelivered");
    expect(row?.status).toContain("out of the agent's session");
  });

  it("a withheld name supplies no required variable", () => {
    expect(unsuppliedEnv([name], [exposed], unreadableNames)).toEqual([name]);
    expect(unsuppliedEnv([name], [exposed])).toEqual([]);
  });
});

describe("buildNeedsSetup", () => {
  it("lists only rows that need setup, plus missing required variables", () => {
    const items = buildNeedsSetup({
      connections: [
        {
          label: "GitHub",
          href: "/c",
          access: githubAccess({ hasApp: true, hasPat: false }),
        },
        {
          label: "Slack",
          href: "/c",
          access: slackAccess({ connected: false }),
        },
      ],
      missingEnv: ["API_URL"],
      envHref: "/e",
    });
    expect(items).toEqual([
      { label: "Slack", reason: "Not connected", href: "/c" },
      { label: "API_URL", reason: "Required variable is not set", href: "/e" },
    ]);
  });

  it("sends a missing model credential to the sign-in card", () => {
    const items = buildNeedsSetup({
      connections: [],
      missingEnv: ["API_URL"],
      envHref: "/e",
      missingSignIn: ["ANTHROPIC_API_KEY"],
      signInHref: "/c#model-sign-in",
    });
    expect(items.map((i) => [i.label, i.href])).toEqual([
      ["API_URL", "/e"],
      ["ANTHROPIC_API_KEY", "/c#model-sign-in"],
    ]);
  });
});

describe("unsuppliedEnv", () => {
  it("an exposed secret supplies an any-of entry; a brokered one does not", () => {
    const anyOf = "CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY";
    const labels = (delivery: "broker" | "exposed", name: string) =>
      unsuppliedEnv([anyOf, "API_URL"], [own(name, { delivery })]);
    expect(labels("exposed", "CLAUDE_CODE_OAUTH_TOKEN")).toEqual(["API_URL"]);
    expect(labels("exposed", "ANTHROPIC_API_KEY")).toEqual(["API_URL"]);
    expect(labels("broker", "ANTHROPIC_API_KEY")).toEqual([anyOf, "API_URL"]);
    expect(labels("exposed", "OTHER_KEY")).toEqual([anyOf, "API_URL"]);
  });

  it("an exposed record-only secret supplies nothing", () => {
    expect(
      unsuppliedEnv(["GH_TOKEN"], [own("GH_TOKEN", { delivery: "exposed" })]),
    ).toEqual(["GH_TOKEN"]);
  });
});

describe("suggestRouteNames", () => {
  it("derives the variable and secret names from the route name", () => {
    expect(suggestRouteNames("my-widgets")).toEqual({
      urlEnvVar: "MY_WIDGETS_URL",
      tokenEnvVar: "MY_WIDGETS_TOKEN",
      secretName: "MY_WIDGETS_TOKEN",
    });
    expect(suggestRouteNames("9lives").urlEnvVar).toBe("_9LIVES_URL");
    expect(suggestRouteNames("  ")).toEqual({
      urlEnvVar: "",
      tokenEnvVar: "",
      secretName: "",
    });
  });
});
