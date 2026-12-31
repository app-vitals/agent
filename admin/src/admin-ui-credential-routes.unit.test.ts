import { describe, expect, it } from "bun:test";
import {
  type CredentialRouteItem,
  readCredentialRouteForm,
  renderCredentialRoutesCard,
  routeApprovalToken,
  toCredentialRouteItem,
} from "./admin-ui-credential-routes.ts";
import type { AgentCredentialRouteView } from "./agent-credential-routes.ts";

function view(name: "git" | "gh"): AgentCredentialRouteView {
  return {
    id: `platform:${name}`,
    agentId: "a1",
    name,
    kind: name,
    upstream: "https://github.com",
    credentialSource: "github-app",
    hasLiteral: false,
    policy: { methods: ["*"], paths: ["/**"] },
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as AgentCredentialRouteView;
}

describe("toCredentialRouteItem: git and gh availability", () => {
  for (const name of ["git", "gh"] as const) {
    it(`${name}: available for an App agent`, () => {
      const item = toCredentialRouteItem(view(name), {
        envKeys: new Set(),
        hasGithubApp: true,
      });
      expect(item.available).toBe(true);
    });

    it(`${name}: missing with only an env bundle GH_TOKEN, which the runtime ignores`, () => {
      const item = toCredentialRouteItem(view(name), {
        envKeys: new Set(["GH_TOKEN"]),
        hasGithubApp: false,
      });
      expect(item.available).toBe(false);
    });

    it(`${name}: available for a PAT held in the runtime credential record`, () => {
      const item = toCredentialRouteItem(view(name), {
        envKeys: new Set(),
        runtimeCredentialNames: new Set(["GH_TOKEN"]),
        hasGithubApp: false,
      });
      expect(item.available).toBe(true);
    });

    it(`${name}: missing with neither an App nor a PAT`, () => {
      const item = toCredentialRouteItem(view(name), {
        envKeys: new Set(["OTHER"]),
        hasGithubApp: false,
      });
      expect(item.available).toBe(false);
    });
  }
});

describe("toCredentialRouteItem: env-backed sources", () => {
  function httpView(
    credentialSource: string,
    hasLiteral = false,
  ): AgentCredentialRouteView {
    return {
      ...view("gh"),
      id: "platform:task-store",
      name: "task-store",
      kind: "http",
      upstream: "http://task-store.example.svc:4000",
      credentialSource,
      hasLiteral,
    } as AgentCredentialRouteView;
  }
  const withToken = {
    envKeys: new Set(["SHIPWRIGHT_TASK_STORE_TOKEN"]),
    hasGithubApp: false,
  };
  it("platform route is available from the runtime record alone", () => {
    const input = {
      envKeys: new Set<string>(),
      runtimeCredentialNames: new Set(["GROQ_API_KEY"]),
      hasGithubApp: false,
    };
    expect(
      toCredentialRouteItem(httpView("platform:groq"), input).available,
    ).toBe(true);
  });

  it("the admin route is available from the tools token in the record alone", () => {
    const input = {
      envKeys: new Set<string>(),
      runtimeCredentialNames: new Set(["SHIPWRIGHT_AGENT_TOOLS_API_KEY"]),
      hasGithubApp: false,
    };
    expect(
      toCredentialRouteItem(httpView("platform:admin"), input).available,
    ).toBe(true);
    // The removed env source is never available, even with a record entry.
    expect(
      toCredentialRouteItem(httpView("agent-env:SLACK_BOT_TOKEN"), {
        ...input,
        runtimeCredentialNames: new Set(["SLACK_BOT_TOKEN"]),
      }).available,
    ).toBe(false);
  });

  it("a record-backed route is missing with only a bundle copy (the broker ignores it)", () => {
    for (const [source, name] of [
      ["platform:slack-bot", "SLACK_BOT_TOKEN"],
      ["platform:groq", "GROQ_API_KEY"],
      ["platform:elevenlabs", "ELEVENLABS_API_KEY"],
      ["platform:admin", "SHIPWRIGHT_AGENT_TOOLS_API_KEY"],
    ]) {
      expect(
        toCredentialRouteItem(httpView(source), {
          envKeys: new Set([name]),
          runtimeCredentialNames: new Set<string>(),
          hasGithubApp: false,
        }).available,
      ).toBe(false);
    }
  });

  it("an env-backed route is not satisfied by a record entry", () => {
    expect(
      toCredentialRouteItem(httpView("platform:task-store"), {
        envKeys: new Set<string>(),
        runtimeCredentialNames: new Set(["SHIPWRIGHT_TASK_STORE_TOKEN"]),
        hasGithubApp: false,
      }).available,
    ).toBe(false);
  });

  const without = { envKeys: new Set(["OTHER"]), hasGithubApp: false };

  for (const source of ["platform:task-store"]) {
    it(`${source}: available when its token var is in the env`, () => {
      expect(toCredentialRouteItem(httpView(source), withToken).available).toBe(
        true,
      );
    });

    it(`${source}: missing when its token var is not in the env`, () => {
      expect(toCredentialRouteItem(httpView(source), without).available).toBe(
        false,
      );
    });
  }

  it("an unknown platform name is missing", () => {
    expect(
      toCredentialRouteItem(httpView("platform:nope"), withToken).available,
    ).toBe(false);
  });

  it("a literal follows hasLiteral", () => {
    expect(
      toCredentialRouteItem(httpView("literal", true), without).available,
    ).toBe(true);
    expect(
      toCredentialRouteItem(httpView("literal"), withToken).available,
    ).toBe(false);
  });
});

describe("toCredentialRouteItem: secret references", () => {
  const secretView = (id: string): AgentCredentialRouteView =>
    ({
      id,
      agentId: "a1",
      name: "widgets",
      kind: "http",
      upstream: "https://api.widgets.test",
      credentialSource: "secret:WIDGET_TOKEN",
      hasLiteral: false,
      policy: { methods: ["GET"], paths: ["/**"] },
      enabled: true,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }) as AgentCredentialRouteView;

  it("is available when the service reports the route's secret would be sent", () => {
    const item = toCredentialRouteItem(secretView("r1"), {
      envKeys: new Set(),
      hasGithubApp: false,
      availableSecretRouteIds: new Set(["r1"]),
    });
    expect(item.available).toBe(true);
    expect(item.credentialSource).toBe("secret:WIDGET_TOKEN");
  });

  it("is missing when it is not reported, even with an env var of the name", () => {
    const input = {
      envKeys: new Set(["WIDGET_TOKEN"]),
      hasGithubApp: false,
    };
    expect(toCredentialRouteItem(secretView("r1"), input).available).toBe(
      false,
    );
    expect(
      toCredentialRouteItem(secretView("r1"), {
        ...input,
        availableSecretRouteIds: new Set(["r2"]),
      }).available,
    ).toBe(false);
  });
});

describe("renderCredentialRoutesCard: viewer-dependent listing", () => {
  const custom: CredentialRouteItem = {
    name: "widgets",
    kind: "http",
    upstream: "https://widgets.example.com",
    credentialSource: "literal",
    generated: false,
    available: true,
  };
  const generated: CredentialRouteItem = {
    name: "task-store",
    kind: "http",
    upstream: "http://task-store.example.svc:4000",
    credentialSource: "platform:task-store",
    generated: true,
    available: true,
  };
  const EMPTY =
    "No custom credential routes. Platform routes (task store, admin, chat, git) are managed for you.";

  for (const viewer of ["owner", "member"]) {
    // Owners and members both render with isAdmin=false.
    it(`${viewer}: custom routes only, no platform section`, () => {
      const html = renderCredentialRoutesCard([custom, generated], false);
      expect(html).toContain('id="credential-routes-card"');
      expect(html).toContain('id="credential-routes-table"');
      expect(html).toContain("widgets");
      expect(html).not.toContain("task-store");
      expect(html).not.toContain("Platform-managed routes");
      expect(html).not.toContain("credential-routes-platform");
    });

    it(`${viewer}: empty state when only platform routes exist`, () => {
      const html = renderCredentialRoutesCard([generated], false);
      expect(html).toContain(EMPTY);
      expect(html).not.toContain("task-store");
    });
  }

  it("platform admin: custom routes plus collapsed platform-managed section", () => {
    const html = renderCredentialRoutesCard([custom, generated], true);
    expect(html).toContain("widgets");
    expect(html).toContain("Platform-managed routes");
    const details = html.slice(
      html.indexOf('<details id="credential-routes-platform"'),
    );
    expect(details).toContain("task-store");
    expect(details.slice(0, details.indexOf(">"))).not.toContain("open");
    expect(html.indexOf("widgets")).toBeLessThan(
      html.indexOf('id="credential-routes-platform"'),
    );
  });

  it("platform admin: no custom routes still shows the empty state and the section", () => {
    const html = renderCredentialRoutesCard([generated], true);
    expect(html).toContain(EMPTY);
    expect(html).toContain("Platform-managed routes");
    expect(html).toContain("task-store");
  });

  it("platform admin: no generated routes omits the section", () => {
    const html = renderCredentialRoutesCard([custom], true);
    expect(html).toContain("widgets");
    expect(html).not.toContain("Platform-managed routes");
  });
});

describe("renderCredentialRoutesCard: manage controls", () => {
  const OPTS = { agentId: "agent-1", canManage: true };
  const custom: CredentialRouteItem = {
    id: "r-1",
    name: "widgets",
    kind: "http",
    upstream: "https://widgets.example.com",
    credentialSource: "literal",
    generated: false,
    available: true,
    methods: ["GET", "POST"],
    paths: ["/v1/**", "/health"],
  };
  const generated: CredentialRouteItem = {
    id: "platform:task-store",
    name: "task-store",
    kind: "http",
    upstream: "http://task-store.example.svc:4000",
    credentialSource: "platform:task-store",
    generated: true,
    available: true,
  };

  it("renders an add form and edit/delete per custom route", () => {
    const html = renderCredentialRoutesCard([custom], false, OPTS);
    expect(html).toContain('id="add-credential-route-form"');
    expect(html).toContain('action="/admin/agents/agent-1/credential-routes"');
    expect(html).toContain(
      'action="/admin/agents/agent-1/credential-routes/r-1/update"',
    );
    expect(html).toContain(
      'action="/admin/agents/agent-1/credential-routes/r-1/delete"',
    );
    // No secret store: nothing takes a value, and the stored one is flagged.
    expect(html).not.toContain('name="credentialValue"');
    expect(html).toContain("should be moved to a secret");
    expect(html).toContain("GET,POST");
  });

  it("add form offers the allowlisted platform credentials as a dropdown", () => {
    const html = renderCredentialRoutesCard([], false, OPTS);
    expect(html).toContain('<select name="platformCredential"');
    for (const n of ["slack-bot", "groq", "elevenlabs"]) {
      expect(html).toContain(`<option value="${n}">platform:${n}</option>`);
    }
    expect(html).not.toContain("slack-app");
  });

  it("shows a platform source on a custom route as available when the record holds it", () => {
    const item = toCredentialRouteItem(
      {
        id: "r-9",
        name: "slack",
        kind: "http",
        upstream: "https://slack.com",
        credentialSource: "platform:slack-bot",
        hasLiteral: false,
        policy: { methods: ["POST"], paths: ["/api/**"] },
      } as never,
      {
        envKeys: new Set<string>(),
        runtimeCredentialNames: new Set(["SLACK_BOT_TOKEN"]),
        hasGithubApp: false,
      },
    );
    expect(item.available).toBe(true);
    expect(item.generated).toBe(false);
    expect(renderCredentialRoutesCard([item], false, OPTS)).toContain(
      "platform:slack-bot",
    );
  });

  it("renders no controls without canManage", () => {
    const html = renderCredentialRoutesCard([custom], false, {
      ...OPTS,
      canManage: false,
    });
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Delete");
    expect(renderCredentialRoutesCard([custom], false)).not.toContain("<form");
  });

  it("never gives platform-managed routes a control", () => {
    const html = renderCredentialRoutesCard([generated], true, OPTS);
    const platform = html.slice(
      html.indexOf('<details id="credential-routes-platform"'),
    );
    expect(platform).toContain("task-store");
    expect(platform).not.toContain("<form");
    expect(platform).not.toContain("/credential-routes/platform:task-store");
  });

  it("never renders a credential value, and the secret input is empty", () => {
    const html = renderCredentialRoutesCard([custom], false, OPTS);
    for (const m of html.matchAll(/<input[^>]*name="credentialValue"[^>]*>/g)) {
      expect(m[0]).not.toContain("value=");
      expect(m[0]).toContain('type="password"');
    }
  });

  it("escapes names, upstreams, paths and the inline error", () => {
    const evil = '<script>alert("x")</script>';
    const html = renderCredentialRoutesCard(
      [{ ...custom, name: evil, upstream: evil, paths: [evil] }],
      false,
      { ...OPTS, error: evil },
    );
    expect(html).not.toContain(evil);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('id="credential-routes-error"');
  });

  it("omits the error block when there is none", () => {
    expect(renderCredentialRoutesCard([custom], false, OPTS)).not.toContain(
      "credential-routes-error",
    );
  });
});

describe("readCredentialRouteForm platform", () => {
  it("reads the platform dropdown choice", () => {
    const f = new FormData();
    f.set("name", "slack");
    f.set("platformCredential", " groq ");
    expect(readCredentialRouteForm(f).platformCredential).toBe("groq");
  });
});

describe("readCredentialRouteForm", () => {
  const form = (entries: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(entries)) f.set(k, v);
    return f;
  };

  it("parses methods and paths and trims the fields", () => {
    const r = readCredentialRouteForm(
      form({
        name: " widgets ",
        kind: "http",
        upstream: " https://w.example.com ",
        methods: "GET, POST",
        paths: "/a/**\r\n/b\n",
        credentialValue: "s3cret",
      }),
    );
    expect(r).toEqual({
      name: "widgets",
      kind: "http",
      upstream: "https://w.example.com",
      policy: { methods: ["GET", "POST"], paths: ["/a/**", "/b"] },
      credentialValue: "s3cret",
    });
  });

  it("omits a blank secret so an edit keeps the stored one", () => {
    const r = readCredentialRouteForm(
      form({ name: "w", methods: "*", paths: "/**", credentialValue: "" }),
    );
    expect("credentialValue" in r).toBe(false);
  });
});

