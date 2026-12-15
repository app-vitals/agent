/**
 * admin/src/agent-credential-routes.unit.test.ts
 * Validation, policy parsing, masking and at-rest encryption of the per-agent
 * credential routes resource. No DB: the service runs over an in-memory
 * Prisma double.
 */

import { describe, expect, it } from "bun:test";
import {
  AgentCredentialRouteService,
  parseCredentialRoutePolicy,
  parseCredentialSource,
  serializeAgentCredentialRoute,
  validateCredentialRouteInput,
} from "./agent-credential-routes.ts";
import {
  deriveAdminPolicy,
  TASK_STORE_POLICY,
} from "./default-credential-routes.ts";
import { ConflictError, UnprocessableEntityError } from "./errors.ts";
import { makeTokenCrypto } from "./token-crypto.ts";

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const SECRET = "sk-test-super-secret-value";

const policy = { methods: ["GET"], paths: ["/v1/**"] };
const httpRoute = {
  name: "widgets-api",
  kind: "http" as const,
  upstream: "https://api.example.com",
  credentialSource: "agent-env:WIDGETS_KEY",
  policy,
};

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UnprocessableEntityError);
    return (err as Error).message;
  }
  throw new Error("expected a throw");
}

describe("parseCredentialRoutePolicy", () => {
  it("normalizes methods and de-duplicates", () => {
    expect(
      parseCredentialRoutePolicy({
        methods: ["get", "GET", "post"],
        paths: ["/a", "/a", "/b/*/c", "/d/**"],
      }),
    ).toEqual({ methods: ["GET", "POST"], paths: ["/a", "/b/*/c", "/d/**"] });
  });

  it("accepts a lone wildcard method", () => {
    expect(
      parseCredentialRoutePolicy({ methods: ["*"], paths: ["/**"] }).methods,
    ).toEqual(["*"]);
  });

  it("rejects a wildcard mixed with other methods", () => {
    expect(
      messageOf(() =>
        parseCredentialRoutePolicy({ methods: ["*", "GET"], paths: ["/a"] }),
      ),
    ).toContain("methods");
  });

  it("rejects a non-object, unknown keys and empty lists", () => {
    for (const bad of [
      null,
      "x",
      [],
      { methods: ["GET"], paths: ["/a"], extra: 1 },
      { methods: [], paths: ["/a"] },
      { methods: ["GET"], paths: [] },
      { paths: ["/a"] },
      { methods: ["GET"] },
    ]) {
      expect(() => parseCredentialRoutePolicy(bad)).toThrow(
        UnprocessableEntityError,
      );
    }
  });

  it("rejects an unknown method", () => {
    expect(
      messageOf(() =>
        parseCredentialRoutePolicy({ methods: ["FETCH"], paths: ["/a"] }),
      ),
    ).toContain("method");
  });

  it("rejects malformed path patterns", () => {
    for (const p of [
      "",
      "a",
      "/a b",
      "/a?x=1",
      "/a#f",
      "/a/../b",
      "/a//b",
      "/a*b",
      "/**/a",
      "/a/***",
      42,
    ]) {
      expect(() =>
        parseCredentialRoutePolicy({ methods: ["GET"], paths: [p] }),
      ).toThrow(UnprocessableEntityError);
    }
  });
});

describe("parseCredentialSource", () => {
  it("parses the three source forms", () => {
    expect(parseCredentialSource("agent-env:API_KEY")).toEqual({
      kind: "agent-env",
      ref: "API_KEY",
    });
    expect(parseCredentialSource("github-app")).toEqual({
      kind: "github-app",
      ref: null,
    });
    expect(parseCredentialSource("literal")).toEqual({
      kind: "literal",
      ref: null,
    });
  });

  it("rejects anything else without echoing it", () => {
    for (const bad of [
      "agent-env:",
      "agent-env:1BAD",
      "agent-env:A=B",
      "env:KEY",
      "github-app:x",
      "",
      7,
      null,
    ]) {
      expect(() => parseCredentialSource(bad)).toThrow(
        UnprocessableEntityError,
      );
    }
    expect(
      messageOf(() => parseCredentialSource(`tok-${SECRET}`)),
    ).not.toContain(SECRET);
  });
});

