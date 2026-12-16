import { describe, expect, it } from "bun:test";
import {
  type CredentialRouteItem,
  renderCredentialRoutesCard,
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

    it(`${name}: available for a PAT agent (GH_TOKEN, no App)`, () => {
      const item = toCredentialRouteItem(view(name), {
        envKeys: new Set(["GH_TOKEN"]),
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
  const without = { envKeys: new Set(["OTHER"]), hasGithubApp: false };

  for (const source of [
    "platform:task-store",
    "agent-env:SHIPWRIGHT_TASK_STORE_TOKEN",
  ]) {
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
    credentialSource: "agent-env:TS_TOKEN",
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
      expect(html).not.toContain("<details");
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
    const details = html.slice(html.indexOf("<details"));
    expect(details).toContain("task-store");
    expect(details.slice(0, details.indexOf(">"))).not.toContain("open");
    expect(html.indexOf("widgets")).toBeLessThan(html.indexOf("<details"));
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

describe("renderCredentialRoutesCard: agent-env deprecation notice", () => {
  const route = (credentialSource: string): CredentialRouteItem => ({
    name: "widgets",
    kind: "http",
    upstream: "https://widgets.example.com",
    credentialSource,
    generated: false,
    available: true,
  });
  const ID = 'id="credential-routes-agent-env-deprecation"';

  it("shows the notice when a route uses an agent-env source", () => {
    const html = renderCredentialRoutesCard(
      [route("literal"), route("agent-env:WIDGETS_KEY")],
      false,
    );
    expect(html).toContain(ID);
    expect(html).toContain("deprecated");
  });

  it("shows no notice for other sources or no routes", () => {
    for (const routes of [
      [route("literal"), route("github-app"), route("platform:admin")],
      [],
    ]) {
      expect(renderCredentialRoutesCard(routes, true)).not.toContain(ID);
    }
  });
});
