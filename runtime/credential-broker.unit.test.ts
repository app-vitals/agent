import { describe, expect, it } from "bun:test";
import {
  type BrokerRoute,
  CREDENTIAL_BROKER_DEFAULT_PORT,
  type CreateCredentialBrokerHandlerOptions,
  createCredentialBrokerHandler,
  serveCredentialBroker,
} from "./credential-broker.ts";
import { CREDENTIAL_REDACTED } from "./credential-broker-redact.ts";

const SECRET = "unit-fake-route-secret-4f2a";
const HOST = "127.0.0.1:4300";

const ROUTE: BrokerRoute = {
  name: "tasks",
  upstream: "https://upstream.test/api/",
  policy: { methods: ["GET", "POST"], paths: ["/tasks", "/tasks/*"] },
  credential: SECRET,
};

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function harness(
  opts: {
    routes?: BrokerRoute[];
    upstream?: (req: Request) => Response | Promise<Response>;
    appTokens?: CreateCredentialBrokerHandlerOptions["appTokens"];
  } = {},
) {
  const seen: Seen[] = [];
  const audit: Record<string, unknown>[] = [];
  const handler = createCredentialBrokerHandler({
    routes: () => opts.routes ?? [ROUTE],
    allowedHosts: () => [HOST],
    write: (line) => audit.push(JSON.parse(line)),
    now: () => 1_000,
    appTokens: opts.appTokens,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: await req.text(),
      });
      return opts.upstream
        ? opts.upstream(req)
        : Response.json({ ok: true }, { status: 200 });
    }) as typeof fetch,
  });
  const call = (path: string, init: RequestInit = {}) =>
    handler(
      new Request(`http://${HOST}${path}`, {
        ...init,
        headers: { host: HOST, ...(init.headers as Record<string, string>) },
      }),
    );
  return { seen, audit, call };
}