describe("validateCredentialRouteInput", () => {
  it("accepts an http route and applies defaults", () => {
    expect(validateCredentialRouteInput(httpRoute)).toEqual({
      name: "widgets-api",
      kind: "http",
      upstream: "https://api.example.com/",
      sourceKind: "agent-env",
      sourceRef: "WIDGETS_KEY",
      literal: null,
      policy,
      enabled: true,
    });
  });

  it("accepts a literal source and carries the value", () => {
    const v = validateCredentialRouteInput({
      ...httpRoute,
      credentialSource: "literal",
      credentialValue: SECRET,
    });
    expect(v).toMatchObject({
      sourceKind: "literal",
      sourceRef: null,
      literal: SECRET,
    });
  });

  it("accepts github-app for git and gh only", () => {
    for (const kind of ["git", "gh"] as const) {
      expect(
        validateCredentialRouteInput({
          ...httpRoute,
          kind,
          upstream: "https://github.com",
          credentialSource: "github-app",
        }).sourceKind,
      ).toBe("github-app");
    }
    expect(
      messageOf(() =>
        validateCredentialRouteInput({
          ...httpRoute,
          credentialSource: "github-app",
        }),
      ),
    ).toContain("github-app");
  });

  it("rejects unknown fields by name (422)", () => {
    expect(
      messageOf(() =>
        validateCredentialRouteInput({ ...httpRoute, token: SECRET }),
      ),
    ).toBe("unknown field: token");
  });

  it("requires a literal value iff the source is literal", () => {
    expect(
      messageOf(() =>
        validateCredentialRouteInput({
          ...httpRoute,
          credentialSource: "literal",
        }),
      ),
    ).toContain("credentialValue");
    expect(
      messageOf(() =>
        validateCredentialRouteInput({
          ...httpRoute,
          credentialValue: SECRET,
        }),
      ),
    ).toContain("credentialValue");
    expect(
      messageOf(() =>
        validateCredentialRouteInput({
          ...httpRoute,
          credentialSource: "literal",
          credentialValue: "",
        }),
      ),
    ).toContain("credentialValue");
  });

  it("keeps a stored literal when asked and no value is sent", () => {
    const v = validateCredentialRouteInput(
      { ...httpRoute, credentialSource: "literal" },
      { keepLiteral: true },
    );
    expect(v.literal).toBeNull();
    expect(v.sourceKind).toBe("literal");
  });

  it("rejects bad names, kinds and upstreams", () => {
    const bad: Record<string, unknown>[] = [
      { name: "" },
      { name: "-x" },
      { name: "a".repeat(65) },
      { kind: "ssh" },
      { upstream: "ftp://x.example.com" },
      { upstream: "not a url" },
      { upstream: "https://u:p@api.example.com" },
      { upstream: "https://api.example.com/?k=v" },
      { upstream: "https://api.example.com/#f" },
      { kind: "git", upstream: "http://git.example.com" },
      { enabled: "yes" },
    ];
    for (const patch of bad) {
      expect(() =>
        validateCredentialRouteInput({
          ...httpRoute,
          credentialSource: "agent-env:K",
          ...patch,
        }),
      ).toThrow(UnprocessableEntityError);
    }
  });

  it("allows plain http upstream for the http kind", () => {
    expect(
      validateCredentialRouteInput({
        ...httpRoute,
        upstream: "http://internal.example.com:8080/api",
      }).upstream,
    ).toBe("http://internal.example.com:8080/api");
  });
});

