import { describe, expect, it } from "bun:test";
import { validateCredentialRouteInput } from "./agent-credential-routes.ts";
import {
  applyDefaultCredentialRoutes,
  brokerDecision,
  buildDefaultCredentialRoutes,
  buildGitRepoScope,
  buildMarketplaceReadScope,
  CHAT_POLICY,
  DEFAULT_CREDENTIAL_ROUTE_URL_ENV,
  type DefaultCredentialRoutesOptions,
  deriveAdminPolicy,
  generateGhCredentialRoute,
  generateGitCredentialRoute,
  generatePlatformCredentialRoutes,
  PLATFORM_CREDENTIAL_ROUTE_GROUP_ROUTES,
  PLATFORM_CREDENTIAL_ROUTE_GROUPS,
  TASK_STORE_POLICY,
} from "./default-credential-routes.ts";
import { ConflictError } from "./errors.ts";
import {
  ruleMatches,
  TOOLS_TOKEN_POLICY,
  toolsTokenDecision,
} from "./tools-token-policy.ts";

const AGENT = "agent-abc123";
const OPTS: DefaultCredentialRoutesOptions = {
  agentId: AGENT,
  taskStoreUrl: "https://tasks.example.com",
  adminUrl: "https://admin.example.com",
  chatUrl: "https://chat.example.com",
};

/** A concrete path for a template: {id} is the agent, other {x} a sample. */
function sample(path: string, id = AGENT): string {
  return path
    .split("/")
    .map((s) => (s === "{id}" ? id : /^\{[^}]+\}$/.test(s) ? "x1" : s))
    .join("/");
}

describe("deriveAdminPolicy", () => {
  const { policy, narrowed } = deriveAdminPolicy(AGENT);

  it("produces a policy the admin validator accepts", () => {
    const v = validateCredentialRouteInput(
      buildDefaultCredentialRoutes(OPTS).find((r) => r.name === "admin"),
    );
    expect(v.policy.rules?.length).toBeGreaterThan(0);
  });

  it("every tools-token rule has a broker decision equal to its tools decision", () => {
    expect(narrowed).toEqual([]);
    for (const rule of TOOLS_TOKEN_POLICY) {
      const paths = [sample(rule.path)];
      if (rule.subpaths) paths.push(`${sample(rule.path)}/deeper/x`);
      for (const path of paths) {
        const want = toolsTokenDecision(rule.method, path);
        const got = brokerDecision(policy, rule.method, path);
        expect(`${rule.method} ${path} ${got}`).toBe(
          `${rule.method} ${path} ${want}`,
        );
      }
    }
  });

  it("allows no method on a path the table does not list for it", () => {
    // HEAD is treated as GET by the tools-token check; the broker is stricter.
    const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
    for (const rule of TOOLS_TOKEN_POLICY) {
      const path = sample(rule.path);
      for (const m of methods) {
        const listed = TOOLS_TOKEN_POLICY.some(
          (r) =>
            r.decision === "allow" &&
            ruleMatches(r, m, path) &&
            toolsTokenDecision(m, path) === "allow",
        );
        expect(`${m} ${path} ${brokerDecision(policy, m, path)}`).toBe(
          `${m} ${path} ${listed ? "allow" : "deny"}`,
        );
      }
    }
  });

  it("brokers the reads the old methods x paths product dropped", () => {
    for (const p of [
      "envs",
      "tools",
      "plugins",
      "marketplaces",
      "mcp-servers",
    ]) {
      expect(brokerDecision(policy, "GET", `/agents/${AGENT}/${p}`)).toBe(
        "allow",
      );
    }
    expect(brokerDecision(policy, "POST", `/agents/${AGENT}/envs`)).toBe(
      "deny",
    );
  });

  it("fails loudly when a rule would lack a decision (derivation is table-driven)", () => {
    const extra = [
      ...TOOLS_TOKEN_POLICY,
      {
        method: "GET",
        path: "/agents/{id}/new-thing",
        decision: "allow" as const,
      },
    ];
    const d = deriveAdminPolicy(AGENT, extra);
    expect(brokerDecision(d.policy, "GET", `/agents/${AGENT}/new-thing`)).toBe(
      "allow",
    );
    // The shipped policy does not know the new rule: it denies it.
    expect(brokerDecision(policy, "GET", `/agents/${AGENT}/new-thing`)).toBe(
      "deny",
    );
  });

  it("never allows what an explicit tools-token deny rule denies", () => {
    for (const rule of TOOLS_TOKEN_POLICY.filter(
      (r) => r.decision === "deny",
    )) {
      expect(brokerDecision(policy, rule.method, sample(rule.path))).toBe(
        "deny",
      );
      if (rule.subpaths) {
        expect(
          brokerDecision(policy, rule.method, `${sample(rule.path)}/y/z`),
        ).toBe("deny");
      }
    }
  });

  it("denies token minting and env writes, allows config, crons and asks", () => {
    const d = (m: string, p: string) =>
      brokerDecision(policy, m, `/agents/${AGENT}${p}`);
    expect(d("POST", "/tokens")).toBe("deny");
    expect(d("GET", "/tokens")).toBe("deny");
    expect(d("POST", "/envs")).toBe("deny");
    expect(d("PATCH", "/envs")).toBe("deny");
    expect(d("DELETE", "/envs/FOO")).toBe("deny");
    expect(d("POST", "/chat-credentials")).toBe("deny");
    expect(d("POST", "/credential-routes")).toBe("deny");
    expect(d("GET", "/credential-routes/resolved")).toBe("deny");
    expect(d("GET", "/mcp-servers/resolved")).toBe("deny");
    expect(d("GET", "/config")).toBe("allow");
    expect(d("GET", "/crons")).toBe("allow");
    expect(d("POST", "/crons")).toBe("allow");
    expect(d("PATCH", "/crons/c1")).toBe("allow");
    expect(d("POST", "/crons/c1/runs")).toBe("allow");
    expect(d("GET", "/asks")).toBe("allow");
    expect(d("POST", "/ask")).toBe("allow");
  });

  it("is scoped to the agent itself", () => {
    expect(brokerDecision(policy, "GET", "/agents/other-agent/config")).toBe(
      "deny",
    );
    expect(brokerDecision(policy, "GET", "/agents")).toBe("deny");
    expect(brokerDecision(policy, "GET", "/health")).toBe("deny");
  });

  it("emits additive pairs only, with an empty methods x paths grid", () => {
    expect(policy.methods).toEqual([]);
    expect(policy.paths).toEqual([]);
    expect(policy.rules?.length).toBeGreaterThan(0);
  });

  it("still narrows an allow that a same-method deny overlaps", () => {
    const d = deriveAdminPolicy(AGENT, [
      {
        method: "GET",
        path: "/agents/{id}/x",
        decision: "allow",
        subpaths: true,
      },
      { method: "GET", path: "/agents/{id}/x/secret", decision: "deny" },
    ]);
    expect(d.narrowed).toHaveLength(1);
    expect(brokerDecision(d.policy, "GET", `/agents/${AGENT}/x/secret`)).toBe(
      "deny",
    );
  });

  it("rejects an agent id that is not a plain path segment", () => {
    expect(() => deriveAdminPolicy("a/b")).toThrow();
    expect(() => deriveAdminPolicy("a*")).toThrow();
    expect(() => deriveAdminPolicy("..")).toThrow();
  });
});