describe("credential broker: forwarding and header overwrite", () => {
  it("forwards to the upstream with the injected Authorization", async () => {
    const h = harness();
    const res = await h.call("/tasks/tasks?ready=true");
    expect(res.status).toBe(200);
    expect(h.seen).toHaveLength(1);
    expect(h.seen[0]?.url).toBe("https://upstream.test/api/tasks?ready=true");
    expect(h.seen[0]?.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
  });

  it("replaces a client-supplied Authorization and drops proxy auth", async () => {
    const h = harness();
    await h.call("/tasks/tasks", {
      headers: {
        Authorization: "Bearer client-supplied-placeholder",
        "Proxy-Authorization": "Basic Zm9vOmJhcg==",
      },
    });
    const headers = h.seen[0]?.headers as Headers;
    expect(headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(headers.get("proxy-authorization")).toBeNull();
    expect(headers.get("host")).not.toBe(HOST);
  });

  it("drops method-override headers so the method allowlist cannot be bypassed", async () => {
    const h = harness();
    await h.call("/tasks/tasks", {
      method: "GET",
      headers: {
        "X-HTTP-Method-Override": "DELETE",
        "X-HTTP-Method": "DELETE",
        "X-Method-Override": "DELETE",
      },
    });
    const headers = h.seen[0]?.headers as Headers;
    expect(headers.get("x-http-method-override")).toBeNull();
    expect(headers.get("x-http-method")).toBeNull();
    expect(headers.get("x-method-override")).toBeNull();
  });

  it("forwards method and body", async () => {
    const h = harness();
    await h.call("/tasks/tasks/t-1", {
      method: "POST",
      body: JSON.stringify({ a: 1 }),
      headers: { "content-type": "application/json" },
    });
    expect(h.seen[0]?.method).toBe("POST");
    expect(h.seen[0]?.body).toBe('{"a":1}');
    expect(h.seen[0]?.url).toBe("https://upstream.test/api/tasks/t-1");
  });

  it("maps the bare route to the upstream root path", async () => {
    const h = harness({
      routes: [{ ...ROUTE, policy: { methods: ["GET"], paths: ["/"] } }],
    });
    expect((await h.call("/tasks")).status).toBe(200);
    expect(h.seen[0]?.url).toBe("https://upstream.test/api/");
  });
});

describe("credential broker: policy", () => {
  it("returns 403 for a disallowed method, without calling upstream, and audits it", async () => {
    const h = harness();
    const res = await h.call("/tasks/tasks/t-1", { method: "DELETE" });
    expect(res.status).toBe(403);
    expect(h.seen).toHaveLength(0);
    expect(h.audit).toEqual([
      expect.objectContaining({
        event: "credential-broker.request",
        route: "tasks",
        method: "DELETE",
        path: "/tasks/t-1",
        decision: "denied",
        status: 403,
      }),
    ]);
  });

  it("returns 403 for a disallowed path and audits it", async () => {
    const h = harness();
    const res = await h.call("/tasks/admin/keys");
    expect(res.status).toBe(403);
    expect(h.seen).toHaveLength(0);
    expect(h.audit[0]).toMatchObject({ decision: "denied", status: 403 });
  });

  it("refuses an unsafe path (encoded traversal) with 403", async () => {
    const h = harness({
      routes: [
        { ...ROUTE, policy: { methods: ["GET"], paths: ["/tasks/**"] } },
      ],
    });
    const res = await h.call("/tasks/tasks/x%2F..%2F..%2Fadmin");
    expect(res.status).toBe(403);
    expect(h.seen).toHaveLength(0);
  });

  it("returns 404 for an unknown route and audits it", async () => {
    const h = harness();
    const res = await h.call("/nope/tasks");
    expect(res.status).toBe(404);
    expect(h.audit[0]).toMatchObject({
      route: "nope",
      decision: "unknown-route",
      status: 404,
    });
  });

  it("does not serve a gh route over HTTP (it is served on the gh socket)", async () => {
    const h = harness({
      routes: [
        {
          ...ROUTE,
          name: "gh",
          kind: "gh",
          policy: { methods: ["*"], paths: ["/**"] },
        },
      ],
    });
    const res = await h.call("/gh/exec", { method: "POST", body: "{}" });
    expect(res.status).toBe(404);
    expect(h.seen).toHaveLength(0);
    expect(h.audit[0]).toMatchObject({ decision: "unknown-route" });
  });

  it("returns 503 when the route has no credential value", async () => {
    const h = harness({ routes: [{ ...ROUTE, credential: null }] });
    const res = await h.call("/tasks/tasks");
    expect(res.status).toBe(503);
    expect(h.seen).toHaveLength(0);
    expect(h.audit[0]).toMatchObject({ decision: "unavailable" });
  });

  it("refuses a request whose Host header is not the loopback listener", async () => {
    const h = harness();
    const res = await h.call("/tasks/tasks", {
      headers: { host: "evil.example:4300" },
    });
    expect(res.status).toBe(403);
    expect(h.seen).toHaveLength(0);
  });
});

describe("credential broker: redaction and audit", () => {
  it("redacts the credential from the upstream response body and headers", async () => {
    const h = harness({
      upstream: () =>
        new Response(`echo: Bearer ${SECRET}`, {
          status: 401,
          headers: { "x-echo": SECRET, "content-length": "999" },
        }),
    });
    const res = await h.call("/tasks/tasks");
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).toBe(`echo: Bearer ${CREDENTIAL_REDACTED}`);
    expect(res.headers.get("x-echo")).toBe(CREDENTIAL_REDACTED);
    expect(res.headers.get("content-length")).not.toBe("999");
  });

  it("returns a generic 502 when the upstream call fails, never its error text", async () => {
    const h = harness({
      upstream: () => {
        throw new Error(`connect failed with ${SECRET}`);
      },
    });
    const res = await h.call("/tasks/tasks");
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(body).not.toContain(SECRET);
    expect(h.audit[0]).toMatchObject({ decision: "error", status: 502 });
  });

  it("writes one audit line per call, without the secret or the query", async () => {
    const h = harness();
    await h.call(`/tasks/tasks?token=${SECRET}`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toEqual({
      ts: new Date(1_000).toISOString(),
      event: "credential-broker.request",
      route: "tasks",
      method: "GET",
      path: "/tasks",
      decision: "allowed",
      status: 200,
      durationMs: 0,
    });
    expect(JSON.stringify(h.audit)).not.toContain(SECRET);
  });

  it("redacts a credential that appears in the audited path", async () => {
    const h = harness();
    await h.call(`/tasks/${SECRET}`);
    expect(JSON.stringify(h.audit)).not.toContain(SECRET);
  });
});

describe("serveCredentialBroker", () => {
  it("binds loopback only", () => {
    expect(() =>
      serveCredentialBroker({ routes: () => [], host: "0.0.0.0", port: 0 }),
    ).toThrow(/loopback/);
  });

  it("has a default port distinct from the health port", () => {
    expect(CREDENTIAL_BROKER_DEFAULT_PORT).not.toBe(3459);
  });

  it("serves on an ephemeral loopback port", async () => {
    const srv = serveCredentialBroker({
      routes: () => [],
      port: 0,
      write: () => {},
    });
    try {
      expect(srv.port).toBeGreaterThan(0);
      const res = await fetch(`http://127.0.0.1:${srv.port}/missing/x`);
      expect(res.status).toBe(404);
    } finally {
      await srv.stop();
    }
  });
});

describe("git routes", () => {
  const GIT_ROUTE: BrokerRoute = {
    name: "git",
    kind: "git",
    upstream: "https://github.example.test",
    policy: { methods: ["*"], paths: ["/acme/app"] },
    credential: SECRET,
  };
  const basic = `Basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`;

  it("forwards info/refs with Basic auth, overwriting a client Authorization", async () => {
    const h = harness({ routes: [GIT_ROUTE] });
    const res = await h.call(
      "/git/acme/app.git/info/refs?service=git-upload-pack",
      {
        headers: {
          authorization: "Bearer client-thing",
          "git-protocol": "version=2",
        },
      },
    );
    expect(res.status).toBe(200);
    expect(h.seen[0]?.url).toBe(
      "https://github.example.test/acme/app.git/info/refs?service=git-upload-pack",
    );
    expect(h.seen[0]?.headers.get("authorization")).toBe(basic);
    expect(h.seen[0]?.headers.get("git-protocol")).toBe("version=2");
  });

  it("keeps content-encoding on the request and does not touch binary response bytes", async () => {
    const bytes = new Uint8Array([0, 255, 1, 254, 128, 10, 13]);
    const h = harness({
      routes: [GIT_ROUTE],
      upstream: () => new Response(bytes, { headers: { "x-echo": SECRET } }),
    });
    const res = await h.call("/git/acme/app/git-upload-pack", {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: Bun.gzipSync(new TextEncoder().encode("0000")),
    });
    expect(h.seen[0]?.headers.get("content-encoding")).toBe("gzip");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    // Headers are still redacted.
    expect(res.headers.get("x-echo")).toBe(CREDENTIAL_REDACTED);
  });

  it("refuses a repo outside scope and other endpoints, and audits them", async () => {
    const h = harness({ routes: [GIT_ROUTE] });
    const out = await h.call(
      "/git/acme/other.git/info/refs?service=git-upload-pack",
    );
    const dumb = await h.call("/git/acme/app.git/HEAD");
    expect(out.status).toBe(403);
    expect(dumb.status).toBe(403);
    expect(h.seen).toHaveLength(0);
    expect(h.audit.map((a) => [a.route, a.decision, a.status])).toEqual([
      ["git", "denied", 403],
      ["git", "denied", 403],
    ]);
  });

  it("is unavailable (503) without a credential", async () => {
    const h = harness({ routes: [{ ...GIT_ROUTE, credential: null }] });
    const res = await h.call(
      "/git/acme/app.git/info/refs?service=git-upload-pack",
    );
    expect(res.status).toBe(503);
  });
});

describe("git routes with publicFetch", () => {
  const PUBLIC_ROUTE: BrokerRoute = {
    name: "git",
    kind: "git",
    upstream: "https://github.example.test",
    policy: { methods: ["*"], paths: ["/acme/app"], publicFetch: true },
    credential: SECRET,
  };
  const basic = `Basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`;
  const up = "service=git-upload-pack";

  it("forwards an unlisted fetch with no Authorization, dropping the client's", async () => {
    const h = harness({ routes: [PUBLIC_ROUTE] });
    const res = await h.call(`/git/other/pub.git/info/refs?${up}`, {
      headers: { authorization: "Bearer client-thing" },
    });
    expect(res.status).toBe(200);
    expect(h.seen[0]?.headers.has("authorization")).toBe(false);
    const post = await h.call("/git/other/pub/git-upload-pack", {
      method: "POST",
      body: "0000",
      headers: { authorization: "Basic abc" },
    });
    expect(post.status).toBe(200);
    expect(h.seen[1]?.headers.has("authorization")).toBe(false);
    expect(
      h.audit.every((a) => a.decision === "allowed" && a.anonymous === true),
    ).toBe(true);
  });

  it("works without a credential on the route (no token lookup)", async () => {
    const h = harness({ routes: [{ ...PUBLIC_ROUTE, credential: null }] });
    const res = await h.call(`/git/other/pub.git/info/refs?${up}`);
    expect(res.status).toBe(200);
  });

  it("never mints a github-app token for an unlisted fetch", async () => {
    const APP_TOKEN = "unit-fake-app-token-9c1d";
    const owners: (string | null)[] = [];
    const appTokens = {
      tokenFor: (owner: string | null) => {
        owners.push(owner);
        return APP_TOKEN;
      },
      secrets: () => [APP_TOKEN],
      isEmpty: false,
    };
    const h = harness({
      routes: [
        { ...PUBLIC_ROUTE, credentialSource: "github-app", credential: null },
      ],
      appTokens,
    });
    const res = await h.call(`/git/other/pub.git/info/refs?${up}`);
    expect(res.status).toBe(200);
    expect(h.seen[0]?.headers.has("authorization")).toBe(false);
    expect(owners).toEqual([]);
    // The fake is wired: a listed repo does consult it and sends its token.
    await h.call(`/git/acme/app.git/info/refs?${up}`);
    expect(owners).toEqual(["acme"]);
    expect(h.seen[1]?.headers.get("authorization")).toBe(
      `Basic ${Buffer.from(`x-access-token:${APP_TOKEN}`).toString("base64")}`,
    );
  });

  it("refuses a push to an unlisted repo", async () => {
    const h = harness({ routes: [PUBLIC_ROUTE] });
    const adv = await h.call(
      "/git/other/pub.git/info/refs?service=git-receive-pack",
    );
    const post = await h.call("/git/other/pub/git-receive-pack", {
      method: "POST",
      body: "0000",
    });
    expect([adv.status, post.status]).toEqual([403, 403]);
    expect(h.seen).toHaveLength(0);
    expect(h.audit.every((a) => a.decision === "denied")).toBe(true);
    expect(h.audit.some((a) => "anonymous" in a)).toBe(false);
  });

  it("still sends the credential for a listed repo and does not mark it anonymous", async () => {
    const h = harness({ routes: [PUBLIC_ROUTE] });
    await h.call(`/git/acme/app.git/info/refs?${up}`);
    expect(h.seen[0]?.headers.get("authorization")).toBe(basic);
    expect(h.audit[0]).not.toHaveProperty("anonymous");
  });

  it("is unchanged when the flag is absent or false", async () => {
    for (const policy of [
      { methods: ["*"], paths: ["/acme/app"] },
      { methods: ["*"], paths: ["/acme/app"], publicFetch: false },
    ]) {
      const h = harness({ routes: [{ ...PUBLIC_ROUTE, policy }] });
      const res = await h.call(`/git/other/pub.git/info/refs?${up}`);
      expect(res.status).toBe(403);
      expect(h.seen).toHaveLength(0);
    }
  });
});

describe("a route without a credential", () => {
  it("answers 503 with a clear error naming the route, never calling upstream", async () => {
    const h = harness({ routes: [{ ...ROUTE, credential: null }] });
    const res = await h.call("/tasks/tasks", { method: "GET" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'credential not available for route "tasks"',
    });
    expect(h.seen).toEqual([]);
    expect(h.audit[0]).toMatchObject({ decision: "unavailable", status: 503 });
  });

  it("has no status endpoint listing credentialed routes", async () => {
    const h = harness();
    const res = await h.call("/_status");
    expect(res.status).toBe(404);
  });
});