/** In-memory double for the slice of PrismaClient the service uses. */
function fakePrisma() {
  const rows: Record<string, unknown>[] = [];
  const agentState: {
    repos: string[];
    apps: number;
    marketplaces: string[];
    publicRepoFetch: boolean | null;
  } = { repos: [], apps: 0, marketplaces: [], publicRepoFetch: null };
  let seq = 0;
  return {
    agentState,
    agentGitHubApp: {
      count: async () => agentState.apps,
    },
    agentMarketplace: {
      findMany: async () =>
        agentState.marketplaces.map((source) => ({ source })),
    },
    rows,
    agent: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === "a1"
          ? {
              id: "a1",
              repos: agentState.repos,
              publicRepoFetch: agentState.publicRepoFetch,
              createdAt: new Date(Date.UTC(2026, 0, 2)),
            }
          : null,
    },
    agentCredentialRoute: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (
          rows.some((r) => r.agentId === data.agentId && r.name === data.name)
        ) {
          throw Object.assign(new Error("unique"), { code: "P2002" });
        }
        const row = {
          id: `r${++seq}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        rows.push(row);
        return row;
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter(
          (r) =>
            r.agentId === where.agentId &&
            (where.enabled === undefined || r.enabled === where.enabled),
        ),
      findFirst: async ({ where }: { where: { id: string } }) =>
        rows.find((r) => r.id === where.id) ?? null,
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const row = rows.find((r) => r.id === where.id);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      deleteMany: async ({ where }: { where: { id: string } }) => {
        const i = rows.findIndex((r) => r.id === where.id);
        if (i < 0) return { count: 0 };
        rows.splice(i, 1);
        return { count: 1 };
      },
    },
  };
}

describe("AgentCredentialRouteService", () => {
  const literalRoute = {
    ...httpRoute,
    credentialSource: "literal",
    credentialValue: SECRET,
  };

  it("encrypts a literal at rest and returns only masked views", async () => {
    const prisma = fakePrisma();
    const svc = new AgentCredentialRouteService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const view = await svc.create("a1", literalRoute);
    expect(prisma.rows[0]?.literalEncrypted).toEqual(expect.any(String));
    expect(JSON.stringify(prisma.rows)).not.toContain(SECRET);
    const wire = serializeAgentCredentialRoute(view);
    expect(wire.credentialSource).toBe("literal");
    expect(wire.credentialValue).toBe("***");
    expect(JSON.stringify(wire)).not.toContain(SECRET);

    const resolved = (await svc.listResolved("a1")).find(
      (r) => r.name === literalRoute.name,
    );
    expect(resolved?.credential).toEqual({ source: "literal", value: SECRET });
  });

  it("shows no credentialValue for non-literal sources", async () => {
    const svc = new AgentCredentialRouteService(
      fakePrisma() as never,
      makeTokenCrypto(KEY),
    );
    const wire = serializeAgentCredentialRoute(
      await svc.create("a1", httpRoute),
    );
    expect(wire.credentialSource).toBe("agent-env:WIDGETS_KEY");
    expect(wire.credentialValue).toBeNull();
  });

  it("resolves an agent-env source through the env lookup", async () => {
    const svc = new AgentCredentialRouteService(
      fakePrisma() as never,
      makeTokenCrypto(KEY),
      undefined,
      {
        getValue: async (agentId: string, key: string) =>
          agentId === "a1" && key === "WIDGETS_KEY" ? SECRET : null,
      },
    );
    await svc.create("a1", httpRoute);
    const resolved = (await svc.listResolved("a1")).find(
      (r) => r.name === httpRoute.name,
    );
    expect(resolved?.credential).toEqual({
      source: "agent-env:WIDGETS_KEY",
      value: SECRET,
    });
  });

  it("resolves github-app with a null value and skips disabled routes", async () => {
    const svc = new AgentCredentialRouteService(
      fakePrisma() as never,
      makeTokenCrypto(KEY),
    );
    await svc.create("a1", {
      ...httpRoute,
      name: "gh-one",
      kind: "gh",
      upstream: "https://api.github.com",
      credentialSource: "github-app",
    });
    await svc.create("a1", { ...httpRoute, name: "off", enabled: false });
    const resolved = (await svc.listResolved("a1")).filter(
      (r) => !r.id.startsWith("platform:"),
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.credential).toEqual({
      source: "github-app",
      value: null,
    });
  });

  it("409s on a duplicate name and 422s on an unknown agent", async () => {
    const svc = new AgentCredentialRouteService(
      fakePrisma() as never,
      makeTokenCrypto(KEY),
    );
    await svc.create("a1", httpRoute);
    await expect(svc.create("a1", httpRoute)).rejects.toThrow(ConflictError);
    await expect(svc.create("nope", httpRoute)).rejects.toThrow(
      UnprocessableEntityError,
    );
  });

  it("update keeps the stored literal when only other fields change", async () => {
    const prisma = fakePrisma();
    const svc = new AgentCredentialRouteService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const created = await svc.create("a1", literalRoute);
    const before = prisma.rows[0]?.literalEncrypted;
    await svc.update("a1", created.id, { enabled: false });
    expect(prisma.rows[0]?.literalEncrypted).toBe(before);
    expect(prisma.rows[0]?.enabled).toBe(false);
  });

  it("update rotates the literal and clears it when the source changes", async () => {
    const prisma = fakePrisma();
    const svc = new AgentCredentialRouteService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const created = await svc.create("a1", literalRoute);
    await svc.update("a1", created.id, { credentialValue: "rotated" });
    const r = (await svc.listResolved("a1")).find(
      (x) => x.name === literalRoute.name,
    );
    expect(r?.credential.value).toBe("rotated");
    await svc.update("a1", created.id, {
      credentialSource: "agent-env:OTHER",
    });
    expect(prisma.rows[0]).toMatchObject({
      sourceKind: "agent-env",
      sourceRef: "OTHER",
      literalEncrypted: null,
    });
  });

  it("update rejects unknown fields and a value without a literal source", async () => {
    const svc = new AgentCredentialRouteService(
      fakePrisma() as never,
      makeTokenCrypto(KEY),
    );
    const created = await svc.create("a1", httpRoute);
    await expect(
      svc.update("a1", created.id, { surprise: 1 } as never),
    ).rejects.toThrow("unknown field: surprise");
    await expect(
      svc.update("a1", created.id, { credentialValue: SECRET }),
    ).rejects.toThrow(UnprocessableEntityError);
  });

  it("rejects policy.publicFetch on a hand-written route (create and update)", async () => {
    const prisma = fakePrisma();
    const svc = new AgentCredentialRouteService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const input = {
      name: "repo-fetch",
      kind: "git" as const,
      upstream: "https://github.com",
      credentialSource: "github-app",
      policy: { methods: ["*"], paths: ["/acme/app"], publicFetch: true },
    };
    await expect(svc.create("a1", input)).rejects.toThrow(
      UnprocessableEntityError,
    );
    expect(prisma.rows).toHaveLength(0);
    const created = await svc.create("a1", {
      ...input,
      policy: { methods: ["*"], paths: ["/acme/app"] },
    });
    await expect(
      svc.update("a1", created.id, { policy: input.policy }),
    ).rejects.toThrow(UnprocessableEntityError);
  });

  it("drops a publicFetch already stored on a hand-written row", async () => {
    const prisma = fakePrisma();
    const svc = new AgentCredentialRouteService(
      prisma as never,
      makeTokenCrypto(KEY),
    );
    const created = await svc.create("a1", {
      name: "repo-fetch",
      kind: "git",
      upstream: "https://github.com",
      credentialSource: "github-app",
      policy: { methods: ["*"], paths: ["/acme/app"] },
    });
    const row = prisma.rows[0] as { policy: Record<string, unknown> };
    row.policy = { ...row.policy, publicFetch: true };
    expect(created.policy.publicFetch).toBeUndefined();
    const listed = (await svc.list("a1")).find((r) => r.name === "repo-fetch");
    expect(listed?.policy.publicFetch).toBeUndefined();
    const resolved = (await svc.listResolved("a1")).find(
      (r) => r.name === "repo-fetch",
    );
    expect(resolved?.policy.publicFetch).toBeUndefined();
  });
});

describe("AgentCredentialRouteService platform routes", () => {
  const URLS = {
    taskStoreUrl: "http://task-store.ns.svc:4000",
    adminUrl: "http://admin.ns.svc:3001",
    chatUrl: "http://chat.ns.svc:3000",
  };
  const ENV: Record<string, string> = {
    SHIPWRIGHT_TASK_STORE_TOKEN: "ts-value",
    SHIPWRIGHT_AGENT_TOOLS_API_KEY: "tools-value",
    SHIPWRIGHT_CHAT_SERVICE_TOKEN: "chat-value",
  };
  const make = (platform = true) => {
    const prisma = fakePrisma();
    const svc = new AgentCredentialRouteService(
      prisma as never,
      makeTokenCrypto(KEY),
      undefined,
      { getValue: async (_id: string, key: string) => ENV[key] ?? null },
      platform ? { urls: URLS } : undefined,
    );
    return { prisma, svc };
  };

  it("no operator step: every group is on for the agent", async () => {
    const { prisma, svc } = make();
    prisma.agentState.repos = ["acme/app"];
    await svc.create("a1", httpRoute);
    expect((await svc.list("a1")).map((r) => r.name)).toEqual([
      "admin",
      "chat",
      "gh",
      "git",
      "task-store",
      "widgets-api",
    ]);
    expect((await svc.listResolved("a1")).map((r) => r.name)).toEqual([
      "admin",
      "chat",
      "gh",
      "git",
      "task-store",
      "widgets-api",
    ]);
  });

  it("an unknown agent gets no generated routes", async () => {
    const { svc } = make();
    expect(await svc.list("zz")).toEqual([]);
    expect(await svc.listResolved("zz")).toEqual([]);
  });

  it("without platform config the api group generates nothing", async () => {
    const { svc } = make(false);
    await svc.create("a1", httpRoute);
    expect((await svc.list("a1")).map((r) => r.name)).toEqual([
      "gh",
      "widgets-api",
    ]);
  });

  it("git group: generated without platform config or platform URLs", async () => {
    for (const platform of [undefined, { urls: {} }]) {
      const prisma = fakePrisma();
      const svc = new AgentCredentialRouteService(
        prisma as never,
        makeTokenCrypto(KEY),
        undefined,
        undefined,
        platform,
      );
      prisma.agentState.repos = ["acme/app"];
      expect((await svc.list("a1")).map((r) => [r.id, r.policy.paths])).toEqual(
        [
          ["platform:gh", ["/**"]],
          ["platform:git", ["/acme/app"]],
        ],
      );
    }
  });

  it("git route carries publicFetch only when the agent override is true", async () => {
    const { prisma, svc } = make();
    prisma.agentState.repos = ["acme/app"];
    const git = async () =>
      (await svc.listResolved("a1")).find((r) => r.id === "platform:git");
    expect((await git())?.policy.publicFetch).toBeUndefined();
    prisma.agentState.publicRepoFetch = false;
    expect((await git())?.policy.publicFetch).toBeUndefined();
    prisma.agentState.publicRepoFetch = true;
    expect((await git())?.policy.publicFetch).toBe(true);
    const listed = (await svc.list("a1")).find((r) => r.id === "platform:git");
    expect(listed?.policy.publicFetch).toBe(true);
    // Only the git route carries it, and the repo list is not widened.
    expect(
      (await svc.listResolved("a1")).filter((r) => r.policy.publicFetch),
    ).toHaveLength(1);
    expect(listed?.policy.paths).toEqual(["/acme/app"]);
  });

  it("an agent with no repos gets no git route even with publicFetch on", async () => {
    const { prisma, svc } = make();
    prisma.agentState.publicRepoFetch = true;
    expect((await svc.list("a1")).some((r) => r.name === "git")).toBe(false);
  });

  it("masked view adds the generated routes, sorted by name", async () => {
    const { prisma, svc } = make();
    await svc.create("a1", httpRoute);
    expect(prisma.rows).toHaveLength(1); // nothing stored per platform route
    const list = await svc.list("a1");
    expect(list.map((r) => r.name)).toEqual([
      "admin",
      "chat",
      "gh",
      "task-store",
      "widgets-api",
    ]);
    const ts = list.find((r) => r.name === "task-store");
    expect(ts).toEqual({
      id: "platform:task-store",
      agentId: "a1",
      name: "task-store",
      kind: "http",
      upstream: URLS.taskStoreUrl,
      credentialSource: "agent-env:SHIPWRIGHT_TASK_STORE_TOKEN",
      hasLiteral: false,
      policy: TASK_STORE_POLICY,
      enabled: true,
      createdAt: new Date(Date.UTC(2026, 0, 2)),
      updatedAt: new Date(Date.UTC(2026, 0, 2)),
    });
    expect(list.find((r) => r.name === "admin")?.policy).toEqual(
      deriveAdminPolicy("a1").policy,
    );
    const wire = list.map(serializeAgentCredentialRoute);
    expect(JSON.stringify(wire)).not.toContain("ts-value");
    expect(wire.every((w) => w.credentialValue === null)).toBe(true);
  });

  it("resolved view carries the api routes with env values", async () => {
    const { svc } = make();
    const resolved = await svc.listResolved("a1");
    expect(
      resolved
        .filter((r) => r.id !== "platform:gh")
        .map((r) => [r.id, r.upstream, r.credential.value]),
    ).toEqual([
      ["platform:admin", URLS.adminUrl, "tools-value"],
      ["platform:chat", URLS.chatUrl, "chat-value"],
      ["platform:task-store", URLS.taskStoreUrl, "ts-value"],
    ]);
  });

  it("collision: a generated route hides a stored route of the same name in both views", async () => {
    const { svc } = make();
    await svc.create("a1", {
      ...httpRoute,
      name: "admin",
      upstream: "https://stale.example.com",
    });
    const admins = (await svc.list("a1")).filter((r) => r.name === "admin");
    expect(admins.map((r) => [r.id, r.upstream])).toEqual([
      ["platform:admin", URLS.adminUrl],
    ]);
    const resolved = (await svc.listResolved("a1")).filter(
      (r) => r.name === "admin",
    );
    expect(resolved.map((r) => r.id)).toEqual(["platform:admin"]);
  });

  it("generated routes have no stored row: update is 404, delete is false", async () => {
    const { svc } = make();
    await expect(
      svc.update("a1", "platform:admin", { enabled: false }),
    ).rejects.toThrow("credential route not found");
    expect(await svc.delete("a1", "platform:admin")).toBe(false);
    expect((await svc.list("a1")).map((r) => r.name)).toContain("admin");
  });

  it("leaves out a route whose configured URL is invalid", async () => {
    const prisma = fakePrisma();
    const svc = new AgentCredentialRouteService(
      prisma as never,
      makeTokenCrypto(KEY),
      undefined,
      undefined,
      { urls: { ...URLS, chatUrl: "not a url" } },
    );
    expect((await svc.list("a1")).map((r) => r.name)).toEqual([
      "admin",
      "gh",
      "task-store",
    ]);
  });

  it("gh group: generated at read time, with no repo scope", async () => {
    const { prisma, svc } = make(false);
    const [route] = await svc.list("a1");
    expect(route).toMatchObject({
      id: "platform:gh",
      name: "gh",
      kind: "gh",
      upstream: "https://api.github.com",
      credentialSource: "github-app",
      policy: { methods: ["*"], paths: ["/**"] },
    });
    // An App agent and a PAT agent get the same route: the broker holds the token.
    for (const apps of [0, 1]) {
      prisma.agentState.apps = apps;
      expect((await svc.list("a1"))[0]?.credentialSource).toBe("github-app");
      const resolved = await svc.listResolved("a1");
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.credential).toEqual({
        source: "github-app",
        value: null,
      });
    }
  });

  it("git group: generated at read time from the agent's repos and auth", async () => {
    const { prisma, svc } = make(false);
    prisma.agentState.repos = ["acme/app", "globex/tools"];
    const git = (await svc.list("a1")).find((r) => r.name === "git");
    expect(git).toMatchObject({
      id: "platform:git",
      kind: "git",
      upstream: "https://github.com",
      credentialSource: "github-app",
      policy: {
        methods: ["GET", "POST"],
        paths: ["/acme/app", "/globex/tools"],
      },
    });
    // A list change shows on the next read; the source stays github-app.
    prisma.agentState.repos = ["initech/site"];
    prisma.agentState.apps = 1;
    const resolved = (await svc.listResolved("a1")).find(
      (r) => r.name === "git",
    );
    expect(resolved?.policy.paths).toEqual(["/initech/site"]);
    expect(resolved?.credential).toEqual({ source: "github-app", value: null });
  });

  it("git group: no repos means no git route", async () => {
    const { svc } = make(false);
    expect((await svc.list("a1")).map((r) => r.name)).toEqual(["gh"]);
  });

  it("git group: marketplace repos are read when listed, fetch-only", async () => {
    const { prisma, svc } = make(false);
    prisma.agentState.repos = ["acme/app"];
    const gitPolicy = async () =>
      (await svc.list("a1")).find((r) => r.name === "git")?.policy;
    expect(await gitPolicy()).toEqual({
      methods: ["GET", "POST"],
      paths: ["/acme/app"],
    });
    prisma.agentState.marketplaces = [
      "https://github.com/globex/lib",
      "malformed",
    ];
    expect(await gitPolicy()).toEqual({
      methods: ["GET", "POST"],
      paths: ["/acme/app"],
      rules: [
        { method: "GET", path: "/globex/lib/git-upload-pack" },
        { method: "POST", path: "/globex/lib/git-upload-pack" },
      ],
    });
  });
});

describe("parseCredentialRoutePolicy publicFetch", () => {
  it("keeps true, drops false, and rejects a non-boolean", () => {
    const base = { methods: ["*"], paths: ["/acme/app"] };
    expect(parseCredentialRoutePolicy({ ...base, publicFetch: true })).toEqual({
      ...base,
      publicFetch: true,
    });
    expect(parseCredentialRoutePolicy({ ...base, publicFetch: false })).toEqual(
      base,
    );
    expect(() =>
      parseCredentialRoutePolicy({ ...base, publicFetch: "yes" }),
    ).toThrow();
  });
});

describe("parseCredentialRoutePolicy rules", () => {
  it("accepts pairs with an empty grid and keeps the old shape unchanged", () => {
    expect(
      parseCredentialRoutePolicy({
        methods: [],
        paths: [],
        rules: [{ method: "get", path: "/a/*" }],
      }),
    ).toEqual({
      methods: [],
      paths: [],
      rules: [{ method: "GET", path: "/a/*" }],
    });
    expect(
      parseCredentialRoutePolicy({ methods: ["GET"], paths: ["/a"] }),
    ).toEqual({ methods: ["GET"], paths: ["/a"] });
  });
  it("still rejects an empty grid without rules, and bad rules", () => {
    expect(() =>
      parseCredentialRoutePolicy({ methods: [], paths: [] }),
    ).toThrow();
    expect(() =>
      parseCredentialRoutePolicy({
        methods: ["GET"],
        paths: ["/a"],
        rules: [],
      }),
    ).toThrow();
    expect(() =>
      parseCredentialRoutePolicy({
        methods: [],
        paths: [],
        rules: [{ method: "NOPE", path: "/a" }],
      }),
    ).toThrow();
    expect(() =>
      parseCredentialRoutePolicy({
        methods: [],
        paths: [],
        rules: [{ method: "GET", path: "a" }],
      }),
    ).toThrow();
  });
});