describe("task-store and chat policies", () => {
  const ts = (m: string, p: string) => brokerDecision(TASK_STORE_POLICY, m, p);
  it("allows the skill calls", () => {
    expect(ts("GET", "/tasks")).toBe("allow");
    expect(ts("POST", "/tasks/bulk")).toBe("allow");
    expect(ts("POST", "/tasks/t-1/claim")).toBe("allow");
    expect(ts("POST", "/tasks/t-1/unblock")).toBe("allow");
    expect(ts("PATCH", "/tasks/t-1")).toBe("allow");
    expect(ts("POST", "/prs/claim")).toBe("allow");
    expect(ts("POST", "/prs/p1/release")).toBe("allow");
    expect(ts("GET", "/sessions/slug")).toBe("allow");
    expect(ts("GET", "/verification-checks")).toBe("allow");
  });
  it("allows the review-pass, document, task-complete and review-id calls", () => {
    expect(ts("POST", "/prs/p1/review-passes")).toBe("allow");
    expect(
      ts("PUT", "/prs/p1/review-passes/commit%3Aabc123/github-review-id"),
    ).toBe("allow");
    expect(ts("PATCH", "/documents/d1")).toBe("allow");
    expect(ts("POST", "/tasks/t-1/complete")).toBe("allow");
  });
  it("allows only the listed method on each new path", () => {
    expect(ts("GET", "/prs/p1/review-passes")).toBe("deny");
    expect(ts("PATCH", "/prs/p1/review-passes")).toBe("deny");
    expect(ts("GET", "/documents/d1")).toBe("deny");
    expect(ts("POST", "/documents/d1")).toBe("deny");
    expect(ts("GET", "/tasks/t-1/complete")).toBe("deny");
    expect(ts("PATCH", "/tasks/t-1/complete")).toBe("deny");
  });
  it("allows PUT only on the review-id path", () => {
    expect(ts("PUT", "/prs/p1/review-passes")).toBe("deny");
    expect(ts("PUT", "/prs/p1/review-passes/c1")).toBe("deny");
    expect(ts("PUT", "/prs/p1")).toBe("deny");
    expect(ts("PUT", "/tasks/t-1")).toBe("deny");
    expect(ts("PUT", "/documents/d1")).toBe("deny");
    expect(ts("PUT", "/tokens")).toBe("deny");
  });
  it("allows GET on the plan scope check, agent list and health probe", () => {
    expect(ts("GET", "/sessions/preflight/scope")).toBe("allow");
    expect(ts("GET", "/agents")).toBe("allow");
    expect(ts("GET", "/health")).toBe("allow");
  });
  it("denies other methods on them, GET /agents/* and unlisted /sessions/*/*", () => {
    for (const p of ["/sessions/preflight/scope", "/agents", "/health"]) {
      expect(ts("POST", p)).toBe("deny");
      expect(ts("PATCH", p)).toBe("deny");
      expect(ts("PUT", p)).toBe("deny");
      expect(ts("DELETE", p)).toBe("deny");
    }
    expect(ts("GET", "/agents/a1")).toBe("deny");
    expect(ts("GET", "/sessions/s1/other")).toBe("deny");
    expect(ts("GET", "/sessions/preflight/other")).toBe("deny");
  });
  it("denies DELETE on the new and lock paths", () => {
    expect(ts("DELETE", "/sessions/s1/lock")).toBe("deny");
    expect(ts("DELETE", "/documents/d1")).toBe("deny");
    expect(ts("DELETE", "/prs/p1/review-passes")).toBe("deny");
    expect(ts("DELETE", "/prs/p1/review-passes/c1/github-review-id")).toBe(
      "deny",
    );
  });
  it("denies token minting, admin routes and deletes", () => {
    expect(ts("POST", "/tokens")).toBe("deny");
    expect(ts("GET", "/tokens")).toBe("deny");
    expect(ts("GET", "/admin/keys")).toBe("deny");
    expect(ts("DELETE", "/tasks/t-1")).toBe("deny");
    expect(ts("POST", "/system-crons/abc/fire")).toBe("deny");
  });
  it("chat: threads yes, tokens no", () => {
    expect(brokerDecision(CHAT_POLICY, "POST", "/threads/t1/messages")).toBe(
      "allow",
    );
    expect(brokerDecision(CHAT_POLICY, "POST", "/tokens")).toBe("deny");
    expect(brokerDecision(CHAT_POLICY, "DELETE", "/threads/t1")).toBe("deny");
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
      expect(() => validateCredentialRouteInput(r)).not.toThrow();
    }
  });

  it("builds only the requested names", () => {
    const routes = buildDefaultCredentialRoutes({ ...OPTS, names: ["chat"] });
    expect(routes.map((r) => r.name)).toEqual(["chat"]);
  });
});

