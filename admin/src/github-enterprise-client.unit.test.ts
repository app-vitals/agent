/**
 * admin/src/github-enterprise-client.unit.test.ts
 * Unit tests for GitHub enterprise error mapping and client-side validation.
 */

import { describe, expect, it } from "bun:test";
import {
  GithubEnterpriseClient,
  GithubEnterpriseError,
  type GithubEnterpriseErrorKind,
  batchRepositoryNames,
  mapGithubEnterpriseError,
} from "./github-enterprise-client.ts";

const h = (init?: Record<string, string>) => new Headers(init);

describe("mapGithubEnterpriseError", () => {
  const cases: Array<
    [number, Record<string, string>, unknown, GithubEnterpriseErrorKind]
  > = [
    [401, {}, { message: "Bad credentials" }, "unauthorized"],
    [
      403,
      {},
      { message: "Resource not accessible by integration" },
      "permission",
    ],
    [404, {}, { message: "Not Found" }, "not_found"],
    [422, {}, { message: "Validation Failed" }, "validation"],
    [429, {}, { message: "API rate limit exceeded" }, "rate_limit"],
    [403, { "retry-after": "60" }, { message: "x" }, "rate_limit"],
    [403, { "x-ratelimit-remaining": "0" }, { message: "x" }, "rate_limit"],
    [
      403,
      {},
      { message: "You have exceeded a secondary rate limit." },
      "rate_limit",
    ],
    [500, {}, { message: "Server Error" }, "server"],
    [503, {}, undefined, "server"],
    [418, {}, undefined, "unexpected"],
  ];
  for (const [status, headers, body, kind] of cases) {
    it(`maps ${status} ${JSON.stringify(headers)} to ${kind}`, () => {
      const e = mapGithubEnterpriseError(status, h(headers), body, "ctx");
      expect(e).toBeInstanceOf(GithubEnterpriseError);
      expect(e.kind).toBe(kind);
      expect(e.status).toBe(status);
    });
  }

  it("exposes retry-after seconds", () => {
    const e = mapGithubEnterpriseError(
      429,
      h({ "retry-after": "30" }),
      {},
      "ctx",
    );
    expect(e.retryAfterSeconds).toBe(30);
  });

  it("redacts secrets echoed in the message", () => {
    const e = mapGithubEnterpriseError(
      403,
      h(),
      { message: "token ghs_secret123 denied" },
      "ctx",
      ["ghs_secret123"],
    );
    expect(e.message).not.toContain("ghs_secret123");
  });
});

describe("GithubEnterpriseClient validation", () => {
  const neverFetch = (async () => {
    throw new Error("fetch must not be called");
  }) as unknown as typeof fetch;
  const client = new GithubEnterpriseClient({
    appId: "1",
    enterprise: "acme",
    privateKey: "unused",
    fetchFn: neverFetch,
  });

  it("rejects selected without repositories before any network call", async () => {
    const err = await client
      .installOnOrg("o", { clientId: "Iv1.x", repositorySelection: "selected" })
      .catch((e) => e);
    expect(err.kind).toBe("validation");
  });

  it("rejects a missing clientId", async () => {
    const err = await client
      .installOnOrg("o", { clientId: "", repositorySelection: "all" })
      .catch((e) => e);
    expect(err.kind).toBe("validation");
  });
});

describe("batchRepositoryNames", () => {
  const n = (c: number) => Array.from({ length: c }, (_, i) => `r${i}`);
  const sizes = (c: number) => batchRepositoryNames(n(c)).map((b) => b.length);

  it("returns no batches for an empty list", () => {
    expect(sizes(0)).toEqual([]);
  });
  it("keeps up to 50 names in one batch", () => {
    expect(sizes(1)).toEqual([1]);
    expect(sizes(50)).toEqual([50]);
  });
  it("splits above 50 and preserves order", () => {
    expect(sizes(51)).toEqual([50, 1]);
    expect(sizes(100)).toEqual([50, 50]);
    expect(sizes(120)).toEqual([50, 50, 20]);
    expect(batchRepositoryNames(n(51)).flat()).toEqual(n(51));
  });
  it("drops duplicates and blank names", () => {
    expect(batchRepositoryNames(["a", "b", "a", ""])).toEqual([["a", "b"]]);
  });
});

