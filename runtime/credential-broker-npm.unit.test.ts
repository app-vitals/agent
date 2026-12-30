import { describe, expect, it } from "bun:test";
import {
  type BrokerRoute,
  createCredentialBrokerHandler,
} from "./credential-broker.ts";
import { resolveNpmTarget } from "./credential-broker-npm.ts";
import {
  type ResolvedCredentialRoute,
  toBrokerRoutes,
} from "./credential-broker-routes.ts";

const SECRET = "unit-fake-npm-token-91c3";
const HOST = "127.0.0.1:4300";
const PRIVATE = "https://registry.example.com/";
const PUBLIC = "https://public.example.org/";
const SCOPES = ["@example-scope", "@other.scope"];

const ROUTE: BrokerRoute = {
  name: "npm",
  kind: "npm",
  upstream: PRIVATE,
  policy: { methods: ["GET", "HEAD"], paths: ["/**"] },
  credential: SECRET,
  npm: { scopes: SCOPES, publicUpstream: PUBLIC },
};

function harness(routes: BrokerRoute[] = [ROUTE]) {
  const seen: { url: string; method: string; headers: Headers }[] = [];
  const handler = createCredentialBrokerHandler({
    routes: () => routes,
    write: () => {},
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push({ url: req.url, method: req.method, headers: req.headers });
      return new Response("ok");
    }) as typeof fetch,
  });
  const call = (path: string, init: RequestInit = {}) =>
    handler(new Request(`http://${HOST}${path}`, init));
  return { seen, call };
}

describe("resolveNpmTarget: scope matching", () => {
  const target = (path: string, upstream = PRIVATE) =>
    resolveNpmTarget(path, SCOPES, upstream);

  it("sends a listed scope's metadata and tarball paths to the private registry", () => {
    for (const [input, path] of [
      ["/@example-scope%2fwidgets", "/@example-scope%2fwidgets"],
      ["/@example-scope%2Fwidgets", "/@example-scope%2fwidgets"],
      ["/%40example-scope%2fwidgets", "/@example-scope%2fwidgets"],
      ["/@example-scope/widgets", "/@example-scope/widgets"],
      ["/@example-scope%2fwidgets/1.0.0", "/@example-scope%2fwidgets/1.0.0"],
      [
        "/@example-scope/widgets/-/widgets-1.0.0-rc.1+build.tgz",
        "/@example-scope/widgets/-/widgets-1.0.0-rc.1+build.tgz",
      ],
      ["/@other.scope%2fwidgets", "/@other.scope%2fwidgets"],
    ] as const) {
      expect(target(input)).toEqual({ path, isPrivate: true });
    }
  });

  it("sends everything else to the public registry, matching whole segments only", () => {
    for (const path of [
      "/",
      "/widgets",
      "/widgets/1.0.0",
      "/widgets/-/widgets-1.0.0.tgz",
      "/@example%2fwidgets",
      "/@example-scope-extra%2fwidgets",
      "/@Example-Scope%2fwidgets",
      "/example-scope/widgets",
      "/@unlisted/widgets/-/widgets-1.0.0.tgz",
      "/widgets/@example-scope",
      "/-/ping",
      "/-/package/@unlisted/widgets/dist-tags",
    ]) {
      expect(target(path)).toEqual({ path, isPrivate: false });
    }
  });

  it("accepts an encoded slash only as the scope separator", () => {
    for (const path of [
      "/widgets%2fother",
      "/@example-scope%2fwidgets%2fother",
      "/@example-scope%2f..",
      "/@example-scope%2f.",
      "/@example-scope%2f",
      "/@%2fwidgets",
      "/%2fwidgets",
      "/@example-scope/widgets%2fother",
      "/-/package/@example-scope%2fwidgets/dist-tags",
      "/widgets/@example-scope%2fwidgets",
      "/@unlisted%2fwidgets%2f..%2f..%2f@example-scope",
    ]) {
      expect(target(path)).toBeNull();
    }
  });

  it("rejects traversal, double encoding, backslashes and stray encodings", () => {
    for (const path of [
      "widgets",
      "//widgets",
      "/widgets//other",
      "/..",
      "/widgets/..",
      "/widgets/./other",
      "/%2e%2e",
      "/widgets/%2E%2E/other",
      "/@example-scope%252fwidgets",
      "/%2540example-scope%2fwidgets",
      "/@example-scope%5cwidgets",
      "/@example-scope\\widgets",
      "/wid%67ets",
      "/widgets/%40example-scope",
      "/%40%40example-scope%2fwidgets",
      "/wid gets",
      "/widgets%00",
      "/widgets%",
      "/widgets;a=b",
    ]) {
      expect(target(path)).toBeNull();
    }
  });

  it("treats a listed scope's /download tarball path as private", () => {
    expect(target("/download/@example-scope/widgets/1.0.0/abc123")).toEqual({
      path: "/download/@example-scope/widgets/1.0.0/abc123",
      isPrivate: true,
    });
    for (const path of [
      "/download/@unlisted/widgets/1.0.0/abc123",
      "/download/-/download-1.0.0.tgz",
      "/other/@example-scope/widgets",
    ]) {
      expect(target(path)).toEqual({ path, isPrivate: false });
    }
  });

  it("drops the prefix from a public tarball, but not from other paths", () => {
    const upstream = "https://registry.example.com/api/";
    for (const [input, path] of [
      ["/api/widgets/-/widgets-1.0.0.tgz", "/widgets/-/widgets-1.0.0.tgz"],
      ["/api/@unlisted/w/-/w-1.0.0.tgz", "/@unlisted/w/-/w-1.0.0.tgz"],
      // The public package named like the prefix keeps its name.
      ["/api/-/api-1.0.0.tgz", "/api/-/api-1.0.0.tgz"],
      ["/api/latest", "/api/latest"],
    ] as const) {
      expect(target(input, upstream)).toEqual({ path, isPrivate: false });
    }
  });

  it("drops the private registry's own path prefix for a listed scope", () => {
    const upstream = "https://registry.example.com/api/npm/repo/";
    expect(
      target("/api/npm/repo/@example-scope/w/-/w-1.0.0.tgz", upstream),
    ).toEqual({ path: "/@example-scope/w/-/w-1.0.0.tgz", isPrivate: true });
    expect(target("/api/npm/repo/@unlisted/w", upstream)).toEqual({
      path: "/api/npm/repo/@unlisted/w",
      isPrivate: false,
    });
    expect(target("/api/npm/repo/@example-scope/../w", upstream)).toBeNull();
  });
});

