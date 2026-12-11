import { describe, expect, it } from "bun:test";
import { toCredentialRouteItem } from "./admin-ui-credential-routes.ts";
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