describe("renderCredentialRoutesCard: source labels (CFGUX-10.6)", () => {
  const row = (
    name: string,
    source: "template" | "custom" | undefined,
    generated = false,
  ): CredentialRouteItem => ({
    name,
    kind: "http",
    upstream: `https://${name}.example.com`,
    credentialSource: generated ? `platform:${name}` : "literal",
    generated,
    available: true,
    ...(source ? { source } : {}),
  });

  it("labels each custom row Template or Agent, a missing source reads Agent", () => {
    const html = renderCredentialRoutesCard(
      [row("a", "template"), row("b", "custom"), row("c", undefined)],
      false,
    );
    expect(html).toMatch(
      /data-credential-route="a"[\s\S]*?data-source="template"/,
    );
    expect(html).toMatch(
      /data-credential-route="b"[\s\S]*?data-source="custom"/,
    );
    expect(html).toMatch(
      /data-credential-route="c"[\s\S]*?data-source="custom"/,
    );
    expect(html).toContain(">Template</span>");
    expect(html).toContain(">Agent</span>");
  });

  it("generated rows are Default, for an admin", () => {
    const html = renderCredentialRoutesCard(
      [row("a", "template"), row("task-store", undefined, true)],
      true,
    );
    const platform = html.slice(
      html.indexOf('id="credential-routes-platform"'),
    );
    expect(platform).toContain("task-store");
    expect(platform).toContain('data-source="built-in"');
    expect(platform).toContain(">Default</span>");
  });

  it("the label shows the same for admin and non-admin viewers", () => {
    const routes = [row("a", "template")];
    for (const admin of [true, false]) {
      expect(renderCredentialRoutesCard(routes, admin)).toContain(
        'data-source="template"',
      );
    }
  });

  it("toCredentialRouteItem carries the view's source", () => {
    const v = {
      id: "r1",
      agentId: "a1",
      name: "w",
      kind: "http",
      upstream: "https://w.example.com",
      credentialSource: "literal",
      hasLiteral: true,
      policy: { methods: ["GET"], paths: ["/**"] },
      enabled: true,
      source: "template",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    } as AgentCredentialRouteView;
    const input = { envKeys: new Set<string>(), hasGithubApp: false };
    expect(toCredentialRouteItem(v, input).source).toBe("template");
    expect(
      toCredentialRouteItem({ ...v, source: undefined }, input).source,
    ).toBe("custom");
  });
});

describe("routeApprovalToken for npm routes", () => {
  it("covers the methods and paths, which the npm form cannot change", () => {
    const token = (paths: string[]) =>
      routeApprovalToken("secret:TEAM_TOKEN", undefined, {
        methods: ["GET"],
        paths,
      });
    expect(token(["/**"])).not.toBe(token(["/a/**"]));
    expect(token(["/**"])).not.toBe(
      routeApprovalToken("secret:TEAM_TOKEN", undefined),
    );
  });
});