describe("credential broker: npm route", () => {
  it("sends the token to the private registry only, for listed scopes only", async () => {
    const h = harness();
    await h.call("/npm/@example-scope%2fwidgets", {
      headers: { authorization: "Bearer client", cookie: "a=b" },
    });
    await h.call("/npm/widgets", {
      headers: {
        authorization: "Bearer client",
        cookie: "a=b",
        "x-auth-token": "client",
        accept: "application/json",
      },
    });
    expect(h.seen[0]?.url).toBe(
      "https://registry.example.com/@example-scope%2fwidgets",
    );
    expect(h.seen[0]?.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(h.seen[0]?.headers.get("cookie")).toBeNull();
    expect(h.seen[1]?.url).toBe("https://public.example.org/widgets");
    expect(h.seen[1]?.headers.get("authorization")).toBeNull();
    expect(h.seen[1]?.headers.get("cookie")).toBeNull();
    expect(h.seen[1]?.headers.get("x-auth-token")).toBeNull();
    expect(h.seen[1]?.headers.get("accept")).toBe("application/json");
  });

  it("refuses writes whatever the policy says", async () => {
    const h = harness([
      { ...ROUTE, policy: { methods: ["*"], paths: ["/**"] } },
    ]);
    for (const method of ["PUT", "POST", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await h.call("/npm/@example-scope%2fwidgets", { method });
      expect(res.status).toBe(403);
    }
    expect((await h.call("/npm/widgets", { method: "HEAD" })).status).toBe(200);
    expect(h.seen.map((s) => s.method)).toEqual(["HEAD"]);
  });

  it("applies the policy paths to the decoded package path", async () => {
    const h = harness([
      {
        ...ROUTE,
        policy: { methods: ["GET"], paths: ["/@example-scope/**"] },
      },
    ]);
    expect((await h.call("/npm/@example-scope%2fwidgets")).status).toBe(200);
    expect((await h.call("/npm/widgets")).status).toBe(403);
  });

  it("serves public packages with no credential available; scoped ones are 503", async () => {
    const h = harness([{ ...ROUTE, credential: null }]);
    expect((await h.call("/npm/widgets")).status).toBe(200);
    expect((await h.call("/npm/@example-scope%2fwidgets")).status).toBe(503);
    expect(h.seen).toHaveLength(1);
  });

  it("refuses an npm route with no npm settings", async () => {
    const { npm: _npm, ...bare } = ROUTE;
    const h = harness([bare]);
    expect((await h.call("/npm/widgets")).status).toBe(403);
    expect(h.seen).toHaveLength(0);
  });

  it("keeps rejecting an encoded slash on other route kinds", async () => {
    const h = harness([{ ...ROUTE, kind: "http", npm: undefined }]);
    expect((await h.call("/npm/@example-scope%2fwidgets")).status).toBe(403);
    expect(h.seen).toHaveLength(0);
  });
});

describe("toBrokerRoutes: npm and unknown kinds", () => {
  const resolved: ResolvedCredentialRoute = {
    id: "r1",
    name: "npm",
    kind: "npm",
    upstream: PRIVATE,
    policy: ROUTE.policy,
    credential: { source: "literal", value: SECRET },
    scopes: SCOPES,
    publicUpstream: PUBLIC,
  };

  it("maps an npm route", () => {
    expect(toBrokerRoutes([resolved])).toEqual([ROUTE]);
  });

  it("does not serve an npm route with no scopes, and defaults the public registry", () => {
    const { scopes: _s, publicUpstream: _p, ...rest } = resolved;
    expect(toBrokerRoutes([rest])).toEqual([]);
    expect(
      toBrokerRoutes([{ ...resolved, publicUpstream: undefined }])[0]?.npm
        ?.publicUpstream,
    ).toBe("https://registry.npmjs.org");
  });

  it("serves an npm route only with a literal credential", () => {
    for (const source of ["platform:groq", "github-app"]) {
      expect(
        toBrokerRoutes([
          { ...resolved, credential: { source, value: SECRET } },
        ]),
      ).toEqual([]);
    }
  });

  // A runtime released before a kind existed filters by kind the same way.
  it("does not serve a kind it does not know", () => {
    const future = { ...resolved, kind: "future-kind" as "npm" };
    expect(toBrokerRoutes([future])).toEqual([]);
  });

  // Even a consumer that ignored `kind` and the npm fields would send the token
  // nowhere but the private registry: the public address is never `upstream`.
  it("carries the credential only with the private registry as upstream", async () => {
    const h = harness([
      {
        name: resolved.name,
        upstream: resolved.upstream,
        policy: resolved.policy,
        credential: resolved.credential.value,
      },
    ]);
    await h.call("/npm/widgets");
    await h.call("/npm/@example-scope/widgets");
    expect(h.seen.map((s) => new URL(s.url).host)).toEqual([
      "registry.example.com",
      "registry.example.com",
    ]);
  });
});
