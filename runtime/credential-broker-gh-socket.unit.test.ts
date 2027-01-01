import { describe, expect, it } from "bun:test";
import { AppTokenStore } from "./credential-broker-app-tokens.ts";
import {
  appTokenGhCredentialSource,
  createGhSocketHandler,
  GH_SOCKET_API_HOSTS,
  GH_SOCKET_MAX_GRAPHQL_BODY,
  type GhSocketCredentialRequest,
  type GhSocketCredentialSource,
  isGhApiHost,
  parseGhSocketHost,
} from "./credential-broker-gh-socket.ts";
import { CREDENTIAL_REDACTED } from "./credential-broker-redact.ts";
import { createBrokerAuditReporter } from "./credential-broker-sentry.ts";
import { GH_NO_TOKEN_MARKER } from "./gh-helpers.ts";

const TOKEN = "unit-fake-gh-socket-token-91ab";

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  redirect: RequestRedirect | undefined;
}

function staticSource(token: string | null): GhSocketCredentialSource & {
  asked: GhSocketCredentialRequest[];
} {
  const asked: GhSocketCredentialRequest[] = [];
  return {
    asked,
    tokenFor(request) {
      asked.push(request);
      return token;
    },
    secrets: () => (token ? [token] : []),
  };
}

function harness(
  opts: {
    source?: GhSocketCredentialSource;
    upstream?: (req: Request) => Response | Promise<Response>;
    fetchThrows?: string;
  } = {},
) {
  const seen: Seen[] = [];
  const audit: Record<string, unknown>[] = [];
  const handler = createGhSocketHandler({
    credentials: opts.source ?? staticSource(TOKEN),
    resolveUpstream: (host) => `https://${host}.upstream.test`,
    write: (line) => audit.push(JSON.parse(line)),
    now: () => 5_000,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (opts.fetchThrows) throw new Error(opts.fetchThrows);
      const req = new Request(input, init);
      seen.push({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: await req.text(),
        redirect: init?.redirect,
      });
      return opts.upstream
        ? opts.upstream(req)
        : Response.json({ ok: true }, { status: 200 });
    }) as typeof fetch,
  });
  const call = (host: string | null, path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (host !== null) headers.set("host", host);
    else headers.delete("host");
    return handler(
      new Request(`http://${host ?? "localhost"}${path}`, {
        ...init,
        headers,
      }),
    );
  };
  return { seen, audit, call };
}

/** The one audit line, and the event built from it, carry only `code`. */
function expectReportedCode(audit: Record<string, unknown>[], code: string) {
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ errorCode: code });
  const events: unknown[] = [];
  createBrokerAuditReporter({
    client: { captureMessage: (...a) => void events.push(a) },
  })(JSON.stringify(audit[0]));
  expect(events).toMatchObject([
    [expect.any(String), { tags: { error_code: code } }],
  ]);
  const out = JSON.stringify([audit, events]);
  expect(out).not.toContain(TOKEN);
  expect(out).not.toContain("failed");
}

describe("host selection", () => {
  it("lists exactly the GitHub API hosts", () => {
    expect([...GH_SOCKET_API_HOSTS].sort()).toEqual([
      "api.github.com",
      "uploads.github.com",
    ]);
  });

  it("matches the API hosts only, case-insensitively", () => {
    expect(isGhApiHost("api.github.com")).toBe(true);
    expect(isGhApiHost("API.GitHub.com")).toBe(true);
    expect(isGhApiHost("uploads.github.com")).toBe(true);
    expect(isGhApiHost("api.github.com.")).toBe(true);
    for (const h of [
      "github.com",
      "evil-api.github.com",
      "api.github.com.evil.test",
      "pipelines.actions.githubusercontent.com",
      "api.github.com:8443",
      "",
    ]) {
      expect(isGhApiHost(h)).toBe(false);
    }
  });

  it("parses a hostname, normalised", () => {
    expect(parseGhSocketHost("API.GitHub.com")).toBe("api.github.com");
    expect(parseGhSocketHost("api.github.com.")).toBe("api.github.com");
    expect(parseGhSocketHost("logs.example.test")).toBe("logs.example.test");
    expect(parseGhSocketHost("logs.example.test:8443")).toBe(
      "logs.example.test:8443",
    );
  });

  it("refuses hosts that are not a public-looking hostname", () => {
    for (const h of [
      null,
      "",
      "localhost",
      "localhost:3462",
      "127.0.0.1",
      "10.0.0.1:80",
      "[::1]",
      "nodot",
      "a/b.test",
      "user@api.github.com",
      "a..b.test",
      "-a.test",
      "a.test:99999",
      "a.test:",
    ]) {
      expect(parseGhSocketHost(h)).toBeNull();
    }
  });
});

