import { describe, expect, it } from "bun:test";
import { validateCredentialRouteInput } from "./agent-credential-routes.ts";
import {
  buildDefaultCredentialRoutes,
  buildGitRepoScope,
  buildMarketplaceReadScope,
  DEFAULT_CREDENTIAL_ROUTE_URL_ENV,
  type DefaultCredentialRoutesOptions,
  generateGhCredentialRoute,
  generateGitCredentialRoute,
  generatePlatformCredentialRoutes,
  PLATFORM_CREDENTIAL_ROUTE_GROUP_ROUTES,
  PLATFORM_CREDENTIAL_ROUTE_GROUPS,
} from "./default-credential-routes.ts";

const AGENT = "agent-abc123";
const OPTS: DefaultCredentialRoutesOptions = {
  agentId: AGENT,
  taskStoreUrl: "https://tasks.example.com",
  adminUrl: "https://admin.example.com",
  chatUrl: "https://chat.example.com",
};

describe("generated api route policies", () => {
  const routes = buildDefaultCredentialRoutes(OPTS);
  const ALL = { methods: ["*"], paths: ["/**"] };
  it("allow every method and path (limits live upstream)", () => {
    expect(routes.map((r) => r.policy)).toEqual([ALL, ALL, ALL]);
  });
});

describe("buildDefaultCredentialRoutes", () => {
  it("builds the three http templates sourced from the agent env bundle", () => {
    const routes = buildDefaultCredentialRoutes(OPTS);
    expect(routes.map((r) => [r.name, r.kind, r.credentialSource])).toEqual([
      ["task-store", "http", "agent-env:SHIPWRIGHT_TASK_STORE_TOKEN"],
      ["admin", "http", "agent-env:SHIPWRIGHT_AGENT_TOOLS_API_KEY"],
      ["chat", "http", "agent-env:SHIPWRIGHT_CHAT_SERVICE_TOKEN"],
    ]);
    for (const r of routes) {
      expect(() =>
        validateCredentialRouteInput(r, { allowPlatform: true }),
      ).not.toThrow();
    }
  });

  it("builds only the requested names", () => {
    const routes = buildDefaultCredentialRoutes({ ...OPTS, names: ["chat"] });
    expect(routes.map((r) => r.name)).toEqual(["chat"]);
  });
});

describe("generatePlatformCredentialRoutes", () => {
  const URLS = {
    taskStoreUrl: OPTS.taskStoreUrl,
    adminUrl: OPTS.adminUrl,
    chatUrl: OPTS.chatUrl,
  };

  it("has the api group (three default routes) and the git group (generated from repos)", () => {
    expect([...PLATFORM_CREDENTIAL_ROUTE_GROUPS]).toEqual(["api", "git", "gh"]);
    expect([...PLATFORM_CREDENTIAL_ROUTE_GROUP_ROUTES.git]).toEqual([]);
    expect([...PLATFORM_CREDENTIAL_ROUTE_GROUP_ROUTES.gh]).toEqual([]);
    expect([...PLATFORM_CREDENTIAL_ROUTE_GROUP_ROUTES.api]).toEqual([
      "task-store",
      "admin",
      "chat",
    ]);
  });

  it("generates nothing with no group on", () => {
    expect(
      generatePlatformCredentialRoutes({
        agentId: AGENT,
        groups: [],
        urls: URLS,
      }),
    ).toEqual([]);
  });

  it("generates the api group from the one default definition", () => {
    const routes = generatePlatformCredentialRoutes({
      agentId: AGENT,
      groups: ["api"],
      urls: URLS,
    });
    expect(routes).toEqual(buildDefaultCredentialRoutes(OPTS));
    for (const r of routes) {
      expect(() =>
        validateCredentialRouteInput(r, { allowPlatform: true }),
      ).not.toThrow();
    }
  });

  it("fills in the agent id: the admin route is built for this agent", () => {
    const [admin] = generatePlatformCredentialRoutes({
      agentId: "agent-other9",
      groups: ["api"],
      urls: { adminUrl: OPTS.adminUrl },
    });
    expect(admin?.name).toBe("admin");
    expect(admin?.policy).toEqual({ methods: ["*"], paths: ["/**"] });
  });

  it("keeps each URL exactly as configured (only trimmed), so it matches the pod env value", () => {
    const routes = generatePlatformCredentialRoutes({
      agentId: AGENT,
      groups: ["api"],
      urls: {
        taskStoreUrl: " http://Task-Store.ns.svc:4000 ",
        adminUrl: "http://admin.ns.svc:80/",
        chatUrl: "http://chat.ns.svc:3000/base",
      },
    });
    expect(routes.map((r) => r.upstream)).toEqual([
      "http://Task-Store.ns.svc:4000",
      "http://admin.ns.svc:80/",
      "http://chat.ns.svc:3000/base",
    ]);
  });

  it("leaves out a route whose URL is not configured", () => {
    const routes = generatePlatformCredentialRoutes({
      agentId: AGENT,
      groups: ["api"],
      urls: { adminUrl: OPTS.adminUrl, chatUrl: "  " },
    });
    expect(routes.map((r) => r.name)).toEqual(["admin"]);
  });

  it("ignores an unknown group name and de-duplicates groups", () => {
    expect(
      generatePlatformCredentialRoutes({
        agentId: AGENT,
        groups: ["api", "nope", "api"],
        urls: URLS,
      }).map((r) => r.name),
    ).toEqual(["task-store", "admin", "chat"]);
  });

  it("leaves out the admin route for an agent id that is not a path segment", () => {
    expect(
      generatePlatformCredentialRoutes({
        agentId: "a/b",
        groups: ["api"],
        urls: URLS,
      }).map((r) => r.name),
    ).toEqual(["task-store", "chat"]);
  });

  it("names the pod env var each default route upstream comes from", () => {
    expect(DEFAULT_CREDENTIAL_ROUTE_URL_ENV).toEqual({
      "task-store": "SHIPWRIGHT_TASK_STORE_URL",
      admin: "SHIPWRIGHT_API_URL",
      chat: "SHIPWRIGHT_CHAT_SERVICE_URL",
    });
  });
});