describe("applyDefaultCredentialRoutes", () => {
  it("creates missing routes and skips existing ones", async () => {
    const calls: string[] = [];
    const service = {
      async create(_agentId: string, input: { name: string }) {
        calls.push(input.name);
        if (input.name === "admin") throw new ConflictError("exists");
        return {};
      },
    };
    const { agentId: _a, ...rest } = OPTS;
    const result = await applyDefaultCredentialRoutes(service, AGENT, rest);
    expect(result).toEqual({
      created: ["task-store", "chat"],
      skipped: ["admin"],
    });
    expect(calls).toEqual(["task-store", "admin", "chat"]);
  });

  it("propagates other errors", async () => {
    const service = {
      async create(): Promise<unknown> {
        throw new Error("db down");
      },
    };
    const { agentId: _a, ...rest } = OPTS;
    await expect(
      applyDefaultCredentialRoutes(service, AGENT, rest),
    ).rejects.toThrow("db down");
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
      expect(() => validateCredentialRouteInput(r)).not.toThrow();
    }
  });

  it("fills in the agent id: the admin policy is scoped to this agent", () => {
    const [admin] = generatePlatformCredentialRoutes({
      agentId: "agent-other9",
      groups: ["api"],
      urls: { adminUrl: OPTS.adminUrl },
    });
    expect(admin?.name).toBe("admin");
    expect(admin?.policy).toEqual(deriveAdminPolicy("agent-other9").policy);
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
    expect(() => validateCredentialRouteInput(route as never)).not.toThrow();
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
    expect(() => validateCredentialRouteInput(route as never)).not.toThrow();
  });

  it("builds a route from marketplaces alone, but not from malformed ones", () => {
    const route = generateGitCredentialRoute({
      repos: [],
      marketplaceSources: ["globex/lib"],
    });
    expect(route?.policy.paths).toEqual([]);
    expect(() => validateCredentialRouteInput(route as never)).not.toThrow();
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
    expect(() => validateCredentialRouteInput(route as never)).not.toThrow();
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