describe("gh socket handler: credential", () => {
  it("adds the credential for api.github.com, replacing the client's", async () => {
    const source = staticSource(TOKEN);
    const h = harness({ source });
    const res = await h.call("api.github.com", "/repos/acme/app/pulls?x=1", {
      headers: {
        authorization: "token placeholder",
        "proxy-authorization": "Basic Zm9vOmJhcg==",
        accept: "application/vnd.github+json",
      },
    });
    expect(res.status).toBe(200);
    expect(h.seen).toHaveLength(1);
    const s = h.seen[0] as Seen;
    expect(s.url).toBe(
      "https://api.github.com.upstream.test/repos/acme/app/pulls?x=1",
    );
    expect(s.headers.get("authorization")).toBe(`token ${TOKEN}`);
    expect(s.headers.get("proxy-authorization")).toBeNull();
    expect(s.headers.get("accept")).toBe("application/vnd.github+json");
    expect(source.asked).toEqual([
      {
        host: "api.github.com",
        method: "GET",
        path: "/repos/acme/app/pulls",
        search: "?x=1",
      },
    ]);
  });

  it("adds the credential for uploads.github.com", async () => {
    const h = harness();
    await h.call("uploads.github.com", "/repos/acme/app/releases/1/assets", {
      method: "POST",
      body: "bytes",
    });
    expect(h.seen[0]?.headers.get("authorization")).toBe(`token ${TOKEN}`);
  });

  it("forwards another host without any credential and never asks the source", async () => {
    const source = staticSource(TOKEN);
    const h = harness({ source });
    const res = await h.call(
      "pipelines.actions.githubusercontent.com",
      "/logs/1.zip?sig=abc",
      { headers: { authorization: "token placeholder" } },
    );
    expect(res.status).toBe(200);
    const s = h.seen[0] as Seen;
    expect(s.url).toBe(
      "https://pipelines.actions.githubusercontent.com.upstream.test/logs/1.zip?sig=abc",
    );
    expect(s.headers.get("authorization")).toBeNull();
    expect(source.asked).toEqual([]);
    expect(h.audit[0]).toMatchObject({
      host: "pipelines.actions.githubusercontent.com",
      credentialed: false,
      decision: "forwarded",
    });
  });

  it("refuses an API request when the source has no token", async () => {
    const h = harness({ source: staticSource(null) });
    const res = await h.call("api.github.com", "/graphql", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(503);
    const { message } = (await res.json()) as { message: string };
    expect(message).toBe(
      "credential broker: no GitHub App token is held (GitHub App auth is not active, or every installation is broken); check the Access card in the admin UI",
    );
    expect(message).toContain(GH_NO_TOKEN_MARKER);
    expect(h.seen).toEqual([]);
    expect(h.audit[0]).toMatchObject({ decision: "unavailable", status: 503 });
  });

  it("refuses with a generic message when tokens are held but none fits", async () => {
    const h = harness({
      source: { tokenFor: () => null, secrets: () => [TOKEN] },
    });
    const res = await h.call("api.github.com", "/graphql", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(503);
    const { message } = (await res.json()) as { message: string };
    expect(message).toContain("no credential available for this request");
    expect(message).not.toContain("no GitHub App token is held");
    expect(message).not.toContain(GH_NO_TOKEN_MARKER);
    expect(h.seen).toEqual([]);
    expect(h.audit[0]).toMatchObject({ decision: "unavailable", status: 503 });
  });

  it("refuses a bad or missing Host before any upstream call", async () => {
    for (const host of [null, "localhost", "127.0.0.1:3462"]) {
      const h = harness();
      const res = await h.call(host, "/x");
      expect(res.status).toBe(400);
      expect(h.seen).toEqual([]);
      expect(h.audit[0]).toMatchObject({ decision: "denied", status: 400 });
    }
  });

  it("refuses a source that throws, without echoing the error", async () => {
    const h = harness({
      source: {
        tokenFor() {
          throw new Error(`boom ${TOKEN}`);
        },
        secrets: () => [TOKEN],
      },
    });
    const res = await h.call("api.github.com", "/user");
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(TOKEN);
    expect(h.seen).toEqual([]);
  });

  it("allows any method and path (no request policy)", async () => {
    const h = harness();
    for (const [method, path] of [
      ["DELETE", "/repos/acme/app/git/refs/heads/x"],
      ["PUT", "/repos/acme/app/pulls/1/merge"],
      ["PATCH", "/repos/acme/app"],
      ["POST", "/graphql"],
    ] as const) {
      const res = await h.call("api.github.com", path, {
        method,
        body: "{}",
      });
      expect(res.status).toBe(200);
    }
    expect(h.seen.map((s) => s.method)).toEqual([
      "DELETE",
      "PUT",
      "PATCH",
      "POST",
    ]);
  });
});

describe("gh socket handler: org selection inputs", () => {
  it("hands the source a GraphQL body and forwards the same bytes", async () => {
    const source = staticSource(TOKEN);
    const h = harness({ source });
    const body = JSON.stringify({
      query: 'query($o:String!){repository(owner:$o,name:"a"){id}}',
      variables: { o: "acme" },
    });
    const res = await h.call("api.github.com", "/graphql", {
      method: "POST",
      body,
    });
    expect(res.status).toBe(200);
    expect(source.asked[0]?.body).toBe(body);
    expect(h.seen[0]?.body).toBe(body);
  });

  it("does not read the body of a REST request for the source", async () => {
    const source = staticSource(TOKEN);
    const h = harness({ source });
    await h.call("api.github.com", "/repos/acme/app/issues", {
      method: "POST",
      body: "{}",
    });
    expect(source.asked[0]?.body).toBeUndefined();
    expect(h.seen[0]?.body).toBe("{}");
  });

  it("refuses a GraphQL body over the cap without asking the source", async () => {
    const source = staticSource(TOKEN);
    const h = harness({ source });
    const res = await h.call("api.github.com", "/graphql", {
      method: "POST",
      body: "x".repeat(GH_SOCKET_MAX_GRAPHQL_BODY + 1),
    });
    expect(res.status).toBe(413);
    expect(source.asked).toEqual([]);
    expect(h.seen).toEqual([]);
  });

  it("passes the org of a broker-managed:<org> placeholder, never the header", async () => {
    const source = staticSource(TOKEN);
    const h = harness({ source });
    await h.call("api.github.com", "/user", {
      headers: { authorization: "token broker-managed:Widgets" },
    });
    await h.call("api.github.com", "/user", {
      headers: { authorization: "token broker-managed" },
    });
    expect(source.asked[0]?.override).toBe("widgets");
    expect(source.asked[1]?.override).toBeUndefined();
    expect(h.seen[0]?.headers.get("authorization")).toBe(`token ${TOKEN}`);
  });

  it("refuses an override that is not an org name", async () => {
    const source = staticSource(TOKEN);
    const h = harness({ source });
    const res = await h.call("api.github.com", "/user", {
      headers: { authorization: "token broker-managed:a/b" },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain(
      "broker-managed:<org>",
    );
    expect(source.asked).toEqual([]);
  });

  it("returns a source refusal to gh as a 403 with its message", async () => {
    const h = harness({
      source: {
        tokenFor: async () => ({
          refused: "pick an org, GH_TOKEN=broker-managed:<org>",
        }),
        secrets: () => [TOKEN],
      },
    });
    const res = await h.call("api.github.com", "/graphql", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { message: string }).message).toBe(
      "pick an org, GH_TOKEN=broker-managed:<org>",
    );
    expect(h.seen).toEqual([]);
    expect(h.audit[0]).toMatchObject({ decision: "denied", status: 403 });
  });

  it("awaits an async source", async () => {
    const h = harness({
      source: { tokenFor: async () => TOKEN, secrets: () => [TOKEN] },
    });
    const res = await h.call("api.github.com", "/user");
    expect(res.status).toBe(200);
    expect(h.seen[0]?.headers.get("authorization")).toBe(`token ${TOKEN}`);
  });
});

describe("gh socket handler: forwarding", () => {
  it("streams the request body through, keeping its length", async () => {
    const h = harness();
    const body = JSON.stringify({ body: "from stdin" });
    await h.call("api.github.com", "/repos/acme/app/issues/1/comments", {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    });
    const s = h.seen[0] as Seen;
    expect(s.body).toBe(body);
    expect(s.headers.get("content-type")).toBe("application/json");
  });

  it("never follows redirects: the 3xx and its Location go back to gh", async () => {
    const h = harness({
      upstream: () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://logs.example.test/1.txt?sig=abc" },
        }),
    });
    const res = await h.call(
      "api.github.com",
      "/repos/acme/app/actions/jobs/7/logs",
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://logs.example.test/1.txt?sig=abc",
    );
    expect(h.seen[0]?.redirect).toBe("manual");
    expect(h.seen).toHaveLength(1);
  });

  it("drops hop-by-hop and length headers from the response", async () => {
    const h = harness({
      upstream: () =>
        new Response("ok", {
          headers: {
            "content-encoding": "gzip",
            "x-ratelimit-remaining": "4999",
          },
        }),
    });
    const res = await h.call("api.github.com", "/user");
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("x-ratelimit-remaining")).toBe("4999");
  });

  it("returns no body for HEAD", async () => {
    const h = harness({ upstream: () => new Response("x") });
    const res = await h.call("api.github.com", "/user", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });
});

describe("gh socket handler: redaction and audit", () => {
  it("redacts the credential from response bodies and headers", async () => {
    const h = harness({
      upstream: (req) =>
        new Response(`echo: ${req.headers.get("authorization")}`, {
          headers: { "x-echo": `token ${TOKEN}` },
        }),
    });
    const res = await h.call("api.github.com", "/user");
    const text = await res.text();
    expect(text).toBe(`echo: token ${CREDENTIAL_REDACTED}`);
    expect(res.headers.get("x-echo")).toBe(`token ${CREDENTIAL_REDACTED}`);
  });

  it("redacts every source secret, also on hosts that got no credential", async () => {
    const other = "unit-fake-other-owner-token-55cd";
    const h = harness({
      source: {
        tokenFor: () => TOKEN,
        secrets: () => [TOKEN, other],
      },
      upstream: () => new Response(`${TOKEN} ${other}`),
    });
    const res = await h.call("logs.example.test", "/1.txt");
    expect(await res.text()).toBe(
      `${CREDENTIAL_REDACTED} ${CREDENTIAL_REDACTED}`,
    );
  });

  it("turns an upstream error into a generic 502", async () => {
    const h = harness({ fetchThrows: `connect failed token ${TOKEN}` });
    const res = await h.call("api.github.com", "/user");
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(TOKEN);
    expect(h.audit[0]).toMatchObject({ decision: "error", status: 502 });
  });

  it("audits and reports the upstream error name, never its message", async () => {
    const h = harness({ fetchThrows: `connect failed token ${TOKEN}` });
    await h.call("api.github.com", "/user");
    expectReportedCode(h.audit, "Error");
  });

  it("audits and reports the credential lookup error code, never its message", async () => {
    const h = harness({
      source: {
        tokenFor() {
          throw Object.assign(new Error(`lookup failed ${TOKEN}`), {
            code: "ETIMEDOUT",
          });
        },
        secrets: () => [TOKEN],
      },
    });
    await h.call("api.github.com", "/user");
    expectReportedCode(h.audit, "ETIMEDOUT");
  });

  it("writes one audit line per request with no query, header or secret", async () => {
    const h = harness({ upstream: () => new Response("x", { status: 201 }) });
    await h.call("api.github.com", `/repos/acme/app/issues?q=${TOKEN}`, {
      method: "POST",
      body: TOKEN,
      headers: { authorization: `token ${TOKEN}` },
    });
    expect(h.audit).toEqual([
      {
        ts: new Date(5_000).toISOString(),
        event: "credential-broker.gh-socket",
        host: "api.github.com",
        method: "POST",
        path: "/repos/acme/app/issues",
        credentialed: true,
        decision: "allowed",
        status: 201,
        durationMs: 0,
      },
    ]);
    expect(JSON.stringify(h.audit)).not.toContain(TOKEN);
  });

  it("redacts a credential found in the audited path", async () => {
    const h = harness();
    await h.call("api.github.com", `/x/${TOKEN}`);
    expect(h.audit[0]?.path).toBe(`/x/${CREDENTIAL_REDACTED}`);
  });

  it("survives a throwing audit sink", async () => {
    const handler = createGhSocketHandler({
      credentials: staticSource(TOKEN),
      resolveUpstream: () => "https://up.test",
      fetch: (async () => new Response("ok")) as unknown as typeof fetch,
      write: () => {
        throw new Error("sink down");
      },
    });
    const res = await handler(
      new Request("http://api.github.com/user", {
        headers: { host: "api.github.com" },
      }),
    );
    expect(res.status).toBe(200);
  });
});

describe("appTokenGhCredentialSource", () => {
  const req = (path: string): GhSocketCredentialRequest => ({
    host: "api.github.com",
    method: "GET",
    path,
    search: "",
  });

  it("uses the default token when only one installation is held", async () => {
    const src = appTokenGhCredentialSource(
      new AppTokenStore({ defaultToken: "d-tok", ownerTokens: {} }),
    );
    expect(await src.tokenFor(req("/graphql"))).toBe("d-tok");
    expect(await src.tokenFor(req("/repos/acme/app"))).toBe("d-tok");
    expect(src.secrets()).toEqual(["d-tok"]);
  });

  it("uses the owner's token named in a REST path", async () => {
    const src = appTokenGhCredentialSource(
      new AppTokenStore({
        defaultToken: "d-tok",
        ownerTokens: { acme: "a-tok", widgets: "w-tok" },
      }),
    );
    expect(await src.tokenFor(req("/repos/Acme/app/pulls"))).toBe("a-tok");
    expect(await src.tokenFor(req("/orgs/widgets"))).toBe("w-tok");
    expect(await src.tokenFor(req("/repos/other/app"))).toMatchObject({
      refused: expect.stringContaining("other"),
    });
  });

  it("refuses rather than defaults when per-owner tokens are held and none is named", async () => {
    const src = appTokenGhCredentialSource(
      new AppTokenStore({
        defaultToken: "d-tok",
        ownerTokens: { acme: "a-tok", widgets: "w-tok" },
      }),
    );
    for (const path of ["/graphql", "/user"]) {
      const got = await src.tokenFor(req(path));
      expect(got).not.toBe("d-tok");
      expect(typeof (got as { refused?: unknown }).refused).toBe("string");
    }
  });

  it("has no token when the store is empty", async () => {
    const src = appTokenGhCredentialSource(new AppTokenStore());
    expect(await src.tokenFor(req("/user"))).toBeNull();
    expect(src.secrets()).toEqual([]);
  });
});