describe("repository client validation", () => {
  const neverFetch = (async () => {
    throw new Error("fetch must not be called");
  }) as unknown as typeof fetch;
  const client = new GithubEnterpriseClient({
    appId: "1",
    enterprise: "acme",
    privateKey: "unused",
    fetchFn: neverFetch,
  });

  it("rejects a non-integer installation id before any network call", async () => {
    const err = await client
      .listInstallationRepositories("o", Number.NaN)
      .catch((e) => e);
    expect(err.kind).toBe("validation");
  });

  it("rejects selected without repositories before any network call", async () => {
    const err = await client
      .setRepositorySelection("o", 1, { repositorySelection: "selected" })
      .catch((e) => e);
    expect(err.kind).toBe("validation");
  });

  it("rejects selected with more than 50 repositories", async () => {
    const repositories = Array.from({ length: 51 }, (_, i) => `r${i}`);
    const err = await client
      .setRepositorySelection("o", 1, {
        repositorySelection: "selected",
        repositories,
      })
      .catch((e) => e);
    expect(err.kind).toBe("validation");
  });
});

describe("GithubEnterpriseClient.uninstallFromOrg", () => {
  const { privateKey } = require("node:crypto").generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const make = (deleteStatus: number) => {
    const calls: { method: string; path: string; auth: string }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(input.toString());
      const method = init?.method ?? "GET";
      calls.push({
        method,
        path: u.pathname,
        auth: ((init?.headers ?? {}) as Record<string, string>)
          .Authorization as string,
      });
      if (u.pathname === "/enterprises/acme/installation")
        return Response.json({ id: 4242 });
      if (u.pathname === "/app/installations/4242/access_tokens")
        return Response.json(
          { token: "ghs_t", expires_at: "2099-01-01T00:00:00Z" },
          { status: 201 },
        );
      if (method === "DELETE") {
        return deleteStatus === 204
          ? new Response(null, { status: 204 })
          : Response.json({ message: "nope" }, { status: deleteStatus });
      }
      throw new Error(`unexpected ${method} ${u.pathname}`);
    }) as typeof fetch;
    const client = new GithubEnterpriseClient({
      appId: "1",
      enterprise: "acme",
      privateKey,
      fetchFn,
    });
    return { client, calls };
  };

  it("DELETEs the org installation with the installation token (204)", async () => {
    const { client, calls } = make(204);
    await client.uninstallFromOrg("org-1", 601);
    const del = calls.find((c) => c.method === "DELETE");
    expect(del?.path).toBe(
      "/enterprises/acme/apps/organizations/org-1/installations/601",
    );
    expect(del?.auth).toBe("Bearer ghs_t");
  });

  it("maps a refusal to a typed error", async () => {
    const { client } = make(403);
    const err = await client.uninstallFromOrg("org-1", 601).catch((e) => e);
    expect(err).toBeInstanceOf(GithubEnterpriseError);
    expect(err.kind).toBe("permission");
  });

  it("rejects a bad installation id before any network call", async () => {
    const { client, calls } = make(204);
    const err = await client.uninstallFromOrg("org-1", 0).catch((e) => e);
    expect(err.kind).toBe("validation");
    expect(calls).toHaveLength(0);
  });
});

describe("GithubEnterpriseClient malformed responses", () => {
  const { privateKey } = require("node:crypto").generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const make = (bodies: { installation?: unknown; token?: unknown }) => {
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(input.toString());
      if (u.pathname === "/enterprises/acme/installation")
        return Response.json(bodies.installation ?? { id: 4242 });
      if (u.pathname === "/app/installations/4242/access_tokens")
        return Response.json(
          bodies.token ?? {
            token: "ghs_t",
            expires_at: "2099-01-01T00:00:00Z",
          },
          { status: 201 },
        );
      if (init?.method === "POST") return Response.json({}, { status: 201 });
      throw new Error(`unexpected ${init?.method} ${u.pathname}`);
    }) as typeof fetch;
    return new GithubEnterpriseClient({
      appId: "1",
      enterprise: "acme",
      privateKey,
      fetchFn,
    });
  };

  it("rejects an installation lookup without an id", async () => {
    const err = await make({ installation: {} })
      .getInstallationToken()
      .catch((e) => e);
    expect(err.kind).toBe("unexpected");
    expect(err.message).toContain("response missing id");
  });

  it("rejects an access token response without token or expires_at", async () => {
    const err = await make({ token: { token: "ghs_t" } })
      .getInstallationToken()
      .catch((e) => e);
    expect(err.kind).toBe("unexpected");
    expect(err.message).toContain("missing token or expires_at");
  });

  it("rejects an install-on-org response without an id", async () => {
    const err = await make({})
      .installOnOrg("org-1", { clientId: "c", repositorySelection: "all" })
      .catch((e) => e);
    expect(err.kind).toBe("unexpected");
    expect(err.message).toContain("install App on org: response missing id");
  });
});