describe("git route generation", () => {
  it("scopes to every repo across several owners, deduped and lowercased", () => {
    expect(
      buildGitRepoScope([
        "acme/app",
        "Globex/Tools",
        "https://github.com/initech/site.git",
        "ACME/app",
        "acme/lib",
      ]),
    ).toEqual(["/acme/app", "/globex/tools", "/initech/site", "/acme/lib"]);
  });

  it("skips malformed entries", () => {
    expect(
      buildGitRepoScope(["", "acme", "acme/", "/x", "a/b/c", "a b/c", "../x"]),
    ).toEqual([]);
  });

  it("builds a valid git route on github.com", () => {
    const route = generateGitCredentialRoute({
      repos: ["acme/app", "globex/tools"],
    });
    expect(route).toEqual({
      name: "git",
      kind: "git",
      upstream: "https://github.com",
      credentialSource: "github-app",
      policy: {
        methods: ["GET", "POST"],
        paths: ["/acme/app", "/globex/tools"],
      },
    });
    expect(() =>
      validateCredentialRouteInput(route as never, { allowPlatform: true }),
    ).not.toThrow();
  });

  it("normalizes owner/repo and GitHub URL marketplace sources the same way", () => {
    expect(
      buildMarketplaceReadScope(
        [
          "Globex/Lib",
          "https://github.com/globex/lib.git",
          "https://github.com/initech/plugins/",
          "https://gitlab.com/x/y",
          "bad",
          "a/b/c",
          "",
        ],
        [],
      ),
    ).toEqual(["/globex/lib", "/initech/plugins"]);
  });

  it("adds marketplace repos as fetch-only rules and leaves repo-list repos full", () => {
    const route = generateGitCredentialRoute({
      repos: ["acme/app"],
      marketplaceSources: ["globex/lib", "ACME/app", "nope"],
    });
    expect(route?.policy).toEqual({
      methods: ["GET", "POST"],
      paths: ["/acme/app"],
      rules: [
        { method: "GET", path: "/globex/lib/git-upload-pack" },
        { method: "POST", path: "/globex/lib/git-upload-pack" },
      ],
    });
    expect(() =>
      validateCredentialRouteInput(route as never, { allowPlatform: true }),
    ).not.toThrow();
  });

  it("builds a route from marketplaces alone, but not from malformed ones", () => {
    const route = generateGitCredentialRoute({
      repos: [],
      marketplaceSources: ["globex/lib"],
    });
    expect(route?.policy.paths).toEqual([]);
    expect(() =>
      validateCredentialRouteInput(route as never, { allowPlatform: true }),
    ).not.toThrow();
    expect(
      generateGitCredentialRoute({ repos: [], marketplaceSources: ["x"] }),
    ).toBeNull();
  });

  it("is unchanged with no marketplaces", () => {
    expect(
      generateGitCredentialRoute({
        repos: ["acme/app"],
        marketplaceSources: [],
      }),
    ).toEqual(generateGitCredentialRoute({ repos: ["acme/app"] }));
  });

  it("generates no route with no valid repo (fail closed)", () => {
    expect(generateGitCredentialRoute({ repos: ["nope"] })).toBeNull();
    expect(
      generatePlatformCredentialRoutes({
        agentId: AGENT,
        groups: ["git"],
        urls: {},
        git: { repos: [] },
      }),
    ).toEqual([]);
  });

  it("generates the git group only when it is on and given inputs", () => {
    const git = { repos: ["acme/app"] };
    const on = generatePlatformCredentialRoutes({
      agentId: AGENT,
      groups: ["git"],
      urls: {},
      git,
    });
    expect(on.map((r) => r.name)).toEqual(["git"]);
    expect(on[0]?.credentialSource).toBe("github-app");
    expect(
      generatePlatformCredentialRoutes({
        agentId: AGENT,
        groups: ["api"],
        urls: {},
        git,
      }),
    ).toEqual([]);
    expect(
      generatePlatformCredentialRoutes({
        agentId: AGENT,
        groups: ["git"],
        urls: {},
      }),
    ).toEqual([]);
  });
});

describe("gh route generation", () => {
  it("builds a valid gh route on the GitHub API with no request policy", () => {
    const route = generateGhCredentialRoute();
    expect(route).toEqual({
      name: "gh",
      kind: "gh",
      upstream: "https://api.github.com",
      credentialSource: "github-app",
      policy: { methods: ["*"], paths: ["/**"] },
    });
    expect(() =>
      validateCredentialRouteInput(route as never, { allowPlatform: true }),
    ).not.toThrow();
  });

  it("generates the gh group only when it is on", () => {
    const on = generatePlatformCredentialRoutes({
      agentId: AGENT,
      groups: ["gh"],
      urls: {},
    });
    expect(on.map((r) => r.name)).toEqual(["gh"]);
    expect(on[0]?.credentialSource).toBe("github-app");
    expect(
      generatePlatformCredentialRoutes({
        agentId: AGENT,
        groups: ["api", "git"],
        urls: {},
      }),
    ).toEqual([]);
  });
});
